import { createHash } from "node:crypto";
import { withWorkspace } from "@/lib/client-workspace";
import { activeClientId, inventoryLockSql } from "@/lib/client-workspace";
import { NextRequest, NextResponse } from "next/server";
import { database, readState, serializeDisplaySelection, type Entity, type EntityType, type InventoryDeletePreview, type Selection } from "@/lib/store";
import { DatabaseCommitUnknown, type ServerDatabase } from "@/lib/database";
import { currentUser, sameOrigin, sessionUser, sessionWorkspaceUser } from "@/lib/auth";
import { canAccessClient, canMutate, isFullAdmin, type Role } from "@/lib/auth-policy";
import { readObject, RequestError, requestFailure, validDatabaseText } from "@/lib/request";
import { wallActivityDescription } from "@/lib/activity-description";
import { OnSignApiError } from "@/lib/onsign-api";
import { onSignApi } from "@/lib/onsign-runtime";
import { validOnSignPlayerId } from "@/lib/onsign-api-shared";
import { discardPreparedScreenPhoto, prepareScreenPhoto, readScreenMutation, removeScreenPhoto } from "@/lib/screen-photo";
import { discardPreparedLocationPhoto, parseLocationPhotos, prepareLocationPhoto, readLocationMutation, removeLocationPhoto } from "@/lib/location-photo";

import { parseLocationDetails } from "@/lib/location-details";
import { isScreenType } from "@/lib/screen-type";
import { locationNameKey, resolveSharedLocationRegion, resolveSharedScreenLocation } from "@/lib/screen-geography";
import { isSharedPlaceId } from "@/lib/shared-geography";
import { selectionAfterPlaceMove } from "@/lib/screens";
import { readInventoryEntities } from "@/lib/screen-inventory-server";
import { previewFingerprintForLink } from "@/lib/preview-source";

export const runtime = "nodejs";
const groupMembershipBodyLimit = 1024 * 1024;
const inventoryNameLimit = 80;
const types: EntityType[] = ["country", "region", "store", "screen", "group"];
const parentType: Partial<Record<EntityType, EntityType>> = { region: "country", store: "region", screen: "store" };
const bad = (message: string, status = 400) => NextResponse.json({ error: message }, { status });
const validName = (value: unknown, keepLegacyLength = false) => typeof value === "string" && value.isWellFormed() &&
  !value.includes("\0") && value.trim().length > 0 && (keepLegacyLength || value.trim().length <= inventoryNameLimit);

function editVersion(item: Entity) {
  return createHash("sha256").update(JSON.stringify([
    item.id, item.type, item.createdAt, item.name, item.shortName, item.parentId,
    item.liveUrl, item.onsignPlayerId, item.screenType, item.isDemo,
  ])).digest("hex");
}

type InventoryState = Awaited<ReturnType<typeof readState>>;
type ScreenDeletionRecord = {
  screenId: string;
  kind: "reference_photo" | "hardware" | "ppm" | "notes" | "remote_access";
  slot: string;
  version: string;
};

async function readScreenDeletionRecords(db: ServerDatabase) {
  const { results } = await db.prepare(`SELECT screen_id AS "screenId", 'reference_photo' AS kind, category AS slot, photo_key AS version FROM screen_reference_photos
    UNION ALL SELECT screen_id, 'hardware', section, version FROM screen_hardware_sections
    UNION ALL SELECT screen_id, 'ppm', '', version FROM screen_ppm_inspections
    UNION ALL SELECT screen_id, 'notes', '', version FROM screen_notes
    UNION ALL SELECT screen_id, 'remote_access', '', version FROM screen_remote_access
    ORDER BY "screenId", kind, slot`).all<ScreenDeletionRecord>();
  return results;
}

