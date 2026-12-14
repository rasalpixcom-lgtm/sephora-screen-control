import { activeClientId, activeWorkspace, runWithWorkspace } from "./client-workspace";
import { withAlertWorkerSlot, withCurrentWorkerWorkspace } from "./client-worker-scope";
import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { getPool, ServerDatabase } from "./database";
import { onSignToken } from "./onsign-stream";
import { previewSourceFingerprint } from "./preview-incidents";
import { RESULT_MAX_AGE_MS } from "./preview-health";
import { alertSender, AlertMailError, sendAlertMail, type AlertMail, type AlertMailRow, type MailResult } from "./alert-mail";
import { alertSettingsChangedCode, type EmailAlertSettings, type EmailAlertSnapshot, type ManualAlertPreview } from "./email-alert-shared";

export class EmailAlertServiceError extends Error {
  constructor(message:string,public status=400,public code?:typeof alertSettingsChangedCode){super(message);}
}
type WriteLock = (db: ServerDatabase) => Promise<void>;
type SettingsRow={enabled:boolean;threshold_minutes:number;grouping_minutes:number;recovery_email:boolean;recovery_enabled_at:Date|null;recipients:string[];revision:string;updated_at:Date};
type DeliverySettings = EmailAlertSettings & { recoveryEnabledAt: Date | null };
type IncidentRow=AlertMailRow & {id:string;screenId:string;sourceFingerprint:string;liveUrl:string|null;resolutionReason:string|null;previewStatus:string|null;stateFingerprint:string|null;stateCheckedAt:string|null;recoveryQueuedAt:string|null;outageAcceptedRecipients:string[]|null;newerIncident:boolean;queueId:string|null};
const settingsFrom=(row:SettingsRow):EmailAlertSettings=>({enabled:row.enabled,thresholdMinutes:row.threshold_minutes,groupingMinutes:row.grouping_minutes,recoveryEmail:row.recovery_email,recipients:row.recipients,revision:row.revision,updatedAt:row.updated_at.toISOString()});
async function settingsRow(client:PoolClient, lock = false) {
  const row=(await client.query<SettingsRow>(`SELECT * FROM email_alert_settings WHERE client_id=$1 AND id='main'${lock ? " FOR SHARE" : ""}`,[activeClientId()])).rows[0];
  if (!row) throw new EmailAlertServiceError("Email alert settings are unavailable.",503);
  return row;
}
async function settingsFor(client:PoolClient, lock = false):Promise<DeliverySettings> {
  const row = await settingsRow(client, lock);
  return { ...settingsFrom(row), recoveryEnabledAt: row.recovery_enabled_at };
}
export async function emailAlertSnapshot():Promise<EmailAlertSnapshot> {
  const client=await getPool().connect();
  try {
    const settings= settingsFrom(await settingsRow(client));
    const deliveries=(await client.query("SELECT id,kind,status,screen_count AS \"screenCount\",started_at AS \"startedAt\",finished_at AS \"finishedAt\",error_code AS \"errorCode\" FROM email_alert_delivery ORDER BY started_at DESC,id DESC LIMIT 10")).rows;
    return {settings,sender:alertSender(),deliveries};
  } finally {client.release();}
}
export async function saveEmailAlertSettings(settings:EmailAlertSettings,actor:string,lock?:WriteLock) {
  if (settings.enabled && !alertSender().configured) throw new EmailAlertServiceError("Configure the Gmail sender on the server before enabling alerts.");
  const client=await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM email_alert_settings WHERE client_id=$1 AND id='main' FOR UPDATE", [activeClientId()]);
    await lock?.(new ServerDatabase(client));
    const updated=(await client.query<Pick<SettingsRow,"recovery_enabled_at">>(`UPDATE email_alert_settings SET enabled=$1,threshold_minutes=$2,grouping_minutes=$3,recovery_email=$4,recipients=$5,revision=$6,updated_at=now(),
      recovery_enabled_at=CASE WHEN $1 AND $4 AND enabled AND recovery_email THEN COALESCE(recovery_enabled_at,updated_at) END
      WHERE client_id=$7 AND id='main' AND revision=$8 RETURNING recovery_enabled_at`,[settings.enabled,settings.thresholdMinutes,settings.groupingMinutes,settings.recoveryEmail,JSON.stringify(settings.recipients),crypto.randomUUID(),activeClientId(),settings.revision])).rows[0];
    if (!updated) throw new EmailAlertServiceError("Settings changed in another window. Reload and try again.",409);
    // A running SMTP attempt keeps its claimed envelope. Remove deleted recipients from future attempts.
    await client.query(`WITH progress AS (
      SELECT id, COALESCE((SELECT jsonb_agg(address ORDER BY position)
        FROM jsonb_array_elements_text(pending_recipients) WITH ORDINALITY AS recipient(address,position)
        WHERE lower(address)=ANY($1::text[])), '[]'::jsonb) AS retained
      FROM email_alert_queue WHERE status IN ('pending','sending') AND pending_recipients IS NOT NULL
    ) UPDATE email_alert_queue q SET pending_recipients=progress.retained,
      status=CASE WHEN q.status='pending' AND progress.retained='[]'::jsonb THEN 'cancelled' ELSE q.status END
      FROM progress WHERE q.id=progress.id AND q.pending_recipients IS DISTINCT FROM progress.retained`, [settings.recipients.map(address => address.toLowerCase())]);
    await client.query("INSERT INTO activity_log (id,action,entity_type,entity_name,actor,created_at) VALUES ($1,'Updated email alert settings','settings','Email alerts',$2,$3)",[crypto.randomUUID(),actor,new Date().toISOString()]);
    // Establish the cutoff after the save has finished waiting on locks and updating the queue.
    if (settings.enabled && settings.recoveryEmail && !updated.recovery_enabled_at) {
      await client.query("UPDATE email_alert_settings SET recovery_enabled_at=clock_timestamp() WHERE client_id=$1 AND id='main'",[activeClientId()]);
    }
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;} finally {client.release();}
}
const outageAcceptedRecipientsSql = "COALESCE(oq.accepted_recipients, CASE WHEN oq.status='sent' AND od.status='sent' THEN od.recipients END)";
const newerIncidentSql = "EXISTS(SELECT 1 FROM preview_incident newer WHERE newer.screen_id=i.screen_id AND newer.started_at>i.resolved_at)";
const incidentSql=`SELECT i.id, i.screen_id AS "screenId", i.source_fingerprint AS "sourceFingerprint", s.live_url AS "liveUrl",
  s.name AS "screenName", l.name AS "locationName", r.name AS "regionName", c.name AS "countryName",
  i.started_at AS "startedAt", i.last_checked_at AS "lastCheckedAt", i.resolved_at AS "resolvedAt", i.resolution_reason AS "resolutionReason",
  ps.status AS "previewStatus", ps.source_fingerprint AS "stateFingerprint", ps.last_checked_at AS "stateCheckedAt", rq.queued_at AS "recoveryQueuedAt",
  ${outageAcceptedRecipientsSql} AS "outageAcceptedRecipients", ${newerIncidentSql} AS "newerIncident",
  CASE WHEN i.resolved_at IS NULL THEN oq.id ELSE rq.id END AS "queueId"
  FROM preview_incident i JOIN entities s ON s.id=i.screen_id AND s.type='screen'
  JOIN entities l ON l.id=s.parent_id AND l.type='store' JOIN entities r ON r.id=l.parent_id AND r.type='region'
  JOIN entities c ON c.id=r.parent_id AND c.type='country' LEFT JOIN preview_screen_state ps ON ps.screen_id=s.id
  LEFT JOIN email_alert_queue rq ON rq.incident_id=i.id AND rq.kind='recovery'
  LEFT JOIN email_alert_queue oq ON oq.incident_id=i.id AND oq.kind='unavailable'
  LEFT JOIN email_alert_delivery od ON od.id=oq.delivery_id`;
