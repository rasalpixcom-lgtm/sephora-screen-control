import type { ServerDatabase } from "@/lib/database";
import { RequestError } from "@/lib/request";

export type SharedPlaceType = "country" | "region" | "store";
export type SharedGeographyPlace = {
  id: string;
  type: SharedPlaceType;
  name: string;
  parentId: string | null;
  archived: boolean;
};

type SharedPlaceMutation =
  | { action: "create"; type: SharedPlaceType; name: string; parentId: string | null }
  | { action: "rename"; id: string; name: string; expectedName: string }
  | { action: "restore"; id: string }
  | { action: "archive"; id: string };
type AdminSession = { user: { id: string }; sessionId: string };

export type SharedPlaceUsage = {
  placeId: string;
  clientId: string;
  clientName: string;
  clientArchived: boolean;
  screens: number;
};
export type UnlinkedLocationUsage = Omit<SharedPlaceUsage, "placeId"> & {
  locationId: string | null;
  locationName: string | null;
  regionName: string | null;
  countryName: string | null;
};
export type SharedGeographyUsage = {
  places: SharedGeographyPlace[];
  usage: SharedPlaceUsage[];
  unlinked: UnlinkedLocationUsage[];
  linkedScreens: number;
};

export async function getSharedGeographyUsage(db: ServerDatabase, admin: AdminSession) {
  const row = await db.prepare("SELECT public.pixcom_shared_geography_usage(?, ?) AS report")
    .bind(admin.user.id, admin.sessionId).first<{ report: SharedGeographyUsage }>();
  if (!row) throw new Error("Shared geography usage returned no result.");
  return row.report;
}

export function isSharedPlaceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function readPlaceId(value: unknown) {
  if (!isSharedPlaceId(value)) throw new RequestError("Choose a valid shared place.");
  return value;
}

function readPlaceName(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed() || /\p{Cc}/u.test(value)) {
    throw new RequestError("Enter a shared place name between 1 and 80 characters.");
  }
  const name = value.trim().replace(/\s+/gu, " ");
  if (!name || name.length > 80) throw new RequestError("Enter a shared place name between 1 and 80 characters.");
  return name;
}

export function sharedPlaceMutation(body: Record<string, unknown>): SharedPlaceMutation {
  const { action } = body;
  switch (action) {
    case "create": {
      const { type } = body;
      if (type !== "country" && type !== "region" && type !== "store") {
        throw new RequestError("Choose a valid shared place type.");
      }
      const parentId = body.parentId == null ? null : readPlaceId(body.parentId);
      if (type === "country" ? parentId !== null : parentId === null) {
        throw new RequestError(type === "country" ? "A country cannot have a parent place." : "Choose a parent place.");
      }
      return { action, type, name: readPlaceName(body.name), parentId };
    }
    case "rename": {
      const { expectedName } = body;
      if (typeof expectedName !== "string" || !expectedName.isWellFormed() || !expectedName.trim() || /\p{Cc}/u.test(expectedName)) {
        throw new RequestError("Refresh Shared Locations before renaming this place.");
      }
      return { action, id: readPlaceId(body.id), name: readPlaceName(body.name), expectedName };
    }
    case "archive":
    case "restore":
      return { action, id: readPlaceId(body.id) };
    default:
      throw new RequestError("Choose a valid shared place action.");
  }
}

const placeFields = `id, type, name, parent_id AS "parentId", archived_at IS NOT NULL AS archived`;

export async function listSharedGeography(db: ServerDatabase, admin?: AdminSession) {
  const source = admin ? "pixcom_list_shared_geography(?, ?)" : "shared_geography_places WHERE archived_at IS NULL";
  const { results } = await db.prepare(`SELECT ${placeFields} FROM ${source} ORDER BY lower(name), name, id`)
    .bind(...(admin ? [admin.user.id, admin.sessionId] : [])).all<SharedGeographyPlace>();
  return { places: results };
}

export async function saveSharedPlace(db: ServerDatabase, admin: AdminSession, input: SharedPlaceMutation) {
  if (input.action === "restore") {
    const place = await db.prepare(`SELECT ${placeFields} FROM pixcom_restore_shared_geography(?, ?, ?)`)
      .bind(admin.user.id, admin.sessionId, input.id).first<SharedGeographyPlace>();
    if (!place) throw new Error("Shared place restore returned no result.");
    return { place };
  }

  if (input.action === "rename") {
    // Hold the catalog's write lock through both the name check and the update.
    await db.prepare("SELECT pg_advisory_xact_lock(724041)").run();
    const current = await db.prepare("SELECT name FROM pixcom_list_shared_geography(?, ?) WHERE id = ? AND archived_at IS NULL")
      .bind(admin.user.id, admin.sessionId, input.id).first<{ name: string }>();
    if (!current) throw new RequestError("That shared place is unavailable.", 404);
    if (current.name !== input.expectedName) {
      throw new RequestError("This name has changed. Close this dialog, refresh Shared Locations, and try again.", 409);
    }
  }

  const place = await db.prepare(`SELECT ${placeFields} FROM pixcom_manage_shared_geography(?, ?, ?, ?, ?, ?, ?)`)
    .bind(admin.user.id, admin.sessionId, input.action,
      input.action === "create" ? null : input.id,
      input.action === "create" ? input.type : null,
      input.action === "archive" ? null : input.name,
      input.action === "create" ? input.parentId : null,
    ).first<SharedGeographyPlace>();
  if (!place) throw new Error("Shared place mutation returned no result.");
  return { place };
}
