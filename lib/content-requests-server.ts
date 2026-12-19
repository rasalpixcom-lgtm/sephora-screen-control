import { isDeepStrictEqual } from "node:util";
import { cmsEmptyDetails, cmsId, cmsPreparedByMax, cmsScreenLimit, cmsScreenPlaybackEnd, hasCmsPreparedBy, parseCmsPayload, type CmsPayload } from "@/lib/cms-support";
import {
  automaticContentVideo, contentScreenSize, groupContentVideosBySize, matchContentVideo, reviewContentAssignments,
  type ContentAsset, type ContentGroup, type ContentProgress, type ContentRequest, type ContentRequestDraft, type ContentScreen, type ContentStatus,
} from "@/lib/content-requests";
import { recoverableContentDraft } from "@/lib/content-request-assignee";
import { allRequestTargetsHistorical, startsWithinWeek } from "@/lib/content-request-workflow";
import { requireAvailableContentVideo } from "@/lib/content-media";
import { readContentFolderId, requireContentFolder } from "@/lib/content-media-folders";
import type { ServerDatabase } from "@/lib/database";
import { RequestError } from "@/lib/request";
import { screenHardwareResolutionColumns, screenHardwareResolutionJoin, type ScreenHardwareResolutionFields } from "@/lib/screen-inventory-server";

type ScreenSnapshot = Omit<ContentScreen, "resolutionWarning" | "hasSavedPlaybackResolution">;
type SavedTarget = { screen: ScreenSnapshot; assetId: string | null; autoMatch?: boolean };
type RequestPayload = Omit<ContentRequestDraft, "targets"> & {
  submittedNotes?: string;
  assignmentFingerprint?: string;
  targets: SavedTarget[];
};
type SavedStatus = "draft" | "submitted" | "in_review" | "changes_requested";
type AssetRow = Pick<ContentAsset, "id" | "name" | "status" | "width" | "height" | "archiveState">;
type Link = { requestId: string; screenId: string; cmsId: string; progress: ContentProgress; playbackVerified: boolean; releasable: boolean; historical: boolean;
  cmsCampaignPlaybackEnd: string | null; playbackEndOverride: string | null };
type RequestRow = {
  id: string; version: string; status: SavedStatus; payload: RequestPayload; reviewNote: string;
  correctionDraft: ContentRequestDraft | null;
  ownerId: string; createdAt: Date; updatedAt: Date; submittedAt: Date | null;
  orphanedDraft?: boolean;
};
const requestColumns = `id, version, status, payload, correction_draft AS "correctionDraft", review_note AS "reviewNote", COALESCE(assigned_to,created_by) AS "ownerId",
  created_at AS "createdAt", updated_at AS "updatedAt", submitted_at AS "submittedAt"`;
const cmsScreenResult = `LEFT JOIN LATERAL (
  SELECT item FROM jsonb_array_elements(cms.payload->'screens') AS item WHERE item->>'screenId'=t.screen_id LIMIT 1
) result ON true`;
const cmsDatesMatch = (requestPayload: string) => `(cms.payload->>'playbackStart' IS NOT DISTINCT FROM ${requestPayload}->>'playbackStart'
  AND cms.payload->>'playbackEnd' IS NOT DISTINCT FROM ${requestPayload}->>'playbackEnd')`;
// Legacy cancelled CMS records are kept as read-only history and require attention.
const historicalCms = "(jsonb_typeof(cms.payload->'cancellation') IS NOT DISTINCT FROM 'object')";
const cmsProgress = (requestPayload: string) => `CASE
  WHEN ${historicalCms} THEN 'failed'
  WHEN NOT ${cmsDatesMatch(requestPayload)} THEN 'pending'
  WHEN result.item->>'scheduling'='Failed' OR result.item->>'playback'='Issue' THEN 'failed'
  WHEN result.item->>'scheduling' IN ('Scheduled','Not required') AND result.item->>'playback'='Verified' THEN 'verified'
  WHEN result.item->>'scheduling' IN ('Scheduled','Not required') AND result.item->>'playback'='Not applicable' THEN 'skipped'
  WHEN result.item->>'scheduling'='Scheduled' THEN 'scheduled'
  ELSE 'pending' END`;

export async function loadContentInventory(db: ServerDatabase) {
  const [{ results: rows }, { results: groups }] = await Promise.all([
    db.prepare(`SELECT s.id,s.name,c.id AS "countryId",c.name AS country,r.id AS "regionId",r.name AS region,
      l.id AS "locationId",l.name AS location,s.screen_type AS "screenType",
      ${screenHardwareResolutionColumns},
      ARRAY(SELECT m.group_id FROM public.group_members m JOIN public.entities g
        ON g.id=m.group_id AND g.client_id=m.client_id AND g.type='group'
        WHERE m.client_id=s.client_id AND m.screen_id=s.id ORDER BY g.name,g.id) AS "groupIds"
      FROM public.entities s
      JOIN public.entities l ON (l.client_id,l.id,l.type)=(s.client_id,s.parent_id,'store')
      JOIN public.entities r ON (r.client_id,r.id,r.type)=(s.client_id,l.parent_id,'region')
      JOIN public.entities c ON (c.client_id,c.id,c.type)=(s.client_id,r.parent_id,'country')
      ${screenHardwareResolutionJoin}
      WHERE s.type='screen' ORDER BY c.name,r.name,l.name,s.name,s.id`)
      .all<Omit<ScreenSnapshot, "width" | "height"> & ScreenHardwareResolutionFields & { screenType: string | null }>(),
    db.prepare("SELECT id,name FROM public.entities WHERE type='group' ORDER BY name,id").all<ContentGroup>(),
  ]);
  return {
    screens: rows.map(({ screenType, hardwareResolution, ledPlaybackResolution, ...screen }) => ({
      ...screen, ...contentScreenSize(screen.name, hardwareResolution, screenType, ledPlaybackResolution),
    })),
    groups,
  };
}

