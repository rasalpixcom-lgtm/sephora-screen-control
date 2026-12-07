import { createHash, randomUUID } from "node:crypto";
import { validateSharedGeographyPlan } from "./shared-geography-import-plan.mjs";

export const sharedGeographyReleaseMigrations = [
  "0041_shared_geography.sql",
  "0042_shared_geography_restore.sql",
  "0043_email_alert_recipient_progress.sql",
];

export class SharedGeographyImportError extends Error {}

function requireImport(condition, message) {
  if (!condition) throw new SharedGeographyImportError(message);
}

export async function readSharedGeographyInventory(db) {
  const { rows } = await db.query(`SELECT e.id, e.client_id, e.parent_id, e.type, e.name,
      c.archived_at IS NOT NULL AS archived,
      lower(btrim(regexp_replace(e.name, '[[:space:]]+', ' ', 'g'))) AS normalized_name
    FROM public.entities e JOIN public.clients c ON c.id = e.client_id
    WHERE e.type IN ('country','region','store')`);
  return rows;
}

function validatePlan(groups, inventory) {
  try {
    return validateSharedGeographyPlan(groups, inventory);
  } catch (error) {
    throw new SharedGeographyImportError(error.message);
  }
}

async function countCatalog(db) {
  const { rows: [counts] } = await db.query(`SELECT
    (SELECT count(*)::int FROM public.shared_geography_places) AS places,
    (SELECT count(*)::int FROM public.client_geography_links) AS links`);
  return counts;
}

