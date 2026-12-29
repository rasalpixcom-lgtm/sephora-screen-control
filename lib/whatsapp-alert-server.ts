import { activeClientId, activeWorkspace, runWithWorkspace } from "./client-workspace";
import { alertSettingsChangedCode } from "./email-alert-shared";
import { withAlertWorkerSlot, withCurrentWorkerWorkspace } from "./client-worker-scope";
import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { getPool, ServerDatabase } from "./database";
import { onSignToken } from "./onsign-embed";
import { previewSourceFingerprint } from "./preview-incidents";
import { RESULT_MAX_AGE_MS } from "./preview-health";
import type { AlertMailRow } from "./alert-mail";
import { WHATSAPP_REPORT_MAX_SCREENS } from "./whatsapp-alert-shared";
import type { WhatsAppAlertSettings, WhatsAppAlertSnapshot } from "./whatsapp-alert-shared";
import { sendWhatsAppMessage, WhatsAppSendError, whatsAppSender, type WhatsAppMessage } from "./whatsapp-message";
export class WhatsAppServiceError extends Error {
  constructor(message:string,public status=400,public code?:typeof alertSettingsChangedCode){super(message);}
}
type WriteLock = (db: ServerDatabase) => Promise<void>;
type SettingsRow={enabled:boolean;threshold_minutes:number;grouping_minutes:number;recovery_email:boolean;recovery_enabled_at:Date|null;recipients:string[];revision:string;updated_at:Date};
type DeliverySettings = WhatsAppAlertSettings & { recoveryEnabledAt: Date | null };
type Row=AlertMailRow&{id:string;liveUrl:string|null;fingerprint:string;status:string|null;stateFingerprint:string|null;stateCheckedAt:Date|null;resolutionReason:string|null;newerIncident:boolean};
type Job={id:string;recipient:string;kind:WhatsAppMessage["kind"];incident_ids:string[]};
type Sender=(message:WhatsAppMessage)=>Promise<{providerId:string|null}>;
type SourceSelection = "open" | string[] | { settings: DeliverySettings; now: Date };
const settingsFrom=(row:SettingsRow):WhatsAppAlertSettings=>({enabled:row.enabled,thresholdMinutes:row.threshold_minutes,groupingMinutes:row.grouping_minutes,recoveryEmail:row.recovery_email,recipients:row.recipients,revision:row.revision,updatedAt:row.updated_at.toISOString()});
async function settingsRow(client:PoolClient,lock=false){
  const row=(await client.query<SettingsRow>(`SELECT * FROM whatsapp_alert_settings WHERE client_id=$1 AND id='main'${lock ? " FOR SHARE" : ""}`,[activeClientId()])).rows[0];
  if(!row)throw new WhatsAppServiceError("WhatsApp alert settings are unavailable.",503);
  return row;
}
async function settingsFor(client:PoolClient,lock=false):Promise<DeliverySettings>{
  const row = await settingsRow(client, lock);
  return { ...settingsFrom(row), recoveryEnabledAt: row.recovery_enabled_at };
}
const newerIncidentSql = `EXISTS (
  SELECT 1 FROM preview_incident newer WHERE newer.screen_id=i.screen_id AND newer.started_at>i.resolved_at
)`;