function entriesById<T extends { id: string }>(items: T[]) { return new Map(items.map(item => [item.id, item])); }
async function loadAssets(db: ServerDatabase, assetIds: (string | null)[]) {
  const ids = [...new Set(assetIds.filter(id => id !== null))];
  if (!ids.length) return new Map<string, AssetRow>();
  const { results } = await db.prepare(`SELECT id,name,status,width,height,archive_state AS "archiveState" FROM public.content_media WHERE id=ANY(?::text[])`)
    .bind(ids).all<AssetRow>();
  return entriesById(results);
}

async function loadLinks(db: ServerDatabase, ids: string[], lockUpdates = false) {
  if (!ids.length) return [];
  return (await db.prepare(`SELECT t.request_id AS "requestId",t.screen_id AS "screenId",t.cms_id AS "cmsId",
      ${cmsProgress("r.payload")} AS progress,
      ${historicalCms} AS historical,
      CASE WHEN result.item IS NOT NULL THEN COALESCE(cms.payload->>'playbackEnd','') END AS "cmsCampaignPlaybackEnd",
      CASE WHEN jsonb_typeof(result.item->'playbackEndOverride')='string' THEN result.item->>'playbackEndOverride' END AS "playbackEndOverride",
      COALESCE(result.item->>'playback'='Verified' AND ${cmsDatesMatch("r.payload")}
        AND NOT ${historicalCms}, false) AS "playbackVerified",
      COALESCE(
        result.item->>'scheduling'='Pending' AND result.item->>'playback'='Not verified'
        AND result.item->>'network'='Not checked' AND result.item->>'checkedAt'='' AND result.item->>'remarks'=''
        AND jsonb_typeof(result.item->'playbackEndOverride') IS DISTINCT FROM 'string'
        AND cms.payload->>'contentAssetId' IS NOT NULL AND cms.payload->>'withdrawn' IS DISTINCT FROM 'true'
        AND NOT ${historicalCms}
        AND (cms.payload->>'scheduledAt'='' OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(cms.payload->'screens') AS active_screen
          WHERE active_screen->>'scheduling'='Scheduled'
        ))
        AND NOT EXISTS (SELECT 1 FROM public.cms_reports report WHERE report.update_id=cms.id AND report.client_id=cms.client_id)
        AND NOT EXISTS (
          SELECT 1 FROM public.content_request_cms_targets other
          WHERE (other.client_id,other.cms_id)=(t.client_id,t.cms_id) AND other.request_id<>t.request_id
        ), false
      ) AS releasable
    FROM public.content_request_cms_targets t
    JOIN public.content_requests r ON (r.client_id,r.id)=(t.client_id,t.request_id)
    JOIN public.cms_updates cms ON (cms.client_id,cms.id)=(t.client_id,t.cms_id)
    ${cmsScreenResult}
    WHERE t.request_id=ANY(?::text[])${lockUpdates ? " FOR UPDATE OF cms" : ""}`).bind(ids).all<Link>()).results;
}

