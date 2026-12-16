import { currentUser } from "@/lib/auth";
import { withWorkspace } from "@/lib/client-workspace";
import { database } from "@/lib/database";
import { screenReportDay } from "@/lib/screen-inventory-report";
import { RequestError, requestFailure } from "@/lib/request";

export const GET = withWorkspace(async (request: Request) => {
  try {
    const user = await currentUser(request.headers);
    if (!user) throw new RequestError("Sign in again.", 401);
    if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
    const { results } = await database().prepare(`SELECT screen.id,screen.name,location.name AS location,
      inspection.fields->>'ppmDate' AS "lastService",inspection.fields->>'nextPpmDate' AS "nextService",
      inspection.repair_owner AS "repairOwner",inspection.fields->>'overallStatus' AS status
      FROM screen_ppm_inspections inspection JOIN entities screen ON (screen.client_id,screen.id)=(inspection.client_id,inspection.screen_id)
      LEFT JOIN entities location ON (location.client_id,location.id)=(screen.client_id,screen.parent_id)
      WHERE screen.type='screen' AND (inspection.fields <> '{}'::jsonb OR inspection.repair_owner IS NOT NULL)
      ORDER BY NULLIF(inspection.fields->>'nextPpmDate',''),screen.name,screen.id`).all();
    return Response.json({ screens: results, today: screenReportDay(new Date()) }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
  } catch (error) { return requestFailure(error); }
});
