import { cmsId } from "./cms-support";
import type { ServerDatabase } from "./database";
import { RequestError, validDatabaseText } from "./request";
import { allRequestTargetsHistorical } from "./content-request-workflow";

export type ContentRequestAssignee = { id: string; name: string; email: string };

const eligible = "role = 'client_uploader' AND NOT disabled AND public.pixcom_workspace() = ANY(controller_client_ids)";
export const recoverableContentDraft = `(status = 'draft' AND NOT EXISTS (
  SELECT 1 FROM public.auth_user WHERE id = COALESCE(content_requests.assigned_to, content_requests.created_by)
    AND ${eligible}
))`;

async function reassignableRequest(db: ServerDatabase, id: string, lock: boolean) {
  const row = await db.prepare(`SELECT version, status, COALESCE(assigned_to, created_by) AS "ownerId",
    COALESCE(NULLIF(payload->>'campaignName', ''), 'Untitled draft') AS name, ${allRequestTargetsHistorical} AS "historicalCmsOnly"
    FROM public.content_requests WHERE id = ?${lock ? " FOR UPDATE" : ""}`)
    .bind(id).first<{ version: string; status: string; ownerId: string; name: string; historicalCmsOnly: boolean }>();
  if (!row) throw new RequestError("Request not found.", 404);
  if (row.historicalCmsOnly) throw new RequestError("This request contains only historical CMS updates.", 409);
  if (row.status === "draft") {
    const owner = await db.prepare(`SELECT (${eligible}) AS eligible FROM public.auth_user WHERE id = ?${lock ? " FOR SHARE" : ""}`)
      .bind(row.ownerId).first<{ eligible: boolean | null }>();
    if (owner?.eligible) throw new RequestError("Request not found.", 404);
  } else if (row.status !== "changes_requested") {
    throw new RequestError("Request changes before reassigning a request.", 409);
  }
  return row;
}

export async function listContentRequestAssignees(db: ServerDatabase, id: unknown) {
  if (!cmsId(id)) throw new RequestError("Choose a valid request.");
  const { ownerId, version } = await reassignableRequest(db, id, false);
  const { results: uploaders } = await db.prepare(
    `SELECT id, name, email FROM public.auth_user WHERE ${eligible} ORDER BY lower(name), id`,
  ).all<ContentRequestAssignee>();
  return { ownerId, version, uploaders };
}

export async function reassignContentRequest(db: ServerDatabase, body: Record<string, unknown>, actor: string) {
  const { id, version, assigneeId } = body;
  if (!cmsId(id) || !cmsId(version) || typeof assigneeId !== "string" || !assigneeId || assigneeId.length > 128 || !validDatabaseText(assigneeId)) {
    throw new RequestError("Choose a valid request and uploader.");
  }
  const row = await reassignableRequest(db, id, true);
  if (row.version !== version) throw new RequestError("This request changed elsewhere. Refresh it before reassigning.", 409);
  const assignee = await db.prepare(`SELECT id, email FROM public.auth_user WHERE id = ? AND ${eligible} FOR SHARE`)
    .bind(assigneeId).first<Pick<ContentRequestAssignee, "id" | "email">>();
  if (!assignee) throw new RequestError("Choose an enabled Client Uploader assigned to this client.", 409);
  if (assignee.id === row.ownerId) return { id, draftTransferred: false };
  await db.prepare("UPDATE public.content_requests SET assigned_to = ?, version = ?, updated_at = now() WHERE id = ?")
    .bind(assignee.id, crypto.randomUUID(), id).run();
  await db.prepare(`INSERT INTO public.activity_log(id, action, entity_type, entity_id, entity_name, actor, created_at)
    VALUES (?, ?, 'content_request', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), `reassigned content request to ${assignee.email}`, id, row.name, actor, new Date().toISOString()).run();
  return { id, draftTransferred: row.status === "draft" };
}
