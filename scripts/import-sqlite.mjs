// Read-only import. Requires an empty, migrated PostgreSQL database. Sessions are not copied.
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import crypto from "node:crypto";
import { postgresConnectionOptions } from "./postgres-connection-options.mjs";
const source = process.argv[2];
if (!source || !process.env.DATABASE_URL) throw new Error("Usage: npm run db:import -- <SQLite file>. Configure DATABASE_URL first.");
const allowedColumns = {
  entities: ["id", "type", "name", "parent_id", "live_url", "is_demo", "created_at", "short_name", "onsign_player_id", "photo_key", "screen_type"],
  group_members: ["group_id", "screen_id"],
  display_state: ["id", "selection", "auto_advance", "interval_seconds", "updated_at"],
  activity_log: ["id", "action", "entity_type", "entity_id", "entity_name", "actor", "created_at"],
  auth_user: ["id", "name", "email", "email_verified", "image", "created_at", "updated_at", "role", "disabled"],
  auth_account: ["id", "account_id", "provider_id", "user_id", "access_token", "refresh_token", "id_token", "access_token_expires_at", "refresh_token_expires_at", "scope", "password", "created_at", "updated_at"],
  auth_verification: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"],
  auth_bootstrap: ["id"],
};
const tables = Object.keys(allowedColumns);
const sqlite = new DatabaseSync(source, { readOnly: true });
let pool, client;
try {
  sqlite.exec("BEGIN");
  const available = new Map();
  for (const table of tables) {
    if (!sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const names = new Set(sqlite.prepare(`PRAGMA table_xinfo("${table}")`).all().map(column => column.name));
    const columns = allowedColumns[table].filter(column => names.has(column));
    if (columns.length === 0 || columns.length !== names.size) {
      throw new Error(`Unexpected columns in SQLite source table "${table}". Import cancelled.`);
    }
    available.set(table, columns);
  }
  pool = new pg.Pool(postgresConnectionOptions(process.env.DATABASE_URL, process.env.DATABASE_SSL === "true"));
  client = await pool.connect();
  await client.query("BEGIN");
  // The destination check must see every row, including inventory protected by forced RLS.
  const { rows: [role] } = await client.query("SELECT rolsuper OR rolbypassrls AS unrestricted FROM pg_roles WHERE rolname = current_user");
  if (!role?.unrestricted) throw new Error("SQLite import requires the migration database login with BYPASSRLS. Set DATABASE_URL for that login and retry.");
  await client.query("SELECT pg_advisory_xact_lock(724015)");
  for (const table of tables) {
    await client.query(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
    if (Number((await client.query(`SELECT COUNT(*) AS count FROM "${table}"`)).rows[0].count)) throw new Error("Destination database is not empty. Import cancelled.");
  }
  for (const [table, columns] of available) {
    const columnList = columns.map(column => `"${column}"`).join(",");
    const rows = sqlite.prepare(`SELECT ${columnList} FROM "${table}"`).all();
    for (const row of rows) {
      const values = columns.map((column) => {
        // The current schema permits legacy wall records only when disabled.
        if (table === "auth_user" && column === "disabled" && row.role === "wall") return true;
        if (table.startsWith("auth_") && ["email_verified", "disabled"].includes(column)) return !!row[column];
        if (table.startsWith("auth_") && column.endsWith("_at") && row[column] !== null) return new Date(Number(row[column]));
        return row[column];
      });
      await client.query(`INSERT INTO "${table}" (${columnList}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`, values);
      if (table === "auth_user" && row.role === "wall" && !row.disabled) {
        await client.query("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES ($1, 'retired monitor account', 'user', $2, $3, 'SQLite import', $4)", [crypto.randomUUID(), row.id, row.email, new Date().toISOString()]);
      }
    }
    console.log(`${table}: ${rows.length} rows imported`);
  }
  await client.query("INSERT INTO client_memberships(client_id,user_id,role) SELECT 'sephora',id,role FROM auth_user WHERE role IN ('admin','controller') ON CONFLICT DO NOTHING");
  await client.query("COMMIT"); sqlite.exec("COMMIT");
  console.log("Import complete. Existing passwords are preserved; sign in again.");
} catch (error) {
  await client?.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  client?.release();
  sqlite.close();
  await pool?.end();
}
