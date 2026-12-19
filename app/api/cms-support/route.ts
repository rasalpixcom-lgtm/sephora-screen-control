import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { activeClientId, inventoryLockSql, withWorkspace } from "@/lib/client-workspace";
import { NextRequest, NextResponse } from "next/server";
import { currentUser, requireWorkspaceAdminWriter, sameOrigin } from "@/lib/auth";
import { database, type ServerDatabase } from "@/lib/database";
import { cmsId, cmsPreparedByReportError, cmsRecordWithdrawn, cmsScreenPlaybackEnd, hasCmsPreparedBy, parseCmsPayload, restoreCmsPlaybackPeriod, sameCmsPlaybackPeriod, validCmsSingleLineText, type CmsHistoryEntry, type CmsHistoryPage, type CmsPayload } from "@/lib/cms-support";
import { loadLinkedRequestDetails, type LinkedRequestDetails } from "@/lib/cms-support-server";
import { parseUtf8FormData, RequestError, requestFailure, validDatabaseText } from "@/lib/request";
import { normalizePrivatePhoto } from "@/lib/screen-photo";
import { cmsPlaybackDay, cmsPlaybackStatuses } from "@/lib/cms-playback-status";
import { renderCmsPdf } from "@/lib/cms-pdf";

export const runtime = "nodejs";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
type RecordRow = { id: string; version: string; payload: CmsPayload; hasImage: boolean; createdAt: Date; updatedAt: Date; updatedBy: string };
type Row = RecordRow & { image: Buffer | null };
const recordColumns = 'id, version, payload, image IS NOT NULL AS "hasImage", created_at AS "createdAt", updated_at AS "updatedAt", updated_by AS "updatedBy"';
const select = `SELECT ${recordColumns}, image FROM cms_updates`;
async function recordDetails(db: ServerDatabase, record: RecordRow, savedLinkedDetails?: LinkedRequestDetails) {
  const [reports, linkedDetails] = await Promise.all([
    db.prepare('SELECT id, revision, created_at AS "createdAt", created_by AS "createdBy" FROM cms_reports WHERE update_id = ? ORDER BY revision DESC').bind(record.id).all(),
    savedLinkedDetails ?? loadLinkedRequestDetails(db, record.id),
  ]);
  return { ...record, payload: { ...record.payload, playbackEnd: record.payload.playbackEnd ?? "" }, reports: reports.results, ...(linkedDetails.linkedScreenIds.length ? linkedDetails : {}) };
}
function createRecordId(clientId: string, userId: string, key: string) {
  const hash = createHash("sha256").update(JSON.stringify([clientId, userId, key])).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join("-");
}
async function authorize(request: NextRequest) {
  const user = await currentUser(request.headers);
  if (!user) throw new RequestError("Sign in again.", 401);
  if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
  return user;
}
const historyPageSize = 20;
async function changeHistory(db: ServerDatabase, params: URLSearchParams) {
  const id = params.get("id"), before = params.get("before");
  if (!cmsId(id) || params.getAll("id").length !== 1 || params.get("history") !== "1" ||
      params.getAll("history").length !== 1 || params.has("image") || params.getAll("before").length > 1 ||
      (before !== null && !cmsId(before))) throw new RequestError("Choose a valid change history reference.");
  return db.transaction(async snapshot => {
    await snapshot.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    if (!await snapshot.prepare("SELECT id FROM cms_updates WHERE id = ?").bind(id).first()) {
      throw new RequestError("Content update not found.", 404);
    }
    if (before && !await snapshot.prepare("SELECT id FROM cms_change_history WHERE update_id = ? AND id = ?").bind(id, before).first()) {
      throw new RequestError("Invalid change history page.");
    }
    const cursor = before ? " AND (changed_at, id) < (SELECT changed_at, id FROM cms_change_history WHERE update_id = ? AND id = ?)" : "";
    const { results } = await snapshot.prepare(`SELECT id, changed_at AS "changedAt", changed_by AS "changedBy", changes
      FROM cms_change_history WHERE update_id = ?${cursor} ORDER BY changed_at DESC, id DESC LIMIT ?`)
      .bind(id, ...(before ? [id, before] : []), historyPageSize + 1).all<Omit<CmsHistoryEntry, "changedAt"> & { changedAt: Date }>();
    const entries = results.slice(0, historyPageSize).map(entry => ({ ...entry, changedAt: entry.changedAt.toISOString() }));
    const page: CmsHistoryPage = { entries, nextCursor: results.length > historyPageSize ? entries.at(-1)!.id : null };
    return reply(page);
  });
}
// At 500 rows, multibyte remarks and escaped IDs can exceed 512 KB on their own.
const maxCmsMetadataBytes = 2 * 1024 * 1024;
const maxCmsImageBytes = 5 * 1024 * 1024;
const maxCmsMultipartBytes = maxCmsMetadataBytes + maxCmsImageBytes + 16 * 1024;
const maxCmsDrainBytes = 32 * 1024 * 1024;