function inventoryDeletion(state: InventoryState, screenRecords: ScreenDeletionRecord[], versions?: ReadonlyMap<string, string>) {
  const recordsByScreen = Map.groupBy(screenRecords, record => record.screenId);
  const locationPhotos = Map.groupBy(state.locationPhotos, photo => photo.locationId);
  const membershipsByGroup = Map.groupBy(state.members, member => member.groupId);
  const membershipsByScreen = Map.groupBy(state.members, member => member.screenId);
  const children = new Map<string, Entity[]>();
  for (const item of state.entities) {
    if (!item.parentId) continue;
    const siblings = children.get(item.parentId);
    if (siblings) siblings.push(item);
    else children.set(item.parentId, [item]);
  }
  return (target: Entity) => {
    const items = [target], ids = new Set([target.id]);
    for (const item of items) {
      for (const child of children.get(item.id) ?? []) {
        if (ids.has(child.id)) continue;
        ids.add(child.id);
        items.push(child);
      }
    }
    // Include the records this deletion erases without changing ordinary entity edit versions.
    const snapshot = items.map(item => JSON.stringify([
      versions?.get(item.id) ?? editVersion(item),
      item.photoKey ?? null,
      recordsByScreen.get(item.id) ?? [],
      locationPhotos.get(item.id) ?? [],
      state.locationDetails[item.id]?.version ?? null,
      (membershipsByGroup.get(item.id) ?? []).map(member => member.screenId).sort(),
      (membershipsByScreen.get(item.id) ?? []).map(member => member.groupId).sort(),
    ])).sort();
    const preview: InventoryDeletePreview = {
      version: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
      descendants: items.length - 1,
    };
    return { items, ids, preview };
  };
}

function inventoryResponse(state: InventoryState, role: Role, screenRecords: ScreenDeletionRecord[]) {
  const versions = role === "admin" ? new Map(state.entities.map(item => [item.id, editVersion(item)])) : null;
  const deletion = versions ? inventoryDeletion(state, screenRecords, versions) : null;
  const entities = state.entities.map(item => ({
    ...item,
    ...(item.type === "screen" && { previewSourceFingerprint: previewFingerprintForLink(item.liveUrl) }),
    ...(versions && deletion && { editVersion: versions.get(item.id), deletePreview: deletion(item).preview }),
  }));
  return { ...state, clientId: activeClientId(), entities };
}

