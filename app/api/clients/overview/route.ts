import { sessionUser } from "@/lib/auth";
import { isFullAdmin } from "@/lib/auth-policy";
import { runWithWorkspace, withWorkspace } from "@/lib/client-workspace";
import { listManagedClients } from "@/lib/client-management";
import { contentStorageUsage } from "@/lib/content-media";
import { startsWithinWeek } from "@/lib/content-request-workflow";
import { database } from "@/lib/database";
import { countScreensWithRepeatPreviewIssues } from "@/lib/preview-report";
import { requestFailure, RequestError } from "@/lib/request";

type Attention = { starting: number; overdue: number };

export const GET = withWorkspace(async (request: Request) => {
  try {
    const session = await sessionUser(request.headers);
    if (!session) throw new RequestError("Sign in again.", 401);
    if (!isFullAdmin(session.user.role, session.clientIds)) throw new RequestError("All clients Admin access required.", 403);
    const { clients } = await listManagedClients();
    const rows = [];
    for (let offset = 0; offset < clients.length; offset += 4) {
      const batch = await Promise.all(clients.slice(offset, offset + 4).map(({ id, name }) => runWithWorkspace({ id, name }, async () => {
        try {
          const db = database();
          const [attention, recurring, storage] = await Promise.all([
            db.prepare(`SELECT
              (SELECT count(*)::int FROM content_requests WHERE status<>'draft' AND ${startsWithinWeek}) AS starting,
              (SELECT count(*)::int FROM screen_ppm_inspections
               WHERE NULLIF(fields->>'nextPpmDate','') < to_char(now() AT TIME ZONE 'Asia/Dubai','YYYY-MM-DD')) AS overdue`).first<Attention>(),
            countScreensWithRepeatPreviewIssues(db),
            contentStorageUsage(db),
          ]);
          return { id, name, attention: attention && { ...attention, recurring }, storage };
        } catch {
          return { id, name, attention: null, storage: null };
        }
      })));
      rows.push(...batch);
    }
    return Response.json({ clients: rows }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
  } catch (error) { return requestFailure(error); }
});
