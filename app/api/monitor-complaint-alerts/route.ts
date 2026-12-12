import { timingSafeEqual } from "node:crypto";
import { complaintAlertSettings, complaintReceiptLock } from "@/lib/complaint-alerts-settings";
import { getPool, ServerDatabase } from "@/lib/database";
import { monitorKeyHash, validCommonMonitorKey } from "@/lib/monitor-access";
import { requestFailure } from "@/lib/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const batchSize = 50;
const headers = { "Cache-Control": "private, no-store", Vary: "Authorization, X-Monitor-Alert-Key" };
const fail = (error: string, status: number) => Response.json({ error }, { status, headers });

type ComplaintRow = {
  cursor: string;
  eventId: string;
  priority: string;
  clientName: string;
  storeName: string;
  screenName: string;
  issueLabel: string;
  mappingKey: string;
};

function validCursor(cursor: string) {
  return /^(0|[1-9]\d{0,18})$/.test(cursor) && (cursor.length < 19 || cursor <= "9223372036854775807");
}
const validAnchor = (value: string) => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

export async function GET(request: Request) {
  try {
    const settings = complaintAlertSettings();
    if (!settings) return fail("Complaint alerts are unavailable.", 404);
    const authorization = request.headers.get("authorization");
    const alertKey = request.headers.get("x-monitor-alert-key");
    if (!alertKey || !/^[a-f0-9]{64}$/.test(alertKey) ||
        authorization === `Bearer ${alertKey}` ||
        !timingSafeEqual(Buffer.from(monitorKeyHash(alertKey), "hex"), Buffer.from(settings.monitorKeyHash, "hex")) ||
        !await validCommonMonitorKey(authorization)) {
      return fail("Inactive complaint alert link.", 401);
    }

    const params = new URL(request.url).searchParams;
    const after = params.get("after");
    const track = params.get("track") === "1";
    const recovering = params.get("recover") === "1";
    const anchor = params.get("anchor");
    const since = params.get("since");
    if (params.size !== Number(after !== null) + Number(track) + Number(recovering) + Number(anchor !== null) + Number(since !== null)
        || (after !== null && !validCursor(after))
        || (track && after !== null && (!since || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(since) || !Number.isFinite(Date.parse(since))
          || (after === "0" ? anchor !== null : !anchor || !validAnchor(anchor))))
        || (recovering && (!track || !anchor))
        || ((!track || after === null) && (anchor !== null || since !== null))) {
      return fail("Invalid complaint alert cursor.", 400);
    }
    const pool = getPool("sephora");
    const db = new ServerDatabase(pool);
    const readWall = async (connection = db) => {
      const wall = await connection.prepare(`SELECT COALESCE((SELECT complaint_voice_enabled
        FROM common_monitor_display WHERE id='main'), false) AS "voiceEnabled", clock_timestamp() AS "polledAt"`)
        .first<{ voiceEnabled: boolean; polledAt: Date }>();
      if (!wall) throw new Error("Could not read the complaint wall state.");
      return { voiceEnabled: wall.voiceEnabled, polledAt: wall.polledAt.toISOString() };
    };
    const conditions: string[] = [];
    const filters: (string | number | number[])[] = [];
    let targets: ReadonlyMap<string, { clientId: string; screenId: string }>;
    if (settings.mode === "pilot") {
      const { rows: screens } = await pool.query<{ id: string }>(
        `SELECT e.id FROM entities e JOIN clients c ON c.id=e.client_id
         WHERE e.client_id='sephora' AND e.type='screen' AND c.archived_at IS NULL AND e.id=ANY($1::text[])`,
        [[...settings.screenMap.values()]],
      );
      const screenIds = new Set(screens.map(screen => screen.id));
      const mappings = [...settings.screenMap].filter(([, screenId]) => screenIds.has(screenId));
      targets = new Map(mappings.map(([sourceId, screenId]) => [
        `${settings.sourceClientId}:${settings.sourceStoreId}:${sourceId}`, { clientId: "sephora", screenId },
      ]));
      conditions.push("source_client_id=$1", "source_store_id=$2", "source_screen_id=ANY($3::bigint[])");
      filters.push(settings.sourceClientId, settings.sourceStoreId, mappings.map(([sourceId]) => sourceId));
    } else {
      targets = settings.screenMap;
    }

    const scope = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const liveTail = async (connection = db) => (await connection.prepare(
      `SELECT id::text AS cursor, event_id::text AS anchor FROM complaint_alerts ${scope} ORDER BY id DESC LIMIT 1`,
    ).bind(...filters).first<{ cursor: string; anchor: string }>()) ?? { cursor: "0", anchor: null };
    if (after === null) {
      // A newly opened monitor starts at the live end without replaying past alerts.
      const start = async (connection = db) => {
        const wall = await readWall(connection);
        const tail = await liveTail(connection);
        return { alerts: [], cursor: tail.cursor, voiceEnabled: wall.voiceEnabled,
          ...(track && { anchor: tail.anchor, polledAt: wall.polledAt }) };
      };
      const initial = track ? await db.transaction(async connection => {
        // Read the cutoff and the visible tail at the same boundary between receipt commits.
        await connection.prepare("SELECT pg_advisory_xact_lock_shared(?::bigint)").bind(complaintReceiptLock).run();
        return start(connection);
      }) : await start();
      return Response.json(initial, { headers });
    }
    const { voiceEnabled, polledAt } = await readWall();
    let reset = false;
    if (track && anchor) {
      const current = await pool.query("SELECT 1 FROM complaint_alerts WHERE id=$1::bigint AND event_id=$2::uuid", [after, anchor]);
      reset = !current.rowCount;
    }
    // An empty feed has no anchor to invalidate when older receipts are restored.
    const cutoff = reset || recovering || (track && after === "0") ? since : null;
    const recoveryTail = cutoff ? await liveTail() : null;
    const where = [...conditions], values = [...filters];
    if (cutoff) {
      values.push(cutoff);
      where.push(`received_at >= $${values.length}::timestamptz`);
    }
    // Recovery pages advance by ID while the previous page's anchor still exists.
    if (!cutoff || (recovering && !reset)) {
      values.push(after);
      where.push(`id>$${values.length}::bigint`);
    }
    const { rows } = await pool.query<ComplaintRow>(
      `SELECT id::text AS cursor,event_id AS "eventId",priority,client_name AS "clientName",store_name AS "storeName",
        screen_name AS "screenName",issue_label AS "issueLabel",
        concat_ws(':',source_client_id,source_store_id,source_screen_id) AS "mappingKey"
        FROM complaint_alerts WHERE ${where.join(" AND ")} ORDER BY id LIMIT ${batchSize}`,
      values,
    );
    const alerts = rows.map(({ mappingKey, ...alert }) => {
      const target = targets.get(mappingKey);
      return target ? { ...alert, target } : alert;
    });
    const last = alerts.at(-1);
    const fullBatch = rows.length === batchSize;
    let position = last ? { cursor: last.cursor, anchor: last.eventId } : { cursor: after, anchor };
    // Once recovery catches up, move past any restored rows skipped by the receipt filter.
    if (recoveryTail && !fullBatch && ((reset && !last) || BigInt(recoveryTail.cursor) > BigInt(position.cursor))) {
      position = recoveryTail;
    }
    // Keep the cutoff while waiting for the first committed receipt or draining a full batch.
    const keepCutoff = position.cursor === "0" || fullBatch;
    return Response.json({ alerts, cursor: position.cursor, voiceEnabled,
      ...(track && { anchor: position.anchor, polledAt: keepCutoff ? since : polledAt,
        ...(reset && { reset: true }), ...(cutoff && fullBatch && { recovering: true }) }),
    }, { headers });
  } catch (error) { return requestFailure(error); }
}