export async function importSharedGeography(pool, groups, { database, apply = false }) {
  requireImport(Array.isArray(groups) && groups.length > 0, "The reviewed plan must contain shared places.");
  const db = await pool.connect();
  let discardConnection = false;
  try {
    await db.query(apply ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL search_path = pg_catalog, public, pg_temp");
    await db.query("SET LOCAL lock_timeout = '10s'");
    const { rows: [operator] } = await db.query(`SELECT current_database() AS database,
      rolsuper OR rolbypassrls AS can_read_inventory FROM pg_roles WHERE rolname=current_user`);
    requireImport(operator?.database === database, "The PostgreSQL database does not match the requested target.");
    requireImport(operator.can_read_inventory, "Use the privileged migration account to read the complete inventory.");
    const { rows: migrations } = await db.query(
      "SELECT name FROM public.server_migrations WHERE name = ANY($1::text[])", [sharedGeographyReleaseMigrations],
    );
    requireImport(migrations.length === sharedGeographyReleaseMigrations.length, "Apply migrations 0041 through 0043 first.");
    const { rows: [privileges] } = await db.query(
      "SELECT has_table_privilege('public.shared_geography_places', 'INSERT') AS can_create_places",
    );
    requireImport(privileges.can_create_places, "The migration account cannot create shared places.");
    const preview = validatePlan(groups, await readSharedGeographyInventory(db));
    const clientIds = [...preview.linksByClient.keys()].sort();
    let plan = preview;
    if (apply) {
      for (const clientId of clientIds) {
        await db.query("SELECT pg_advisory_xact_lock(724017, hashtext($1))", [clientId]);
      }
      await db.query("SELECT pg_advisory_xact_lock_shared(724016)");
      await db.query("SELECT pg_advisory_xact_lock(724041)");
      await db.query(`LOCK TABLE public.clients, public.entities, public.shared_geography_places, public.client_geography_links
        IN SHARE ROW EXCLUSIVE MODE`);
      plan = validatePlan(groups, await readSharedGeographyInventory(db));
    }
    const expected = {
      places: plan.groups.length,
      links: [...plan.linksByClient.values()].reduce((total, links) => total + links.length, 0),
    };
    const before = await countCatalog(db);

    let newPlaces = 0;
    let newLinks = 0;
    const placeIds = new Map();
    for (const group of plan.groups) {
      const parentId = group.parentKey === null ? null : placeIds.get(group.parentKey);
      requireImport(group.parentKey === null || parentId, "A shared parent is missing from the plan.");
      const { rows: [existing] } = await db.query(`SELECT id, name, archived_at FROM public.shared_geography_places
        WHERE type=$1 AND parent_id IS NOT DISTINCT FROM $2 AND normalized_name=$3`, [group.type, parentId, group.normalizedName]);
      if (existing) {
        requireImport(existing.name === group.name && existing.archived_at === null,
          "An existing shared place conflicts with the reviewed plan.");
        placeIds.set(group.key, existing.id);
        continue;
      }
      const id = randomUUID();
      if (apply) {
        const { rows: [inserted] } = await db.query(`INSERT INTO public.shared_geography_places(id,type,name,parent_id)
          VALUES ($1,$2,$3,$4) RETURNING normalized_name`, [id, group.type, group.name, parentId]);
        requireImport(inserted.normalized_name === group.normalizedName, "A shared name does not match its normalized path.");
      }
      placeIds.set(group.key, id);
      newPlaces++;
    }
    requireImport(before.places + newPlaces === expected.places, "Unexpected places exist in the shared catalog.");

    for (const clientId of clientIds) {
      const role = clientId === "sephora" ? "pixcom_sephora_runtime" : "pixcom_client_" + createHash("md5").update(clientId).digest("hex");
      await db.query(`SET LOCAL ROLE "${role}"`);
      const { rows: [identity] } = await db.query(`SELECT current_user AS role, public.pixcom_workspace() AS client,
        rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin OR rolreplication OR rolinherit AS unsafe,
        has_table_privilege('public.client_geography_links', 'INSERT') AS can_link,
        (SELECT count(*)::int FROM public.shared_geography_places) AS visible_places
        FROM pg_roles WHERE rolname=current_user`);
      requireImport(identity?.role === role && identity.client === clientId && !identity.unsafe && identity.can_link,
        "Could not verify a client runtime role and its link permissions.");
      requireImport(identity.visible_places === (apply ? expected.places : before.places),
        "A client runtime role could not read all shared places.");

      const links = plan.linksByClient.get(clientId);
      const { rows: scopedInventory } = await db.query(
        "SELECT id, client_id, parent_id FROM public.entities WHERE id = ANY($1::text[])", [links.map(link => link.id)],
      );
      const scopedById = new Map(scopedInventory.map(row => [row.id, row]));
      requireImport(scopedInventory.length === links.length && links.every(link => {
        const row = scopedById.get(link.id);
        return row?.client_id === clientId && row.parent_id === link.parentId;
      }), "A client runtime role could not verify its inventory hierarchy.");

      const { rows: existing } = await db.query("SELECT client_id,entity_id,place_id,parent_entity_id FROM public.client_geography_links");
      const byEntityId = new Map(existing.map(link => [link.entity_id, link]));
      requireImport(existing.length <= links.length && existing.every(link => link.client_id === clientId),
        "Unexpected links are visible to a client runtime role.");
      for (const link of links) {
        const placeId = placeIds.get(link.groupKey);
        requireImport(placeId, "A client link is missing its shared place.");
        const prior = byEntityId.get(link.id);
        if (prior) {
          requireImport(prior.place_id === placeId && prior.parent_entity_id === link.parentId,
            "An existing client link conflicts with the reviewed plan.");
          continue;
        }
        if (apply) {
          const { rows: [inserted] } = await db.query(`INSERT INTO public.client_geography_links(client_id,entity_id,place_id)
            VALUES ($1,$2,$3) RETURNING parent_entity_id`, [clientId, link.id, placeId]);
          requireImport(inserted.parent_entity_id === link.parentId, "A client link did not retain its original parent.");
        }
        newLinks++;
      }
      await db.query("RESET ROLE");
    }
    requireImport(before.links + newLinks === expected.links, "Unexpected links exist in the shared catalog.");

    if (apply) {
      const after = await countCatalog(db);
      requireImport(after.places === expected.places && after.links === expected.links, "The imported catalog does not match the reviewed plan.");
    }
    await db.query(apply ? "COMMIT" : "ROLLBACK");
    return { places: expected.places, links: expected.links, createdPlaces: newPlaces, createdLinks: newLinks };
  } catch (error) {
    try {
      await db.query("ROLLBACK");
    } catch {
      discardConnection = true;
    }
    throw error;
  } finally {
    db.release(discardConnection);
  }
}