async function readMutation(request: NextRequest) {
  const type = request.headers.get("content-type") || "";
  const multipart = type.toLowerCase().startsWith("multipart/form-data;");
  if (!multipart && type.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Send JSON or a content image upload.", 415);
  }
  const limit = multipart ? maxCmsMultipartBytes : maxCmsMetadataBytes;
  const tooLarge = () => new RequestError(multipart ? "Upload is too large." : "Content details are too large.", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError("Enter content details.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxCmsDrainBytes) throw tooLarge();
      // Drain ordinary oversize uploads without retaining them so the client can read the 413.
      if (length <= limit) chunks.push(value);
      else chunks.length = 0;
    }
  } finally { reader.releaseLock(); }
  if (length > limit) throw tooLarge();
  let raw: string, image: File | null = null;
  if (multipart) {
    let form: FormData;
    try { form = await parseUtf8FormData(Buffer.concat(chunks), type); } catch { throw new RequestError("Invalid content upload."); }
    if (Array.from(form.keys()).some(key => !["metadata", "image"].includes(key)) || form.getAll("metadata").length !== 1 || form.getAll("image").length > 1 || typeof form.get("metadata") !== "string") throw new RequestError("Send one image and content details.");
    raw = form.get("metadata") as string;
    const file = form.get("image"); if (file !== null && !(file instanceof File)) throw new RequestError("Choose a content image.");
    if (file && file.size > maxCmsImageBytes) throw new RequestError("Choose an image up to 5 MB.", 413);
    image = file;
  } else {
    try { raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
    catch { throw new RequestError("Invalid content details."); }
  }
  if (Buffer.byteLength(raw) > maxCmsMetadataBytes) throw new RequestError("Content details are too large.", 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { throw new RequestError("Invalid content details."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("Invalid content details.");
  return { body, image, raw };
}
async function GETHandler(request: NextRequest) {
  try {
    await authorize(request);
    const db = database(), params = request.nextUrl.searchParams, id = params.get("id");
    if (params.has("history")) return await changeHistory(db, params);
    if (id) {
      if (!cmsId(id)) throw new RequestError("Invalid content reference.");
      const row = await db.prepare(select + " WHERE id = ?").bind(id).first<Row>();
      if (!row) throw new RequestError("Content update not found.", 404);
      const { image, ...record } = row;
      if (params.get("image") === "1") {
        const version = params.get("version");
        if (version !== null && (!cmsId(version) || params.getAll("version").length !== 1)) throw new RequestError("Choose a valid content image version.");
        if (version !== null && version !== row.version) throw new RequestError("The original update changed. Reopen it before reusing its image.", 409);
        if (!image) throw new RequestError("Image not found.", 404);
        return new Response(new Uint8Array(image), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
      }
      return reply({ record: await recordDetails(db, record) });
    }
    const search = params.get("search") || "", country = params.get("country") || "", location = params.get("location") || "", status = params.get("status") || "", start = params.get("start") || "", end = params.get("end") || "";
    const playbackStatus = params.get("playbackStatus") || "", today = cmsPlaybackDay();
    const latestEnd = "public.pixcom_cms_latest_playback_end(payload)";
    const screenEnd = "COALESCE(s->>'playbackEndOverride', payload->>'playbackEnd', '')";
    const periodStatus = `CASE WHEN payload->>'withdrawn' = 'true' OR jsonb_typeof(payload->'cancellation') = 'object' THEN 'Withdrawn' WHEN payload->>'playbackStart' > ? THEN 'Upcoming' WHEN NULLIF(${latestEnd}, '') < ? THEN 'Expired' ELSE 'Active' END`;
    const page = Number(params.get("page") || 1);
    if ((playbackStatus !== "" && !cmsPlaybackStatuses.some(value => value === playbackStatus)) || search.length > 160 || !validCmsSingleLineText(search) || !validDatabaseText(country) || !validDatabaseText(location) || !["", "Scheduled", "Pending", "Failed", "Not required"].includes(status) || !Number.isInteger(page) || page < 1 || page > 100000 || [start, end].some(day => day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)) || (start && end && start > end)) throw new RequestError("Invalid content filters.");
    const where = ` WHERE (strpos(lower(concat(payload->>'contentName',' ',payload->>'campaignName',' ',payload->>'category')), lower(?)) > 0) AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'screens') AS s WHERE (? = '' OR s->>'country' = ?) AND (? = '' OR s->>'location' = ?) AND (? = '' OR s->>'scheduling' = ?) AND (? = '' OR NULLIF(${screenEnd}, '') IS NULL OR ${screenEnd} >= ?)) AND (? = '' OR payload->>'playbackStart' <= ?) AND (? = '' OR (${periodStatus}) = ?)`;
    const values = [search, country, country, location, location, status, status, start, start, end, end, playbackStatus, today, today, playbackStatus];
    return await db.transaction(async snapshot => {
      // Keep the count, rows, and filter options on one database snapshot.
      await snapshot.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
      const countries = (await snapshot.prepare("SELECT DISTINCT s->>'country' AS name FROM cms_updates, jsonb_array_elements(payload->'screens') AS s ORDER BY name").all<{ name: string }>()).results.map(row => row.name);
      const locations = (await snapshot.prepare("SELECT DISTINCT s->>'location' AS name FROM cms_updates, jsonb_array_elements(payload->'screens') AS s WHERE (? = '' OR s->>'country' = ?) ORDER BY name").bind(country, country).all<{ name: string }>()).results.map(row => row.name);
      // Preserve exact historical labels offered by the dropdowns, including legacy names with controls or extra length.
      if (((country.length > 200 || !validCmsSingleLineText(country)) && !countries.includes(country)) ||
        ((location.length > 200 || !validCmsSingleLineText(location)) && !locations.includes(location))) throw new RequestError("Invalid content filters.");
      const count = await snapshot.prepare("SELECT count(*)::int AS total FROM cms_updates" + where).bind(...values).first<{ total: number }>();
      const list = await snapshot.prepare(`SELECT id, version, ${periodStatus} AS "playbackStatus", payload->>'contentName' AS "contentName", payload->>'campaignName' AS "campaignName", payload->>'category' AS category, payload->>'playbackStart' AS "playbackStart", COALESCE(payload->>'playbackEnd', '') AS "playbackEnd", ${latestEnd} AS "latestPlaybackEnd", (SELECT count(*)::int FROM jsonb_array_elements(payload->'screens') AS s WHERE ${screenEnd} <> COALESCE(payload->>'playbackEnd', '')) AS "differingPlaybackEnds", jsonb_array_length(payload->'screens') AS screens, (SELECT count(*)::int FROM jsonb_array_elements(payload->'screens') AS s WHERE s->>'scheduling' = 'Scheduled') AS scheduled, updated_at AS "updatedAt", (SELECT count(*)::int FROM cms_reports WHERE update_id = cms_updates.id) AS reports FROM cms_updates` + where + " ORDER BY updated_at DESC, id LIMIT 25 OFFSET ?").bind(today, today, ...values, (page - 1) * 25).all();
      return reply({ updates: list.results, total: count?.total || 0, countries, locations });
    });
  } catch (error) { return requestFailure(error); }
}
async function POSTHandler(request: NextRequest) {
  if (!sameOrigin(request)) return reply({ error: "Invalid request origin." }, 403);
  try {
    const { user, lock } = await requireWorkspaceAdminWriter(request.headers);
    const { body, image, raw } = await readMutation(request);
    const create = body.action === "create", finalize = body.action === "finalize";
    if (typeof body.action !== "string" || !["create", "update", "finalize"].includes(body.action)) throw new RequestError("Choose a valid content action.");
    if (!create && (!cmsId(body.id) || !cmsId(body.version))) throw new RequestError("Refresh this update before editing.");
    const createKey = body.createKey;
    if (createKey !== undefined && (!create || typeof createKey !== "string" || createKey.length !== 32 || !/^[a-f0-9]+$/.test(createKey))) {
      throw new RequestError("Invalid new update reference.");
    }
    const updateKey = body.updateKey;
    if (updateKey !== undefined && (body.action !== "update" || typeof updateKey !== "string" || updateKey.length !== 32 || !/^[a-f0-9]+$/.test(updateKey))) {
      throw new RequestError("Invalid CMS edit reference.");
    }
    const id = create
      ? typeof createKey === "string" ? createRecordId(activeClientId(), user.id, createKey) : crypto.randomUUID()
      : body.id;
    const imageAction = body.imageAction ?? "keep";
    if (typeof imageAction !== "string" || !["keep", "remove", "replace"].includes(imageAction) || (imageAction === "replace") !== Boolean(image) || (finalize && image)) throw new RequestError("Choose a valid content image change.");
    const prepared = image ? (await normalizePrivatePhoto(image)).full : null;
    if (prepared && prepared.length > maxCmsImageBytes) throw new RequestError("Choose a smaller content image.", 413);
    // Derive the committed version from the exact edit so an interrupted response can be replayed safely.
    const editVersion = typeof updateKey === "string" ? createRecordId(activeClientId(), user.id, JSON.stringify([
      "edit", raw,
      image ? createHash("sha256").update(Buffer.from(await image.arrayBuffer())).digest("hex") : null,
    ])) : undefined;
    return await database().transaction(async db => {
      await db.prepare(inventoryLockSql()).run();
      const previous = await db.prepare(select + " WHERE id = ? FOR UPDATE").bind(id).first<Row>();
      if (!create && !previous) throw new RequestError("Content update not found.", 404);
      if (cmsRecordWithdrawn(previous?.payload)) throw new RequestError("This withdrawn CMS update is read-only.", 409);
      if (!create && previous && previous.version !== body.version) {
        if (previous.version !== editVersion) throw new RequestError("This update changed elsewhere. Reopen it before editing.", 409);
        await lock(db);
        const record = { ...previous, image: undefined };
        return reply({ id, version: record.version, record: await recordDetails(db, record) });
      }
      const linkedDetails = !create && previous ? await loadLinkedRequestDetails(db, previous.id) : undefined;
      const linkedPlaybackPeriod = linkedDetails?.linkedPlaybackPeriod;
      const now = new Date().toISOString();
      if (linkedDetails?.linkedScreenIds.length && !linkedPlaybackPeriod) {
        throw new RequestError("Linked client requests have conflicting playback dates.", 409);
      }
      if (finalize) {
        if (linkedPlaybackPeriod && !sameCmsPlaybackPeriod(previous!.payload, linkedPlaybackPeriod)) {
          throw new RequestError("Restore the client's playback dates before finalizing this update.", 409);
        }
        const old = await db.prepare("SELECT id FROM cms_reports WHERE update_id = ? AND source_version = ?").bind(previous!.id, previous!.version).first<{ id: string }>();
        if (old) {
          await lock(db);
          return reply({ reportId: old.id });
        }
        if (!hasCmsPreparedBy(previous!.payload.resizedBy)) throw new RequestError(cmsPreparedByReportError, 409);
        const revision = (await db.prepare("SELECT COALESCE(MAX(revision), 0) + 1 AS revision FROM cms_reports WHERE update_id = ?").bind(previous!.id).first<{ revision: number }>())!.revision;
        const reportId = crypto.randomUUID();
        const pdf = await renderCmsPdf(previous!.payload, previous!.image, `CMS-${previous!.id.slice(0, 8).toUpperCase()} / R${revision}`, now);
        if (pdf.length > 10 * 1024 * 1024) throw new RequestError("Report is too large. Use a smaller content image.", 413);
        await lock(db);
        await db.prepare("SELECT pg_catalog.set_config('pixcom.cms_request_report', 'validated', true)").run();
        await db.prepare("SELECT pg_catalog.set_config('pixcom.cms_screen_playback_end', 'validated', true)").run();
        await db.prepare("INSERT INTO cms_reports (id, update_id, revision, source_version, pdf, created_by) VALUES (?, ?, ?, ?, ?, ?)").bind(reportId, previous!.id, revision, previous!.version, pdf, user.email).run();
        await db.prepare("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES (?, 'finalized CMS report', 'cms', ?, ?, ?, ?)").bind(crypto.randomUUID(), previous!.id, previous!.payload.contentName, user.email, now).run();
        return reply({ reportId });
      }
      const inventory = await db.prepare('SELECT id, type, name, parent_id AS "parentId" FROM entities').all<{ id: string; type: string; name: string; parentId: string | null }>();
      let payload: CmsPayload;
      try { payload = parseCmsPayload(body.payload, inventory.results, previous?.payload); } catch (error) { throw new RequestError(error instanceof Error ? error.message : "Invalid content details."); }
      if (linkedPlaybackPeriod && previous) {
        if (!sameCmsPlaybackPeriod(payload, linkedPlaybackPeriod)) {
          throw new RequestError("Keep the playback dates from the client request.", 409);
        }
        const previouslyPresent = new Set(previous.payload.screens.map(row => row.screenId));
        const submittedScreenIds = new Set(payload.screens.map(row => row.screenId));
        if (linkedDetails?.linkedScreenIds.some(screenId => previouslyPresent.has(screenId) && !submittedScreenIds.has(screenId))) {
          throw new RequestError("Keep the screens linked to the client request in this update.", 409);
        }
        if (!sameCmsPlaybackPeriod(previous.payload, linkedPlaybackPeriod)) {
          payload = restoreCmsPlaybackPeriod(payload, linkedPlaybackPeriod);
        }
      }
      if (previous && payload.contentAssetId) {
        const today = cmsPlaybackDay();
        const priorScreens = new Map(previous.payload.screens.map(screen => [screen.screenId, screen]));
        const extendsCurrentPlayback = payload.screens.some(screen => {
          const end = cmsScreenPlaybackEnd(payload, screen);
          if (end && end < today) return false;
          const prior = priorScreens.get(screen.screenId);
          if (!prior) return true;
          const priorEnd = cmsScreenPlaybackEnd(previous.payload, prior);
          return Boolean(priorEnd && (!end || end > priorEnd));
        });
        if (extendsCurrentPlayback && await db.prepare("SELECT id FROM content_media WHERE id = ? AND archive_state IS NOT NULL").bind(payload.contentAssetId).first()) {
          throw new RequestError("This campaign's video is archived or being archived. Active playback cannot be extended for that video.", 409);
        }
      }
      const bytes = imageAction === "replace" ? prepared : !create && imageAction === "keep" ? previous?.image ?? null : null;
      await lock(db);
      if (create && previous) {
        const { image: savedImage, ...record } = previous;
        const sameImage = bytes ? savedImage?.equals(bytes) : savedImage === null;
        if (!sameImage || !isDeepStrictEqual(record.payload, payload)) {
          throw new RequestError("This draft was already saved. Open it from Content updates before making further changes.", 409);
        }
        return reply({ id, version: record.version, record: await recordDetails(db, record) });
      }
      const version = editVersion ?? crypto.randomUUID();
      await db.prepare("SELECT pg_catalog.set_config('pixcom.cms_screen_playback_end', 'validated', true)").run();
      const saved = create
        ? await db.prepare(`INSERT INTO cms_updates (id, version, payload, image, updated_by) VALUES (?, ?, ?::jsonb, ?, ?) RETURNING ${recordColumns}`).bind(id, version, JSON.stringify(payload), bytes, user.email).first<RecordRow>()
        : await db.prepare(`UPDATE cms_updates SET version = ?, payload = ?::jsonb, image = ?, updated_at = ?, updated_by = ? WHERE id = ? RETURNING ${recordColumns}`).bind(version, JSON.stringify(payload), bytes, now, user.email, id).first<RecordRow>();
      if (!saved) throw new RequestError("Content update not found.", 404);
      await db.prepare("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES (?, ?, 'cms', ?, ?, ?, ?)").bind(crypto.randomUUID(), create ? "created CMS update" : "updated CMS update", id, payload.contentName, user.email, now).run();
      return reply({ id, version, record: await recordDetails(db, saved, linkedDetails) });
    });
  } catch (error) { return requestFailure(error); }
}

export const GET = withWorkspace(GETHandler);

export const POST = withWorkspace(POSTHandler);