async function showRequests(db: ServerDatabase, rows: RequestRow[], screens: ContentScreen[], uploaderId: string | null) {
  const [assets, links] = await Promise.all([
    loadAssets(db, rows.flatMap(row => row.payload.targets.map(target => target.assetId))),
    loadLinks(db, rows.map(row => row.id)),
  ]);
  const byScreen = entriesById(screens);
  const byTarget = new Map(links.map(link => [link.requestId + "\0" + link.screenId, link]));
  return rows.map((row): ContentRequest => {
    const { targets: saved, campaignName, folderId, playbackStart, playbackEnd, mode, notes, submittedNotes, assignmentFingerprint } = row.payload;
    const correctionDraft = uploaderId === row.ownerId && row.status === "changes_requested"
      ? row.correctionDraft ?? (submittedNotes === undefined ? undefined : draftInput(row.payload))
      : undefined;
    const releasableCmsScreenIds: string[] = [];
    const targetLinks = saved.map(({ screen }) => byTarget.get(row.id + "\0" + screen.id));
    const historicalCmsOnly = targetLinks.length > 0 && targetLinks.every(link => link?.historical === true);
    const targets = saved.map(({ screen: snapshot, assetId, autoMatch }) => {
      const screen = byScreen.get(snapshot.id);
      const sameLocation = screen && screen.locationId === snapshot.locationId && screen.regionId === snapshot.regionId
        && screen.countryId === snapshot.countryId;
      const asset = assetId ? assets.get(assetId) : null;
      const link = byTarget.get(row.id + "\0" + snapshot.id);
      if (link?.releasable) releasableCmsScreenIds.push(snapshot.id);
      return {
        screen: sameLocation
          ? { ...snapshot, width: screen.width, height: screen.height, resolutionWarning: screen.resolutionWarning }
          : snapshot,
        assetId, assetName: asset?.name ?? null, archived: Boolean(asset?.archiveState), videoAvailable: asset?.status === "ready",
        ...(autoMatch !== undefined && { autoMatch }),
        match: sameLocation ? matchContentVideo(screen, asset) : "unavailable" as const,
        progress: link?.progress ?? "pending", playbackVerified: link?.playbackVerified ?? false, cmsId: link?.cmsId ?? null,
        ...(link?.cmsCampaignPlaybackEnd != null && {
          cmsPlaybackEnd: cmsScreenPlaybackEnd({ playbackEnd: link.cmsCampaignPlaybackEnd }, { playbackEndOverride: link.playbackEndOverride ?? undefined }),
          cmsPlaybackEndOverridden: link.playbackEndOverride !== null,
        }),
      };
    });
    let status: ContentStatus = row.status;
    if (historicalCmsOnly) status = "in_review";
    else if (row.status !== "changes_requested" && targets.length) {
      if (targetLinks.some(link => link?.historical)) status = "in_review";
      else if (targets.every(target => target.progress === "verified" || target.progress === "skipped")) status = "complete";
      else if (targets.every(target => target.progress === "scheduled" || target.progress === "verified" || target.progress === "skipped")) status = "scheduled";
    }
    return {
      id: row.id, version: row.version, campaignName, playbackStart, playbackEnd, mode, notes: submittedNotes ?? notes, status, targets, reviewNote: row.reviewNote,
      ...(folderId && { folderId }),
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
      editable: uploaderId === row.ownerId && (status === "draft" || status === "changes_requested"),
      ...(assignmentFingerprint && { assignmentFingerprint }),
      ...(!historicalCmsOnly && correctionDraft && { correctionDraft }),
      ...(historicalCmsOnly && { historicalCmsOnly: true }),
      ...(uploaderId === null && { releasableCmsScreenIds }),
      ...(row.orphanedDraft && { orphanedDraft: true }),
    };
  });
}

const effectiveStatus = `(
  SELECT CASE
    WHEN bool_and(historical) THEN 'in_review'
    WHEN content_requests.status='changes_requested' THEN content_requests.status
    WHEN bool_or(historical) THEN 'in_review'
    WHEN bool_and(progress IN ('verified','skipped')) THEN 'complete'
    WHEN bool_and(progress IN ('scheduled','verified','skipped')) THEN 'scheduled'
    ELSE content_requests.status END
  FROM (
    SELECT ${cmsProgress("content_requests.payload")} AS progress, ${historicalCms} AS historical
    FROM jsonb_array_elements(content_requests.payload->'targets') AS target
    LEFT JOIN public.content_request_cms_targets t ON (t.client_id,t.request_id,t.screen_id)=
      (content_requests.client_id,content_requests.id,target->'screen'->>'id')
    LEFT JOIN public.cms_updates cms ON (cms.client_id,cms.id)=(t.client_id,t.cms_id)
    ${cmsScreenResult}
  ) screens
)`;

export async function listContentRequests(db: ServerDatabase, uploaderId: string | null, page: number, params: URLSearchParams) {
  const limit = 50;
  const search = (params.get("search") ?? "").trim();
  const status = params.get("status") ?? "";
  const starts = params.get("starts") ?? "";
  if (starts && starts !== "soon") throw new RequestError("Choose a valid playback window.");
  if (search.length > 200 || /[\u0000-\u001f\u007f]/.test(search)) throw new RequestError("Enter a search up to 200 characters without line breaks.");
  if (status && !["draft", "submitted", "in_review", "changes_requested", "scheduled", "complete"].includes(status)) {
    throw new RequestError("Choose a valid request status.");
  }
  const searchFilter = search ? `AND strpos(lower(concat(payload->>'campaignName',' ',COALESCE(payload->>'submittedNotes',payload->>'notes'))),lower(?))>0` : "";
  const statusFilter = status ? `AND (${effectiveStatus})=?` : "";
  const startFilter = starts ? `AND content_requests.status<>'draft' AND ${startsWithinWeek}` : "";
  return db.transaction(async snapshot => {
    // Keep the filter, pagination, and displayed CMS progress on the same snapshot.
    await snapshot.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
    const { results: rows } = await snapshot.prepare(`SELECT ${visibleRequestColumns(uploaderId)} FROM public.content_requests
      WHERE ${visibleRequests(uploaderId)} ${searchFilter} ${statusFilter} ${startFilter}
      ORDER BY ${starts ? "payload->>'playbackStart', updated_at DESC,id" : "updated_at DESC,id"} LIMIT ? OFFSET ?`)
      .bind(uploaderId, ...(search ? [search] : []), ...(status ? [status] : []), limit + 1, (page - 1) * limit).all<RequestRow>();
    const inventory = await loadContentInventory(snapshot);
    const requests = await showRequests(snapshot, rows.slice(0, limit), inventory.screens, uploaderId);
    return { ...inventory, requests, hasMore: rows.length > limit };
  });
}

