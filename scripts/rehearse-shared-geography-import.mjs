import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import pg from "pg";
import { validateSharedGeographyPlan } from "../lib/shared-geography-import-plan.mjs";
import { migrate } from "./migrate-postgres.mjs";

const databaseName = "sephora_location_import_rehearsal";
const expected = { country: [54, 7], region: [124, 46], store: [252, 156] };
const expectedMigrations = ["0041_shared_geography.sql", "0042_shared_geography_restore.sql", "0043_email_alert_recipient_progress.sql"];
const quote = value => '"' + value.replaceAll('"', '""') + '"';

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
    contents = await readFile("/rehearsal/shared-geography-rehearsal.json", "utf8");
  } catch {
    throw new RehearsalError("Could not read the reviewed rehearsal file.");
  }
  return parseManifest(contents);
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

async function readInventory(db) {
  const { rows } = await db.query(`SELECT e.id, e.client_id, e.parent_id, e.type, e.name,
      c.archived_at IS NOT NULL AS archived,
      lower(btrim(regexp_replace(e.name, '[[:space:]]+', ' ', 'g'))) AS normalized_name
    FROM public.entities e JOIN public.clients c ON c.id = e.client_id
    WHERE e.type IN ('country','region','store')`);
  return rows;
}

async function applyPlan(pool, plannedGroups) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '10s'");
    const preview = validatePlan(plannedGroups, await readInventory(db));
    const clientIds = [...preview.linksByClient.keys()].sort();
    for (const clientId of clientIds) {
      await db.query("SELECT pg_advisory_xact_lock(724017, hashtext($1))", [clientId]);
    }
    await db.query("SELECT pg_advisory_xact_lock(724041)");
    const plan = validatePlan(plannedGroups, await readInventory(db));

    let createdPlaces = 0;
    let createdLinks = 0;
    const placeIds = new Map();
    for (const group of plan.groups) {
      const parentId = group.parentKey === null ? null : placeIds.get(group.parentKey);
      if (group.parentKey !== null) requireRehearsal(parentId, "A shared parent is missing from the plan.");
      const { rows: [existing] } = await db.query(`SELECT id, name, archived_at FROM public.shared_geography_places
        WHERE type=$1 AND parent_id IS NOT DISTINCT FROM $2 AND normalized_name=$3`, [group.type, parentId, group.normalizedName]);
      if (existing) {
        requireRehearsal(existing.name === group.name && existing.archived_at === null, "An existing shared choice conflicts with the rehearsal plan.");
        placeIds.set(group.key, existing.id);
        continue;
      }
      const id = randomUUID();
      const { rows: [inserted] } = await db.query(`INSERT INTO public.shared_geography_places(id,type,name,parent_id)
        VALUES ($1,$2,$3,$4) RETURNING normalized_name`, [id, group.type, group.name, parentId]);
      requireRehearsal(inserted.normalized_name === group.normalizedName, "A shared name does not match its normalized path.");
      placeIds.set(group.key, id);
      createdPlaces++;
    }

    for (const clientId of clientIds) {
      const role = clientId === "sephora" ? "pixcom_sephora_runtime" : "pixcom_client_" + createHash("md5").update(clientId).digest("hex");
      await db.query(`SET LOCAL ROLE ${quote(role)}`);
      const { rows: [identity] } = await db.query(`SELECT current_user AS role, public.pixcom_workspace() AS client,
        rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin OR rolreplication OR rolinherit AS unsafe,
        (SELECT count(*)::int FROM public.shared_geography_places) AS visible_places
        FROM pg_roles WHERE rolname=current_user`);
      requireRehearsal(identity?.role === role && identity.client === clientId && !identity.unsafe,
        "A client runtime role could not be verified.");
      requireRehearsal(identity.visible_places === 209, "A client runtime role could not read all shared places.");

      const { rows: existing } = await db.query("SELECT client_id,entity_id,place_id,parent_entity_id FROM public.client_geography_links");
      const byEntityId = new Map(existing.map(link => [link.entity_id, link]));
      const links = plan.linksByClient.get(clientId);
      requireRehearsal(existing.length <= links.length, "An unexpected link exists in the rehearsal database.");
      for (const link of links) {
        const placeId = placeIds.get(link.groupKey);
        requireRehearsal(placeId, "A client link is missing its shared place.");
        const prior = byEntityId.get(link.id);
        if (prior) {
          requireRehearsal(prior.client_id === clientId && prior.place_id === placeId && prior.parent_entity_id === link.parentId,
            "An existing client link conflicts with the rehearsal plan.");
          continue;
        }
        const { rows: [inserted] } = await db.query(`INSERT INTO public.client_geography_links(client_id,entity_id,place_id)
          VALUES ($1,$2,$3) RETURNING parent_entity_id`, [clientId, link.id, placeId]);
        requireRehearsal(inserted.parent_entity_id === link.parentId, "A client link did not retain its original parent.");
        createdLinks++;
      }
      await db.query("RESET ROLE");
    }

    const { rows: [counts] } = await db.query(`SELECT
      (SELECT count(*)::int FROM public.shared_geography_places) AS places,
      (SELECT count(*)::int FROM public.client_geography_links) AS links`);
    requireRehearsal(counts.places === 209 && counts.links === 430, "The total shared places or client links did not match the plan.");
    await db.query("COMMIT");
    return { createdPlaces, createdLinks };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

let stage = "isolation verification";
let pool;
try {
  const url = rehearsalUrl();
  stage = "manifest verification";
  const groups = await readManifest();

  stage = "database and restore verification";
  pool = new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  pool.on("error", error => reportFailure(stage, error));
  const { rows: [identity] } = await pool.query(`SELECT current_database() AS db, host(inet_server_addr()) AS address, rolsuper
    FROM pg_roles WHERE rolname=current_user`);
  requireRehearsal(identity?.db === databaseName && identity.address === "127.0.0.1" && identity.rolsuper,
    "Could not verify the dedicated rehearsal database and operator.");
  const inventory = await readInventory(pool);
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
  await migrate(pool);
  const { rows: applied } = await pool.query("SELECT name FROM public.server_migrations ORDER BY name");
  requireRehearsal(JSON.stringify(applied.map(row => row.name)) === JSON.stringify([...migrationNames, ...expectedMigrations]),
    "The migration ledger did not match the expected additions.");

  stage = "import";
  const first = await applyPlan(pool, groups);
  requireRehearsal(first.createdPlaces === 209 && first.createdLinks === 430, "The first import did not create every planned row.");
  console.log("PASS: created 209 shared places and linked 430 existing records using scoped client roles.");

  stage = "repeat import and legacy comparison";
  const repeat = await applyPlan(pool, groups);
  requireRehearsal(repeat.createdPlaces === 0 && repeat.createdLinks === 0, "The repeat import created extra rows.");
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
