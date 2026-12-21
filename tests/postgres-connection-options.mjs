import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import pg from "pg";
import { postgresConnectionOptions } from "../scripts/postgres-connection-options.mjs";

const migrationEnv = { ...process.env, PGHOST: "127.0.0.1", PGPORT: "1", PGCONNECT_TIMEOUT: "1" };
delete migrationEnv.DATABASE_URL;
const migrationScript = path.resolve("scripts/migrate-postgres.mjs");
for (const env of [migrationEnv, { ...migrationEnv, DATABASE_URL: "   " }]) {
  const result = spawnSync(process.execPath, [migrationScript], { env, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Configure DATABASE_URL before applying PostgreSQL migrations/);
}
const migrationImport = spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("./scripts/migrate-postgres.mjs")'], {
  env: migrationEnv, encoding: "utf8", timeout: 5000,
});
assert.ifError(migrationImport.error);
assert.equal(migrationImport.status, 0, migrationImport.stderr);

const url = new URL("postgresql://fixture:encoded%40password@127.0.0.1:5432/disposable");
const insecureUrl = new URL(url);
insecureUrl.searchParams.set("sslmode", "disable");
insecureUrl.searchParams.set("query_timeout", "50000");
insecureUrl.searchParams.set("statement_timeout", "50000");
insecureUrl.searchParams.set("options", "-c role=unexpected");
const plain = new pg.Client(postgresConnectionOptions(insecureUrl.href, false));
assert.equal(plain.connectionParameters.ssl, false);
assert.equal(plain.connectionParameters.query_timeout, "50000");
assert.equal(new pg.Client(postgresConnectionOptions(url.href, true)).connectionParameters.ssl.rejectUnauthorized, true);

const directory = await mkdtemp(path.join(tmpdir(), "postgres-options-"));
const certificate = path.join(directory, "ca.pem");
try {
  await writeFile(certificate, "synthetic CA contents");
  const secureUrl = new URL(insecureUrl);
  secureUrl.searchParams.set("ssl", "no-verify");
  secureUrl.searchParams.set("uselibpqcompat", "true");
  secureUrl.searchParams.set("sslrootcert", certificate);
  secureUrl.searchParams.set("connectionString", insecureUrl.href);
  for (const mode of ["disable", "prefer", "require", "verify-ca", "no-verify"]) {
    secureUrl.searchParams.set("sslmode", mode);
    const client = new pg.Client(postgresConnectionOptions(secureUrl.href, true));
    assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
    assert.equal(client.connectionParameters.ssl.checkServerIdentity, undefined);
    assert.equal(client.connectionParameters.ssl.ca, "synthetic CA contents");
    assert.equal(client.database, "disposable");
  }
} finally {
  await unlink(certificate).catch(error => { if (error.code !== "ENOENT") throw error; });
  await rmdir(directory);
}
assert.throws(() => postgresConnectionOptions("synthetic private invalid URL", true),
  error => error.message.includes("PostgreSQL connection URL") && !error.message.includes("synthetic private"));

const { outputFiles } = await build({
  stdin: { contents: 'export * from "./lib/database";', resolveDir: process.cwd(), loader: "ts" },
  platform: "node", format: "cjs", bundle: true, write: false, packages: "external",
});
for (const requireTls of [false, true]) {
  const bundledDatabase = { exports: {} };
  vm.runInNewContext(outputFiles[0].text, {
    module: bundledDatabase, exports: bundledDatabase.exports, require: createRequire(import.meta.url), URL,
    process: { env: { DATABASE_URL: insecureUrl.href, DATABASE_SSL: String(requireTls) } },
  });
  const history = bundledDatabase.exports.getPool("sephora", "monitor-history");
  const application = bundledDatabase.exports.getPool("sephora");
  try {
    const client = new pg.Client(history.options);
    assert.equal(Number(client.connectionParameters.statement_timeout), 750);
    assert.equal(Number(client.connectionParameters.query_timeout), 1000);
    assert.equal(client.connectionParameters.options, "-c role=pixcom_sephora_runtime");
    assert.equal(history.options.connectionTimeoutMillis, 750);
    if (requireTls) assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
    else assert.equal(client.connectionParameters.ssl, false);
    assert.equal(new pg.Client(application.options).connectionParameters.options, "-c role=pixcom_sephora_runtime");
  } finally { await Promise.all([history.end(), application.end()]); }
}

// Use the installed pg client and pool with an in-memory connection so a
// transport failure follows the real checkout and query handling paths.
let roleUsable = true;
let disconnectOn;
class FixtureTransport extends EventEmitter {
  stream = { writable: true, destroy: () => this.end() };
  parsedStatements = {};
  submittedNamedStatements = {};

