import { activeClientId, clientDatabaseRole, workspaceRoleUsableSql } from "./client-workspace";
import { DatabaseError, Pool, type PoolClient, type PoolConfig, type QueryResultRow } from "pg";
import { postgresConnectionOptions } from "../scripts/postgres-connection-options.mjs";

const shared = globalThis as typeof globalThis & { pixcomScopedPools?: Map<string, Pool> };
const boundedPoolSizes = {
  archive: 2,
  "auth-rate-limit": 2,
  "worker-discovery": 2,
  // One connection for each provider and one for a competing advisory lock attempt.
  "alert-delivery": 3,
  "monitor-history": 1,
} as const;
type PoolPurpose = "application" | keyof typeof boundedPoolSizes;
type PoolConnectCallback = Parameters<Pool["connect"]>[0];

class WorkspacePool extends Pool {
  constructor(options: PoolConfig, private readonly role: string) { super(options); }

  override connect(): Promise<PoolClient>;
  override connect(callback: PoolConnectCallback): void;
  override connect(callback?: PoolConnectCallback) {
    // Pool.query also uses this checkout path. Verify again when a connection is reused.
    const checked = new Promise<PoolClient>((resolve, reject) => {
      super.connect((error, client) => {
        if (error || !client) {
          reject(error ?? new Error("No workspace database connection."));
          return;
        }
        void this.checkRole(client).then(() => resolve(client), reject);
      });
    });
    if (!callback) return checked;
    void checked.then(
      client => callback(undefined, client, client.release),
      (error: Error) => callback(error, undefined, () => {}),
    );
  }

  private async checkRole(client: PoolClient) {
    let connectionError: Error | undefined;
    const rememberError = (error: Error) => { connectionError ??= error; };
    const release = client.release;
    // pg removes its idle error listener on checkout. Keep this one until release,
    // including while a caller holds the connection between queries.
    client.on("error", rememberError);
    client.release = (error) => {
      client.removeListener("error", rememberError);
      release(error || connectionError);
    };
    try {
      const { rowCount } = await client.query(`SELECT 1 FROM pg_catalog.pg_roles r
        WHERE r.rolname=$1 AND r.rolname=current_user AND (${workspaceRoleUsableSql("r")})`, [this.role]);
      if (connectionError) throw connectionError;
      if (!rowCount) throw new Error("Unsafe or unavailable workspace database role.");
    } catch (error) {
      client.release(true);
      throw error;
    }
  }
}

export function getPool(clientId = activeClientId(), purpose: PoolPurpose = "application") {
  const role = clientDatabaseRole(clientId);
  const poolKey = purpose === "application" ? role : `${role}:${purpose}`;
  const pools = shared.pixcomScopedPools ??= new Map<string, Pool>();
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured.");
  const existing = pools.get(poolKey);
  if (existing) return existing;
  const max = Number(process.env.DATABASE_POOL_SIZE || 10);
  if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error("DATABASE_POOL_SIZE must be between 1 and 100.");
  const optionalHistory = purpose === "monitor-history";
  const statementTimeout = optionalHistory ? 750 : 15000;
  const queryTimeout = optionalHistory ? 1000 : undefined;
  const roleSetting = `-c role=${role}`;
  // URL parameters take precedence in node-postgres, including its connection startup role.
  const connection = postgresConnectionOptions(process.env.DATABASE_URL, process.env.DATABASE_SSL === "true", {
    options: roleSetting,
    ...(optionalHistory && { statement_timeout: String(statementTimeout), query_timeout: String(queryTimeout) }),
  });
  const pool = new WorkspacePool({
    ...connection,
    application_name: "sephora-screen-control",
    // Applied by PostgreSQL before the connection can execute its first query.
    // Never use the privileged migration identity for application/worker queries.
    options: roleSetting,
    max: purpose === "application" ? max : boundedPoolSizes[purpose],
    // Keep optional incident history within the wall's poll budget even during database contention.
    connectionTimeoutMillis: optionalHistory ? 750 : 10000, idleTimeoutMillis: 30000,
    statement_timeout: statementTimeout,
    query_timeout: queryTimeout,
  }, role);
  // PostgreSQL restarts can emit errors on idle connections. Handle them so
  // the process survives and the pool can establish replacement connections.
  pool.on("error", (error) => console.error("Idle database connection failed", (error as { code?: string }).code || "unavailable"));
  pools.set(poolKey, pool);
  return pool;
}

type Connection = Pool | PoolClient;
export class DatabaseCommitUnknown extends Error {
  constructor(cause: unknown) { super("The database commit could not be confirmed.", { cause }); }
}

class Statement {
  constructor(readonly sql: string, readonly connection: Connection, readonly values: unknown[] = []) {}
  bind(...values: unknown[]) { return new Statement(this.sql, this.connection, values); }
  async execute() {
    let parameter = 0;
    // Application SQL uses positional parameters and quotes camelCase aliases.
    const sql = this.sql.replace(/\?/g, () => `$${++parameter}`);
    return this.connection.query<QueryResultRow>(sql, this.values);
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> { return (await this.execute()).rows[0] as T || null; }
  async all<T = Record<string, unknown>>() { return { results: (await this.execute()).rows as T[] }; }
  async run() { const result = await this.execute(); return { meta: { changes: result.rowCount || 0 } }; }
}
export class ServerDatabase {
  constructor(readonly connection: Connection = getPool()) {}
  prepare(sql: string) { return new Statement(sql, this.connection); }
  async transaction<T>(work: (db: ServerDatabase) => Promise<T>): Promise<T> {
    const client = await (this.connection as Pool).connect();
    let committing = false;
    let discard = false;
    try {
      await client.query("BEGIN");
      const result = await work(new ServerDatabase(client));
      committing = true;
      await client.query("COMMIT"); return result;
    } catch (error) {
      const rejected = error instanceof DatabaseError && error.severity === "ERROR"
        && !!error.code && !error.code.startsWith("08") && error.code !== "40003";
      // A connection failure can arrive after PostgreSQL durably committed the change.
      if (committing && !rejected) {
        discard = true;
        throw new DatabaseCommitUnknown(error);
      }
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
  }
  async batch(statements: Statement[]) {
    return this.transaction(async (db) => {
      const results = [];
      for (const statement of statements) results.push(await db.prepare(statement.sql).bind(...statement.values).run());
      return results;
    });
  }
}
export function database() { return new ServerDatabase(); }