function normalized(row:IncidentRow):IncidentRow {
  return {...row,startedAt:new Date(row.startedAt).toISOString(),lastCheckedAt:new Date(row.lastCheckedAt).toISOString(),resolvedAt:row.resolvedAt?new Date(row.resolvedAt).toISOString():null,stateCheckedAt:row.stateCheckedAt?new Date(row.stateCheckedAt).toISOString():null};
}
function currentSource(row:IncidentRow) {
  const token=row.liveUrl?onSignToken(row.liveUrl):null;
  return !!token && previewSourceFingerprint(token)===row.sourceFingerprint;
}
function qualifies(row:IncidentRow,kind:"unavailable"|"recovery",settings:DeliverySettings,now:Date) {
  if (!currentSource(row)||!row.stateCheckedAt||row.stateFingerprint!==row.sourceFingerprint) return false;
  const checked=Date.parse(row.stateCheckedAt);
  if(checked>now.getTime()||checked<now.getTime()-RESULT_MAX_AGE_MS||Date.parse(row.startedAt)>now.getTime())return false;
  // Once qualified and queued, ordinary settings edits must not discard a recovery.
  if (kind==="recovery") return settings.recoveryEmail && !!row.outageAcceptedRecipients?.length && !row.newerIncident && row.resolutionReason==="recovered" && !!row.resolvedAt && Date.parse(row.resolvedAt)<=now.getTime() && (!settings.recoveryEnabledAt||!!row.recoveryQueuedAt||Date.parse(row.resolvedAt)>=settings.recoveryEnabledAt.getTime()) && row.previewStatus==="available" && row.stateFingerprint===row.sourceFingerprint && !!row.stateCheckedAt && Date.parse(row.stateCheckedAt)>=now.getTime()-RESULT_MAX_AGE_MS;
  return !row.resolvedAt && Date.parse(row.startedAt)<=now.getTime()-settings.thresholdMinutes*60000 && Date.parse(row.lastCheckedAt)>=now.getTime()-RESULT_MAX_AGE_MS && Date.parse(row.lastCheckedAt)<=now.getTime() && row.previewStatus==="unavailable" && row.stateFingerprint===row.sourceFingerprint;
}
type Sender=(mail:AlertMail)=>Promise<MailResult>;
type DeliveryStatus = "sent" | "partial" | "failed" | "uncertain";
const emailKeys = (recipients:string[]) => new Set(recipients.map(address => address.toLowerCase()));