const visibleRequestColumns = (uploaderId: string | null) =>
  uploaderId === null ? `${requestColumns}, ${recoverableContentDraft} AS "orphanedDraft"` : requestColumns;
const visibleRequests = (uploaderId: string | null) =>
  `(status <> 'draft' OR COALESCE(assigned_to,created_by) = ?${uploaderId === null ? ` OR ${recoverableContentDraft}` : ""})`;

export async function getContentRequest(db: ServerDatabase, uploaderId: string | null, id: string) {
  if (!cmsId(id)) throw new RequestError("Choose a valid request.");
  const record = await db.prepare(`SELECT ${visibleRequestColumns(uploaderId)} FROM public.content_requests WHERE id = ?
    AND ${visibleRequests(uploaderId)}`).bind(id, uploaderId).first<RequestRow>();
  if (!record) throw new RequestError("Request not found.", 404);
  const { screens } = await loadContentInventory(db);
  return (await showRequests(db, [record], screens, uploaderId))[0];
}

function readText(value: unknown, label: string, max: number, required = false, multiline = false) {
  const text = typeof value === "string" ? value.replace(/\r\n/g, "\n").trim() : null;
  if (text === null || !text.isWellFormed() || text.length > max || (required && !text) || (multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(text)) {
    throw new RequestError(`Enter ${label} using up to ${max} characters.`);
  }
  return text;
}

function readDate(value: unknown, required: boolean) {
  if (value === "" && !required) return "";
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1970-01-01" || value > "9998-12-31" ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new RequestError("Choose valid playback start and end dates (GST).");
  }
  return value;
}

function draftInput({ campaignName, folderId, playbackStart, playbackEnd, mode, notes, targets }: RequestPayload): ContentRequestDraft {
  return { campaignName, ...(folderId && { folderId }), playbackStart, playbackEnd, mode, notes,
    targets: targets.map(({ screen, assetId, autoMatch }) => ({ screenId: screen.id, assetId, ...(autoMatch !== undefined && { autoMatch }) })),
  };
}

function readRequestInput(body: Record<string, unknown>, submit: boolean): ContentRequestDraft {
  const campaignName = readText(body.campaignName, "the campaign name", 160, submit);
  const folderId = readContentFolderId(body.folderId);
  const notes = readText(body.notes, "instructions", 600, false, true);
  const playbackStart = readDate(body.playbackStart, submit);
  const playbackEnd = readDate(body.playbackEnd, submit);
  if (playbackStart && playbackEnd && playbackEnd < playbackStart) throw new RequestError("Playback end must be on or after its start.");
  if (body.mode !== "replace" && body.mode !== "rotation") throw new RequestError("Choose how to play the content.");
  const mode = body.mode;
  if (!Array.isArray(body.targets) || body.targets.length > cmsScreenLimit || (submit && !body.targets.length)) {
    throw new RequestError(`Select ${submit ? "1 to" : "up to"} ${cmsScreenLimit} screens.`);
  }
  const seen = new Set<string>();
  const targets = body.targets.map((input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError("Choose valid screen assignments.");
    const { screenId, assetId, autoMatch } = input as Record<string, unknown>;
    if (typeof screenId !== "string" || seen.has(screenId) || (assetId !== null && !cmsId(assetId)) ||
        (autoMatch !== undefined && typeof autoMatch !== "boolean")) {
      throw new RequestError("Choose distinct screens and valid videos.");
    }
    seen.add(screenId);
    return { screenId, assetId, ...(autoMatch !== undefined && { autoMatch }) };
  });
  return { campaignName, ...(folderId && { folderId }), playbackStart, playbackEnd, mode, notes, targets };
}

export class ContentAssignmentConflict extends RequestError {
  constructor(message: string) { super(message, 409); }
}