async function GETHandler(request: NextRequest) {
  try {
  const user = await currentUser(request.headers);
  if (!user) return bad("Sign in again.", 401);
  const includeActivity = user.role === "admin" && request.nextUrl.searchParams.get("activity") !== "none";
  const includePlaybackResolution = request.nextUrl.searchParams.get("includePlaybackResolution") === "1";
  const activityScope = includeActivity && (isFullAdmin(user.role, user.clientIds) ? "all" : "workspace");
  const db = database();
  const inventory = user.role === "admin" ? await db.transaction(async snapshot => {
    await snapshot.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    return inventoryResponse(await readState(snapshot, activityScope, true, includePlaybackResolution), user.role, await readScreenDeletionRecords(snapshot));
  }) : inventoryResponse(await readState(db, activityScope, false), user.role, []);
  return NextResponse.json(inventory, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return requestFailure(error); }
}

async function POSTHandler(request: NextRequest) {
  if (!sameOrigin(request)) return bad("Invalid request origin.", 403);
  let preparedPhoto: string | null = null, committed = false, commitUnknown = false;
  const preparedLocationPhotos = new Map<number, string>();
  const obsoletePhotos: string[] = [], obsoleteLocationPhotos: string[] = [];
  try {
  const session = await sessionUser(request.headers);
  const user = session ? await sessionWorkspaceUser(request.headers, session) : null;
  if (!session || !user) return bad("Sign in again.", 401);
  const bulkGroupSave = request.nextUrl.searchParams.get("action") === "group-members";
  if (user.role !== "admin" && (bulkGroupSave || request.headers.get("content-type")?.startsWith("multipart/form-data"))) return bad("Admin access required.", 403);
  const locationUpload = request.headers.get("x-location-photos") === "1";
  if (bulkGroupSave && locationUpload) return bad("Group membership changes do not include file uploads.", 415);
  const parsed = bulkGroupSave
    ? { body: await readObject(request, groupMembershipBodyLimit), file: null }
    : locationUpload ? await readLocationMutation(request) : await readScreenMutation(request);
  const body = parsed.body;
  if (bulkGroupSave && body.action !== "group-members") return bad("Choose a valid group membership change.");
  const sharedLocationId = body.sharedLocationId;
  const sharedRegionId = body.sharedRegionId;
  const hasSharedParent = sharedLocationId !== undefined || sharedRegionId !== undefined;
  if (sharedLocationId !== undefined && (
    !["create", "update"].includes(String(body.action)) || body.type !== "screen" || body.parentId != null || sharedRegionId !== undefined ||
    !isSharedPlaceId(sharedLocationId)
  )) return bad("Choose a valid shared location for the screen.");
  if (sharedRegionId !== undefined && (
    body.action !== "update" || body.type !== "store" || body.parentId != null || !isSharedPlaceId(sharedRegionId)
  )) return bad("Choose a valid shared region for the location.");
  const file = locationUpload ? null : (parsed as Awaited<ReturnType<typeof readScreenMutation>>).file;
  const locationFiles = locationUpload ? (parsed as Awaited<ReturnType<typeof readLocationMutation>>).files : new Map<number, File>();
  if (!canMutate(user.role, body.action)) return bad("You do not have permission for this action.", 403);
  if (locationUpload && (body.type !== "store" || !["create", "update"].includes(String(body.action)))) return bad("Choose a valid location photo change.");
  if (body.locationPhotos !== undefined && (body.type !== "store" || !["create", "update"].includes(String(body.action)))) return bad("Choose a valid location photo change.");
  if (locationFiles.size && body.locationPhotos === undefined) return bad("Choose location photos before uploading.");
  const locationPhotos = body.locationPhotos === undefined ? null : parseLocationPhotos(body.locationPhotos, locationFiles);
  const expectedLocationPhotos = locationPhotos ? parseLocationPhotos(body.locationPhotoExpected ?? [], new Map()) : null;
  if (expectedLocationPhotos?.some(photo => !photo.id)) return bad("Invalid location photo version.");
  if (body.locationDetails !== undefined && (body.type !== "store" || !["create", "update"].includes(String(body.action)))) return bad("Only locations can have location details.");
  let locationDetails: ReturnType<typeof parseLocationDetails> | undefined;
  if (body.locationDetails !== undefined) {
    try { locationDetails = parseLocationDetails(body.locationDetails); }
    catch (error) { throw new RequestError(error instanceof Error ? error.message : "Enter valid location details."); }
  }
  const photoAction = body.photoAction ?? "keep";
  if (typeof photoAction !== "string" || !["keep", "replace", "remove"].includes(photoAction) || (photoAction !== "keep" && (body.type !== "screen" || !["create", "update"].includes(String(body.action)))) || (photoAction === "replace") !== !!file) return bad("Choose a valid screen photo change.");
  let verifiedPlayerId: string | null = null;
  if ((body.action === "create" || body.action === "update") && body.onsignPlayerId !== undefined && body.onsignPlayerId !== null && body.onsignPlayerId !== "") {
    if (body.type !== "screen" || !validOnSignPlayerId(body.onsignPlayerId)) return bad("Choose a valid OnSign player for this screen.");
    if (body.action === "update" && typeof body.id === "string" && !validDatabaseText(body.id)) return bad("Choose a valid screen.");
    const previous = body.action === "update" && typeof body.id === "string" ? await database().prepare("SELECT onsign_player_id AS \"playerId\" FROM entities WHERE id = ? AND type = 'screen'").bind(body.id).first<{ playerId: string | null }>() : null;
    // Do not hold the inventory transaction lock during a network request.
    // Existing links remain editable if OnSign is temporarily unavailable.
    if (previous?.playerId !== body.onsignPlayerId) {
      await onSignApi.details(body.onsignPlayerId);
      verifiedPlayerId = body.onsignPlayerId;
    }
  }
  if (file) preparedPhoto = await prepareScreenPhoto(file);
  for (const [index, upload] of locationFiles) preparedLocationPhotos.set(index, await prepareLocationPhoto(upload));
  const result = await database().transaction(async (db) => {
    // Validation and writes share the lock across every Node process.
    // This prevents duplicate names and children being created during parent deletion.
    await db.prepare(inventoryLockSql()).run();
    // Account changes take this lock exclusively. Hold the session row through the write to order it with sign-out.
    await db.prepare("SELECT pg_advisory_xact_lock_shared(724016)").run();
    const writer = await db.prepare(
      `SELECT u.email, u.role, u.controller_client_ids AS "clientIds"
       FROM auth_session s JOIN auth_user u ON u.id = s.user_id
       JOIN clients c ON c.id = ? AND c.archived_at IS NULL
       WHERE s.id = ? AND s.user_id = ? AND s.expires_at > clock_timestamp() AND NOT u.disabled
       FOR KEY SHARE OF s`,
    ).bind(activeClientId(), session.sessionId, user.id).first<{ email: string; role: Role; clientIds: string[] | null }>();
    if (!writer) return bad("Sign in again.", 401);
    if (!canAccessClient(writer.clientIds, activeClientId()) || !canMutate(writer.role, body.action)) {
      return bad("You do not have permission for this action.", 403);
    }
    const state = await readState(db, false, writer.role === "admin");
    const entity = (id: unknown) => state.entities.find((item) => item.id === id);
    const now = new Date().toISOString();
    async function updateInventorySelection(selection: Selection) {
      if (JSON.stringify(selection) !== JSON.stringify(state.display.selection)) {
        await db.prepare(`UPDATE display_state SET selection = ?, updated_at = ? WHERE client_id='${activeClientId()}' AND id = 'main'`)
          .bind(serializeDisplaySelection(selection), now).run();
      }
    }
    let audit: { action: string; type: string | null; id: string | null; name: string | null } | null = null;
    let duplicatedGroupId: string | undefined;
    let screenDeletionRecords: ScreenDeletionRecord[] | undefined;
    if (body.action === "create" || body.action === "update") {
      const type = body.type as EntityType;
      if (!types.includes(type) || typeof body.name !== "string") return bad("Enter a valid name.");
      const existing = body.action === "update" ? entity(body.id) : undefined;
      // Imports can have padded location names or names longer than the editor allows.
      const keepStoredName = existing?.name === body.name && (type === "store" || body.name.length > inventoryNameLimit);
      if (!validName(body.name, keepStoredName)) return bad("Enter a valid name.");
      const name = keepStoredName ? body.name : body.name.trim();
      if (body.action === "update" && (!existing || existing.type !== type)) return bad("Item not found.", 404);
      if (existing && body.expectedVersion !== editVersion(existing)) return bad("This item changed. Close the form, refresh inventory, and reopen it before saving.", 409);
      const screenType = body.screenType === undefined ? existing?.screenType || null : body.screenType === "" ? null : body.screenType;
      if (screenType !== null && (type !== "screen" || !isScreenType(screenType))) return bad("Choose LED, LCD or Video Wall for the screen type.");
      if (body.shortName !== undefined && body.shortName !== null && typeof body.shortName !== "string") return bad("Enter a valid abbreviation.");
      const shortName = body.shortName === undefined ? existing?.shortName || null : typeof body.shortName === "string" && body.shortName.trim() ? body.shortName.trim() : null;
      if (shortName && (!shortName.isWellFormed() || shortName.length > 12 || /[\u0000-\u001f\u007f]/.test(shortName))) return bad("Abbreviations must be 12 characters or fewer, without line breaks.");
      if (shortName && type !== "country") return bad("Only countries can have abbreviations.");
      if (shortName && state.entities.some(item => item.type === "country" && item.shortName?.toLowerCase() === shortName.toLowerCase() && (body.action === "create" || item.id !== body.id))) return bad("A country with this abbreviation already exists.");
      if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== "string") return bad("Choose a valid parent.");
      let parentId = typeof body.parentId === "string" && body.parentId ? body.parentId : null;
      if (!hasSharedParent && parentType[type] && entity(parentId)?.type !== parentType[type]) return bad(`Select a ${parentType[type]} first.`);
      if (!parentType[type] && parentId) return bad("This item cannot have a parent.");
      const liveUrl = body.liveUrl === undefined ? existing?.liveUrl || null : typeof body.liveUrl === "string" && body.liveUrl.trim() ? body.liveUrl.trim() : null;
      if ((body.liveUrl !== undefined && body.liveUrl !== null && typeof body.liveUrl !== "string") ||
        (liveUrl && (liveUrl.length > 8192 || !liveUrl.isWellFormed() || /[\u0000-\u001f\u007f]/.test(liveUrl)))) return bad("Enter a valid live link.");
      if (type === "screen" && liveUrl) {
        let parsed: URL;
        try { parsed = new URL(liveUrl); } catch { return bad("Enter a valid HTTPS live link."); }
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) return bad("Live links must use HTTPS.");
      }
      if (type !== "screen" && liveUrl) return bad("Only screens can have live links.");
      const onsignPlayerId = body.onsignPlayerId === undefined ? existing?.onsignPlayerId || null : body.onsignPlayerId || null;
      if (onsignPlayerId !== null && (!validOnSignPlayerId(onsignPlayerId) || type !== "screen")) return bad("Choose a valid OnSign player for this screen.");
      if (onsignPlayerId && onsignPlayerId !== existing?.onsignPlayerId && onsignPlayerId !== verifiedPlayerId) return bad("The player link changed. Please try saving again.", 409);
      const duplicateName = () => {
        // Match shared location spacing without rewriting names or blocking unrelated edits to legacy duplicates.
        if (type === "store" && existing?.parentId === parentId && existing.name === name) return false;
        const nameKey = type === "store" ? locationNameKey : (value: string) => value.toLowerCase();
        const key = nameKey(name);
        return state.entities.some(item => item.type === type && item.parentId === parentId &&
          item.id !== existing?.id && nameKey(item.name) === key);
      };
      const duplicateMessage = () => existing && type === "store" && parentId !== existing.parentId
        ? "A location with this name already exists in the destination region. Move the screens to the existing location instead."
        : "An item with this name already exists here.";
      if (!hasSharedParent && duplicateName()) return bad(duplicateMessage());
      if (photoAction !== "keep" && body.photoExpectedKey !== (existing?.photoKey || null)) return bad("This screen photo changed. Reopen Edit screen and try again.", 409);
      const currentLocationPhotos = type === "store" && existing ? state.locationPhotos.filter(photo => photo.locationId === existing.id) : [];
      if (locationPhotos) {
        if (JSON.stringify(currentLocationPhotos.map(({ id, label }) => ({ id, label }))) !== JSON.stringify(expectedLocationPhotos)) return bad("This location gallery changed. Reopen Edit location and try again.", 409);
        if (locationPhotos.some(photo => photo.id && !currentLocationPhotos.some(current => current.id === photo.id))) return bad("A location photo no longer belongs to this location.", 409);
      }
      if (locationDetails !== undefined && (body.locationDetailsExpected ?? null) !== (existing ? state.locationDetails[existing.id]?.version ?? null : null)) return bad("This location's details changed. Reopen Edit location and try again.", 409);
      const photoKey = photoAction === "replace" ? preparedPhoto : photoAction === "remove" ? null : existing?.photoKey || null;
      // Resolving a shared destination can create missing client geography. Any
      // conflict after this point must roll back that creation as well.
      if (typeof sharedLocationId === "string") parentId = await resolveSharedScreenLocation(db, sharedLocationId, now);
      if (typeof sharedRegionId === "string") parentId = await resolveSharedLocationRegion(db, sharedRegionId, now);
      if (hasSharedParent && duplicateName()) throw new RequestError(duplicateMessage(), 409);
      let savedId: string;
      if (body.action === "create") {
        const id = crypto.randomUUID();
        await db.prepare("INSERT INTO entities (id, type, name, short_name, parent_id, live_url, onsign_player_id, photo_key, screen_type, is_demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)")
          .bind(id, type, name, shortName, parentId, liveUrl, onsignPlayerId, photoKey, screenType, now).run();
        audit = { action: "created", type, id, name };
        savedId = id;
      } else {
        if (!existing || existing.type !== type) return bad("Item not found.", 404);
        await db.prepare("UPDATE entities SET name = ?, short_name = ?, parent_id = ?, live_url = ?, onsign_player_id = ?, photo_key = ?, screen_type = ?, is_demo = 0 WHERE id = ?")
          .bind(name, shortName, parentId, liveUrl, onsignPlayerId, photoKey, screenType, existing.id).run();
        const newParent = parentId !== existing.parentId && parentId
          ? entity(parentId) ?? (await readInventoryEntities(db)).find(item => item.id === parentId)
          : undefined;
        if (newParent) {
          await updateInventorySelection(selectionAfterPlaceMove(state.display.selection, existing, newParent, state.entities));
        }
        if (existing.photoKey && existing.photoKey !== photoKey) obsoletePhotos.push(existing.photoKey);
        audit = { action: "updated", type, id: existing.id, name };
        savedId = existing.id;
      }
      const savedLocationDetails = existing ? state.locationDetails[existing.id] : undefined;
      if (locationDetails !== undefined && (!savedLocationDetails || JSON.stringify(Object.entries(locationDetails).sort()) !== JSON.stringify(Object.entries(savedLocationDetails.fields).sort()))) {
        await db.prepare("INSERT INTO location_details (location_id, fields, version, updated_at) VALUES (?, ?::jsonb, ?, ?::timestamptz) ON CONFLICT (location_id) DO UPDATE SET fields = EXCLUDED.fields, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at").bind(savedId, JSON.stringify(locationDetails), crypto.randomUUID(), now).run();
      }
      if (locationPhotos && (locationPhotos.length !== currentLocationPhotos.length || locationPhotos.some((photo, index) => photo.id !== currentLocationPhotos[index]?.id || photo.label !== currentLocationPhotos[index]?.label))) {
        for (const photo of currentLocationPhotos) if (!locationPhotos.some(next => next.id === photo.id)) obsoleteLocationPhotos.push(photo.id);
        await db.prepare("DELETE FROM location_photos WHERE location_id = ?").bind(savedId).run();
        for (const [position, photo] of locationPhotos.entries()) {
          const id = photo.id || preparedLocationPhotos.get(photo.uploadIndex!);
          if (!id) throw new Error("Missing prepared location photo");
          await db.prepare("INSERT INTO location_photos (id, location_id, position, label) VALUES (?, ?, ?, ?)").bind(id, savedId, position, photo.label).run();
        }
      }
    } else if (body.action === "duplicate-group") {
      const source = entity(body.sourceGroupId);
      if (source?.type !== "group") return bad("The original group could not be found. Refresh the page and try again.", 404);
      if (typeof body.name !== "string" || !validName(body.name)) {
        return bad("Enter a valid group name of up to 80 characters.");
      }
      const name = body.name.trim();
      if (state.entities.some(item => item.type === "group" && item.name.toLowerCase() === name.toLowerCase())) {
        return bad("A group with this name already exists. Choose a different name.", 409);
      }
      duplicatedGroupId = crypto.randomUUID();
      await db.prepare("INSERT INTO entities (id, type, name, is_demo, created_at) VALUES (?, 'group', ?, 0, ?)")
        .bind(duplicatedGroupId, name, now).run();
      await db.prepare("INSERT INTO group_members (group_id, screen_id) SELECT ?, screen_id FROM group_members WHERE group_id = ?")
        .bind(duplicatedGroupId, source.id).run();
      audit = { action: "created group copy", type: "group", id: duplicatedGroupId, name };
    } else if (body.action === "delete") {
      const existing = entity(body.id);
      if (!existing) return bad("Item not found.", 404);
      screenDeletionRecords = await readScreenDeletionRecords(db);
      const { items, ids, preview } = inventoryDeletion(state, screenDeletionRecords)(existing);
      if (body.expectedDeleteVersion !== preview.version) {
        return bad("This item or its contents changed. Close the confirmation, refresh inventory, and review the deletion again.", 409);
      }
      if (preview.descendants > 0 && existing.type !== "screen" && existing.type !== "group") {
        return bad("Move the child locations and screens before deleting this country, region or location.", 409);
      }
      screenDeletionRecords = screenDeletionRecords.filter(record => {
        if (!ids.has(record.screenId)) return true;
        if (record.kind === "reference_photo") obsoletePhotos.push(record.version);
        return false;
      });
      for (const photo of state.locationPhotos) if (ids.has(photo.locationId)) obsoleteLocationPhotos.push(photo.id);
      for (const { id, photoKey } of items) {
        if (photoKey) obsoletePhotos.push(photoKey);
        await db.prepare("DELETE FROM group_members WHERE group_id = ? OR screen_id = ?").bind(id, id).run();
        await db.prepare("DELETE FROM entities WHERE id = ?").bind(id).run();
      }
      const selection = { ...state.display.selection };
      let removedWallScope = false;
      for (const key of ["countryId", "regionId", "storeId", "groupId"] as const) {
        const id = selection[key];
        if (id && (ids.has(id) || !entity(id))) {
          delete selection[key];
          removedWallScope = true;
        }
      }
      if (removedWallScope) {
        selection.screenIds = null;
      } else if (selection.screenIds?.length) {
        const remaining = selection.screenIds.filter((id) => !ids.has(id) && entity(id)?.type === "screen");
        selection.screenIds = remaining.length ? remaining : null;
      }
      await updateInventorySelection(selection);
      audit = { action: "deleted", type: existing.type, id: existing.id, name: existing.name };
    } else if (body.action === "member") {
      if (entity(body.groupId)?.type !== "group" || entity(body.screenId)?.type !== "screen") return bad("Choose a valid group and screen.");
      if (typeof body.enabled !== "boolean") return bad("Choose whether the screen is assigned.");
      if (body.enabled === true) await db.prepare("INSERT INTO group_members (group_id, screen_id) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(body.groupId, body.screenId).run();
      else await db.prepare("DELETE FROM group_members WHERE group_id = ? AND screen_id = ?").bind(body.groupId, body.screenId).run();
      audit = { action: body.enabled === true ? "assigned" : "unassigned", type: "screen", id: String(body.screenId), name: entity(body.screenId)?.name || null };
    } else if (body.action === "group-members") {
      const group = entity(body.groupId);
      if (group?.type !== "group") return bad("Choose a valid group.");
      const validIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0) && new Set(value).size === value.length;
      if (!validIds(body.screenIds) || !validIds(body.expectedScreenIds)) return bad("Choose a valid screen selection.");
      const screens = new Set(state.entities.filter(item => item.type === "screen").map(item => item.id));
      if (body.screenIds.some(id => !screens.has(id))) return bad("A selected screen no longer exists. Refresh the page and reopen Manage screens to review the latest selection.");
      const currentIds = new Set(state.members.filter(member => member.groupId === group.id).map(member => member.screenId));
      // Compare the opening snapshot while holding the inventory lock, before any writes.
      if (body.expectedScreenIds.length !== currentIds.size || body.expectedScreenIds.some(id => !currentIds.has(id))) return bad("This group's screens changed while you were editing. Refresh the page and reopen Manage screens to review the latest selection.", 409);
      const selectedIds = new Set(body.screenIds);
      const removedIds = [...currentIds].filter(id => !selectedIds.has(id));
      const addedIds = body.screenIds.filter(id => !currentIds.has(id));
      if (removedIds.length) await db.prepare("DELETE FROM group_members WHERE group_id = ? AND screen_id = ANY(?::text[])").bind(group.id, removedIds).run();
      if (addedIds.length) await db.prepare("INSERT INTO group_members (group_id, screen_id) SELECT ?, screen_id FROM unnest(?::text[]) AS selected(screen_id)").bind(group.id, addedIds).run();
      if (removedIds.length || addedIds.length) audit = { action: "updated group screens", type: "group", id: group.id, name: group.name };
    } else if (body.action === "display") {
      const partial = body.patch !== undefined;
      let changes = body;
      if (partial) {
        const patch = body.patch;
        if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(body).length !== 2) return bad("Invalid wall update.");
        const fields = Object.keys(patch);
        if (!fields.length || fields.some(field => !["selection", "autoAdvance", "intervalSeconds"].includes(field))) return bad("Invalid wall update.");
        changes = patch as Record<string, unknown>;
      }
      // Merge only the submitted fields with the state read inside the inventory lock.
      let selection = state.display.selection;
      if (!partial || Object.hasOwn(changes, "selection")) {
        selection = changes.selection as Selection;
        if (!selection || typeof selection !== "object" || Array.isArray(selection)) return bad("Invalid selection.");
        if (Object.keys(selection).some((key) => !["countryId", "regionId", "storeId", "groupId", "screenIds"].includes(key))) return bad("Invalid selection.");
        for (const [key, type] of [["countryId", "country"], ["regionId", "region"], ["storeId", "store"], ["groupId", "group"]] as const) {
          if (selection[key] !== undefined && (typeof selection[key] !== "string" || !selection[key] || entity(selection[key])?.type !== type)) return bad("A selected item no longer exists.");
        }
        const region = entity(selection.regionId);
        const store = entity(selection.storeId);
        if (region && selection.countryId && region.parentId !== selection.countryId) return bad("Region does not belong to the selected country.");
        if (store && selection.regionId && store.parentId !== selection.regionId) return bad("Location does not belong to the selected region.");
        if (store && selection.countryId && entity(store.parentId)?.parentId !== selection.countryId) return bad("Location does not belong to the selected country.");
        if (selection.screenIds != null && (!Array.isArray(selection.screenIds) || selection.screenIds.length > 500 || selection.screenIds.some((id) => typeof id !== "string" || entity(id)?.type !== "screen") || new Set(selection.screenIds).size !== selection.screenIds.length)) return bad("Invalid screen selection.");
      }
      const { autoAdvance = partial ? state.display.autoAdvance : true, intervalSeconds: interval = partial ? state.display.intervalSeconds : 10 } = changes;
      if (typeof autoAdvance !== "boolean") return bad("Invalid rotation setting.");
      if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 5 || interval > 60) return bad("Rotation must be a whole number from 5 to 60 seconds.");
      await db.prepare(`INSERT INTO display_state (client_id, id, selection, auto_advance, interval_seconds, updated_at) VALUES ('${activeClientId()}', 'main', ?, ?, ?, ?) ON CONFLICT(client_id,id) DO UPDATE SET selection = excluded.selection, auto_advance = excluded.auto_advance, interval_seconds = excluded.interval_seconds, updated_at = excluded.updated_at`)
        .bind(serializeDisplaySelection(selection), autoAdvance ? 1 : 0, interval, now).run();
      audit = { action: JSON.stringify(selection) === JSON.stringify(state.display.selection) ? "changed wall settings" : "changed wall selection", type: null, id: null, name: wallActivityDescription(selection, state.entities, autoAdvance, interval) };
    } else return bad("Unknown action.");
    if (audit) {
        await db.prepare("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), audit.action, audit.type, audit.id, audit.name, writer.email, now).run();
    }
    const activityScope = writer.role === "admin" && (isFullAdmin(writer.role, writer.clientIds) ? "all" : "workspace");
    const isAdmin = writer.role === "admin";
    const includePlaybackResolution = isAdmin && request.nextUrl.searchParams.get("includePlaybackResolution") === "1";
    const updated = await readState(db, activityScope, isAdmin, includePlaybackResolution);
    const updatedDeletionRecords = writer.role === "admin" ? screenDeletionRecords ?? await readScreenDeletionRecords(db) : [];
    return NextResponse.json({
      ...inventoryResponse(updated, writer.role, updatedDeletionRecords),
      ...(duplicatedGroupId ? { duplicatedGroupId } : {}),
    }, { headers: { "Cache-Control": "no-store" } });
  });
  committed = result.ok;
  return result;
  } catch (error) {
    commitUnknown = error instanceof DatabaseCommitUnknown;
    if (error instanceof OnSignApiError) return bad(error.message, error.status);
    return requestFailure(error);
  } finally {
    if (preparedPhoto && !committed && !commitUnknown) await discardPreparedScreenPhoto(preparedPhoto);
    if (committed) for (const key of obsoletePhotos) await removeScreenPhoto(key);
    if (!committed && !commitUnknown) for (const key of preparedLocationPhotos.values()) await discardPreparedLocationPhoto(key);
    if (committed) for (const key of obsoleteLocationPhotos) await removeLocationPhoto(key);
  }
}

export const GET = withWorkspace(GETHandler);

export const POST = withWorkspace(POSTHandler);