function reportedOutcome(recipients:string[], result:MailResult) {
  const reportedAccepted=emailKeys(result.accepted), reportedRejected=emailKeys(result.rejected);
  const accepted=recipients.filter(address => reportedAccepted.has(address.toLowerCase()) && !reportedRejected.has(address.toLowerCase()));
  const rejected=recipients.filter(address => reportedRejected.has(address.toLowerCase()) && !reportedAccepted.has(address.toLowerCase()));
  return {accepted,rejected,uncertain:accepted.length+rejected.length!==recipients.length};
}

async function markInterruptedDeliveries(client:PoolClient) {
  // A prior sender crashed after claiming a delivery. Do not risk sending it twice.
  await client.query("UPDATE email_alert_delivery SET status='uncertain',error_code='uncertain',finished_at=now() WHERE status='sending'");
  await client.query("UPDATE email_alert_queue SET status='uncertain',pending_recipients='[]',retry_at=NULL WHERE status='sending'");
}
async function delivery(client:PoolClient,kind:AlertMail["kind"],selectedRecipients:string[],selected: {id:string;incident_id:string;queued_at:Date}[],requestedAt:Date|undefined,send:Sender,expectedRevision:string|undefined,lock?:WriteLock,confirmationToken?:string) {
  const id=crypto.randomUUID();
  let rows: IncidentRow[] = [];
  let queueIds: string[] = [];
  let recipients = selectedRecipients;
  let now: Date;
  await client.query("BEGIN");
  try {
    // Use the same settings-before-account lock order as settings saves.
    const settings = await settingsFor(client,true);
    if (expectedRevision !== undefined && settings.revision!==expectedRevision) {
      throw new EmailAlertServiceError("Email settings changed. Review the current settings and try again.",409,alertSettingsChangedCode);
    }
    await lock?.(new ServerDatabase(client));
    if(kind==="test"||kind==="manual") await markInterruptedDeliveries(client);
    if (kind === "manual") {
      const recent=(await client.query("SELECT id FROM email_alert_delivery WHERE kind='manual' AND started_at>$1::timestamptz-interval '60 seconds' LIMIT 1",[requestedAt ?? new Date()])).rowCount;
      if(recent) throw new EmailAlertServiceError("Wait 60 seconds before sending current alerts again.",429);
      ({ rows, now } = await currentManualRows(client,settings,requestedAt));
      if(manualPreview(settings,rows).confirmationToken!==confirmationToken) throw new EmailAlertServiceError("Screens or recipients changed. Review the current counts and try again.",409);
      if(!rows.length) throw new EmailAlertServiceError("No current confirmed unavailable previews to send.");
      if(rows.length>500) throw new EmailAlertServiceError("Manual emails support up to 500 screens. Download the complete report from Reports instead.");
    } else if (kind === "test") {
      now = requestedAt ?? new Date();
      recipients = settings.recipients;
      if (!recipients.length) throw new EmailAlertServiceError("Save at least one recipient before sending a test.");
      const recent=(await client.query("SELECT id FROM email_alert_delivery WHERE kind='test' AND started_at>$1::timestamptz-interval '60 seconds' LIMIT 1",[now])).rowCount;
      if(recent) throw new EmailAlertServiceError("Wait 60 seconds before sending another test email.",429);
    } else {
      // Recovery or a new outage can be recorded while this delivery waits on settings.
      const latest = await client.query<IncidentRow>(`${incidentSql} WHERE i.id=ANY($1::text[])`, [selected.map(item => item.incident_id)]);
      now = requestedAt ?? new Date();
      rows = latest.rows.map(normalized).filter(row => qualifies(row,kind,settings,now));
      const eligible = new Set(rows.map(row => row.id));
      const queued = selected.filter(item => eligible.has(item.incident_id));
      // The selection is in queue order. A dropped incident may have started the grouping window.
      if (!queued.length || queued[0].queued_at.getTime() + settings.groupingMinutes * 60000 > now.getTime()) {
        await client.query("COMMIT");
        return null;
      }
      queueIds = queued.map(item => item.id);
    }
    await client.query("INSERT INTO email_alert_delivery (id,kind,status,recipients,screen_count,started_at) VALUES ($1,$2,'sending',$3,$4,$5)",[id,kind,JSON.stringify(recipients),rows.length,now]);
    if (queueIds.length) {
      const claimed=await client.query(`UPDATE email_alert_queue SET status='sending',delivery_id=$2,attempts=attempts+1,
        pending_recipients=$3,accepted_recipients=COALESCE(accepted_recipients,'[]'::jsonb)
        WHERE id=ANY($1::text[]) AND status='pending'`,[queueIds,id,JSON.stringify(recipients)]);
      if (claimed.rowCount!==queueIds.length) throw new EmailAlertServiceError("The queued screen alerts changed before delivery.",409);
    }
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;}
  let status:DeliveryStatus="sent",code:string|null=null;
  let accepted:string[]=[],rejected:string[]=[];
  const publicRows=rows.map(({screenName,locationName,regionName,countryName,startedAt,lastCheckedAt,resolvedAt})=>({screenName,locationName,regionName,countryName,startedAt,lastCheckedAt,resolvedAt}));
  try {
    const outcome=reportedOutcome(recipients,await send({kind,recipients,rows:publicRows,generatedAt:now,messageId:id}));
    ({accepted,rejected}=outcome);
    if (outcome.uncertain) {status="uncertain";code="uncertain";}
    else if (rejected.length) {status=accepted.length?"partial":"failed";code=accepted.length?"partial":"rejected";}
  } catch(error) {
    const failure=error instanceof AlertMailError?error:new AlertMailError("uncertain",true);
    status=failure.uncertain?"uncertain":"failed";
    code=failure.code;
    if (!failure.uncertain) rejected=recipients;
  }
  await client.query("BEGIN");
  try {
    // Serialize retry updates with saves that remove recipients during SMTP delivery.
    if (queueIds.length) await settingsFor(client,true);
    await client.query("UPDATE email_alert_delivery SET status=$2,error_code=$3,finished_at=$4 WHERE id=$1",[id,status,code,now]);
    if (queueIds.length) {
      const finalStatus=status==="partial"?"sent":status;
      await client.query(`WITH progress AS (
        SELECT id, COALESCE((SELECT jsonb_agg(address ORDER BY position)
          FROM jsonb_array_elements_text(pending_recipients) WITH ORDINALITY AS recipient(address,position)
          WHERE lower(address)=ANY($4::text[])), '[]'::jsonb) AS retry
        FROM email_alert_queue WHERE delivery_id=$1 AND status='sending'
      ) UPDATE email_alert_queue q SET accepted_recipients=q.accepted_recipients || $3::jsonb, pending_recipients=progress.retry,
        status=CASE WHEN progress.retry<>'[]'::jsonb THEN 'pending' ELSE $5 END,
        retry_at=CASE WHEN progress.retry<>'[]'::jsonb THEN $2::timestamptz + make_interval(mins=>LEAST(60,CAST(power(2,LEAST(q.attempts-1,6)) AS integer))) END
        FROM progress WHERE q.id=progress.id`,[id,now,JSON.stringify(accepted),[...emailKeys(rejected)],finalStatus]);
    }
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;}
  return {status,code,screenCount:rows.length};
}
async function withDeliveryLock<T>(work:(client:PoolClient)=>Promise<T>, discardConnection = false):Promise<T|null> {
  const client=await getPool(activeClientId(),"alert-delivery").connect();let locked=false;
  try {
    locked=(await client.query(`SELECT pg_try_advisory_lock(724020,hashtext('${activeClientId()}')) AS locked`)).rows[0].locked;
    if (!locked) return null;
    return await work(client);
  } finally {
    try {if(locked) await client.query(`SELECT pg_advisory_unlock(724020,hashtext('${activeClientId()}'))`);} finally {client.release(discardConnection);}
  }
}
export async function processEmailAlerts(options:{now?:Date;send?:Sender}={}) {
  return withDeliveryLock(async client=>{
    await markInterruptedDeliveries(client);
    const send=options.send||sendAlertMail;
    let settings=await settingsFor(client);
    if (!settings.enabled || !settings.recipients.length || !alertSender().configured) return;
    // Never retry an outage after recovery. Confirmed delivery history can still qualify a recovery email.
    await client.query("UPDATE email_alert_queue q SET status='cancelled',pending_recipients='[]',retry_at=NULL FROM preview_incident i WHERE q.incident_id=i.id AND q.status='pending' AND q.kind='unavailable' AND i.resolved_at IS NOT NULL");
    const open = "(i.resolved_at IS NULL AND (oq.id IS NULL OR oq.status='pending'))";
    // A recovery already queued keeps its grouping and retry even if the enable time changed.
    const recovery = `(i.resolution_reason='recovered'
      AND (rq.status='pending' OR (rq.id IS NULL AND ($1::timestamptz IS NULL OR i.resolved_at >= $1::timestamptz)))
      AND ${outageAcceptedRecipientsSql} <> '[]'::jsonb
      AND ps.status='available' AND ps.source_fingerprint=i.source_fingerprint AND ps.last_checked_at >= $2
      AND NOT ${newerIncidentSql})`;
    const scope = settings.recoveryEmail ? `${open} OR ${recovery}` : open;
    const params = settings.recoveryEmail ? [settings.recoveryEnabledAt, new Date((options.now?.getTime() ?? Date.now()) - RESULT_MAX_AGE_MS)] : [];
    const candidates = (await client.query<IncidentRow>(`${incidentSql} WHERE ${scope}`, params)).rows.map(normalized);
    const now = options.now ?? new Date();
    const additions = candidates.flatMap(row => {
      const kind = row.resolvedAt ? "recovery" : "unavailable";
      return row.queueId === null && qualifies(row, kind, settings, now)
        ? [{ id: crypto.randomUUID(), incident_id: row.id, kind }] : [];
    });
    if (additions.length) {
      await client.query(`INSERT INTO email_alert_queue (id,incident_id,kind,queued_at)
        SELECT id,incident_id,kind,$2 FROM jsonb_to_recordset($1::jsonb) AS candidate(id text,incident_id text,kind text)
        ON CONFLICT (incident_id,kind) DO NOTHING`, [JSON.stringify(additions), now]);
    }
    const byId=new Map(candidates.map(row=>[row.id,row]));
    for (const kind of ["unavailable","recovery"] as const) {
      // Re-read settings before each delivery so edits apply to the next mail.
      settings=await settingsFor(client);
      if (!settings.enabled||!settings.recipients.length) return;
      if (kind === "recovery" && !settings.recoveryEmail) continue;
      const pending=(await client.query<{id:string;incident_id:string;queued_at:Date;pending_recipients:string[]|null}>(
        "SELECT id,incident_id,queued_at,pending_recipients FROM email_alert_queue WHERE status='pending' AND kind=$1 AND (retry_at IS NULL OR retry_at<=$2) ORDER BY queued_at,id",[kind,now])).rows.flatMap(item=>{
        const row=byId.get(item.incident_id);
        if (!row||!qualifies(row,kind,settings,now)) return [];
        const retry=item.pending_recipients===null?null:emailKeys(item.pending_recipients);
        const notified=kind==="recovery"?emailKeys(row.outageAcceptedRecipients ?? []):null;
        const recipients=settings.recipients.filter(address=>{
          const key=address.toLowerCase();
          return (!retry||retry.has(key))&&(!notified||notified.has(key));
        });
        return recipients.length?[{...item,recipients}]:[];
      });
      if (!pending.length||pending[0].queued_at.getTime()+settings.groupingMinutes*60000>now.getTime()) continue;
      // Only group incidents with the same eligible SMTP envelope.
      const {recipients}=pending[0], recipientKey=JSON.stringify(recipients);
      const selected=pending.filter(item=>JSON.stringify(item.recipients)===recipientKey).slice(0,500);
      try {
        await delivery(client,kind,recipients,selected,options.now,send,settings.revision);
      } catch (error) {
        if (error instanceof EmailAlertServiceError && error.status===409) return;
        throw error;
      }
    }
  }, true);
}
export async function sendTestAlert(lock?:WriteLock, revision?:string) {
  if (!alertSender().configured) throw new EmailAlertServiceError("Configure the Gmail sender on the server first.");
  const result=await withDeliveryLock(client=>delivery(client,"test",[],[],undefined,sendAlertMail,revision,lock));
  if (!result) throw new EmailAlertServiceError("An email is being sent. Try again shortly.",409);
  if(result.status==="failed"||result.status==="uncertain") throw new EmailAlertServiceError(result.code==="authentication"?"Gmail authentication failed. Check the server credentials.":result.status==="uncertain"?"Delivery could not be confirmed. Check your inbox before resending.":"The test email could not be sent. Check delivery status.",503);
  return {status:result.status,code:result.code};
}