async function sources(client: PoolClient, selection: SourceSelection): Promise<Row[]> {
  const open = "i.resolved_at IS NULL";
  const openForScheduling = `${open} AND i.id NOT IN (
    SELECT outage.incident_id FROM whatsapp_alert_queue outage
    JOIN preview_incident active ON active.id=outage.incident_id AND active.resolved_at IS NULL
    WHERE outage.kind='unavailable' AND outage.recipient=ANY($1::text[])
      AND outage.status NOT IN ('pending','cancelled')
    GROUP BY outage.incident_id
    HAVING count(*)=cardinality($1::text[])
  )`;
  const recoverable = `i.resolution_reason='recovered' AND i.resolved_at <= $4
    AND ps.status='available' AND ps.source_fingerprint=i.source_fingerprint AND ps.last_checked_at BETWEEN $3 AND $4
    AND NOT ${newerIncidentSql}
    AND (
      (($2::timestamptz IS NULL OR i.resolved_at >= $2::timestamptz) AND EXISTS (
        SELECT 1 FROM whatsapp_alert_queue outage
        WHERE outage.incident_id=i.id AND outage.kind='unavailable' AND outage.status='accepted' AND outage.recipient=ANY($1::text[])
          AND NOT EXISTS (SELECT 1 FROM whatsapp_alert_queue recovery WHERE recovery.incident_id=i.id
            AND recovery.recipient=outage.recipient AND recovery.kind='recovery')
      ))
      OR EXISTS (
        SELECT 1 FROM whatsapp_alert_queue recovery
        JOIN whatsapp_alert_queue outage ON outage.incident_id=recovery.incident_id AND outage.recipient=recovery.recipient
          AND outage.kind='unavailable' AND outage.status='accepted'
        WHERE recovery.incident_id=i.id AND recovery.kind='recovery' AND recovery.status='pending' AND recovery.recipient=ANY($1::text[])
      )
    )`;
  let where = open;
  const params: (string[] | Date | null)[] = [];
  if (Array.isArray(selection)) {
    where = "i.id=ANY($1::text[])";
    params.push(selection);
  } else if (selection !== "open") {
    const { settings, now } = selection;
    where = openForScheduling;
    params.push(settings.recipients);
    // Pending recoveries retain their eligibility across changes to the cutoff. Scheduled jobs are looked up by ID.
    if (settings.recoveryEmail) {
      where = `(${openForScheduling}) OR (${recoverable})`;
      params.push(settings.recoveryEnabledAt, new Date(now.getTime() - RESULT_MAX_AGE_MS), now);
    }
  }
  const newerIncident = Array.isArray(selection) ? newerIncidentSql : "false";
  const { rows } = await client.query<Row>(`SELECT i.id,s.live_url AS "liveUrl",i.source_fingerprint AS fingerprint,
    s.name AS "screenName",l.name AS "locationName",r.name AS "regionName",c.name AS "countryName",
    i.started_at AS "startedAt",i.last_checked_at AS "lastCheckedAt",i.resolved_at AS "resolvedAt",
    i.resolution_reason AS "resolutionReason",ps.status,ps.source_fingerprint AS "stateFingerprint",
    ps.last_checked_at AS "stateCheckedAt",${newerIncident} AS "newerIncident"
    FROM preview_incident i JOIN entities s ON s.id=i.screen_id AND s.type='screen'
    JOIN entities l ON l.id=s.parent_id AND l.type='store' JOIN entities r ON r.id=l.parent_id AND r.type='region'
    JOIN entities c ON c.id=r.parent_id AND c.type='country' LEFT JOIN preview_screen_state ps ON ps.screen_id=s.id
    WHERE ${where}`, params);
  return rows.map(row=>({...row,startedAt:new Date(row.startedAt).toISOString(),lastCheckedAt:new Date(row.lastCheckedAt).toISOString(),resolvedAt:row.resolvedAt?new Date(row.resolvedAt).toISOString():null}));
}
function fresh(row:Row,now:Date,recovery=false){
  const token=row.liveUrl?onSignToken(row.liveUrl):null;
  const checked=row.stateCheckedAt?.getTime();
  return !!token&&previewSourceFingerprint(token)===row.fingerprint&&row.stateFingerprint===row.fingerprint
    && checked!==undefined&&checked<=now.getTime()&&checked>=now.getTime()-RESULT_MAX_AGE_MS
    && Date.parse(row.startedAt)<=now.getTime()
    && (recovery?!row.newerIncident&&row.resolutionReason==="recovered"&&!!row.resolvedAt&&Date.parse(row.resolvedAt)<=now.getTime()&&row.status==="available":!row.resolvedAt&&row.status==="unavailable");
}
function preview(settings:WhatsAppAlertSettings,rows:Row[]){
  return {screenCount:rows.length,recipientCount:settings.recipients.length,confirmationToken:crypto.createHash("sha256").update(JSON.stringify({revision:settings.revision,ids:rows.map(row=>row.id).sort()})).digest("hex")};
}
export async function whatsappSnapshot():Promise<WhatsAppAlertSnapshot>{
  const client=await getPool().connect();try{return {settings:settingsFrom(await settingsRow(client)),sender:whatsAppSender(),deliveries:(await client.query('SELECT id,recipient,kind,status,screen_count AS "screenCount",queued_at AS "startedAt",error_code AS "errorCode",provider_id AS "providerId" FROM whatsapp_alert_delivery ORDER BY queued_at DESC,id DESC LIMIT 10')).rows};}finally{client.release();}
}
export async function saveWhatsAppSettings(settings:WhatsAppAlertSettings,actor:string,lock?:WriteLock){
  if(settings.enabled&&!whatsAppSender().configured)throw new WhatsAppServiceError("Configure UltraMsg on the server before enabling WhatsApp alerts.");
  const client=await getPool().connect();try{
    await client.query("BEGIN");
    const { rows: [previous] } = await client.query<Pick<SettingsRow,"recipients">>(
      "SELECT recipients FROM whatsapp_alert_settings WHERE client_id=$1 AND id='main' FOR UPDATE", [activeClientId()]);
    await lock?.(new ServerDatabase(client));
    const updated=(await client.query<Pick<SettingsRow,"recovery_enabled_at">>(`UPDATE whatsapp_alert_settings SET enabled=$1,threshold_minutes=$2,grouping_minutes=$3,recovery_email=$4,recipients=$5,revision=$6,updated_at=now(),
      recovery_enabled_at=CASE WHEN $1 AND $4 AND enabled AND recovery_email THEN COALESCE(recovery_enabled_at,updated_at) END
      WHERE client_id=$7 AND id='main' AND revision=$8 RETURNING recovery_enabled_at`,[settings.enabled,settings.thresholdMinutes,settings.groupingMinutes,settings.recoveryEmail,JSON.stringify(settings.recipients),crypto.randomUUID(),activeClientId(),settings.revision])).rows[0];
    if(!updated)throw new WhatsAppServiceError("Settings changed in another window. Reload and try again.",409);
    const removed = previous?.recipients.filter(number => !settings.recipients.includes(number)) ?? [];
    if (removed.length) {
      // Persist removal before a number can be added again. Keep any claimed delivery's link so its outcome can still be recorded.
      await client.query(`WITH cancelled_jobs AS (
        UPDATE whatsapp_alert_delivery SET status='cancelled',finished_at=clock_timestamp()
        WHERE status='pending' AND recipient=ANY($1::text[]) RETURNING id
      )
      UPDATE whatsapp_alert_queue q SET status='cancelled',retry_at=NULL,
        delivery_id=CASE WHEN q.status='scheduled' AND q.delivery_id NOT IN (SELECT id FROM cancelled_jobs) THEN q.delivery_id END,
        attempts=CASE WHEN q.status='scheduled' AND q.delivery_id IN (SELECT id FROM cancelled_jobs)
          THEN GREATEST(0,q.attempts-1) ELSE q.attempts END
      WHERE q.status IN ('pending','scheduled') AND q.recipient=ANY($1::text[])`, [removed]);
    }
    await client.query("INSERT INTO activity_log(id,action,entity_type,entity_name,actor,created_at) VALUES($1,'Updated WhatsApp alert settings','settings','WhatsApp alerts',$2,$3)",[crypto.randomUUID(),actor,new Date().toISOString()]);
    // Set the cutoff just before commit so a save that waits cannot backdate recovery alerts.
    if(settings.enabled && settings.recoveryEmail && !updated.recovery_enabled_at){
      await client.query("UPDATE whatsapp_alert_settings SET recovery_enabled_at=clock_timestamp() WHERE client_id=$1 AND id='main'",[activeClientId()]);
    }
    await client.query("COMMIT");
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
export async function previewWhatsAppManual(options:{now?:Date;revision?:string}={}){
  const client=await getPool().connect();try{
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const settings=await settingsFor(client);
    if (options.revision !== undefined && options.revision!==settings.revision) {
      throw new WhatsAppServiceError("WhatsApp settings changed. Review the current settings and try again.",409,alertSettingsChangedCode);
    }
    const candidates = await sources(client,"open");
    const now = options.now ?? new Date();
    const result=preview(settings,candidates.filter(row=>fresh(row,now)));
    await client.query("COMMIT");return result;
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
async function insertJob(client:PoolClient,kind:Job["kind"],recipient:string,ids:string[],batchId:string,now:Date){
  const id=crypto.randomUUID();
  await client.query("INSERT INTO whatsapp_alert_delivery(id,batch_id,recipient,kind,incident_ids,screen_count,queued_at) VALUES($1,$2,$3,$4,$5,$6,$7)",[id,batchId,recipient,kind,JSON.stringify(ids),ids.length,now]);return id;
}
export async function queueWhatsAppSend(kind:"test"|"manual",confirmationToken?:string,options:{now?:Date;lock?:WriteLock;revision?:string}={}){
  if(!whatsAppSender().configured)throw new WhatsAppServiceError("Configure the UltraMsg instance and token on the server first.");
  const client=await getPool().connect();try{
    await client.query("BEGIN");await client.query(`SELECT pg_advisory_xact_lock(724021,hashtext('${activeClientId()}'))`);
    // Match settings saves' lock order before checking the account and inserting jobs.
    const settings=await settingsFor(client,true);
    await options.lock?.(new ServerDatabase(client));
    if (kind==="test" && options.revision !== undefined && options.revision!==settings.revision) {
      throw new WhatsAppServiceError("WhatsApp settings changed. Review the current settings and try again.",409,alertSettingsChangedCode);
    }
    if(!settings.recipients.length)throw new WhatsAppServiceError("Save at least one WhatsApp number first.");
    if((await client.query("SELECT id FROM whatsapp_alert_delivery WHERE kind=$1 AND queued_at>$2::timestamptz-interval '60 seconds' LIMIT 1",[kind,options.now ?? new Date()])).rowCount)throw new WhatsAppServiceError("Wait 60 seconds before sending this message again.",429);
    const candidates = kind==="manual" ? await sources(client,"open") : [];
    const now = options.now ?? new Date();
    const rows=candidates.filter(row=>fresh(row,now));
    if(kind==="manual"&&preview(settings,rows).confirmationToken!==confirmationToken)throw new WhatsAppServiceError("Screens or recipients changed. Review the counts and try again.",409);
    if(kind==="manual"&&!rows.length)throw new WhatsAppServiceError("No current confirmed unavailable previews to send.");
    if(kind==="manual"&&rows.length>WHATSAPP_REPORT_MAX_SCREENS)throw new WhatsAppServiceError("PDF reports support up to 5,000 screens. Narrow the report in Reports instead.");
    const batchId=crypto.randomUUID();
    for(const number of settings.recipients)await insertJob(client,kind,number,rows.map(row=>row.id),batchId,now);
    await client.query("COMMIT");return {status:"queued",screenCount:rows.length,recipientCount:settings.recipients.length};
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
async function scheduleAutomatic(client:PoolClient,settings:DeliverySettings,requestedAt?:Date){
  if(!settings.enabled||!settings.recipients.length)return;
  await client.query(`UPDATE whatsapp_alert_queue q SET status='cancelled' FROM preview_incident i
    WHERE q.incident_id=i.id AND q.status='pending' AND (q.recipient<>ALL($1::text[])
      OR (q.kind='unavailable' AND i.resolved_at IS NOT NULL)
      OR (q.kind='recovery' AND ${newerIncidentSql}))`, [settings.recipients]);
  const rows = await sources(client, { settings, now: requestedAt ?? new Date() });
  if (!rows.length) return;
  const byId = new Map(rows.map(row => [row.id, row]));
  const openIds = rows.filter(row => !row.resolvedAt).map(row => row.id);
  const recoveryIds = rows.filter(row => row.resolvedAt).map(row => row.id);
  const existing = (await client.query<{incident_id:string;recipient:string;kind:string;status:string}>(`
    SELECT incident_id,recipient,kind,status FROM whatsapp_alert_queue
    WHERE recipient=ANY($1::text[]) AND (
      (incident_id=ANY($2::text[]) AND kind='unavailable')
      OR (incident_id=ANY($3::text[]) AND (kind='recovery' OR status='accepted'))
    )`, [settings.recipients, openIds, recoveryIds])).rows;
  const now = requestedAt ?? new Date();
  const prior=new Map(existing.map(item=>[`${item.incident_id}:${item.recipient}:${item.kind}`,item.status]));
  const additions:Array<{id:string;incident_id:string;recipient:string;kind:string}>=[];
  for(const row of rows)for(const number of settings.recipients){
    const kind=row.resolvedAt?"recovery":"unavailable";
    const previous=prior.get(`${row.id}:${number}:${kind}`);
    if((previous&&!(kind==="unavailable"&&previous==="cancelled"))||!fresh(row,now,kind==="recovery"))continue;
    if(kind==="unavailable"&&Date.parse(row.startedAt)>now.getTime()-settings.thresholdMinutes*60000)continue;
    if(kind==="recovery"){
      if(!settings.recoveryEmail)continue;
      const accepted=prior.get(`${row.id}:${number}:unavailable`)==="accepted";
      if(!accepted||(settings.recoveryEnabledAt && Date.parse(row.resolvedAt!)<settings.recoveryEnabledAt.getTime()))continue;
    }
    additions.push({id:crypto.randomUUID(),incident_id:row.id,recipient:number,kind});
  }
  if(additions.length)await client.query("INSERT INTO whatsapp_alert_queue AS queue(id,incident_id,recipient,kind,queued_at) SELECT id,incident_id,recipient,kind,$2 FROM jsonb_to_recordset($1::jsonb) AS candidates(id text,incident_id text,recipient text,kind text) ON CONFLICT(incident_id,kind,recipient) DO UPDATE SET status='pending',queued_at=EXCLUDED.queued_at,retry_at=NULL,attempts=0,delivery_id=NULL WHERE queue.status='cancelled' AND EXCLUDED.kind='unavailable'",[JSON.stringify(additions),now]);
  const due=(await client.query<{id:string;incident_id:string;queued_at:Date;recipient:string;kind:string}>("SELECT id,incident_id,queued_at,recipient,kind FROM whatsapp_alert_queue WHERE recipient=ANY($1::text[]) AND incident_id=ANY($2::text[]) AND status='pending' AND (retry_at IS NULL OR retry_at<=$3) ORDER BY queued_at,id",[settings.recipients,rows.map(row=>row.id),now])).rows;
  const grouped=new Map<string,typeof due>();
  for(const item of due){
    const row=byId.get(item.incident_id);if(!row||!fresh(row,now,item.kind==="recovery")||(item.kind==="unavailable"&&Date.parse(row.startedAt)>now.getTime()-settings.thresholdMinutes*60000))continue;
    const key=`${item.recipient}:${item.kind}`,items=grouped.get(key)||[];items.push(item);grouped.set(key,items);
  }
  for(const number of settings.recipients)for(const kind of ["unavailable","recovery"] as const){
    if(kind==="recovery"&&!settings.recoveryEmail)continue;
    const pending=(grouped.get(`${number}:${kind}`)||[]).slice(0,WHATSAPP_REPORT_MAX_SCREENS);
    if(!pending.length||pending[0].queued_at.getTime()+settings.groupingMinutes*60000>now.getTime())continue;
    const id=await insertJob(client,kind,number,pending.map(item=>item.incident_id),crypto.randomUUID(),now);
    await client.query("UPDATE whatsapp_alert_queue SET status='scheduled',delivery_id=$2,attempts=attempts+1 WHERE id=ANY($1::text[])",[pending.map(item=>item.id),id]);
  }
}
async function claimJob(client: PoolClient, job: Job, requestedAt?: Date) {
  await client.query("BEGIN");
  try {
    // A settings save and the send claim are serialized. Release the lock before contacting the provider.
    const settings = await settingsFor(client, true);
    const recovery = job.kind === "recovery";
    const automatic = recovery || job.kind === "unavailable";
    const sourceRows = job.kind === "test" ? [] : await sources(client, job.incident_ids);
    // A preview can age out while the settings lock or the source read is waiting.
    const now = requestedAt ?? new Date();
    const cutoff = now.getTime() - settings.thresholdMinutes * 60000;
    const rows = sourceRows
      .filter(row => fresh(row, now, recovery) && (job.kind !== "unavailable" || Date.parse(row.startedAt) <= cutoff));
    const ids = rows.map(row => row.id);
    const recipientSaved = settings.recipients.includes(job.recipient);
    const allowed = recipientSaved && (!automatic || (settings.enabled && (!recovery || settings.recoveryEmail)));
    let groupingFinished = true;
    if (automatic && allowed && ids.length) {
      // A scheduled delivery can wait several ticks. Start its current window at the first still-eligible incident.
      const { rows: [timing] } = await client.query<{ earliest: Date | null }>(`SELECT MIN(queued_at) AS earliest
        FROM whatsapp_alert_queue WHERE recipient=$1 AND kind=$2 AND incident_id=ANY($3::text[])
          AND delivery_id=$4 AND status='scheduled'`, [job.recipient, job.kind, ids, job.id]);
      groupingFinished = timing.earliest !== null && timing.earliest.getTime() + settings.groupingMinutes * 60000 <= now.getTime();
    }
    const releaseUnsent = (ids: string[], status: "pending" | "cancelled" = "pending") => client.query(`UPDATE whatsapp_alert_queue
      SET status=$3,delivery_id=NULL,attempts=GREATEST(0,attempts-1),retry_at=CASE WHEN $3='pending' THEN retry_at END
      WHERE delivery_id=$1 AND status='scheduled' AND incident_id<>ALL($2::text[])`, [job.id, ids, status]);
    if (!allowed || !groupingFinished || (job.kind !== "test" && !rows.length)) {
      const cancelled = await client.query(
        "UPDATE whatsapp_alert_delivery SET status='cancelled',finished_at=$2 WHERE id=$1 AND status='pending'", [job.id, now],
      );
      if (cancelled.rowCount && automatic) await releaseUnsent([], recipientSaved ? "pending" : "cancelled");
      await client.query("COMMIT");
      return null;
    }
    const claimed = await client.query(`UPDATE whatsapp_alert_delivery
      SET status='sending',screen_count=$2,incident_ids=$3 WHERE id=$1 AND status='pending'`, [job.id, ids.length, JSON.stringify(ids)]);
    // Keep checks that aged out eligible without retrying rows the provider may already have received.
    if (claimed.rowCount && automatic && ids.length !== job.incident_ids.length) await releaseUnsent(ids);
    await client.query("COMMIT");
    return claimed.rowCount ? { rows, now } : null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
async function deliverJob(client:PoolClient,job:Job,requestedAt:Date|undefined,send:Sender){
  const claim=await claimJob(client,job,requestedAt);
  if(!claim)return;
  const {rows,now}=claim;
  // Do not serialize private links/fingerprints into the provider request.
  let status="accepted",errorCode:string|null=null,providerId:string|null=null;
  try{const publicRows=rows.map(({screenName,locationName,regionName,countryName,startedAt,lastCheckedAt,resolvedAt})=>({screenName,locationName,regionName,countryName,startedAt,lastCheckedAt,resolvedAt}));providerId=(await send({kind:job.kind,recipient:job.recipient,rows:publicRows,generatedAt:now,referenceId:job.id})).providerId;}
  catch(error){const failure=error instanceof WhatsAppSendError?error:new WhatsAppSendError("uncertain",true);status=failure.uncertain?"uncertain":"failed";errorCode=failure.code;}
  await client.query("BEGIN");try{
    await client.query("UPDATE whatsapp_alert_delivery SET status=$2,error_code=$3,provider_id=$4,finished_at=$5 WHERE id=$1",[job.id,status,errorCode,providerId,now]);
    if(status==="accepted"||status==="uncertain")await client.query("UPDATE whatsapp_alert_queue SET status=$2 WHERE delivery_id=$1 AND status IN ('scheduled','cancelled')",[job.id,status]);
    else await client.query("UPDATE whatsapp_alert_queue SET status='pending',retry_at=$2::timestamptz+make_interval(mins=>LEAST(60,CAST(power(2,LEAST(attempts-1,6)) AS integer))) WHERE delivery_id=$1 AND status='scheduled'",[job.id,now]);
    await client.query("COMMIT");
  }catch(error){await client.query("ROLLBACK");throw error;}
}
export async function processWhatsAppAlerts(options:{now?:Date;send?:Sender;manualOnly?:boolean}={}){
  const client=await getPool(activeClientId(),"alert-delivery").connect();let locked=false;
  try{
    locked=(await client.query(`SELECT pg_try_advisory_lock(724022,hashtext('${activeClientId()}')) AS locked`)).rows[0].locked;if(!locked)return;
    await client.query("UPDATE whatsapp_alert_delivery SET status='uncertain',error_code='uncertain',finished_at=now() WHERE status='sending' AND (NOT $1::boolean OR kind IN ('test','manual'))",[options.manualOnly ?? false]);
    if (!options.manualOnly) {
      await client.query("UPDATE whatsapp_alert_queue q SET status='uncertain' FROM whatsapp_alert_delivery d WHERE q.delivery_id=d.id AND q.status IN ('scheduled','cancelled') AND d.status='uncertain'");
    }
    if(!whatsAppSender().configured)return;
    if (!options.manualOnly) {
      await client.query("BEGIN");
      try{
        await scheduleAutomatic(client,await settingsFor(client,true),options.now);
        await client.query("COMMIT");
      }catch(error){await client.query("ROLLBACK");throw error;}
    }
    const jobs=(await client.query<Job>("SELECT id,recipient,kind,incident_ids FROM whatsapp_alert_delivery WHERE status='pending' AND (NOT $1::boolean OR kind IN ('test','manual')) ORDER BY queued_at,id LIMIT 3",[options.manualOnly ?? false])).rows;
    // Three independent recipients per tick; each DB transaction stays sequential.
    for(const job of jobs)await deliverJob(client,job,options.now,options.send||sendWhatsAppMessage);
  }finally{try{if(locked)await client.query(`SELECT pg_advisory_unlock(724022,hashtext('${activeClientId()}'))`);}finally{client.release(true);}}
}
const shared=globalThis as typeof globalThis&{pixcomWhatsAppWorkers?:Set<string>};
function startWhatsAppAlertWorkerInScope(){
  const workers=shared.pixcomWhatsAppWorkers??=new Set();
  const clientId = activeClientId();
  if(workers.has(clientId)||process.env.WHATSAPP_ALERT_WORKER_DISABLED==="true")return;
  workers.add(clientId);let reported=false;
  const tick=async()=>{
    if (process.env.WHATSAPP_ALERT_WORKER_DISABLED === "true") { workers.delete(clientId); return; }
    try {
      const ran = await withAlertWorkerSlot(async () => {
        if (process.env.WHATSAPP_ALERT_WORKER_DISABLED === "true") return;
        return withCurrentWorkerWorkspace(async () => {
          await processWhatsAppAlerts({manualOnly:true});
          return true;
        });
      });
      if (!ran) { workers.delete(clientId); return; }
      reported=false;
    } catch {if(!reported)console.error("WhatsApp alert worker unavailable");reported=true;}
    const timer=setTimeout(tick,10000);timer.unref();
  };void tick();
}

export function startWhatsAppAlertWorker() { return runWithWorkspace(activeWorkspace(), startWhatsAppAlertWorkerInScope); }
