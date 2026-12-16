import { lockWorkspaceWriter, requireContentRequestSession, sameOrigin } from "@/lib/auth";
import { inventoryLockSql, withWorkspace } from "@/lib/client-workspace";
import { changeContentRequest, ContentAssignmentConflict, getContentRequest, listContentRequests } from "@/lib/content-requests-server";
import { contentAssignmentsChanged } from "@/lib/content-requests";
import { listContentRequestAssignees, reassignContentRequest } from "@/lib/content-request-assignee";
import { contentRequestReports, downloadContentRequestReport, setContentRequestReportSharing } from "@/lib/content-request-workflow";
import { database } from "@/lib/database";
import { readObject, requestFailure, RequestError } from "@/lib/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });

export const GET = withWorkspace(async (request: Request) => {
  try {
    const { user } = await requireContentRequestSession(request.headers);
    const params = new URL(request.url).searchParams;
    const actor = user.role === "client_uploader" ? user.id : null;
    if (params.has("reportId")) {
      const report = await downloadContentRequestReport(database(), params.get("id"), params.get("reportId"), actor);
      return new Response(new Uint8Array(report.pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="final-report-r${report.revision}.pdf"`, "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
    }
    if (params.has("reports")) return reply({ reports: await contentRequestReports(database(), params.get("reports"), actor) });
    if (params.has("assignees")) {
      if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
      return reply(await listContentRequestAssignees(database(), params.get("assignees")));
    }
    const id = params.get("id");
    if (id !== null) return reply({ request: await getContentRequest(database(), actor, id) });
    const page = Number(params.get("page") ?? "1");
    if (!Number.isInteger(page) || page < 1 || page > 10000) throw new RequestError("Choose a valid request page.");
    return reply(await listContentRequests(database(), actor, page, params));
  } catch (error) { return requestFailure(error); }
});

export const POST = withWorkspace(async (request: Request) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    const { role } = user;
    if (role !== "admin" && role !== "client_uploader") throw new RequestError("Content request access required.", 403);
    const body = await readObject(request, 262144);
    const changesReportSharing = body.action === "shareReport" || body.action === "unshareReport";
    if ((changesReportSharing || body.action === "reassign") && role !== "admin") throw new RequestError("Admin access required.", 403);
    return await database().transaction(async db => {
      await db.prepare(inventoryLockSql()).run();
      await lockWorkspaceWriter(db, session, user.clientId, role);
      if (changesReportSharing) {
        const id = await setContentRequestReportSharing(db, body, body.action === "shareReport", user.email);
        return reply({ request: await getContentRequest(db, null, id) });
      }
      if (body.action === "reassign") {
        const { id, draftTransferred } = await reassignContentRequest(db, body, user.email);
        if (draftTransferred) return reply({ draftTransferred: true });
        return reply({ request: await getContentRequest(db, null, id) });
      }
      return reply(await changeContentRequest(db, body, { ...user, role }));
    });
  } catch (error) {
    if (error instanceof ContentAssignmentConflict) return reply({ error: error.message, code: contentAssignmentsChanged }, error.status);
    return requestFailure(error);
  }
});