async function readPayload(
  db: ServerDatabase, body: Record<string, unknown>, screens: ContentScreen[],
  submit: boolean, linkedTargets: ReadonlyMap<string, SavedTarget>, previous?: RequestPayload,
) {
  const { targets: assignments, ...details } = readRequestInput(body, submit);
  const reviewedAssignments = body.assignmentFingerprint;
  const acknowledgement = body.incompleteAcknowledgement;
  if (reviewedAssignments !== undefined && (!submit || typeof reviewedAssignments !== "string" || !/^[a-f0-9]{64}$/.test(reviewedAssignments))) {
    throw new RequestError("Invalid screen assignment review.");
  }
  if (acknowledgement !== undefined && (!submit || typeof acknowledgement !== "string" || !/^[a-f0-9]{64}$/.test(acknowledgement))) {
    throw new RequestError("Invalid acknowledgement of incomplete screen assignments.");
  }
  const byId = entriesById(screens);
  const targets = assignments.map(({ screenId, assetId, autoMatch }) => {
    const screen: ContentScreen | undefined = linkedTargets.get(screenId)?.screen ?? byId.get(screenId);
    if (!screen) throw new ContentAssignmentConflict("A selected screen is no longer available. Review the refreshed screen list.");
    const snapshot = { ...screen };
    delete snapshot.resolutionWarning;
    delete snapshot.hasSavedPlaybackResolution;
    // Submitted videos are fixed. Blank rows retain the uploader's choice for a later correction.
    const keepMatchingChoice = autoMatch !== undefined && !linkedTargets.has(screenId) && (!submit || assetId === null);
    return { screen: snapshot, assetId, ...(keepMatchingChoice && { autoMatch }) };
  });
  const assets = await loadAssets(db, targets.map(target => target.assetId));
  if (linkedTargets.size && details.folderId !== previous?.folderId) {
    throw new RequestError("Keep the video folder for screens already sent to CMS Support.", 409);
  }
  if (details.folderId) {
    await requireContentFolder(db, details.folderId);
    const { results } = await db.prepare(`SELECT media_id AS id FROM content_media_folder_entries WHERE folder_id=? AND media_id=ANY(?::text[])`)
      .bind(details.folderId, [...assets.keys()]).all<{ id: string }>();
    if (results.length !== assets.size) throw new ContentAssignmentConflict("Choose videos from the request's video folder.");
  }
  const previousTargets = previous?.playbackStart === details.playbackStart && previous.playbackEnd === details.playbackEnd
    ? new Map(previous.targets.map(target => [target.screen.id, target.assetId])) : null;
  for (const { screen, assetId } of targets) {
    const asset = assetId ? assets.get(assetId) : null;
    if (assetId && asset?.status !== "ready") throw new ContentAssignmentConflict("A video is unavailable. Finish uploading it or choose another one.");
    if (asset?.archiveState && previousTargets?.get(screen.id) !== assetId) {
      throw new ContentAssignmentConflict("Archived videos are available for past requests. Upload a copy to use it for another assignment.");
    }
  }
  const payload = { ...details, targets };
  if (!submit) return payload;

  const automatic = assignments.filter(target => target.autoMatch && !linkedTargets.has(target.screenId));
  if (automatic.length) {
    const folderVideos = details.folderId ? (await db.prepare(`SELECT media.id,media.width,media.height
      FROM content_media_folder_entries entry JOIN content_media media ON (media.client_id,media.id)=(entry.client_id,entry.media_id)
      WHERE entry.folder_id=? AND media.status='ready' AND media.archive_state IS NULL`)
      .bind(details.folderId).all<Pick<ContentAsset, "id" | "width" | "height">>()).results : [];
    const videosBySize = groupContentVideosBySize(folderVideos);
    if (automatic.some(({ screenId, assetId }) => automaticContentVideo(byId.get(screenId), videosBySize) !== assetId)) {
      throw new ContentAssignmentConflict("Automatic matches changed. Review the refreshed screen resolutions and videos before submitting again.");
    }
  }
  const { fingerprint, warningCount } = reviewContentAssignments({ ...details, targets: assignments }, byId, assets, new Set(linkedTargets.keys()));
  // Older incomplete submissions already supplied the fingerprint for the whole review.
  const reviewedFingerprint = reviewedAssignments ?? acknowledgement;
  if ((reviewedFingerprint !== undefined && reviewedFingerprint !== fingerprint) ||
      (acknowledgement !== undefined && acknowledgement !== fingerprint)) {
    throw new ContentAssignmentConflict("Screen assignments changed. Review the updated locations, videos and warnings before submitting again.");
  }
  if (warningCount && acknowledgement === undefined) {
    throw new ContentAssignmentConflict("Some screens need a matching video or a confirmed size. Review the warnings before submitting.");
  }
  if (reviewedFingerprint === undefined) {
    throw new ContentAssignmentConflict("Save a draft and reload this page to review the current screen locations before submitting.");
  }
  return { ...payload, assignmentFingerprint: fingerprint } satisfies RequestPayload;
}

type Actor = { id: string; name: string; email: string; clientId: string; role: "admin" | "client_uploader" };

// Older accounts can have names that predate the CMS text restrictions.
// Keep the authenticated display name when possible and retain the full actor
// email in the existing audit fields.
function cmsDraftPreparer(actor: Actor) {
  for (const identity of [actor.name, actor.email]) {
    const preparer = identity.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, " ").trim()
      .slice(0, cmsPreparedByMax).replace(/[\uD800-\uDBFF]$/u, "").trim();
    if (hasCmsPreparedBy(preparer)) return preparer;
  }
  throw new RequestError("Your account needs a valid display name before creating a CMS draft.");
}
async function syncCmsRequestNotes(db: ServerDatabase, requestId: string, notes: string, previousNotes: string, actorEmail: string) {
  // Legacy drafts copied the submitted instructions into remarks. Move that copy
  // only when it still matches the previous submission exactly.
  await db.prepare(`WITH instructions AS (SELECT ?::text AS notes, ?::text AS previous_remarks),
    changed AS (
      UPDATE public.cms_updates cms
      SET payload = cms.payload || jsonb_build_object('requestNotes', instructions.notes) ||
        CASE WHEN cms.payload->>'requestNotes' IS NULL AND cms.payload->>'remarks' = instructions.previous_remarks
          THEN '{"remarks":""}'::jsonb ELSE '{}'::jsonb END,
        version = gen_random_uuid()::text, updated_at = now(), updated_by = ?
      FROM instructions
      WHERE cms.payload->>'requestNotes' IS DISTINCT FROM instructions.notes
        AND jsonb_typeof(cms.payload->'cancellation') IS DISTINCT FROM 'object' AND EXISTS (
        SELECT 1 FROM public.content_request_cms_targets t
        WHERE (t.client_id, t.cms_id) = (cms.client_id, cms.id) AND t.request_id = ?
      )
      RETURNING cms.id, cms.payload->>'contentName' AS content_name, cms.updated_by, cms.updated_at
    )
    INSERT INTO public.activity_log (id,action,entity_type,entity_id,entity_name,actor,created_at)
    SELECT gen_random_uuid()::text, 'updated CMS update', 'cms', id, content_name, updated_by,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM changed`)
    .bind(notes, previousNotes.replace(/\n+/g, " "), actorEmail, requestId).run();
}

