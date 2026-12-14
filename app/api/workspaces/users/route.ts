import { requireFullAdminSession } from "@/lib/auth";
import { roles, type ClientAccessUser } from "@/lib/auth-policy";
import { validClientId, withWorkspace } from "@/lib/client-workspace";
import { database } from "@/lib/database";
import { RequestError, requestFailure } from "@/lib/request";

export const runtime = "nodejs";

export const GET = withWorkspace(async (request: Request) => {
  try {
    await requireFullAdminSession(request.headers);
    const clientId = new URL(request.url).searchParams.get("clientId");
    if (!clientId || !validClientId(clientId)) throw new RequestError("Choose a valid client.");

    const roster = await database().prepare(`
      SELECT COALESCE((
        SELECT json_agg(member ORDER BY lower(member.name), member.email)
        FROM (
          SELECT u.name, u.email, u.role, u.controller_client_ids IS NULL AS "allClients"
          FROM auth_user u
          WHERE NOT u.disabled AND u.role = ANY(?::text[])
            AND (u.controller_client_ids IS NULL OR c.id = ANY(u.controller_client_ids))
        ) AS member
      ), '[]'::json) AS users
      FROM clients c
      WHERE c.id = ? AND c.archived_at IS NULL
    `).bind(roles, clientId).first<{ users: ClientAccessUser[] }>();

    if (!roster) throw new RequestError("This client is unavailable.", 404);
    return Response.json(roster, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
  } catch (error) { return requestFailure(error); }
});