async function currentManualRows(client:PoolClient,settings:DeliverySettings,requestedAt?:Date) {
  const rows=(await client.query<IncidentRow>(`${incidentSql} WHERE i.resolved_at IS NULL ORDER BY i.started_at,i.screen_id`)).rows.map(normalized);
  // Check the age after the read so a delayed source cannot extend a preview's freshness.
  const now = requestedAt ?? new Date();
  const eligible = rows.filter(row=>qualifies(row,"unavailable",{...settings,thresholdMinutes:0},now)
    && Date.parse(row.lastCheckedAt)<=now.getTime() && !!row.stateCheckedAt
    && Date.parse(row.stateCheckedAt)<=now.getTime() && Date.parse(row.stateCheckedAt)>=now.getTime()-RESULT_MAX_AGE_MS);
  return { rows: eligible, now };
}
function manualPreview(settings:EmailAlertSettings,rows:IncidentRow[]):ManualAlertPreview {
  const confirmationToken=crypto.createHash("sha256").update(JSON.stringify({revision:settings.revision,incidents:rows.map(row=>row.id).sort()})).digest("hex");
  return {screenCount:rows.length,recipientCount:settings.recipients.length,confirmationToken};
}
export async function previewManualAlert(options:{now?:Date;revision?:string}={}) {
  const client=await getPool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const settings=await settingsFor(client);
    if (options.revision !== undefined && options.revision!==settings.revision) {
      throw new EmailAlertServiceError("Email settings changed. Review the current settings and try again.",409,alertSettingsChangedCode);
    }
    const { rows } = await currentManualRows(client,settings,options.now);
    const result = manualPreview(settings,rows);
    await client.query("COMMIT");return result;
  } catch(error){await client.query("ROLLBACK");throw error;} finally{client.release();}
}
export async function sendManualAlert(confirmationToken:string,options:{now?:Date;send?:Sender;lock?:WriteLock}={}) {
  if(!alertSender().configured)throw new EmailAlertServiceError("Configure the Gmail sender on the server first.");
  const result=await withDeliveryLock(async client=>{
    const settings=await settingsFor(client);
    if(!settings.recipients.length)throw new EmailAlertServiceError("Save at least one recipient before sending current alerts.");
    // A manual report is separate from the automatic queue and its incident deduplication.
    return delivery(client,"manual",settings.recipients,[],options.now,options.send||sendAlertMail,settings.revision,options.lock,confirmationToken);
  });
  if(!result)throw new EmailAlertServiceError("An email is being sent. Try again shortly.",409);
  if(result.status==="failed"||result.status==="uncertain")throw new EmailAlertServiceError(result.code==="authentication"?"Gmail authentication failed. Check the server credentials.":result.status==="uncertain"?"Delivery could not be confirmed. Check your inbox before resending.":"The manual email could not be sent. Check delivery status.",503);
  return result;
}

