import { withWorkspace } from "@/lib/client-workspace";
import { currentUser } from "@/lib/auth";
import { database } from "@/lib/database";
import { OnSignApiError } from "@/lib/onsign-api";
import { onSignApi } from "@/lib/onsign-runtime";
import { requestFailure, validInventoryReference } from "@/lib/request";
import { onSignSections, onSignLoops, type OnSignSection, type OnSignLoop } from "@/lib/onsign-api-shared";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store", Vary: "Cookie" };
async function GETHandler(request: Request) {
  try {
    const user = await currentUser(request.headers);
    if (!user) return Response.json({ error: "Sign in again." }, { status: 401, headers });
    if (user.role !== "admin") return Response.json({ error: "Admin access required." }, { status: 403, headers });
    const params = new URL(request.url).searchParams;
    const refresh = params.get("refresh");
    if (params.has("view")) {
      if (params.get("view") !== "filters" || params.has("screenId") || params.has("section") || refresh !== null) return Response.json({ error: "Choose valid OnSign filter options." }, { status: 400, headers });
      const linked = await database().prepare("SELECT DISTINCT onsign_player_id AS id FROM entities WHERE type = 'screen' AND onsign_player_id IS NOT NULL AND onsign_player_id <> ''").all<{ id: string }>();
      if (!await onSignApi.configured()) return Response.json({ configured: false, players: [] }, { headers });
      if (!linked.results.length) return Response.json({ configured: true, players: [], fetchedAt: new Date().toISOString() }, { headers });
      const ids = new Set(linked.results.map(row => row.id)), data = await onSignApi.filterValues();
      return Response.json({ configured: true, ...data, players: data.players.filter(player => ids.has(player.id)) }, { headers });
    }
    const screenId = params.get("screenId"), section = params.get("section");
    if ((section !== null && (!screenId || !onSignSections.includes(section as OnSignSection)))
      || (refresh !== null && (refresh !== "1" || !section || params.has("after")))
      || (params.has("loop") && !onSignLoops.includes(params.get("loop") as OnSignLoop))) return Response.json({ error: "Choose valid OnSign detail options." }, { status: 400, headers });
    if (screenId !== null) {
      if (!validInventoryReference(screenId)) return Response.json({ error: "Choose a valid screen." }, { status: 400, headers });
      const screen = await database().prepare("SELECT onsign_player_id AS \"playerId\" FROM entities WHERE id = ? AND type = 'screen'").bind(screenId).first<{ playerId: string | null }>();
      if (!screen) return Response.json({ error: "Screen not found." }, { status: 404, headers });
      if (!screen.playerId) return Response.json({ error: "Link an OnSign player in Edit screen to view its details." }, { status: 409, headers });
      if (section) return Response.json(await onSignApi.section(screen.playerId, section as OnSignSection, params.get("after"), (params.get("loop") || "PRIMARY") as OnSignLoop, params.get("groupId"), refresh === "1"), { headers });
      return Response.json(await onSignApi.details(screen.playerId), { headers });
    }
    if (!await onSignApi.configured()) return Response.json({ configured: false, players: [] }, { headers });
    return Response.json({ configured: true, ...await onSignApi.list() }, { headers });
  } catch (error) {
    if (error instanceof OnSignApiError) return Response.json({ error: error.message }, { status: error.status, headers });
    return requestFailure(error);
  }
}

export const GET = withWorkspace(GETHandler);
