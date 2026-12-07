// Run against a local development PostgreSQL cluster with DATABASE_URL set.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";

const sourceUrl = URL.parse(process.env.DATABASE_URL);
assert.ok(sourceUrl && ["postgres:", "postgresql:"].includes(sourceUrl.protocol) &&
  ["127.0.0.1", "localhost", "[::1]"].includes(sourceUrl.hostname) && !sourceUrl.search && !sourceUrl.hash,
"Set DATABASE_URL to the isolated local PostgreSQL test cluster with no URL options.");

const databaseName = `sephora_shared_geo_import_test_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const clientId = `client-${randomUUID()}`;
const runtimeRole = `pixcom_client_${createHash("md5").update(clientId).digest("hex")}`;
const adminUrl = new URL(sourceUrl);
adminUrl.pathname = "/postgres";
const importUrl = new URL(sourceUrl);
importUrl.pathname = `/${databaseName}`;
const admin = new pg.Pool({ connectionString: adminUrl.href });
const db = new pg.Pool({ connectionString: importUrl.href });
const temp = await mkdtemp(path.join(tmpdir(), "sephora-shared-geo-import-"));
const planPath = path.join(temp, "synthetic-plan.json");
const exec = promisify(execFile);
let databaseCreated = false;
let clientProvisioned = false;

const clientIds = ["sephora", clientId];
const geography = [
  { type: "country", name: "Fixture Country" },
  { type: "region", name: "Fixture Region" },
  { type: "store", name: "Fixture Store" },
];
const groups = geography.map(({ type, name }, depth) => ({
  type, shared_path: geography.slice(0, depth + 1).map(place => place.name.toLowerCase()),
  suggested_name: name, saved_names: [name, name.toLowerCase()], existing_record_count: clientIds.length,
  existing_records: clientIds.map((client_id, position) => ({
    id: `${client_id}-${type}`, client_id, parent_id: depth ? `${client_id}-${geography[depth - 1].type}` : null,
    saved_name: position === 0 ? name : name.toLowerCase(),
  })),
}));
const plan = JSON.stringify({ groups });
const digest = createHash("sha256").update(plan).digest("hex");
const retainedTables = ["clients", "entities", "display_state", "email_alert_settings", "server_migrations"];
const importTables = ["shared_geography_places", "client_geography_links"];

function runImport(args = [], expectedDatabase = databaseName) {
  return exec(process.execPath, ["scripts/import-shared-geography.mjs", "--plan", planPath,
    "--database", expectedDatabase, ...args], {
    env: { ...process.env, DATABASE_URL: "unused-test-value", SHARED_GEOGRAPHY_IMPORT_URL: importUrl.href,
      SHARED_GEOGRAPHY_IMPORT_SSL: "false" },
    timeout: 30_000, maxBuffer: 32_768, windowsHide: true,
  });
}

function snapshot(tables = [...retainedTables, ...importTables]) {
  return Promise.all(tables.map(async table => (await db.query(
    `SELECT to_jsonb(item) AS item FROM public.${table} item ORDER BY to_jsonb(item)::text`,
  )).rows));
}

async function verifyRefusal(run, message) {
  const before = await snapshot();
  await assert.rejects(run, error => Number.isInteger(error.code) && error.code !== 0, message);
  assert.deepEqual(await snapshot(), before, message);
}

try {
  await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
  databaseCreated = true;
  const { rows: [identity] } = await db.query("SELECT current_database() AS name, rolsuper FROM pg_roles WHERE rolname=current_user");
  assert.deepEqual(identity, { name: databaseName, rolsuper: true }, "Use the disposable test database with a test superuser.");
  await migrate(db);
  await db.query("INSERT INTO clients(id,slug,name) VALUES ($1,$1,'Second fixture client')", [clientId]);
  await db.query("SELECT pixcom_provision_client($1)", [clientId]);
  clientProvisioned = true;
  for (const group of groups) {
    for (const record of group.existing_records) {
      await db.query(`INSERT INTO entities (client_id,id,type,name,parent_id,created_at)
        VALUES ($1,$2,$3,$4,$5,'2026-01-01T00:00:00Z')`,
      [record.client_id, record.id, group.type, record.saved_name, record.parent_id]);
    }
  }
  for (const id of clientIds) {
    await db.query(`INSERT INTO entities (client_id,id,type,name,parent_id,created_at)
      VALUES ($1,$2,'screen','Fixture screen',$3,'2026-01-01T00:00:00Z')`, [id, `${id}-screen`, `${id}-store`]);
  }
  await writeFile(planPath, plan, "utf8");
  const original = await snapshot();
  assert.deepEqual(original.slice(-2), [[], []], "The fixture starts without shared places or links.");
  await runImport();
  assert.deepEqual(await snapshot(), original, "Dry run preserves every selected table and writes no places or links.");
  console.log("PASS dry run reports the synthetic plan without writing any rows");

  const apply = ["--apply", "--plan-sha256", digest];
  await verifyRefusal(() => runImport(apply, `${databaseName}_wrong`), "Reject a database name that differs from the connected database.");
  await verifyRefusal(() => runImport(["--apply"]), "Apply requires the reviewed digest.");
  await writeFile(planPath, plan + "\n", "utf8");
  await verifyRefusal(() => runImport(apply), "Reject changed file bytes even when the parsed JSON has not changed.");
  await writeFile(planPath, plan, "utf8");
  await db.query("UPDATE entities SET name='Renamed fixture store' WHERE id=$1", [`${clientId}-store`]);
  await verifyRefusal(() => runImport(apply), "Reject changed inventory even when the file digest matches.");
  await db.query("UPDATE entities SET name=$1 WHERE id=$2", [geography[2].name.toLowerCase(), `${clientId}-store`]);
  await db.query("UPDATE server_migrations SET name='fixture-missing-ledger-entry' WHERE name='0043_email_alert_recipient_progress.sql'");
  await verifyRefusal(() => runImport(apply), "Require the release migration ledger before applying.");
  await db.query("UPDATE server_migrations SET name='0043_email_alert_recipient_progress.sql' WHERE name='fixture-missing-ledger-entry'");
  await db.query(`REVOKE SELECT ON public.entities FROM "${runtimeRole}"`);
  try {
    await verifyRefusal(() => runImport(), "Preview requires the scoped role to be able to read legacy entities.");
  } finally {
    await db.query(`GRANT SELECT ON public.entities TO "${runtimeRole}"`);
  }
  assert.deepEqual(await snapshot(), original, "Restoring synthetic fixture edits returns the original database contents.");
  console.log("PASS wrong database, missing digest, changed plan or inventory, missing migration, and revoked scoped read are rejected without writes");

  const unrelatedPlace = randomUUID();
  await db.query("INSERT INTO shared_geography_places(id,type,name) VALUES ($1,'country','Unreviewed fixture country')", [unrelatedPlace]);
  await verifyRefusal(() => runImport(apply), "Unexpected catalog rows cause a rollback of staged changes.");
  await db.query("DELETE FROM shared_geography_places WHERE id=$1", [unrelatedPlace]);
  assert.deepEqual(await snapshot(), original, "Removing the unreviewed place restores the original database contents.");
  console.log("PASS an unreviewed catalog row rolls back staged inserts");

  await runImport(apply);
  assert.deepEqual(await snapshot(retainedTables), original.slice(0, retainedTables.length), "Import preserves clients, inventory, settings and migrations.");
  const { rows: places } = await db.query("SELECT id,type,name,parent_id FROM shared_geography_places ORDER BY type");
  const { rows: links } = await db.query("SELECT client_id,entity_id,place_id,parent_entity_id FROM client_geography_links");
  assert.equal(places.length, groups.length);
  assert.equal(links.length, groups.length * clientIds.length);
  const byType = new Map(places.map(place => [place.type, place]));
  for (const [depth, group] of groups.entries()) {
    const place = byType.get(group.type);
    assert.equal(place.name, group.suggested_name);
    assert.equal(place.parent_id, depth ? byType.get(groups[depth - 1].type).id : null);
    for (const record of group.existing_records) {
      assert.deepEqual(links.find(link => link.entity_id === record.id), {
        client_id: record.client_id, entity_id: record.id, place_id: place.id, parent_entity_id: record.parent_id,
      });
    }
  }
  const imported = await snapshot();
  await runImport();
  await runImport(apply);
  assert.deepEqual(await snapshot(), imported, "Repeating dry run and apply keeps the same IDs and all rows.");
  console.log("PASS apply links both clients to the validated hierarchy and a repeated apply is a no-op");
} finally {
  try {
    await closeTestPool(db);
    if (databaseCreated) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    if (clientProvisioned) await admin.query(`DROP ROLE "${runtimeRole}"`);
  } finally {
    await closeTestPool(admin);
    await rm(planPath, { force: true });
    await rmdir(temp);
  }
}
