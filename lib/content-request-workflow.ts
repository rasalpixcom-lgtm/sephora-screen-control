import { cmsId } from "./cms-support";
import type { ContentRequestReport } from "./content-requests";
import type { ServerDatabase } from "./database";
import { RequestError } from "./request";

// Preserve read-only request history from the former CMS cancellation workflow.
export const allRequestTargetsHistorical = `COALESCE((
  SELECT bool_and(jsonb_typeof(cms.payload->'cancellation') IS NOT DISTINCT FROM 'object')
  FROM jsonb_array_elements(content_requests.payload->'targets') AS target
  LEFT JOIN public.content_request_cms_targets link ON (link.client_id,link.request_id,link.screen_id)=
    (content_requests.client_id,content_requests.id,target->'screen'->>'id')
  LEFT JOIN public.cms_updates cms ON (cms.client_id,cms.id)=(link.client_id,link.cms_id)
),false)`;

export const startsWithinWeek = `payload->>'playbackStart' BETWEEN to_char(now() AT TIME ZONE 'Asia/Dubai','YYYY-MM-DD')
  AND to_char((now() AT TIME ZONE 'Asia/Dubai') + interval '6 days','YYYY-MM-DD')
  AND NOT ${allRequestTargetsHistorical}`;

// An update shared by several requests may contain results belonging to another request.
const reportFrom = `FROM public.content_requests request
  JOIN public.cms_updates cms ON cms.client_id=request.client_id
  JOIN public.cms_reports report ON (report.client_id,report.update_id)=(cms.client_id,cms.id)
  WHERE request.id=? AND request.status<>'draft'
    AND cms.payload->>'withdrawn' IS DISTINCT FROM 'true'
    AND EXISTS (SELECT 1 FROM public.content_request_cms_targets target
      WHERE (target.client_id,target.request_id,target.cms_id)=(request.client_id,request.id,cms.id))
    AND NOT EXISTS (SELECT 1 FROM public.content_request_cms_targets target
      WHERE (target.client_id,target.cms_id)=(cms.client_id,cms.id) AND target.request_id<>request.id)`;
const shared = `report.id=ANY(request.shared_report_ids)`;
const current = `report.source_version=cms.version AND NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(cms.payload->'screens') screen
  WHERE NOT EXISTS (SELECT 1 FROM public.content_request_cms_targets target
    WHERE (target.client_id,target.request_id,target.cms_id,target.screen_id)=
      (request.client_id,request.id,cms.id,screen->>'screenId')))`;

export async function contentRequestReports(db: ServerDatabase, id: unknown, uploaderId: string | null) {
  if (!cmsId(id)) throw new RequestError("Choose a valid request.");
  const visibility = uploaderId === null ? `(${shared} OR (${current}))` : `${shared} AND COALESCE(request.assigned_to,request.created_by)=?`;
  return (await db.prepare(`SELECT report.id, COALESCE(cms.payload->>'contentName','') AS name, report.revision, ${shared} AS shared
    ${reportFrom} AND ${visibility} ORDER BY cms.id,report.revision DESC`)
    .bind(id, ...(uploaderId === null ? [] : [uploaderId])).all<ContentRequestReport>()).results;
}

export async function downloadContentRequestReport(db: ServerDatabase, id: unknown, reportId: unknown, uploaderId: string | null) {
  if (!cmsId(id) || !cmsId(reportId)) throw new RequestError("Choose a valid report.");
  const visibility = uploaderId === null ? `(${shared} OR (${current}))` : `${shared} AND COALESCE(request.assigned_to,request.created_by)=?`;
  const report = await db.prepare(`SELECT report.pdf,report.revision ${reportFrom} AND report.id=? AND ${visibility}`)
    .bind(id, reportId, ...(uploaderId === null ? [] : [uploaderId])).first<{ pdf: Buffer; revision: number }>();
  if (!report) throw new RequestError("Report not found.", 404);
  return report;
}

export async function setContentRequestReportSharing(db: ServerDatabase, body: Record<string, unknown>, share: boolean, actorEmail: string) {
  const { id, version, reportId } = body;
  if (!cmsId(id) || !cmsId(version)) throw new RequestError("Choose a valid request.");
  const row = await db.prepare(`SELECT version,payload->>'campaignName' AS name FROM content_requests
    WHERE id=? AND status<>'draft' FOR UPDATE`).bind(id).first<{ version: string; name: string }>();
  if (!row) throw new RequestError("Request not found.", 404);
  if (row.version !== version) throw new RequestError("This request changed. Refresh it and try again.", 409);
  if (!cmsId(reportId)) throw new RequestError("Choose a valid report.");
  if (share && !await db.prepare(`SELECT report.id ${reportFrom} AND report.id=? AND (${current})`).bind(id, reportId).first()) {
    throw new RequestError("This report is no longer available to share.", 409);
  }
  await db.prepare(`UPDATE content_requests SET shared_report_ids=${share ? "array_append(array_remove(shared_report_ids, ?), ?)" : "array_remove(shared_report_ids, ?)"},
    version=?,updated_at=now() WHERE id=?`).bind(reportId, ...(share ? [reportId] : []), crypto.randomUUID(), id).run();
  const activity = share ? "shared finalized content request report" : "stopped sharing content request report";
  await db.prepare(`INSERT INTO activity_log(id,action,entity_type,entity_id,entity_name,actor,created_at)
    VALUES (?,?,'content_request',?,?,?,now())`).bind(crypto.randomUUID(), activity, id, row.name, actorEmail).run();
  return id;
}