async function releasePendingCms(db: ServerDatabase, request: RequestRow, expectedScreenIds: unknown, actorEmail: string) {
  const permittedScreens = new Set(request.payload.targets.map(target => target.screen.id));
  const releasable = (await loadLinks(db, [request.id], true)).filter(link => link.releasable && permittedScreens.has(link.screenId));
  const expected = Array.isArray(expectedScreenIds) ? new Set(expectedScreenIds) : null;
  if (!expected || expected.size !== releasable.length || releasable.some(link => !expected.has(link.screenId))) {
    throw new RequestError("CMS progress changed. Refresh this request and review which screens can be released.", 409);
  }
  if (!releasable.length) throw new RequestError("No untouched pending CMS screens are available to release.", 409);
  const byUpdate = new Map<string, Set<string>>();
  for (const link of releasable) {
    const screens = byUpdate.get(link.cmsId) ?? new Set<string>();
    screens.add(link.screenId);
    byUpdate.set(link.cmsId, screens);
  }
  const { results: updates } = await db.prepare("SELECT id,payload FROM public.cms_updates WHERE id=ANY(?::text[])")
    .bind([...byUpdate.keys()]).all<{ id: string; payload: CmsPayload }>();
  const replacements = updates.map(update => {
    const released = byUpdate.get(update.id)!;
    const remaining = update.payload.screens.filter(screen => !released.has(screen.screenId));
    // Keep a fully released draft and its prior screen snapshots in audit history.
    const payload = remaining.length ? { ...update.payload, screens: remaining } : { ...update.payload, withdrawn: true };
    const action = remaining.length ? "released pending CMS screens" : "withdrew pending CMS draft";
    return { id: update.id, payload, action };
  });
  await db.prepare(`WITH edits AS (
      SELECT * FROM jsonb_to_recordset(?::jsonb) AS edit(id text, payload jsonb, action text)
    ), changed AS (
      UPDATE public.cms_updates cms SET version=gen_random_uuid()::text,payload=edits.payload,updated_by=?,updated_at=now()
      FROM edits WHERE cms.id=edits.id
      RETURNING cms.id, cms.payload->>'contentName' AS content_name, cms.updated_by
    )
    INSERT INTO public.activity_log(id,action,entity_type,entity_id,entity_name,actor,created_at)
    SELECT gen_random_uuid()::text, edits.action, 'cms', changed.id, changed.content_name, changed.updated_by, ?
    FROM changed JOIN edits USING (id)`)
    .bind(JSON.stringify(replacements), actorEmail, new Date().toISOString()).run();
  await db.prepare("DELETE FROM public.content_request_cms_targets WHERE request_id=? AND screen_id=ANY(?::text[])")
    .bind(request.id, releasable.map(link => link.screenId)).run();
}