  connect() {
    this._connecting = true;
    process.nextTick(() => this.emit("connect"));
  }

  startup() { process.nextTick(() => this.emit("readyForQuery", { status: "I" })); }

  query(sql) {
    if (sql === disconnectOn) {
      disconnectOn = undefined;
      setImmediate(() => this.emit("end"));
      return;
    }
    process.nextTick(() => {
      this.emit("commandComplete", { text: sql.startsWith("SELECT") ? "SELECT 1" : sql });
      this.emit("readyForQuery", { status: sql === "BEGIN" ? "T" : "I" });
    });
  }

  ref() { return this; }
  unref() { return this; }
  end() { process.nextTick(() => this.emit("end")); }
}

class FixtureClient extends pg.Client {
  constructor(options) { super({ ...options, connection: new FixtureTransport() }); }

  query(sql, ...args) {
    if (sql.includes("pg_catalog.pg_roles")) return Promise.resolve({ rowCount: Number(roleUsable) });
    return super.query(sql, ...args);
  }
}

class FixturePool extends pg.Pool {
  constructor(options) { super({ ...options, Client: FixtureClient, max: 1 }); }
}

const requireModule = createRequire(import.meta.url);
const fixtureDatabase = { exports: {} };
vm.runInNewContext(outputFiles[0].text, {
  module: fixtureDatabase, exports: fixtureDatabase.exports, URL,
  require: name => name === "pg" ? { ...pg, Pool: FixturePool } : requireModule(name),
  process: { env: { DATABASE_URL: url.href } },
});
const { getPool, ServerDatabase, DatabaseCommitUnknown } = fixtureDatabase.exports;
const pool = getPool("sephora");
try {
  const first = await pool.connect();
  const [firstListener] = first.listeners("error");
  try { assert.equal(first.listenerCount("error"), 1); }
  finally { first.release(); }
  assert.equal(pool.idleCount, 1);
  assert.equal(first.listenerCount("error"), 1);
  assert.ok(!first.listeners("error").includes(firstListener));

  await new Promise((resolve, reject) => {
    pool.connect((error, client, release) => {
      if (error) { reject(error); return; }
      try {
        assert.equal(client, first);
        assert.equal(client.listenerCount("error"), 1);
        assert.ok(!client.listeners("error").includes(firstListener));
        resolve();
      } catch (failure) { reject(failure); }
      finally { release(); }
    });
  });
  assert.equal((await pool.query("SELECT 1")).rowCount, 1);
  assert.equal(first.listenerCount("error"), 1, "Pool.query leaves only pg's idle listener");

  const betweenQueries = await pool.connect();
  const [leaseListener] = betweenQueries.listeners("error");
  try {
    assert.equal(betweenQueries, first);
    betweenQueries.connection.emit("end");
    await assert.rejects(betweenQueries.query("SELECT 1"), /connection error and is not queryable/);
  } finally { betweenQueries.release(); }
  assert.equal(pool.totalCount, 0);
  assert.ok(!betweenQueries.listeners("error").includes(leaseListener));

  roleUsable = false;
  await assert.rejects(pool.connect(), /Unsafe or unavailable workspace database role/);
  assert.equal(pool.totalCount, 0, "Failed role checks discard their connection");
  roleUsable = true;

  const direct = await pool.connect();
  try {
    assert.notEqual(direct, first);
    disconnectOn = "SELECT 2";
    await assert.rejects(direct.query("SELECT 2"), /Connection terminated unexpectedly/);
  } finally { direct.release(); }
  assert.equal(pool.totalCount, 0);

  disconnectOn = "SELECT 3";
  await new Promise((resolve, reject) => {
    pool.query("SELECT 3", error => {
      if (/Connection terminated unexpectedly/.test(error?.message)) resolve();
      else reject(error ?? new Error("Expected the callback query to lose its connection."));
    });
  });
  assert.equal(pool.totalCount, 0);

  const db = new ServerDatabase(pool);
  disconnectOn = "COMMIT";
  await assert.rejects(db.transaction(async transaction => {
    await transaction.prepare("SELECT 4").run();
  }), DatabaseCommitUnknown);
  assert.equal(pool.totalCount, 0, "An uncertain commit discards its connection");
  assert.equal((await pool.query("SELECT 5")).rowCount, 1, "The pool replaces a disconnected connection");
} finally { await pool.end(); }

console.log("PostgreSQL checkout errors stay with the lease, release removes its listener, and failed connections are replaced.");
console.log("PostgreSQL URL precedence preserves verified TLS, custom certificates, runtime roles, and the monitor-history deadlines.");