const shared=globalThis as typeof globalThis & {pixcomEmailAlerts?:Map<string,{timer?:ReturnType<typeof setTimeout>;error:boolean}>};
function startEmailAlertWorkerInScope() {
  const workers=shared.pixcomEmailAlerts??=new Map();
  const clientId = activeClientId();
  if(workers.has(clientId)||process.env.EMAIL_ALERT_WORKER_DISABLED==="true") return;
  const service={error:false,timer:undefined as ReturnType<typeof setTimeout>|undefined};workers.set(clientId,service);
  const tick=async()=>{
    if (process.env.EMAIL_ALERT_WORKER_DISABLED === "true") { workers.delete(clientId); return; }
    try {
      const ran = await withAlertWorkerSlot(async () => {
        if (process.env.EMAIL_ALERT_WORKER_DISABLED === "true") return;
        return withCurrentWorkerWorkspace(async () => {
          await processEmailAlerts();
          return true;
        });
      });
      if (!ran) { workers.delete(clientId); return; }
      service.error=false;
    }
    catch {if(!service.error) console.error("Email alert worker unavailable");service.error=true;}
    service.timer=setTimeout(tick,10000);service.timer.unref();
  };
  void tick();
}

export function startEmailAlertWorker() { return runWithWorkspace(activeWorkspace(), startEmailAlertWorkerInScope); }
