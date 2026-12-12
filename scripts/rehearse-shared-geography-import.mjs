import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import pg from "pg";
import {
  readSharedGeographyInventory,
  sharedGeographyReleaseMigrations,
} from "../lib/shared-geography-bulk-import.mjs";
import { validateSharedGeographyPlan } from "../lib/shared-geography-import-plan.mjs";
import { migrate } from "./migrate-postgres.mjs";

const databaseName = "sephora_location_import_rehearsal";
const planPath = "/rehearsal/shared-geography-rehearsal.json";
const expected = { country: [54, 7], region: [124, 46], store: [252, 156] };
const quote = value => '"' + value.replaceAll('"', '""') + '"';
const run = promisify(execFile);

class RehearsalError extends Error {}

function requireRehearsal(condition, message) {
  if (!condition) throw new RehearsalError(message);
}

function parseManifest(contents) {
  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch {
    throw new RehearsalError("The reviewed rehearsal file is not valid JSON.");
  }
  requireRehearsal(manifest !== null && typeof manifest === "object" && !Array.isArray(manifest),
    "The reviewed rehearsal file must contain a JSON object.");
  requireRehearsal(Array.isArray(manifest.groups) && manifest.groups.length === 209,
    "Expected the reviewed 209-group rehearsal file.");
  return manifest.groups;
}

async function readManifest() {
  let contents;
  try {
    contents = await readFile(planPath);
  } catch {
    throw new RehearsalError("Could not read the reviewed rehearsal file.");
  }
  return { groups: parseManifest(contents.toString("utf8")), digest: createHash("sha256").update(contents).digest("hex") };
}

function validatePlan(groups, inventory) {
  try {
    return validateSharedGeographyPlan(groups, inventory);
  } catch {
    throw new RehearsalError("The reviewed plan did not pass inventory validation.");
  }
}

function reportFailure(stage, error) {
  let detail = "An unexpected error occurred.";
  if (error instanceof RehearsalError) {
    detail = error.message;
  } else if (error instanceof pg.DatabaseError && /^[0-9A-Z]{5}$/.test(error.code)) {
    detail = `PostgreSQL error ${error.code}.`;
  }
  console.error(`STOP: import rehearsal at ${stage}. ${detail}`);
  process.exitCode = 1;
}

async function runImporter(url, args = []) {
  try {
    const { stdout } = await run(process.execPath, [
      "scripts/import-shared-geography.mjs", "--plan", planPath, "--database", databaseName, ...args,
    ], { env: { ...process.env, SHARED_GEOGRAPHY_IMPORT_URL: url.href, SHARED_GEOGRAPHY_IMPORT_SSL: "false" } });
    process.stdout.write(stdout);
  } catch (error) {
    throw new RehearsalError(error.stderr?.trim().startsWith("STOP: ") ? error.stderr.trim().slice(6) : "The import command failed.");
  }
}

function rehearsalUrl() {
  requireRehearsal(process.env.SHARED_GEOGRAPHY_IMPORT_LAB === "1" && process.platform === "linux" &&
    Object.values(networkInterfaces()).flat().every(address => address.internal), "Use the isolated Linux import rehearsal.");
  const url = URL.parse(process.env.SHARED_GEOGRAPHY_IMPORT_URL);
  requireRehearsal(url?.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "5432" &&
    url.pathname === `/${databaseName}` && url.username === "postgres" && !url.search && !url.hash,
  "Use the dedicated rehearsal database over loopback.");
  return url;
}

async function tableColumns(db) {
  const { rows } = await db.query(`SELECT t.table_name AS name, array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
    FROM information_schema.tables t JOIN information_schema.columns c USING (table_schema, table_name)
    WHERE t.table_schema='public' AND t.table_type='BASE TABLE' GROUP BY t.table_name ORDER BY t.table_name`);
  return rows;
}

