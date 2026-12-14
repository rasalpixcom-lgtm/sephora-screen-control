// Local review only: read-only backup of Sephora, restoration into a disposable DB.
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import pg from "pg";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";

const sourceUrl = URL.parse(process.env.BACKUP_RESTORE_TEST_SOURCE_URL ?? "");
if (!sourceUrl || !["postgres:", "postgresql:"].includes(sourceUrl.protocol) ||
    !["127.0.0.1", "localhost"].includes(sourceUrl.hostname) || sourceUrl.port !== "55432" ||
    sourceUrl.pathname !== "/sephora" || sourceUrl.search || sourceUrl.hash) {
  throw new Error("Set BACKUP_RESTORE_TEST_SOURCE_URL to the separate local Sephora database on port 55432, without URL options.");
}
const stamp = crypto.randomBytes(8).toString("hex");
const destination = "sephora_restore_review_" + stamp;
const container = "sephora-server-postgres";
const remoteFile = "/tmp/sephora-review-" + stamp + ".backup";
fs.mkdirSync(".server-runtime", { recursive: true });
const backupFile = path.resolve(".server-runtime", "review-" + stamp + ".backup");
const adminUrl = new URL(sourceUrl); adminUrl.pathname = "/postgres";
const restoredUrl = new URL(sourceUrl); restoredUrl.pathname = "/" + destination;
const failures = [];
function monitoredPool(url, label) {
  const pool = new pg.Pool({ connectionString: url.toString() });
  pool.on("error", cause => failures.push(new Error(`The ${label} database connection failed.`, { cause })));
  return pool;
}
const admin = monitoredPool(adminUrl, "administration");
const source = monitoredPool(sourceUrl, "source");
const restored = monitoredPool(restoredUrl, "restored");
let created = false;
let snapshotClient;
let snapshotError;
const onSnapshotError = error => { snapshotError ??= error; };
function docker(...args) { return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
async function cleanup(message, action) {
  try {
    await action();
  } catch (cause) {
    failures.push(new Error(message, { cause }));
  }
}

try {
  // Compare the dump with the same read-only snapshot, even while preview workers run.
  snapshotClient = await source.connect();
  // While checked out, this client does not have the pool's idle error listener.
  snapshotClient.on("error", onSnapshotError);
  await snapshotClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const snapshot = (await snapshotClient.query("SELECT pg_export_snapshot() AS snapshot")).rows[0].snapshot;
  let backupError;
  try {
    docker("exec", container, "pg_dump", "--username=sephora", "--dbname=sephora", "--format=custom", "--snapshot=" + snapshot, "--file=" + remoteFile);
    docker("cp", container + ":" + remoteFile, backupFile);
    await admin.query('CREATE DATABASE "' + destination + '"'); created = true;
    docker("exec", container, "pg_restore", "--username=sephora", "--dbname=" + destination, "--no-owner", "--exit-on-error", remoteFile);
  } catch (error) {
    backupError = error;
    throw error;
  } finally {
    try {
      docker("exec", container, "rm", "-f", "--", remoteFile);
    } catch (cleanupError) {
      if (backupError) throw new AggregateError([backupError, cleanupError], "Backup rehearsal and temporary dump cleanup failed.");
      throw new Error("Could not remove the temporary dump from the database container.", { cause: cleanupError });
    }
  }
  const tables = (await snapshotClient.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows.map(row => row.tablename);
  for (const table of tables) {
    const rows = async (pool) => (await pool.query('SELECT * FROM "' + table.replaceAll('"', '""') + '"')).rows.map(row => JSON.stringify(row)).sort();
    const originalRows = await rows(snapshotClient);
    // Only emit table names/counts, never account credentials or password hashes.
    assert.ok(JSON.stringify(originalRows) === JSON.stringify(await rows(restored)), "Restored rows differ in " + table);
    console.log("PASS restored " + table + ": " + originalRows.length + " rows preserved");
  }
} catch (error) {
  failures.push(error);
}

if (snapshotClient) {
  await cleanup("Could not close the source snapshot.", async () => {
    let rolledBack = false;
    try {
      if (snapshotError) throw snapshotError;
      await snapshotClient.query("ROLLBACK");
      rolledBack = true;
    } finally {
      snapshotClient.off("error", onSnapshotError);
      snapshotClient.release(!rolledBack);
    }
  });
}
await cleanup("Could not close the source database pool.", () => source.end());
await cleanup("Could not close the restored database pool.", () => closeTestPool(restored));
if (created) {
  await cleanup("Could not drop the temporary restored database " + destination + ".",
    () => admin.query('DROP DATABASE "' + destination + '" WITH (FORCE)'));
}
await cleanup("Could not close the administration database pool.", () => admin.end());

if (failures.length > 1) throw new AggregateError(failures, "Backup rehearsal failed.");
if (failures.length === 1) throw failures[0];
console.log("Backup restoration verified. Private backup: " + backupFile);