export async function changeContentRequest(db: ServerDatabase, body: Record<string, unknown>, actor: Actor) {
  const { id, action } = body;
  if (!cmsId(id)) throw new RequestError("Choose a valid request.");
  const clientAction = action === "save" || action === "submit";
  if (!clientAction && action !== "review" && action !== "cms" && action !== "releaseCms") throw new RequestError("Choose a valid request action.");
  if (actor.role !== (clientAction ? "client_uploader" : "admin")) throw new RequestError("You do not have access to this action.", 403);
  const previous = await db.prepare(`SELECT ${requestColumns}, ${allRequestTargetsHistorical} AS "historicalCmsOnly"
    FROM public.content_requests WHERE id = ? FOR UPDATE`).bind(id).first<RequestRow & { historicalCmsOnly: boolean }>();
  if (clientAction && previous && previous.ownerId !== actor.id) throw new RequestError("Request not found.", 404);
  if (!clientAction && (!previous || previous.status === "draft")) throw new RequestError("Request not found.", 404);
  if (previous?.historicalCmsOnly) throw new RequestError("This request contains only historical CMS updates.", 409);
  if (action !== "cms" && previous && body.version !== previous.version) {
    if (action === "save" && body.version === undefined && previous.status === "draft") {
      if (isDeepStrictEqual(readRequestInput(body, false), draftInput(previous.payload))) {
        return { request: await getContentRequest(db, actor.id, id) };
      }
    }
    throw new RequestError("This request changed elsewhere. Reopen it before making changes.", 409);
  }
  const { screens } = await loadContentInventory(db);
  const version = crypto.randomUUID();
  const uploaderId = clientAction ? actor.id : null;
  let row: RequestRow | null = null;
  if (clientAction) {
    if (previous && previous.status !== "draft" && previous.status !== "changes_requested") {
      throw new RequestError("The request is already submitted. Ask your team to request changes.", 409);
    }
    const links = previous ? await loadLinks(db, [id]) : [];
    const linkedIds = new Set(links.map(link => link.screenId));
    const linkedTargets = new Map(previous?.payload.targets
      .filter(target => linkedIds.has(target.screen.id)).map(target => [target.screen.id, target]));
    const submitting = action === "submit";
    const payload: RequestPayload = await readPayload(db, body, screens, submitting, linkedTargets, previous?.payload);
    if (previous && linkedIds.size) {
      const revisedTargets = new Map(payload.targets.map(target => [target.screen.id, target]));
      const keptAssignments = links.every(({ screenId }) =>
        revisedTargets.has(screenId) && revisedTargets.get(screenId)?.assetId === linkedTargets.get(screenId)?.assetId);
      if (!keptAssignments || payload.campaignName !== previous.payload.campaignName ||
        payload.playbackStart !== previous.payload.playbackStart || payload.playbackEnd !== previous.payload.playbackEnd ||
        payload.mode !== previous.payload.mode) {
        throw new RequestError("Keep the campaign details and screen assignments already sent to CMS Support.", 409);
      }
      if (submitting) await syncCmsRequestNotes(db, id, payload.notes, previous.payload.submittedNotes ?? previous.payload.notes, actor.email);
    }
    const status = submitting ? "submitted" : previous?.status || "draft";
    if (previous?.status === "changes_requested" && !submitting) {
      row = await db.prepare(`UPDATE public.content_requests SET correction_draft=?::jsonb,version=? WHERE id=? RETURNING ${requestColumns}`)
        .bind(JSON.stringify(draftInput(payload)), version, id).first<RequestRow>();
    } else if (previous) {
      row = await db.prepare(`UPDATE public.content_requests SET payload=?::jsonb,correction_draft=NULL,version=?,status=?,
        submitted_at=CASE WHEN ? THEN COALESCE(submitted_at,now()) ELSE submitted_at END,updated_at=now()
        WHERE id=? RETURNING ${requestColumns}`).bind(JSON.stringify(payload), version, status, submitting, id).first<RequestRow>();
    } else {
      row = await db.prepare(`INSERT INTO public.content_requests(id,version,status,payload,created_by,submitted_at)
        VALUES (?,?,?,?::jsonb,?,CASE WHEN ? THEN now() END) RETURNING ${requestColumns}`)
        .bind(id, version, status, JSON.stringify(payload), actor.id, submitting).first<RequestRow>();
    }
  } else if (previous && action === "releaseCms") {
    const reviewNote = readText(body.reviewNote, "a client-visible review note", 600, true, true);
    await releasePendingCms(db, previous, body.expectedScreenIds, actor.email);
    row = await db.prepare(`UPDATE public.content_requests SET review_note=?,status='changes_requested',version=?,updated_at=now() WHERE id=?
      RETURNING ${requestColumns}`).bind(reviewNote, version, id).first<RequestRow>();
  } else if (previous && action === "review") {
    if (body.status !== "in_review" && body.status !== "changes_requested") throw new RequestError("Choose a valid review status.");
    if (previous.status === "changes_requested" && body.status === "in_review") {
      throw new RequestError("Wait for the client to resubmit the request.", 409);
    }
    const current = (await showRequests(db, [previous], screens, null))[0];
    if (current.status === "complete") throw new RequestError("This request is already complete.", 409);
    const reviewNote = readText(body.reviewNote, "a client-visible review note", 600, body.status === "changes_requested", true);
    row = await db.prepare(`UPDATE public.content_requests SET review_note=?,status=?,version=?,updated_at=now() WHERE id=?
      RETURNING ${requestColumns}`).bind(reviewNote, body.status, version, id).first<RequestRow>();
  } else if (previous) {
    if (previous.status === "changes_requested") throw new RequestError("Wait for the client to resubmit the request.", 409);
    const [request] = await showRequests(db, [previous], screens, null);
    const existing = new Set(request.targets.flatMap(target => target.cmsId ? [target.cmsId] : []));
    if (body.version !== previous.version && request.targets.some(target => !target.cmsId && target.match === "ready")) {
      throw new RequestError("This request changed elsewhere. Reopen it before creating drafts.", 409);
    }
    const groups = new Map<string, typeof request.targets>();
    for (const target of request.targets) {
      if (target.cmsId || target.archived || target.match !== "ready" || !target.assetId) continue;
      const matches = groups.get(target.assetId) ?? [];
      matches.push(target);
      groups.set(target.assetId, matches);
    }
    if (!groups.size && !existing.size) throw new RequestError("A screen needs a confirmed matching video before a CMS draft can be created.", 409);
    if (groups.size) {
      const { results: inventory } = await db.prepare('SELECT id,type,name,parent_id AS "parentId" FROM public.entities')
        .all<{ id: string; type: string; name: string; parentId: string | null }>();
      // The request already locks its playback mode when it has linked CMS updates.
      const linkedUpdates = existing.size ? (await db.prepare(`SELECT id,payload FROM public.cms_updates
        WHERE id=ANY(?::text[]) AND payload->>'contentAssetId'=ANY(?::text[])
          AND payload->>'withdrawn' IS DISTINCT FROM 'true'
          AND jsonb_typeof(payload->'cancellation') IS DISTINCT FROM 'object'
          AND payload->>'playbackStart'=? AND payload->>'playbackEnd'=?
        ORDER BY created_at,id FOR UPDATE`).bind([...existing], [...groups.keys()], request.playbackStart, request.playbackEnd)
        .all<{ id: string; payload: CmsPayload }>()).results : [];
      for (const [assetId, targets] of groups) {
        const targetIds = targets.map(target => target.screen.id);
        const linkedUpdate = linkedUpdates.find(({ payload }) => payload.contentAssetId === assetId &&
          new Set([...payload.screens.map(screen => screen.screenId), ...targetIds]).size <= cmsScreenLimit);
        const cmsIdValue = linkedUpdate?.id ?? crypto.randomUUID();
        const previousPayload = linkedUpdate?.payload;
        const savedScreens = new Set(previousPayload?.screens.map(screen => screen.screenId));
        const addedScreens = targetIds.filter(screenId => !savedScreens.has(screenId)).map(screenId => ({
          screenId, network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "",
        }));
        if (addedScreens.length) {
          const details = previousPayload ?? {
            ...cmsEmptyDetails, contentName: targets[0].assetName!.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, "").trim(),
            campaignName: request.campaignName, category: "Client video request",
            receivedAt: (previous.submittedAt ?? previous.createdAt).toISOString(),
            playbackStart: request.playbackStart, playbackEnd: request.playbackEnd,
            internalNotes: request.mode === "replace" ? "Replace existing content." : "Add the video to the rotation.",
          };
          const payload = parseCmsPayload({
            ...details, resizedBy: hasCmsPreparedBy(details.resizedBy) ? details.resizedBy : cmsDraftPreparer(actor),
            screens: [...(previousPayload?.screens ?? []), ...addedScreens],
          }, inventory, previousPayload);
          payload.contentAssetId = assetId;
          if (payload.requestNotes === undefined) {
            payload.requestNotes = request.notes;
            if (payload.remarks === request.notes.replace(/\n+/g, " ")) payload.remarks = "";
          }
          const cmsVersion = crypto.randomUUID();
          const serialized = JSON.stringify(payload);
          if (linkedUpdate) {
            await db.prepare(`UPDATE public.cms_updates SET version=?,payload=?::jsonb,updated_by=?,updated_at=now() WHERE id=?`)
              .bind(cmsVersion, serialized, actor.email, cmsIdValue).run();
          } else {
            await db.prepare(`INSERT INTO public.cms_updates(id,version,payload,image,updated_by) VALUES (?,?,?::jsonb,NULL,?)`)
              .bind(cmsIdValue, cmsVersion, serialized, actor.email).run();
          }
          await db.prepare(`INSERT INTO public.activity_log(id,action,entity_type,entity_id,entity_name,actor,created_at)
            VALUES (?,?,'cms',?,?,?,?)`)
            .bind(crypto.randomUUID(), linkedUpdate ? "updated CMS update" : "created CMS update", cmsIdValue, payload.contentName, actor.email, new Date().toISOString()).run();
        }
        await db.prepare(`INSERT INTO public.content_request_cms_targets(request_id,screen_id,cms_id)
          SELECT ?, screen_id, ? FROM unnest(?::text[]) AS screen_id`)
          .bind(id, cmsIdValue, targetIds).run();
        existing.add(cmsIdValue);
      }
      row = await db.prepare(`UPDATE public.content_requests SET status='in_review',updated_at=now(),version=?
        WHERE id=? RETURNING ${requestColumns}`).bind(version, id).first<RequestRow>();
    } else row = previous;
    const [converted] = await showRequests(db, [row!], screens, null);
    if (groups.size) {
      // The workspace write lock protects these assignments. Check storage before committing
      // the draft, screen links, and activity together.
      const { results: sources } = await db.prepare(`SELECT id,name,size::float8 AS size FROM public.content_media
        WHERE id=ANY(?::text[]) AND status='ready' AND archive_state IS NULL`)
        .bind([...groups.keys()]).all<Pick<ContentAsset, "id" | "name" | "size">>();
      if (sources.length !== groups.size) throw new RequestError("A source video is unavailable. Refresh the request and retry.", 503);
      for (const source of sources) await requireAvailableContentVideo(actor.clientId, source);
    }
    return { request: converted, cmsIds: [...existing] };
  }
  if (!row) throw new RequestError("Request not found.", 404);
  return { request: (await showRequests(db, [row], screens, uploaderId))[0] };
}