async function fingerprint(db, tables, migrationNames) {
  const results = [];
  for (const { name, columns } of tables) {
    const selection = columns.map(quote).join(", ");
    const filter = name === "server_migrations" ? "WHERE name = ANY($1::text[])" : "";
    const { rows: [summary] } = await db.query(`SELECT count(*)::int AS records,
      md5(COALESCE(string_agg(digest, ',' ORDER BY digest), '')) AS hash
      FROM (SELECT md5(to_jsonb(t)::text) AS digest FROM
        (SELECT ${selection} FROM public.${quote(name)} ${filter}) t) digests`, filter ? [migrationNames] : []);
    results.push(summary);
  }
  return JSON.stringify(results);
}

let stage = "isolation verification";
let pool;
try {
  const url = rehearsalUrl();
  stage = "manifest verification";
  const { groups, digest } = await readManifest();

  stage = "database and restore verification";
  pool = new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  pool.on("error", error => reportFailure(stage, error));
  const { rows: [identity] } = await pool.query(`SELECT current_database() AS db, host(inet_server_addr()) AS address, rolsuper
    FROM pg_roles WHERE rolname=current_user`);
  requireRehearsal(identity?.db === databaseName && identity.address === "127.0.0.1" && identity.rolsuper,
    "Could not verify the dedicated rehearsal database and operator.");
  const inventory = await readSharedGeographyInventory(pool);
  requireRehearsal(!inventory.some(row => row.archived), "Review required for records owned by archived clients.");
  const plan = validatePlan(groups, inventory);
  for (const [type, [records, places]] of Object.entries(expected)) {
    requireRehearsal(inventory.filter(row => row.type === type).length === records &&
      plan.groups.filter(group => group.type === type).length === places, "The restore totals did not match the reviewed plan.");
  }
  const tables = await tableColumns(pool);
  const { rows: ledger } = await pool.query("SELECT name FROM public.server_migrations ORDER BY name");
  const migrationNames = ledger.map(row => row.name);
  requireRehearsal(migrationNames.at(-1) === "0040_common_monitor_complaint_voice.sql", "Expected the original backup's migration state.");
  const before = await fingerprint(pool, tables, migrationNames);

  stage = "migration";
  const expectedLedger = (await readdir("db/postgres-migrations")).filter(name => name.endsWith(".sql")).sort();
  requireRehearsal(sharedGeographyReleaseMigrations.every(name => expectedLedger.includes(name)),
    "The shared geography release migrations are missing.");
  await migrate(pool);
  const { rows: applied } = await pool.query("SELECT name FROM public.server_migrations ORDER BY name");
  requireRehearsal(JSON.stringify(applied.map(row => row.name)) === JSON.stringify(expectedLedger),
    "The migration ledger did not match the expected additions.");

  const catalogTables = (await tableColumns(pool)).filter(table =>
    table.name === "shared_geography_places" || table.name === "client_geography_links");
  requireRehearsal(catalogTables.length === 2, "The shared geography tables are missing.");
  const emptyCatalog = await fingerprint(pool, catalogTables, []);
  stage = "import preview";
  await runImporter(url);
  requireRehearsal(await fingerprint(pool, catalogTables, []) === emptyCatalog, "The preview changed the catalog.");

  stage = "import";
  const apply = ["--apply", "--plan-sha256", digest];
  await runImporter(url, apply);
  const importedCatalog = await fingerprint(pool, catalogTables, []);
  const [links, places] = JSON.parse(importedCatalog);
  requireRehearsal(places.records === 209 && links.records === 430, "The first import did not create every planned row.");
  console.log("PASS: created 209 shared places and linked 430 existing records using scoped client roles.");

  stage = "repeat import and legacy comparison";
  await runImporter(url, apply);
  requireRehearsal(await fingerprint(pool, catalogTables, []) === importedCatalog, "The repeat import changed the catalog.");
  requireRehearsal(await fingerprint(pool, tables, migrationNames) === before, "At least one existing table or migration record changed.");
  console.log(`PASS: repeat import created zero rows; existing data across ${tables.length} tables matched the restore.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  try {
    await pool?.end();
  } catch (error) {
    reportFailure("database cleanup", error);
  }
}
