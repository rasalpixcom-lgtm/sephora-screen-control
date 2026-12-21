import type { ServerDatabase } from "@/lib/database";
import { RequestError } from "@/lib/request";

type Place = {
  id: string;
  name: string;
  type: "country" | "region" | "store";
  normalizedName: string;
};

type SharedRegionPath = {
  regionId: string; regionName: string; regionKey: string;
  countryId: string; countryName: string; countryKey: string;
};

// Compare only. Keep the original spelling and whitespace in stored names.
export function locationNameKey(name: string) {
  return name.trim().replace(/\s+/gu, " ").toLowerCase();
}

async function resolveClientPlace(db: ServerDatabase, place: Place, parentId: string | null, now: string) {
  // PostgreSQL's space class can miss nonbreaking spaces. Compare stores in
  // this region with the same Unicode rules as the location editor.
  const { results: rows } = await db.prepare(`
    SELECT e.id, e.name, l.place_id AS "linkedPlaceId"
    FROM entities e
    LEFT JOIN client_geography_links l ON l.client_id = e.client_id AND l.entity_id = e.id
    WHERE e.client_id = pixcom_workspace() AND e.type = ?
      AND e.parent_id IS NOT DISTINCT FROM ?
      AND (e.type = 'store' OR l.place_id = ? OR lower(btrim(regexp_replace(e.name, '[[:space:]]+', ' ', 'g'))) = ?)
  `).bind(place.type, parentId, place.id, place.normalizedName).all<{ id: string; name: string; linkedPlaceId: string | null }>();

  const candidates = place.type === "store"
    ? rows.filter(row => row.linkedPlaceId === place.id || locationNameKey(row.name) === place.normalizedName)
    : rows;
  const linked = candidates.filter(candidate => candidate.linkedPlaceId === place.id);
  if (linked.length === 1) return linked[0].id;
  if (candidates.length > 1 || candidates.some(candidate => candidate.linkedPlaceId)) {
    throw new RequestError(`Review the client records for ${place.name}, or choose the correct path under Existing client locations.`, 409);
  }

  const existing = candidates[0];
  const entityId = existing?.id ?? crypto.randomUUID();
  if (!existing) {
    await db.prepare("INSERT INTO entities (id, type, name, parent_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(entityId, place.type, place.name, parentId, now).run();
  }
  await db.prepare("INSERT INTO client_geography_links (client_id, entity_id, place_id) VALUES (pixcom_workspace(), ?, ?)")
    .bind(entityId, place.id).run();
  return entityId;
}

async function resolveClientRegion(db: ServerDatabase, path: SharedRegionPath, now: string) {
  const countryId = await resolveClientPlace(db, { id: path.countryId, name: path.countryName, type: "country", normalizedName: path.countryKey }, null, now);
  return resolveClientPlace(db, { id: path.regionId, name: path.regionName, type: "region", normalizedName: path.regionKey }, countryId, now);
}

// The caller holds the workspace inventory lock and saves the inventory item in this transaction.
export async function resolveSharedLocationRegion(db: ServerDatabase, regionId: string, now: string) {
  await db.prepare("SELECT pg_advisory_xact_lock_shared(724041)").run();
  const path = await db.prepare(`
    SELECT r.id AS "regionId", r.name AS "regionName", r.normalized_name AS "regionKey",
           c.id AS "countryId", c.name AS "countryName", c.normalized_name AS "countryKey"
    FROM shared_geography_places r
    JOIN shared_geography_places c ON c.id = r.parent_id AND c.type = 'country'
    WHERE r.id = ? AND r.type = 'region' AND r.archived_at IS NULL AND c.archived_at IS NULL
  `).bind(regionId).first<SharedRegionPath>();
  if (!path) throw new RequestError("This shared region is unavailable. Reopen Edit location and choose an active region.", 409);
  return resolveClientRegion(db, path, now);
}

export async function resolveSharedScreenLocation(db: ServerDatabase, locationId: string, now: string) {
  await db.prepare("SELECT pg_advisory_xact_lock_shared(724041)").run();
  const path = await db.prepare(`
    SELECT l.id AS "locationId", l.name AS "locationName",
           r.id AS "regionId", r.name AS "regionName", r.normalized_name AS "regionKey",
           c.id AS "countryId", c.name AS "countryName", c.normalized_name AS "countryKey"
    FROM shared_geography_places l
    JOIN shared_geography_places r ON r.id = l.parent_id AND r.type = 'region'
    JOIN shared_geography_places c ON c.id = r.parent_id AND c.type = 'country'
    WHERE l.id = ? AND l.type = 'store'
      AND l.archived_at IS NULL AND r.archived_at IS NULL AND c.archived_at IS NULL
  `).bind(locationId).first<SharedRegionPath & {
    locationId: string; locationName: string;
  }>();
  if (!path) throw new RequestError("This shared location is unavailable. Reopen the screen editor and choose an active location.", 409);

  const regionId = await resolveClientRegion(db, path, now);
  return resolveClientPlace(db, { id: path.locationId, name: path.locationName, type: "store", normalizedName: locationNameKey(path.locationName) }, regionId, now);
}
