import { activeClientId, inventoryLockSql, withWorkspace } from "@/lib/client-workspace";
import { NextRequest, NextResponse } from "next/server";
import { currentUser, lockWorkspaceWriter, sameOrigin, sessionUser, sessionWorkspaceUser } from "@/lib/auth";
import { database } from "@/lib/database";
import { readObject, requestFailure } from "@/lib/request";
import { parsePpmFields, type PpmFields } from "@/lib/screen-ppm-inspection";

export const runtime = "nodejs";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;

async function GETHandler(request: NextRequest) {
  try {
    const user = await currentUser(request.headers);
    if (!user) return reply({ error: "Sign in again." }, 401);
    if (user.role !== "admin") return reply({ error: "Admin access required." }, 403);
    const screenId = request.nextUrl.searchParams.get("screenId");
    if (!validId(screenId)) return reply({ error: "Choose a screen." }, 400);
    const db = database();
    if (!await db.prepare("SELECT id FROM entities WHERE id = ? AND type = 'screen'").bind(screenId).first()) return reply({ error: "Screen not found." }, 404);
    const row = await db.prepare('SELECT fields, repair_owner AS "repairOwner", version, updated_at AS "updatedAt" FROM screen_ppm_inspections WHERE screen_id = ?')
      .bind(screenId).first<{ fields: PpmFields; repairOwner: string | null; version: string; updatedAt: Date }>();
    const fields = row ? { ...row.fields, ...(row.repairOwner && { repairOwner: row.repairOwner }) } : {};
    return reply({ record: { fields, version: row?.version ?? null, updatedAt: row?.updatedAt.toISOString() ?? null } });
  } catch (error) { return requestFailure(error); }
}

async function PUTHandler(request: NextRequest) {
  if (!sameOrigin(request)) return reply({ error: "Invalid request origin." }, 403);
  try {
    const session = await sessionUser(request.headers);
    const user = session ? await sessionWorkspaceUser(request.headers, session) : null;
    if (!session || !user) return reply({ error: "Sign in again." }, 401);
    if (user.role !== "admin") return reply({ error: "Admin access required." }, 403);
    const body = await readObject(request);
    if (!validId(body.screenId)) return reply({ error: "Choose a screen." }, 400);
    if (body.version !== null && (typeof body.version !== "string" || !/^[a-f0-9-]{36}$/.test(body.version))) return reply({ error: "Refresh this inspection and try again." }, 400);
    let fields: PpmFields;
    try { fields = parsePpmFields(body.fields); }
    catch (error) { return reply({ error: error instanceof Error ? error.message : "Enter valid PPM inspection details." }, 400); }
    return await database().transaction(async db => {
      await db.prepare(inventoryLockSql()).run();
      await lockWorkspaceWriter(db, session, activeClientId(), "admin");
      const screen = await db.prepare("SELECT name FROM entities WHERE id = ? AND type = 'screen'").bind(body.screenId).first<{ name: string }>();
      if (!screen) return reply({ error: "Screen not found." }, 404);
      const version = crypto.randomUUID(), now = new Date().toISOString();
      const { repairOwner, ...inspectionFields } = fields;
      const row = body.version === null
        ? await db.prepare(`INSERT INTO screen_ppm_inspections (screen_id, fields, repair_owner, version, updated_at)
            VALUES (?, ?::jsonb, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING version`)
            .bind(body.screenId, JSON.stringify(inspectionFields), repairOwner ?? null, version, now).first()
        : await db.prepare(`UPDATE screen_ppm_inspections SET fields = ?::jsonb, repair_owner = ?, version = ?, updated_at = ?
            WHERE screen_id = ? AND version = ? RETURNING version`)
            .bind(JSON.stringify(inspectionFields), repairOwner ?? null, version, now, body.screenId, body.version).first();
      if (!row) return reply({ error: "This inspection changed elsewhere. Refresh this page before editing again." }, 409);
      await db.prepare("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES (?, ?, 'screen', ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), body.version === null ? "created PPM inspection" : "updated PPM inspection", body.screenId, screen.name, user.email, now).run();
      return reply({ record: { fields, version, updatedAt: now } });
    });
  } catch (error) { return requestFailure(error); }
}

export const GET = withWorkspace(GETHandler);

export const PUT = withWorkspace(PUTHandler);
