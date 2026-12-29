import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {build} from "esbuild";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import {migrate} from "../scripts/migrate-postgres.mjs";
import { createTestMediaStorage } from "./fixtures/media-storage.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";
import { queuedPostChecks } from "./fixtures/queued-write.mjs";
const root=process.cwd(),databaseName="sephora_whatsapp_test_"+crypto.randomBytes(8).toString("hex");
const adminUrl=requireTestDatabaseUrl();adminUrl.pathname="/postgres";
const testUrl=requireTestDatabaseUrl();testUrl.pathname="/"+databaseName;
const adminPool=new pg.Pool({connectionString:adminUrl.toString()}),pool=new pg.Pool({connectionString:testUrl.toString()});
const output=new URL("../.server-runtime/whatsapp-alert-test.cjs",import.meta.url);
let lib,server, media,provider,checks=0,logs="",mode="accept";const requests=[];
const check=(value,message)=>{assert.ok(value,message);checks++;console.log("PASS "+message);};
const rejects=async(fn,status,message)=>{await assert.rejects(fn,error=>error.status===status);check(true,message);};
const one="+971501234567",two="+966501234567",three="+97450123456";
const base=Date.now(),at=minutes=>new Date(base+minutes*60000),sent=[];
const send=async message=>{sent.push(message);return {providerId:"mock-"+sent.length};};
const token=id=>"whatsapp-test-"+id;
async function entity(id,type,parentId=null,url=null){await pool.query("INSERT INTO entities(id,type,name,parent_id,live_url,is_demo,created_at) VALUES($1,$2,$1,$3,$4,0,$5)",[id,type,parentId,url,at(0).toISOString()]);}
async function screen(id){await entity(id,"screen","mall","https://app.onsign.tv/embed/"+token(id));}
async function observe(id,minute,received=false){await lib.recordPreviewResult({screenId:id,token:token(id),checkedAt:at(minute).getTime(),received});}
async function refresh(ids,minute){for(const id of ids)await observe(id,minute);}
async function settings(change={}){await pool.query("UPDATE whatsapp_alert_settings SET enabled=$1,threshold_minutes=$2,grouping_minutes=$3,recovery_email=$4,recipients=$5,updated_at=$6,revision=$7,recovery_enabled_at=CASE WHEN $1 AND $4 THEN $8::timestamptz END WHERE id='main'",[change.enabled??true,change.thresholdMinutes??20,change.groupingMinutes??5,change.recoveryEmail??true,JSON.stringify(change.recipients??[one,two]),at(change.updatedMinute??-1),crypto.randomUUID(),at(change.recoveryEnabledMinute??-1)]);}
async function reset(){await pool.query("TRUNCATE whatsapp_alert_queue,whatsapp_alert_delivery,email_alert_queue,preview_incident,preview_screen_state");sent.length=0;await settings();}
async function processAt(minute,sender=send){await lib.processWhatsAppAlerts({now:at(minute),send:sender});}
async function readSourceRows(run, queueReads) {
 const results = [];
 const query = pg.Client.prototype.query;
 pg.Client.prototype.query = function(sql, ...args) {
  const result = query.call(this, sql, ...args);
  if (typeof sql !== "string") return result;
  if (queueReads && sql.trimStart().startsWith("SELECT incident_id,recipient,kind,status FROM whatsapp_alert_queue")) {
   return result.then(response => {
    queueReads.push(response.rows.map(row => [row.incident_id,row.recipient,row.status]).sort());
    return response;
   });
  }
  if (!sql.startsWith('SELECT i.id,s.live_url AS "liveUrl",i.source_fingerprint AS fingerprint,')) return result;
  return result.then(response => {
   results.push(response.rows.map(row => row.screenName).sort());
   return response;
  });
 };
 try { await run(); return results; }
 finally { pg.Client.prototype.query = query; }
}
async function waitForBlockedTransaction(blocker, description) {
 for (let attempt=0;attempt<160;attempt++) {
  const {rows} = await pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",[blocker]);
  if (rows.length) return rows[0].pid;
  await delay(25);
 }
 assert.fail(description);
}
try{
 await adminPool.query('CREATE DATABASE "'+databaseName+'"');await migrate(pool);await migrate(pool);
 // A workspace provider entry takes precedence over the local WhatsApp fixture's credentials.
 process.env.PIXCOM_CLIENT_INTEGRATIONS="";
 process.env.DATABASE_URL=testUrl.toString();process.env.ULTRAMSG_INSTANCE_ID="instance8591";process.env.ULTRAMSG_TOKEN="fake-whatsapp-test-token";
 await fs.mkdir(new URL("../.server-runtime/",import.meta.url),{recursive:true});
 await build({stdin:{contents:'export * from "./lib/whatsapp-alert-server";export * from "./lib/whatsapp-alert-shared";export * from "./lib/whatsapp-message";export * from "./lib/preview-incidents";export {getPool} from "./lib/database";export {runWithWorkspace} from "./lib/client-workspace";',resolveDir:root,loader:"ts"},outfile:fileURLToPath(output),platform:"node",format:"cjs",bundle:true,external:["pg","pdfkit"]});
 lib=createRequire(import.meta.url)(fileURLToPath(output));
 const defaults=await lib.whatsappSnapshot();
 check(!defaults.settings.enabled&&defaults.settings.thresholdMinutes===20&&defaults.settings.groupingMinutes===5,"WhatsApp alerts default disabled with independent timing");
 check(defaults.sender.configured&&defaults.sender.instance==="instance8591"&&!JSON.stringify(defaults).includes("fake-whatsapp-test-token"),"snapshot exposes configuration status without the API token");
 const valid={...defaults.settings,enabled:true,recipients:[one]};
 check(lib.parseWhatsAppSettings({...valid,recipients:[" +971 (50) 123-4567 "]}).recipients[0]===one,"phone formatting is normalized to an international number");
 for(const number of ["0501234567","971501234567","+0012345678","+123","+1234567890123456","123@g.us","123@c.us","+971abc123","+971501234567&body=attack",null,{}]){check(lib.normalizePhone(number)===null,"invalid recipient format rejected: "+String(number));}
 for(const patch of [{thresholdMinutes:0},{thresholdMinutes:1441},{thresholdMinutes:1.5},{groupingMinutes:0},{groupingMinutes:61},{enabled:"true"},{recoveryEmail:1},{recipients:[]},{recipients:[one,"+971 50 123 4567"]},{recipients:Array(21).fill(one)},{revision:"invalid"}]){assert.throws(()=>lib.parseWhatsAppSettings({...valid,...patch}));check(true,"invalid settings rejected: "+Object.keys(patch)[0]);}
 process.env.ULTRAMSG_TOKEN="";await rejects(()=>lib.saveWhatsAppSettings(valid,"Test admin"),400,"enabling requires server credentials");await rejects(()=>lib.queueWhatsAppSend("test"),400,"test send requires server credentials");process.env.ULTRAMSG_TOKEN="fake-whatsapp-test-token";
 await lib.saveWhatsAppSettings(valid,"Test admin");await rejects(()=>lib.saveWhatsAppSettings(valid,"Test admin"),409,"stale settings revisions cannot overwrite a newer save");
 check(!(await pool.query("SELECT enabled FROM email_alert_settings")).rows[0].enabled,"saving WhatsApp settings leaves email settings unchanged");
 await entity("country","country");await entity("region","region","country");await entity("mall","store","region");for(const id of ["a","b","early","stale","changed","future","manual","recovery"])await screen(id);
 await entity("missing","screen","mall");await entity("unsupported","screen","mall","https://example.test/preview");
 await reset();await refresh(["a","b","early"],0);await refresh(["a","b","early"],19);await processAt(19);
 check((await pool.query("SELECT id FROM whatsapp_alert_queue")).rowCount===0,"outages do not qualify before the configured threshold");
 await refresh(["a","early"],20);await processAt(20);check(sent.length===0,"qualification starts the grouping window without sending immediately");
 await observe("b",23);await processAt(23);await observe("early",24,true);await refresh(["a","b"],24.99);await processAt(24.99);check(sent.length===0,"grouping window does not send early");
 await refresh(["a","b"],25);await processAt(25);
 check(sent.length===2&&sent.every(item=>item.rows.length===2),"qualified screens are grouped into one message per saved number");
 check(sent.every(item=>!item.rows.some(row=>row.screenName==="early")),"previews recovered during grouping are excluded");
 check(!JSON.stringify(sent).includes("whatsapp-test-")&&!JSON.stringify(sent).includes("liveUrl"),"provider payloads exclude private preview links and fingerprints");
 await refresh(["a","b"],26);await processAt(26);check(sent.length===2,"accepted recipients are not sent the same outage twice");
 check((await pool.query("SELECT id FROM email_alert_queue")).rowCount===0,"WhatsApp sends do not consume the automatic email queue");
 await observe("a",27,true);await observe("b",27);await processAt(27);await observe("a",32,true);await observe("b",32);await processAt(32);
 check(sent.length===4&&sent.slice(2).every(item=>item.kind==="recovery"&&item.rows.length===1),"recovery is sent only for previously accepted outages");
 await observe("a",33,true);await observe("b",33);await processAt(33);check(sent.length===4,"recovery messages are deduplicated per recipient");
 await settings({recipients:[one,two,three]});await refresh(["b"],34);await processAt(34);await refresh(["b"],39);await processAt(39);
 check(sent.length===5&&sent[4].recipient===three&&sent[4].rows[0].screenName==="b","a new recipient receives their own grouped notification for a current qualifying outage");
 await reset();
 await settings({ groupingMinutes:1, recipients:[one,two,three,"+97350123456"] });
 await observe("a",0); await observe("a",20); await processAt(20);
 await observe("a",21); await processAt(21);
 const remainingJob = (await pool.query("SELECT id,recipient FROM whatsapp_alert_delivery WHERE status='pending'")).rows[0];
 check(sent.length===3&&!!remainingJob,"a fourth automatic recipient remains queued for the next dispatch tick");
  await lib.processWhatsAppAlerts({now:at(21),send,manualOnly:true});
  check(sent.length===3&&(await pool.query("SELECT status FROM whatsapp_alert_delivery WHERE id=$1",[remainingJob.id])).rows[0]?.status==="pending",
    "manual-only dispatch leaves an existing automatic outage delivery queued");
 const beforeGroupingChange = (await lib.whatsappSnapshot()).settings;
 await lib.saveWhatsAppSettings({ ...beforeGroupingChange, groupingMinutes:30 }, "Test admin");
 await observe("a",21.1); await processAt(21.1);
 const deferred = (await pool.query("SELECT status, queued_at, attempts, delivery_id FROM whatsapp_alert_queue WHERE recipient=$1",[remainingJob.recipient])).rows[0];
 check(sent.length===3&&deferred.status==="pending"&&deferred.queued_at.getTime()===at(20).getTime()&&deferred.attempts===0&&deferred.delivery_id===null,
   "raising the grouping window releases unsent jobs without resetting their queue time or counting a send attempt");
 await observe("a",49.99); await processAt(49.99); check(sent.length===3,"the previously scheduled job waits for the longer grouping window");
 await observe("a",50); await processAt(50);
 check(sent.length===4&&sent[3].recipient===remainingJob.recipient,"the deferred recipient is notified once when the revised grouping window finishes");
 await reset();
 await settings({ groupingMinutes:1, recipients:[one,two,three,"+97350123456"] });
 await refresh(["a","b"],0);
 await observe("a",20); await processAt(20);
 await observe("b",20.5); await processAt(20.5);
 await refresh(["a","b"],21); await processAt(21);
 const mixedJob = (await pool.query("SELECT recipient,incident_ids FROM whatsapp_alert_delivery WHERE status='pending'")).rows[0];
 check(sent.length===3&&mixedJob.incident_ids.length===2,"a later incident can join a due recipient batch");
 const beforeMixedGroupingChange = (await lib.whatsappSnapshot()).settings;
 await lib.saveWhatsAppSettings({ ...beforeMixedGroupingChange, groupingMinutes:30 }, "Test admin");
 await observe("a",49.9,true); await observe("b",50); await processAt(50);
 check(sent.length===3,"a recovered incident cannot make a newer still-unavailable incident due early");
 await observe("b",50.5); await processAt(50.5);
 check(sent.length===4&&sent[3].recipient===mixedJob.recipient&&sent[3].rows.length===1&&sent[3].rows[0].screenName==="b",
   "the remaining incident is sent when its own grouping window finishes");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);
 let attempts=0;const partial=async message=>{attempts++;if(message.recipient===two)throw new lib.WhatsAppSendError("rejected");return send(message);};
 await processAt(25,partial);check(attempts===2&&sent.length===1,"one recipient rejection does not erase another recipient acceptance");
 await observe("a",25.5);await processAt(25.5,partial);check(attempts===2,"a rejected request waits before retrying");
 await observe("a",26);await processAt(26,partial);check(attempts===3&&sent.length===1,"retry targets only the failed recipient");
 await observe("a",28);await processAt(28);check(sent.length===2&&sent[1].recipient===two,"later successful retry leaves the accepted number untouched");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);await processAt(25,async()=>{throw new lib.WhatsAppSendError("uncertain",true);});
 await observe("a",30);await processAt(30);check(sent.length===0&&(await pool.query("SELECT id FROM whatsapp_alert_queue WHERE status='uncertain'")).rowCount===2,"ambiguous provider responses stop automatic retries to avoid duplicates");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);await processAt(25,partial);await observe("a",26,true);await processAt(26);await observe("a",31,true);await processAt(31);
 check(sent.length===2&&sent[1].kind==="recovery"&&sent[1].recipient===one,"recovery is not sent to a recipient whose outage request was rejected");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);await processAt(25);await observe("a",26,true);await processAt(26);await settings({updatedMinute:27});await observe("a",31,true);await processAt(31);
 check(sent.length===4&&sent.slice(2).every(item=>item.kind==="recovery"),"saving settings does not strand an already queued recovery");
 await reset();
 await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEnabledMinute:-13});
 await observe("a",-10);await observe("a",-9);await processAt(-9);await observe("a",-8);await processAt(-8);
 await observe("a",-.5,true);
 const whatsappBeforeEdit = (await lib.whatsappSnapshot()).settings;
 await lib.saveWhatsAppSettings({...whatsappBeforeEdit,groupingMinutes:2},"Test admin");
 const whatsappAfterEdit = (await pool.query("SELECT updated_at,recovery_enabled_at FROM whatsapp_alert_settings")).rows[0];
 check(whatsappAfterEdit.updated_at > at(-.5) && whatsappAfterEdit.recovery_enabled_at.getTime() === at(-13).getTime(),
   "an ordinary WhatsApp save leaves the recovery enable time unchanged");
 await processAt(0);await observe("a",2,true);await processAt(2);
 check(sent.length===2&&sent[1].kind==="recovery","an edit before the first worker tick preserves an eligible recovery");
 await reset();
 await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEnabledMinute:-13});
 await observe("a",-10);await observe("a",-9);await processAt(-9);await observe("a",-8);await processAt(-8);
 await lib.saveWhatsAppSettings({...((await lib.whatsappSnapshot()).settings),recoveryEmail:false},"Test admin");
 await observe("a",-.5,true);await processAt(0);
 await lib.saveWhatsAppSettings({...((await lib.whatsappSnapshot()).settings),recoveryEmail:true},"Test admin");
 await observe("a",2,true);await processAt(2);await observe("a",3,true);await processAt(3);
 check(sent.length===1,"re-enabling WhatsApp recovery does not send notices for recoveries from the disabled period");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);
 async function saveRecipients(recipients) {
  await lib.saveWhatsAppSettings({...((await lib.whatsappSnapshot()).settings),recipients},"Test admin");
 }
 await saveRecipients([one]);await saveRecipients([one,two]);await observe("a",22);await processAt(22);
 const reinstated=(await pool.query("SELECT status,queued_at FROM whatsapp_alert_queue WHERE recipient=$1",[two])).rows[0];
 check(reinstated.status==="pending"&&reinstated.queued_at.getTime()===at(22).getTime(),"re-added recipients get a fresh grouping window for unsent current outages");
 await observe("a",25);await processAt(25);check(sent.length===1&&sent[0].recipient===one,"re-added numbers respect their own grouping window");await observe("a",27);await processAt(27);check(sent.length===2&&sent[1].recipient===two,"re-added recipient is notified without resending to the accepted number");

 const fourRecipients = [one,two,three,"+97350123456"];
 for (const pollWhileRemoved of [false,true]) {
  await reset();await settings({recipients:fourRecipients,thresholdMinutes:1,groupingMinutes:5});
  await observe("a",0);await observe("a",1);await processAt(1);await observe("a",6);await processAt(6);
  assert.equal(sent.length,3);
  const {rows:[deferred]} = await pool.query("SELECT id,recipient FROM whatsapp_alert_delivery WHERE status='pending'");
  await saveRecipients(fourRecipients.filter(number => number !== deferred.recipient));
  assert.equal((await pool.query("SELECT status FROM whatsapp_alert_delivery WHERE id=$1",[deferred.id])).rows[0].status,"cancelled");
  assert.deepEqual((await pool.query("SELECT status,delivery_id,attempts FROM whatsapp_alert_queue WHERE recipient=$1",[deferred.recipient])).rows[0],
   {status:"cancelled",delivery_id:null,attempts:0});
  if (pollWhileRemoved) {await observe("a",6.1);await processAt(6.1);}
  await saveRecipients(fourRecipients);await observe("a",6.2);await processAt(6.2);
  const {rows:[requeued]} = await pool.query("SELECT status,queued_at FROM whatsapp_alert_queue WHERE recipient=$1",[deferred.recipient]);
  assert.equal(requeued.status,"pending");
  assert.equal(requeued.queued_at.getTime(),at(6.2).getTime());
  await observe("a",11.19);await processAt(11.19);
  assert.equal(sent.length,3);
  await observe("a",11.2);await processAt(11.2);
  assert.deepEqual(sent.map(message => message.recipient).sort(),[...fourRecipients].sort());
  check(true,`removing a scheduled recipient restarts grouping on re-add ${pollWhileRemoved ? "with" : "without"} an intervening poll`);
 }

 for (const outcome of ["accepted","uncertain","rejected"]) {
  await reset();await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:5});
  await observe("a",0);await observe("a",1);await processAt(1);await observe("a",6);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const inFlight = processAt(6,async message => {
   started.resolve();await resume.promise;
   if (outcome !== "accepted") throw new lib.WhatsAppSendError(outcome,outcome==="uncertain");
   return send(message);
  });
  try {
   await Promise.race([started.promise,inFlight]);
   await saveRecipients([two]);await saveRecipients([one]);
   const {rows:[cancelled]} = await pool.query("SELECT status,delivery_id FROM whatsapp_alert_queue WHERE recipient=$1",[one]);
   assert.equal(cancelled.status,"cancelled");
   assert.ok(cancelled.delivery_id);
  } finally {resume.resolve();await inFlight;}
  const {rows:[finished]} = await pool.query("SELECT status,retry_at FROM whatsapp_alert_queue WHERE recipient=$1",[one]);
  assert.deepEqual(finished,{status:outcome==="rejected"?"cancelled":outcome,retry_at:null});
  await observe("a",6.1);await processAt(6.1);
  await observe("a",7.1);await processAt(7.1);
  assert.equal(sent.length,outcome==="accepted"?1:0);
  await observe("a",11.1);await processAt(11.1);
  assert.equal(sent.length,outcome==="uncertain"?0:1);
  check(true,`removal during a claimed ${outcome} delivery preserves the provider outcome and fresh grouping for any new send`);
 }

 await reset();await settings({recipients:[one]});await observe("a",0);await observe("a",20);await processAt(20);
 const cancelQueue=(await pool.query("SELECT id,incident_id FROM whatsapp_alert_queue")).rows[0],cancelJob=crypto.randomUUID();
 await pool.query("INSERT INTO whatsapp_alert_delivery(id,batch_id,recipient,kind,incident_ids,screen_count,queued_at) VALUES($1,$1,$2,'unavailable',$3,1,$4)",[cancelJob,one,JSON.stringify([cancelQueue.incident_id]),at(20)]);
 await pool.query("UPDATE whatsapp_alert_queue SET status='scheduled',delivery_id=$1 WHERE id=$2",[cancelJob,cancelQueue.id]);await settings({recipients:[two]});
 await pool.query("CREATE FUNCTION fixture_cancel_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.status='scheduled' AND NEW.status='cancelled' THEN RAISE EXCEPTION 'fixture_cancel_failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_cancel_failure BEFORE UPDATE ON whatsapp_alert_queue FOR EACH ROW EXECUTE FUNCTION fixture_cancel_failure()");
 await assert.rejects(()=>processAt(21),/fixture_cancel_failure/);check(true,"database cancellation failure is injected before queue release");
 check((await pool.query("SELECT status FROM whatsapp_alert_delivery WHERE id=$1",[cancelJob])).rows[0].status==="pending"&&(await pool.query("SELECT status FROM whatsapp_alert_queue WHERE id=$1",[cancelQueue.id])).rows[0].status==="scheduled","delivery cancellation and queue release roll back together on database failure");
 await pool.query("DROP TRIGGER fixture_cancel_failure ON whatsapp_alert_queue; DROP FUNCTION fixture_cancel_failure()");await observe("a",22);await processAt(22);
 check((await pool.query("SELECT status FROM whatsapp_alert_delivery WHERE id=$1",[cancelJob])).rows[0].status==="cancelled"&&(await pool.query("SELECT status FROM whatsapp_alert_queue WHERE id=$1",[cancelQueue.id])).rows[0].status==="cancelled","cancelled jobs cancel unsent queue records together after retry");
 await reset();await refresh(["stale","changed","future"],0);await observe("changed",20);await observe("future",30);await pool.query("UPDATE entities SET live_url='https://app.onsign.tv/embed/replaced' WHERE id='changed'");await processAt(25);
 check((await pool.query("SELECT id FROM whatsapp_alert_queue")).rowCount===0,"stale checks, replaced sources and future checks are excluded");
 check((await lib.previewWhatsAppManual({now:at(25)})).screenCount===0,"manual report also excludes stale, unsupported and unconfirmed previews");
 await reset();await settings({enabled:false,thresholdMinutes:1440,recipients:[one,two]});await observe("manual",40);
 let preview=await lib.previewWhatsAppManual({now:at(40)});check(preview.screenCount===1&&preview.recipientCount===2,"manual preview counts use saved recipients regardless of automatic enablement");
 const queued=await lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(40)});check(queued.status==="queued"&&sent.length===0,"manual report is durably queued without blocking on the provider");
 await processAt(40);check(sent.length===2&&sent.every(item=>item.kind==="manual"),"manual sends bypass threshold and grouping while automatic alerts are disabled");
 check((await pool.query("SELECT id FROM whatsapp_alert_queue")).rowCount===0,"manual report leaves automatic deduplication untouched");
 await rejects(()=>lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(40.1)}),429,"manual send cooldown is persisted in PostgreSQL");
 await settings({enabled:false,recipients:[one]});await rejects(()=>lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(41)}),409,"confirmation is rejected when saved recipients change");
 preview=await lib.previewWhatsAppManual({now:at(41)});await observe("manual",41,true);await rejects(()=>lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(41)}),409,"confirmation is rejected when a preview recovers");
 preview=await lib.previewWhatsAppManual({now:at(41)});await rejects(()=>lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(41)}),400,"empty manual reports are not queued");
 await observe("manual",42);preview=await lib.previewWhatsAppManual({now:at(42)});
 const deliveriesBeforeWriterLock=(await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE kind='manual'")).rowCount;
 await rejects(()=>lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(42.5),
  lock:async()=>{await observe("manual",42.1,true);}}),409,"recovery during the manual writer check requires a new WhatsApp confirmation");
 assert.equal((await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE kind='manual'")).rowCount,deliveriesBeforeWriterLock);
 await observe("manual",42.6);preview=await lib.previewWhatsAppManual({now:at(42.6)});
 check((await lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(42.6)})).status==="queued","the stale WhatsApp request did not consume the manual cooldown");
 await reset();await settings({enabled:false});await observe("a",50);preview=await lib.previewWhatsAppManual({now:at(50)});await lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(50)});await observe("a",50.5,true);await processAt(50.5);
 check(sent.length===0&&(await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE status='cancelled'")).rowCount===2,"recovery before dispatch cancels pending manual reports");
 await reset();await settings({enabled:false});await lib.queueWhatsAppSend("test",undefined,{now:at(60)});await settings({enabled:false,recipients:[one]});await processAt(60);
 check(sent.length===1&&sent[0].recipient===one,"removing a recipient cancels their pending test job");
 await reset();await settings({enabled:false});await observe("manual",61);
 preview=await lib.previewWhatsAppManual({now:at(61)});
 const recipientEditor=await pool.connect();let pendingEnqueue;
 try {
  await recipientEditor.query("BEGIN");
  await recipientEditor.query("UPDATE whatsapp_alert_settings SET recipients=$1,revision=$2 WHERE id='main'",[JSON.stringify([one]),crypto.randomUUID()]);
  pendingEnqueue=lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(61)});
  pendingEnqueue.catch(()=>{});
  await waitForBlockedTransaction(recipientEditor.processID,"manual enqueue waits for the recipient save");
  await recipientEditor.query("COMMIT");
  await rejects(()=>pendingEnqueue,409,"manual enqueue rejects a token reviewed before a concurrent recipient removal");
  check((await pool.query("SELECT id FROM whatsapp_alert_delivery")).rowCount===0,"stale manual confirmation leaves no delivery jobs");
 } finally {
  try { await recipientEditor.query("ROLLBACK"); } finally { recipientEditor.release(); }
  await pendingEnqueue?.catch(()=>{});
 }

 await reset();await settings({enabled:false,recipients:[one]});await lib.queueWhatsAppSend("test",undefined,{now:at(62)});
 await pool.query(`CREATE FUNCTION fixture_pause_whatsapp_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF OLD.status='pending' AND NEW.status='sending' THEN PERFORM pg_advisory_xact_lock(724099); END IF; RETURN NEW;
 END $$; CREATE TRIGGER fixture_pause_whatsapp_claim BEFORE UPDATE ON whatsapp_alert_delivery FOR EACH ROW EXECUTE FUNCTION fixture_pause_whatsapp_claim()`);
 const claimBlocker=await pool.connect();let pendingWorker,pendingSettings;
 try {
  await claimBlocker.query("BEGIN");
  await claimBlocker.query("SELECT pg_advisory_xact_lock(724099)");
  pendingWorker=processAt(62);pendingWorker.catch(()=>{});
  const claimPid=await waitForBlockedTransaction(claimBlocker.processID,"worker waits in the sending update");
  pendingSettings=settings({enabled:false,recipients:[two]});pendingSettings.catch(()=>{});
  await waitForBlockedTransaction(claimPid,"recipient removal waits for the transaction that checked and claimed the send");
  await claimBlocker.query("COMMIT");
  await Promise.all([pendingWorker,pendingSettings]);
  check(sent.length===1&&sent[0].recipient===one,"a send claimed before the recipient change can finish");
 } finally {
  try { await claimBlocker.query("ROLLBACK"); } finally { claimBlocker.release(); }
  await Promise.allSettled([pendingWorker,pendingSettings]);
  await pool.query("DROP TRIGGER fixture_pause_whatsapp_claim ON whatsapp_alert_delivery; DROP FUNCTION fixture_pause_whatsapp_claim()");
 }
 await reset();await settings({enabled:false,recipients:[one]});await observe("a",65);preview=await lib.previewWhatsAppManual({now:at(65)});await lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(65)});await pool.query("UPDATE entities SET live_url='https://app.onsign.tv/embed/replaced-a' WHERE id='a'");await processAt(65);
 check(sent.length===0,"pending manual reports revalidate the live preview source before sending");await pool.query("UPDATE entities SET live_url=$1 WHERE id='a'",["https://app.onsign.tv/embed/"+token("a")]);

 for (const waitingOn of ["settings lock", "source read"]) {
  await reset();await settings({enabled:false,recipients:[one]});
  await observe("a",88);await observe("b",90);
  const reviewed = await lib.previewWhatsAppManual({now:at(90)});
  assert.equal(reviewed.screenCount,2);
  await lib.queueWhatsAppSend("manual",reviewed.confirmationToken,{now:at(90)});
  const blocker = waitingOn==="settings lock" ? await pool.connect() : null;
  const paused = Promise.withResolvers(), resumeRead = Promise.withResolvers();
  const query = pg.Client.prototype.query, RealDate = Date;
  let clock = at(90).getTime(), worker;
  try {
   globalThis.Date = new Proxy(RealDate,{
    construct(target,args) {return Reflect.construct(target,args.length ? args : [clock]);},
    get(target,key,receiver) {return key==="now" ? () => clock : Reflect.get(target,key,receiver);},
   });
   pg.Client.prototype.query = function(sql,...args) {
    const result = query.call(this,sql,...args);
    if (typeof sql !== "string") return result;
    if (blocker && sql.startsWith("SELECT id,recipient,kind,incident_ids FROM whatsapp_alert_delivery")) {
     return result.then(async response => {
      // Automatic scheduling has finished. The next shared settings lock is the send claim.
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM whatsapp_alert_settings WHERE id='main' FOR UPDATE");
      paused.resolve();
      return response;
     });
    }
    if (!blocker && sql.startsWith("SELECT i.id,s.live_url") && sql.includes("WHERE i.id=ANY")) {
     return result.then(async response => {paused.resolve();await resumeRead.promise;return response;});
    }
    return result;
   };
   worker = lib.processWhatsAppAlerts({send});
   await Promise.race([paused.promise,worker]);
   if (blocker) await waitForBlockedTransaction(blocker.processID,"send claim waits on the settings save");
   clock = at(92).getTime();
   if (blocker) await blocker.query("COMMIT");
   else resumeRead.resolve();
   await worker;
  } finally {
   pg.Client.prototype.query = query;
   globalThis.Date = RealDate;
   resumeRead.resolve();
   if (blocker) {
    try {await blocker.query("ROLLBACK");} finally {blocker.release();}
   }
   await worker?.catch(()=>{});
  }
  assert.deepEqual(sent.map(message => message.rows.map(row => row.screenName)),[["b"]]);
  assert.equal(sent[0].generatedAt.getTime(),at(92).getTime());
  check(true,`the live WhatsApp worker drops an expired preview after waiting for the ${waitingOn}`);
 }

 await reset();await settings({enabled:false,recipients:[one]});
 await observe("a",88);await observe("b",90);
 async function manualSourceAfterWait(operation) {
  const blocker=await pool.connect(), RealDate = Date;
  let clock=at(90).getTime(), pending;
  try {
   await blocker.query("BEGIN");
   await blocker.query("LOCK TABLE preview_incident IN ACCESS EXCLUSIVE MODE");
   globalThis.Date=new Proxy(RealDate,{
    construct(target,args) {return Reflect.construct(target,args.length ? args : [clock]);},
    get(target,key,receiver) {return key==="now" ? () => clock : Reflect.get(target,key,receiver);},
   });
   pending=operation();pending.catch(()=>{});
   await waitForBlockedTransaction(blocker.processID,"the manual WhatsApp operation waits on its source read");
   clock=at(92).getTime();
   await blocker.query("COMMIT");
   return await pending;
  } finally {
   globalThis.Date=RealDate;
   try {await blocker.query("ROLLBACK");} finally {blocker.release();}
   await pending?.catch(()=>{});
  }
 }
 const reviewedWhatsAppRevision=(await lib.whatsappSnapshot()).settings.revision;
 const reviewedManual=await lib.previewWhatsAppManual({now:at(90),revision:reviewedWhatsAppRevision});
 const revisedManual=await manualSourceAfterWait(()=>lib.previewWhatsAppManual({revision:reviewedWhatsAppRevision}));
 assert.equal(reviewedManual.screenCount,2);
 assert.equal(revisedManual.screenCount,1);
 assert.notEqual(revisedManual.confirmationToken,reviewedManual.confirmationToken);
 await rejects(()=>manualSourceAfterWait(()=>lib.queueWhatsAppSend("manual",reviewedManual.confirmationToken)),409,
   "manual WhatsApp confirmation rejects a screen that expires while reading");
 assert.equal((await pool.query("SELECT id FROM whatsapp_alert_delivery")).rowCount,0);
 const refreshedJob=await lib.queueWhatsAppSend("manual",revisedManual.confirmationToken,{now:at(92)});
 check(refreshedJob.screenCount===1,"WhatsApp preview and confirmation use fresh observations after a delayed source read");

 const whatsappRevisionWriter=await pool.connect();let delayedTest;
 try {
  await whatsappRevisionWriter.query("BEGIN");
  await whatsappRevisionWriter.query("UPDATE whatsapp_alert_settings SET recipients=$1,revision=$2 WHERE id='main'",
    [JSON.stringify([two]),crypto.randomUUID()]);
  delayedTest=lib.queueWhatsAppSend("test",undefined,{revision:reviewedWhatsAppRevision});
  delayedTest.catch(()=>{});
  await waitForBlockedTransaction(whatsappRevisionWriter.processID,"the WhatsApp test claim waits for the settings save");
  await whatsappRevisionWriter.query("COMMIT");
  await assert.rejects(delayedTest,error=>error.status===409&&error.code==="alert_settings_changed");
 } finally {
  try {await whatsappRevisionWriter.query("ROLLBACK");} finally {whatsappRevisionWriter.release();}
  await delayedTest?.catch(()=>{});
 }
 await assert.rejects(lib.previewWhatsAppManual({revision:reviewedWhatsAppRevision}),
  error=>error.status===409&&error.code==="alert_settings_changed");
 check((await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE kind='test'")).rowCount===0,
  "WhatsApp preview and locked test claim reject a stale settings revision without queuing a test");

 await reset();await settings({enabled:false});const concurrent=await Promise.allSettled([lib.queueWhatsAppSend("test",undefined,{now:at(70)}),lib.queueWhatsAppSend("test",undefined,{now:at(70)})]);
 check(concurrent.filter(result=>result.status==="fulfilled").length===1,"concurrent test clicks create only one batch");
 await pool.query("UPDATE whatsapp_alert_delivery SET status='sending'");await processAt(70);check(sent.length===0&&(await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE status='uncertain'")).rowCount===2,"restart does not resend a job interrupted during provider acceptance");
 await reset();await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);await settings({enabled:false});await processAt(25);check(sent.length===0,"disabling automatic alerts prevents sending pending outages");
 await reset();await observe("recovery",0);await observe("recovery",20);await processAt(20);await observe("recovery",25);await processAt(25);await observe("recovery",26,true);await processAt(26);await observe("recovery",27);await observe("recovery",32,true);await processAt(32);
 check(sent.length===2,"a queued recovery from an older outage is excluded after a newer outage starts");
 for (const providerOutcome of ["accepted", "uncertain"]) {
  await reset();await settings({recipients:[one]});
  const screens = ["a", "b", "recovery"];
  await refresh(screens,0);await refresh(screens,20);await processAt(20);await refresh(screens,25);await processAt(25);
  for (const id of screens) await observe(id,26,true);
  await processAt(26);
  const recoveries = (await pool.query(`SELECT q.incident_id,i.screen_id FROM whatsapp_alert_queue q
    JOIN preview_incident i ON i.id=q.incident_id WHERE q.kind='recovery'`)).rows;
  assert.equal(recoveries.length,3);
  const job = crypto.randomUUID();
  const {incident_id: sentId} = recoveries.find(row => row.screen_id === "a");
  const {incident_id: staleId} = recoveries.find(row => row.screen_id === "b");
  const {incident_id: supersededId} = recoveries.find(row => row.screen_id === "recovery");
  await pool.query(`INSERT INTO whatsapp_alert_delivery(id,batch_id,recipient,kind,incident_ids,screen_count,queued_at)
    VALUES($1,$1,$2,'recovery',$3,3,$4)`, [job,one,JSON.stringify(recoveries.map(row => row.incident_id)),at(29)]);
  await pool.query("UPDATE whatsapp_alert_queue SET status='scheduled',delivery_id=$1,attempts=1 WHERE kind='recovery'", [job]);
  await observe("a",31,true);await observe("recovery",29);await observe("recovery",31,true);
  const candidates = [];
  await processAt(31, async message => {
   candidates.push(...message.rows.map(row => row.screenName));
   if(providerOutcome === "uncertain") throw new lib.WhatsAppSendError("uncertain",true);
   return send(message);
  });
  assert.deepEqual(candidates,["a"]);
  const delivery = (await pool.query("SELECT status,incident_ids,screen_count FROM whatsapp_alert_delivery WHERE id=$1", [job])).rows[0];
  assert.deepEqual(delivery,{status:providerOutcome,incident_ids:[sentId],screen_count:1});
  const stale = (await pool.query("SELECT status,delivery_id,attempts FROM whatsapp_alert_queue WHERE incident_id=$1 AND kind='recovery'",[staleId])).rows[0];
  assert.deepEqual(stale,{status:"pending",delivery_id:null,attempts:0});
  sent.length = 0;
  await observe("b",32,true);await processAt(32);await processAt(32);
  assert.deepEqual(sent.map(message => message.rows.map(row => row.screenName)),[["b"]]);
  const superseded = (await pool.query("SELECT status FROM whatsapp_alert_queue WHERE incident_id=$1 AND kind='recovery'",[supersededId])).rows[0];
  check(superseded.status === "cancelled", `temporary stale recoveries retry after a mixed ${providerOutcome} delivery without duplicating submitted or superseded incidents`);
 }
 await reset();await settings({recoveryEmail:false});await observe("a",0);await observe("a",20);await processAt(20);await observe("a",25);await processAt(25);await observe("a",26,true);await processAt(26);await observe("a",31,true);await processAt(31);
 check(sent.length===2,"recovery messages remain disabled unless selected in settings");
 await reset();
 await settings({recoveryEmail:false,recipients:[one],thresholdMinutes:1,groupingMinutes:1});
 await observe("a",-1);
 await observe("a",0,true);
 await observe("b",0);
 await pool.query(`INSERT INTO whatsapp_alert_queue(id,incident_id,recipient,kind,status,queued_at)
   SELECT $1,id,$2,'unavailable','accepted',started_at FROM preview_incident WHERE screen_id='a'`, [crypto.randomUUID(),one]);
 const openOnlyRows = await readSourceRows(async () => {
  const current = await lib.previewWhatsAppManual({now:at(0)});
  assert.equal(current.screenCount,1);
  await lib.queueWhatsAppSend("manual",current.confirmationToken,{now:at(0)});
  await processAt(0);
 });
 assert.deepEqual(openOnlyRows, [["b"],["b"],["b"],["b"]]);
 assert.deepEqual(sent.map(message => [message.kind,message.rows.map(row => row.screenName)]), [["manual",["b"]]]);
 check(true,"manual preview and confirmation and the recovery-disabled worker receive only open incidents from PostgreSQL");

 await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEnabledMinute:-1});
 await processAt(1);
 const recoveryRows = await readSourceRows(() => processAt(2));
 assert.deepEqual(recoveryRows[0],["a","b"]);
 assert.deepEqual(recoveryRows.slice(1).sort(),[["a"],["b"]]);
 assert.deepEqual(sent.filter(message => message.kind === "recovery").map(message => [message.recipient,message.rows.map(row => row.screenName)]), [[one,["a"]]]);
 check(true,"the recovery-enabled worker still finds valid recoveries and delivers the explicit job's screen");

 await reset();
 await settings({recipients:[one,two],thresholdMinutes:1,groupingMinutes:1,recoveryEnabledMinute:10});
 const older = "recover-before-enable", pending = "recover-already-pending", completed = "recover-already-completed";
 const stale = "recover-check-expired", superseded = "recover-superseded", removed = "recover-recipient-removed", current = "recover-current";
 async function notifiedRecovery(id, resolvedMinute, recipients) {
  await screen(id);
  await observe(id,resolvedMinute-1);
  await observe(id,resolvedMinute,true);
  const {rows:[incident]} = await pool.query("SELECT id FROM preview_incident WHERE screen_id=$1", [id]);
  await pool.query(`INSERT INTO whatsapp_alert_queue(id,incident_id,recipient,kind,status,queued_at)
    SELECT gen_random_uuid()::text,$1,recipient,'unavailable','accepted',$2 FROM unnest($3::text[]) AS recipient`,
    [incident.id,at(resolvedMinute-1),recipients]);
  return incident.id;
 }
 await notifiedRecovery(older,3,[one]);
 const pendingId = await notifiedRecovery(pending,3,[one,two]);
 const completedId = await notifiedRecovery(completed,23,[one]);
 await notifiedRecovery(stale,20,[one]);
 await notifiedRecovery(superseded,23,[one]);
 await observe(superseded,23.5);await observe(superseded,24,true);
 await notifiedRecovery(removed,24,[three]);
 await notifiedRecovery(current,24,[one]);
 await pool.query(`INSERT INTO whatsapp_alert_queue(id,incident_id,recipient,kind,status,queued_at)
   VALUES ($1,$2,$3,'recovery','pending',$4), ($5,$6,$3,'recovery','accepted',$7)`,
   [crypto.randomUUID(),pendingId,one,at(4),crypto.randomUUID(),completedId,at(24)]);
 for (const id of [older,pending,completed,removed,current]) await observe(id,25,true);
 const enabledPoll = await readSourceRows(() => processAt(25));
 const dueRecoveries = [pending,current].sort();
 assert.deepEqual(enabledPoll, [dueRecoveries,dueRecoveries]);
 assert.deepEqual(sent.map(message => [message.kind,message.recipient,message.rows.map(row => row.screenName).sort()]),
   [["recovery",one,dueRecoveries]]);
 check(true,"enabled polling prunes old, completed, stale, superseded and removed-recipient history while preserving a queued recovery before the cutoff");

 for (const recoveryEmail of [false,true]) {
  await reset();await settings({recipients:[one,two],thresholdMinutes:1,groupingMinutes:1,recoveryEmail});
  await refresh(["a","b"],0);await refresh(["a","b"],20);
  const {rows:incidents} = await pool.query("SELECT id,screen_id FROM preview_incident ORDER BY screen_id");
  const [completed,eligible] = incidents.map(row => row.id);
  await pool.query(`INSERT INTO whatsapp_alert_queue(id,incident_id,recipient,kind,status,queued_at)
    VALUES (gen_random_uuid()::text,$1,$3,'unavailable','accepted',$6),
           (gen_random_uuid()::text,$1,$4,'unavailable','uncertain',$6),
           (gen_random_uuid()::text,$2,$3,'unavailable','accepted',$6),
           (gen_random_uuid()::text,$2,$5,'unavailable','accepted',$6)`,
    [completed,eligible,one,two,three,at(1)]);
  const queueReads = [];
  const automatic = await readSourceRows(async () => {
   await processAt(20);
   await refresh(["a","b"],21);await processAt(21);
   await processAt(21);
  },queueReads);
  assert.deepEqual(automatic,[["b"],["b"],["b"],[]]);
  assert.deepEqual(queueReads, [[[eligible,one,"accepted"]], [[eligible,one,"accepted"],[eligible,two,"pending"]].sort()]);
  assert.deepEqual(sent.map(message => [message.recipient,message.rows.map(row => row.screenName)]), [[two,["b"]]]);
  const preview = await lib.previewWhatsAppManual({now:at(21)});
  assert.equal(preview.screenCount,2);
  assert.deepEqual(await readSourceRows(() => lib.queueWhatsAppSend("manual",preview.confirmationToken,{now:at(21)})),[["a","b"]]);
  check(true,`automatic polling skips fully handled outages and unsaved recipient history with recovery ${recoveryEmail?"enabled":"disabled"}, while manual reports include both open screens`);
 }

 await reset();await settings({recoveryEmail:false,recipients:[one],thresholdMinutes:1,groupingMinutes:1});
 await observe("a",-4);await observe("a",-3);await processAt(-3);await observe("a",-2);await processAt(-2);
 assert.deepEqual(sent.map(message => message.kind),["unavailable"]);
 const recoverySavePaused = Promise.withResolvers(), resumeRecoverySave = Promise.withResolvers();
 const recoveryEnabledSettings = {...(await lib.whatsappSnapshot()).settings,recoveryEmail:true};
 const recoverySave = lib.saveWhatsAppSettings(recoveryEnabledSettings,"Test admin",async () => {
  recoverySavePaused.resolve();
  await resumeRecoverySave.promise;
 });
 let recoveredMinute;
 try {
  await Promise.race([recoverySavePaused.promise,recoverySave]);
  await pool.query("SELECT pg_sleep(0.02)");
  recoveredMinute = (Date.now() - base) / 60000;
  await observe("a",recoveredMinute,true);
  assert.equal((await pool.query("SELECT recovery_email FROM whatsapp_alert_settings")).rows[0].recovery_email,false);
 } finally { resumeRecoverySave.resolve(); await recoverySave; }
 const {recovery_enabled_at} = (await pool.query("SELECT recovery_enabled_at FROM whatsapp_alert_settings")).rows[0];
 assert.ok(recovery_enabled_at > at(recoveredMinute));
 await processAt(recoveredMinute+.1);await processAt(recoveredMinute+1.1);
 check(sent.length===1,"re-enabling WhatsApp recovery excludes a recovery recorded while the save was waiting");
 await reset();await settings({enabled:false,recipients:[one]});await lib.queueWhatsAppSend("test",undefined,{now:at(80)});
 const sending=Promise.withResolvers(),finishSend=Promise.withResolvers();let concurrentCalls=0;
 const slow=async message=>{concurrentCalls++;sending.resolve();await finishSend.promise;return send(message);};
 const firstDelivery=processAt(80,slow);
 try {
  await Promise.race([sending.promise,firstDelivery]);
  const applicationPool=lib.getPool();
  check(applicationPool.idleCount===applicationPool.totalCount && (await lib.whatsappSnapshot()).settings.recipients.length===1,
    "a slow WhatsApp delivery holds no application connection and settings remain readable");
  await processAt(80,async message=>{concurrentCalls++;return send(message);});
 } finally {finishSend.resolve();await firstDelivery;}
 check(concurrentCalls===1,"concurrent workers share a database lock and cannot send the same job twice");
 await reset();await settings({enabled:false,recipients:[one,two,three,"+97350123456"]});await lib.queueWhatsAppSend("test",undefined,{now:at(90)});await processAt(90);
 check(sent.length===3&&(await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE status='pending'")).rowCount===1,"worker limits each pass to three recipient jobs");await processAt(90);
 check(sent.length===4&&(await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE status='pending'")).rowCount===0,"remaining recipient jobs resume without resending accepted jobs");
 for(const sql of ["UPDATE whatsapp_alert_settings SET threshold_minutes=0", "UPDATE whatsapp_alert_settings SET grouping_minutes=61", "UPDATE whatsapp_alert_settings SET recipients='{}'::jsonb"]){await assert.rejects(()=>pool.query(sql),error=>error.code==="23514");check(true,"database enforces settings constraint: "+sql.split(" SET ")[1].split("=")[0]);}
 await reset();await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1});
 const capacityUrl="https://app.onsign.tv/embed/capacity-shared",capacityFingerprint=lib.previewSourceFingerprint("capacity-shared");
 await pool.query("INSERT INTO entities(id,type,name,parent_id,live_url,is_demo,created_at) SELECT 'capacity-'||g,'screen','Capacity screen '||g,'mall',$1,0,$2 FROM generate_series(1,5001) g",[capacityUrl,at(0).toISOString()]);
 await pool.query("INSERT INTO preview_incident(id,screen_id,source_fingerprint,started_at,last_checked_at) SELECT 'capacity-incident-'||g,'capacity-'||g,$1,$2,$3 FROM generate_series(1,5001) g",[capacityFingerprint,at(0),at(20)]);
 await pool.query("INSERT INTO preview_screen_state(screen_id,source_fingerprint,status,last_checked_at,updated_at) SELECT 'capacity-'||g,$1,'unavailable',$2,$2 FROM generate_series(1,5001) g",[capacityFingerprint,at(20)]);
 const capacityPreview=await lib.previewWhatsAppManual({now:at(20)});await rejects(()=>lib.queueWhatsAppSend("manual",capacityPreview.confirmationToken,{now:at(20)}),400,"manual PDF requests above 5,000 screens fail before creating any jobs");
 await processAt(20);await processAt(21);check(sent.length===1&&sent[0].rows.length===5000,"automatic PDF batches cap at 5,000 complete rows");await processAt(21);check(sent.length===2&&sent[1].rows.length===1,"remaining automatic rows are sent in the next batch without truncation");
 await reset();await pool.query("DELETE FROM entities WHERE id LIKE 'capacity-%'");
 const row={screenName:"Screen *_Name_",locationName:"Mall",regionName:"Dubai",countryName:"United Arab Emirates",startedAt:at(0).toISOString(),lastCheckedAt:at(20).toISOString(),resolvedAt:null};
 const message={kind:"unavailable",recipient:one,rows:[row,{...row,screenName:"Older",startedAt:at(-120).toISOString()}],generatedAt:at(20),referenceId:crypto.randomUUID()};
 const text=lib.whatsAppMessageText(message);check(text.indexOf("Older")<text.indexOf("Screen Name")&&text.includes("GST (UTC+4)")&&text.includes("2 screens"),"message text is ordered by outage duration and identifies time zone and count");
 const long=lib.whatsAppMessageText({...message,kind:"recovery",rows:Array.from({length:100},(_,i)=>({...row,screenName:"Screen "+i,resolvedAt:at(10).toISOString()}))});
 check(long===null,"oversized recovery reports cannot produce a partial chat message");
 check(lib.whatsAppMessageText({...message,kind:"recovery",rows:[{...row,resolvedAt:at(10).toISOString()}]}).includes("Outage lasted: 10m"),"recovery duration ends when the preview recovers");
 const providerIds = new Map([["invalid-id","bad\0id"],["invalid-unicode-id","bad\ud800id"],["invalid-low-surrogate-id","bad\udc00id"],
  ["unicode-id","message📺"],["long-unicode-id","x".repeat(99)+"📺"]]);
 provider=http.createServer(async(req,res)=>{
  let content="";for await(const chunk of req)content+=chunk;
  requests.push({url:req.url,method:req.method,type:req.headers["content-type"],form:Object.fromEntries(new URLSearchParams(content))});
  res.setHeader("Content-Type","application/json");
  if(mode==="http500"){res.statusCode=500;res.end("{}");}
  else if(mode==="http401"){res.statusCode=401;res.end("{}");}
  else if(mode==="disconnect")res.destroy();
  else if(mode==="invalid")res.end("invalid-json");
  else if(mode==="large")res.end("X".repeat(70000));
  else if(mode==="invalid-utf8")res.end(Buffer.concat([Buffer.from('{"sent":true,"id":"'),Buffer.from([0xff]),Buffer.from('"}')]));
  else if(mode==="reject")res.end(JSON.stringify({sent:"false",error:"private test token fake-whatsapp-test-token"}));
  else if(mode==="error-only")res.end(JSON.stringify({error:"private test token fake-whatsapp-test-token"}));
  else if(mode==="contradictory-boolean")res.end(JSON.stringify({sent:true,id:12345,error:"private test token fake-whatsapp-test-token"}));
  else if(mode==="contradictory-string")res.end(JSON.stringify({sent:"true",id:12345,error:{message:"private test token fake-whatsapp-test-token"}}));
  else if(mode==="falsy-error")res.end(JSON.stringify({sent:true,id:12345,error:false}));
  else res.end(JSON.stringify({sent:mode==="boolean"?true:"true",message:"ok",id:providerIds.get(mode)??12345}));
 });
 await new Promise(resolve=>provider.listen(0,"127.0.0.1",resolve));process.env.ULTRAMSG_TEST_ORIGIN="http://127.0.0.1:"+provider.address().port;
 check((await lib.sendWhatsAppMessage(message)).providerId==="12345","transport accepts UltraMsg string success response and records provider id");
 const wire=requests.at(-1);check(wire.method==="POST"&&wire.url==="/instance8591/messages/document"&&wire.type==="application/x-www-form-urlencoded","provider request uses POST form data without token in the URL");
 check(wire.form.to===one&&wire.form.token==="fake-whatsapp-test-token"&&wire.form.priority==="1"&&wire.form.referenceId===message.referenceId&&wire.form.caption===lib.whatsAppDocumentCaption(message)&&Buffer.from(wire.form.document,"base64").subarray(0,5).toString()==="%PDF-","phone plus sign, token, PDF bytes and caption survive form encoding");
 check(wire.form.filename.endsWith("-GST.pdf")&&!wire.form.filename.includes(":"),"attachment filename is readable, timestamped and safe");
 const priorIntegrations = process.env.PIXCOM_CLIENT_INTEGRATIONS;
 try {
  process.env.PIXCOM_CLIENT_INTEGRATIONS = JSON.stringify({"studio-client":{whatsapp:{instanceId:"instance8591",token:"fixture-token"}}});
  await lib.runWithWorkspace({id:"studio-client",name:"Studio Élan / UAE"}, () => lib.sendWhatsAppMessage(message));
  check(requests.at(-1).form.filename.startsWith("studio-elan-uae-preview-alert-") && requests.at(-1).form.caption.includes("Studio Élan / UAE"),"non-Sephora filenames use the active client brand");
 } finally {
  if (priorIntegrations === undefined) delete process.env.PIXCOM_CLIENT_INTEGRATIONS;
  else process.env.PIXCOM_CLIENT_INTEGRATIONS = priorIntegrations;
 }
 check(wire.form.caption.length<1024&&wire.form.caption.includes("2 screens")&&!Object.hasOwn(wire.form,"body"),"document caption contains a short screen-count summary without a separate chat send");
 const recoveryWireMessage={...message,kind:"recovery",rows:message.rows.map(row=>({...row,resolvedAt:at(20).toISOString()}))};await lib.sendWhatsAppMessage(recoveryWireMessage);
 check(requests.at(-1).url==="/instance8591/messages/chat"&&requests.at(-1).form.body.includes("Previews recovered")&&!Object.hasOwn(requests.at(-1).form,"document"),"recovery updates remain concise text messages");
 await lib.sendWhatsAppMessage({...message,kind:"test",rows:[]});check(requests.at(-1).url==="/instance8591/messages/document"&&requests.at(-1).form.caption.includes("Sample PDF")&&Buffer.from(requests.at(-1).form.document,"base64").subarray(0,5).toString()==="%PDF-","test sends a sample PDF through the real document transport");
 const beforePdfFailure=requests.length;await assert.rejects(()=>lib.sendWhatsAppMessage({...message,rows:[]}),error=>error.code==="pdf"&&!error.uncertain);
 check(requests.length===beforePdfFailure,"PDF generation errors fail before any provider request or text fallback");
 mode="boolean";check((await lib.sendWhatsAppMessage(message)).providerId==="12345","transport also accepts boolean success response");
 mode="falsy-error";check((await lib.sendWhatsAppMessage(message)).providerId==="12345","a falsy error field does not contradict provider acceptance");
 mode="unicode-id";check((await lib.sendWhatsAppMessage(message)).providerId==="message📺","transport preserves valid Unicode provider IDs");
 mode="long-unicode-id";check((await lib.sendWhatsAppMessage(message)).providerId==="x".repeat(99),"truncating provider IDs preserves complete Unicode characters");
 for(const [failureMode,code,uncertain] of [["disconnect","uncertain",true],["http500","uncertain",true],["http401","rejected",false],["invalid","uncertain",true],["large","uncertain",true],["reject","rejected",false],["error-only","rejected",false],["contradictory-boolean","uncertain",true],["contradictory-string","uncertain",true],["invalid-id","uncertain",true],["invalid-unicode-id","uncertain",true],["invalid-low-surrogate-id","uncertain",true],["invalid-utf8","uncertain",true]]){mode=failureMode;await assert.rejects(()=>lib.sendWhatsAppMessage(message),error=>error.code===code&&error.uncertain===uncertain&&!error.message.includes("fake-whatsapp-test-token"));check(true,"provider "+failureMode+" is safely classified without leaking credentials");}mode="accept";
 for(const ambiguousMode of ["invalid-id","invalid-unicode-id","contradictory-boolean","contradictory-string"]){
  await reset();await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEmail:false});
  await observe("a",0);await observe("a",20);await processAt(20,lib.sendWhatsAppMessage);
  const beforeSend=requests.length;
  mode=ambiguousMode;await observe("a",21);await processAt(21,lib.sendWhatsAppMessage);
  const {rows:[delivery]}=await pool.query(`SELECT d.status AS delivery_status,d.error_code,d.provider_id,q.status,q.retry_at
    FROM whatsapp_alert_delivery d JOIN whatsapp_alert_queue q ON q.delivery_id=d.id`);
  assert.deepEqual(delivery,{delivery_status:"uncertain",error_code:"uncertain",provider_id:null,status:"uncertain",retry_at:null},ambiguousMode);
  mode="accept";await observe("a",25);await processAt(25,lib.sendWhatsAppMessage);
  check(requests.length===beforeSend+1,ambiguousMode+" provider response becomes uncertain without leaving a sending record or automatically resending");
 }
 const closedProbe=net.createServer();await new Promise(resolve=>closedProbe.listen(0,"127.0.0.1",resolve));const closedPort=closedProbe.address().port;await new Promise(resolve=>closedProbe.close(resolve));const savedOrigin=process.env.ULTRAMSG_TEST_ORIGIN;process.env.ULTRAMSG_TEST_ORIGIN="http://127.0.0.1:"+closedPort;
 await assert.rejects(()=>lib.sendWhatsAppMessage(message),error=>error.code==="connection"&&!error.uncertain);check(true,"refused connections are definite failures eligible for automatic retry");process.env.ULTRAMSG_TEST_ORIGIN=savedOrigin;

 const socketError = (code, syscall) => Object.assign(new Error(code), {code,syscall});
 const unroutable = socketError("ENETUNREACH", "connect");
 const unreachable = socketError("EHOSTUNREACH", "connect");
 const groupedConnectFailure = Object.assign(new AggregateError([unroutable, unreachable, socketError("ETIMEDOUT", "connect")]), {code:unroutable.code});
 const groupedUncertainFailure = Object.assign(new AggregateError([unroutable, socketError("EHOSTUNREACH", "write")]), {code:unroutable.code});
 for (const [description, failureCause, retryable] of [
  ["an explicit connection timeout", socketError("UND_ERR_CONNECT_TIMEOUT"), true],
  ["an unreachable network during connect", unroutable, true],
  ["an unreachable host during connect", unreachable, true],
  ["an aggregate of failed connection attempts", groupedConnectFailure, true],
  ["an aggregate that includes a write failure", groupedUncertainFailure, false],
  ["a timeout after provider receipt", null, false],
 ]) {
  await reset();await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEmail:false});
  await observe("a",0);await observe("a",20);await processAt(20,lib.sendWhatsAppMessage);
  const beforeFailure=requests.length, actualFetch=globalThis.fetch;
  globalThis.fetch=async (...args)=>{
   if (failureCause) throw new TypeError("fetch failed",{cause:failureCause});
   // The provider receives the complete request, but the caller times out before seeing its response.
   const response=await actualFetch(...args);
   await response.body?.cancel();
   throw new DOMException("Request timed out","TimeoutError");
  };
  try {
   await observe("a",21);await processAt(21,lib.sendWhatsAppMessage);
  } finally {globalThis.fetch=actualFetch;}
  const {rows:[failure]}=await pool.query(`SELECT d.status AS delivery_status,d.error_code,q.status,q.retry_at
    FROM whatsapp_alert_delivery d JOIN whatsapp_alert_queue q ON q.delivery_id=d.id`);
  assert.deepEqual(failure,retryable
   ? {delivery_status:"failed",error_code:"connection",status:"pending",retry_at:at(22)}
   : {delivery_status:"uncertain",error_code:"uncertain",status:"uncertain",retry_at:null},description);
  const receivedOnFirstAttempt=failureCause?0:1;
  assert.equal(requests.length,beforeFailure+receivedOnFirstAttempt,description);
  await observe("a",21.5);await processAt(21.5,lib.sendWhatsAppMessage);
  assert.equal(requests.length,beforeFailure+receivedOnFirstAttempt,description);
  await observe("a",22);await processAt(22,lib.sendWhatsAppMessage);await processAt(23,lib.sendWhatsAppMessage);
  const {rows:[finished]}=await pool.query("SELECT status,attempts FROM whatsapp_alert_queue");
  assert.deepEqual(finished,retryable?{status:"accepted",attempts:2}:{status:"uncertain",attempts:1},description);
  check(requests.length===beforeFailure+receivedOnFirstAttempt+Number(retryable),description+(retryable
   ? " retries once and delivers to the provider"
   : " stays unconfirmed and never resends"));
 }

 const portProbe=net.createServer();await new Promise(resolve=>portProbe.listen(0,"127.0.0.1",resolve));const port=portProbe.address().port;await new Promise(resolve=>portProbe.close(resolve));
 const origin="http://127.0.0.1:"+port,password=crypto.randomBytes(24).toString("base64url"),bootstrap=crypto.randomBytes(32).toString("hex");
 await reset();await settings({enabled:false,recipients:[one,two]});
 media = await createTestMediaStorage();
 const serverEnv={...process.env,...media.env,COMPLAINT_ALERTS_ENABLED:"false",PORT:String(port),HOSTNAME:"127.0.0.1",AUTH_URL:origin,AUTH_ADDITIONAL_ORIGINS:"",ALLOW_LAN_HTTP:"false",AUTH_SECRET:crypto.randomBytes(48).toString("hex"),AUTH_ADMIN_EMAIL:"admin@example.test",AUTH_BOOTSTRAP_HASH:crypto.createHash("sha256").update(bootstrap).digest("hex"),AUTH_BOOTSTRAP_EXPIRES:String(Date.now()+600000),EMAIL_ALERT_WORKER_DISABLED:"true",WHATSAPP_ALERT_WORKER_DISABLED:"true",PREVIEW_HEALTH_DISABLED:"true"};
 server=spawn(process.execPath,[path.join(root,".next/standalone/server.js")],{cwd:root,env:{...serverEnv,TRUST_PROXY:"true"},stdio:["ignore","pipe","pipe"]});server.stdout.on("data",chunk=>logs+=chunk);server.stderr.on("data",chunk=>logs+=chunk);
 let ready=false;for(let attempt=0;attempt<60;attempt++){try{if((await fetch(origin+"/api/health")).status===200){ready=true;break;}}catch{}if(server.exitCode!==null)break;await new Promise(resolve=>setTimeout(resolve,500));}assert.ok(ready,"compiled test server starts: "+logs.slice(-1000));
 const request=(route,body,cookie="",extra={})=>fetch(origin+route,{method:body===undefined?"GET":"POST",headers:{Origin:origin,"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
 for(const [route,body] of [["/api/whatsapp-alerts",undefined],["/api/whatsapp-alerts",valid],["/api/whatsapp-alerts/test",{}],["/api/whatsapp-alerts/manual",undefined],["/api/whatsapp-alerts/manual",{confirmationToken:"0".repeat(64)}]])check((await request(route,body)).status===401,"anonymous access blocked: "+route+(body?" POST":" GET"));
 assert.equal((await request("/api/activate",{token:bootstrap,password})).status,200);const login=await request("/api/auth/sign-in/email",{email:"admin@example.test",password});const cookie=login.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ");
 const verifyPost=queuedPostChecks(request,{email:"admin@example.test",password},pool);
 const alertSnapshot=async()=>({
   settings:(await pool.query("SELECT * FROM whatsapp_alert_settings ORDER BY client_id,id")).rows,
   deliveries:(await pool.query("SELECT * FROM whatsapp_alert_delivery ORDER BY id")).rows,
   queue:(await pool.query("SELECT * FROM whatsapp_alert_queue ORDER BY id")).rows,
   activity:(await pool.query("SELECT * FROM activity_log WHERE entity_name='WhatsApp alerts' ORDER BY id")).rows,
   sent:requests.length,
 });
 const verifySend=(route,body)=>verifyPost({
   route, body, snapshot:alertSnapshot,
   lock:"SELECT pg_advisory_xact_lock(724021,hashtext('sephora'))",
 });
 assert.equal((await request("/api/users",{action:"create",name:"Controller",email:"controller@example.test",role:"controller",password},cookie)).status,200);const ctl=await request("/api/auth/sign-in/email",{email:"controller@example.test",password});const ctlCookie=ctl.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ");
 for(const [route,body] of [["/api/whatsapp-alerts",undefined],["/api/whatsapp-alerts",valid],["/api/whatsapp-alerts/test",{}],["/api/whatsapp-alerts/manual",undefined],["/api/whatsapp-alerts/manual",{confirmationToken:"0".repeat(64)}]])check((await request(route,body,ctlCookie)).status===403,"Controller access blocked: "+route+(body?" POST":" GET"));
 const snapshotResponse=await request("/api/whatsapp-alerts",undefined,cookie),snapshot=await snapshotResponse.json();check(snapshotResponse.status===200&&snapshotResponse.headers.get("cache-control")==="no-store"&&!JSON.stringify(snapshot).includes("fake-whatsapp-test-token"),"Admin API snapshot is uncached and excludes token");
 for(const [route,body] of [["/api/whatsapp-alerts",snapshot.settings],["/api/whatsapp-alerts/test",{}],["/api/whatsapp-alerts/manual",{confirmationToken:"0".repeat(64)}]])check((await request(route,body,cookie,{Origin:"https://attacker.test"})).status===403,"cross-origin write rejected: "+route);
 check((await request("/api/whatsapp-alerts",{...snapshot.settings,recipients:["123@g.us"]},cookie)).status===400,"API rejects group identifiers");
 check((await request("/api/whatsapp-alerts",{...snapshot.settings,thresholdMinutes:0},cookie)).status===400,"API validates timing bounds");
 await verifyPost({route:"/api/whatsapp-alerts",body:snapshot.settings,snapshot:alertSnapshot,lock:"SELECT id FROM whatsapp_alert_settings WHERE client_id='sephora' AND id='main' FOR UPDATE"});
 const saved=await request("/api/whatsapp-alerts",snapshot.settings,cookie);
 check(saved.status===200,"Admin can save individual recipients with automatic alerts disabled");
 const savedRevision=(await saved.json()).settings.revision;
 const testRevision={revision:savedRevision};
 check((await request("/api/whatsapp-alerts",snapshot.settings,cookie)).status===409,"API rejects stale settings revision");
 check((await request("/api/whatsapp-alerts/test",{...testRevision,recipient:three},cookie)).status===400,"test request cannot override saved numbers");
 for (const body of [{},{revision:"-".repeat(36)}]) {
  check((await request("/api/whatsapp-alerts/test",body,cookie)).status===400,"test sends require a valid reviewed revision");
 }
 const staleTest=await request("/api/whatsapp-alerts/test",{revision:snapshot.settings.revision},cookie);
 check(staleTest.status===409&&(await staleTest.json()).code==="alert_settings_changed","test sends reject a revision shown before a settings change");
 check((await request("/api/whatsapp-alerts/manual",{confirmationToken:"invalid"},cookie)).status===400,"manual request requires the reviewed confirmation token");
 for(const [body,status,label,type] of [["{",400,"malformed JSON","application/json"],["[]",400,"JSON arrays","application/json"],["null",400,"null JSON","application/json"],["{}",415,"non-JSON content types","text/plain"],["X".repeat(65537),413,"oversized JSON bodies","application/json"]]){
  const response=await fetch(origin+"/api/whatsapp-alerts",{method:"POST",headers:{Origin:origin,Cookie:cookie,"Content-Type":type},body});check(response.status===status,"API rejects "+label);
 }
 await verifySend("/api/whatsapp-alerts/test",testRevision);
 const before=requests.length;check((await request("/api/whatsapp-alerts/test",testRevision,cookie)).status===202&&requests.length===before,"API queues tests durably without contacting the provider during the request");
 await lib.processWhatsAppAlerts();check(requests.length===before+2,"worker sends queued API tests through the local HTTP provider fixture");
 check((await request("/api/whatsapp-alerts/test",testRevision,cookie)).status===429,"API test cooldown persists across requests");
 for (const suffix of ["","?revision=invalid",`?revision=${savedRevision}&revision=${savedRevision}`]) {
  check((await request("/api/whatsapp-alerts/manual"+suffix,undefined,cookie)).status===400,"manual preview requires one valid reviewed revision");
 }
 const stalePreview=await request(`/api/whatsapp-alerts/manual?revision=${snapshot.settings.revision}`,undefined,cookie);
 check(stalePreview.status===409&&(await stalePreview.json()).code==="alert_settings_changed","manual preview rejects a revision shown before a settings change");
 await lib.recordPreviewResult({screenId:"manual",token:token("manual"),checkedAt:Date.now()-30000,received:false});const manualRes=await request(`/api/whatsapp-alerts/manual?revision=${savedRevision}`,undefined,cookie),apiPreview=await manualRes.json();
 check(manualRes.headers.get("cache-control")==="no-store"&&apiPreview.screenCount===1&&apiPreview.recipientCount===2&&!JSON.stringify(apiPreview).includes("whatsapp-test-"),"API confirmation contains counts without source tokens");
 check((await request("/api/whatsapp-alerts/manual",{confirmationToken:apiPreview.confirmationToken,recipient:three},cookie)).status===400,"manual request cannot override saved recipients");
 await verifySend("/api/whatsapp-alerts/manual",{confirmationToken:apiPreview.confirmationToken});
 check((await request("/api/whatsapp-alerts/manual",{confirmationToken:apiPreview.confirmationToken},cookie)).status===202,"Admin manual API queues a current report");await lib.processWhatsAppAlerts();
 check((await pool.query("SELECT id FROM whatsapp_alert_delivery WHERE kind='manual' AND status='accepted'")).rowCount===2,"manual delivery outcomes are recorded separately for both numbers");
 check((await request("/api/whatsapp-alerts/manual",{confirmationToken:apiPreview.confirmationToken},cookie)).status===429,"API manual cooldown persists across requests");
 for(const table of ["whatsapp_alert_settings","whatsapp_alert_queue","whatsapp_alert_delivery"]){await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_health_test`);try{check((await request("/api/health")).status===503,"health detects missing "+table);}finally{await pool.query(`ALTER TABLE ${table}_health_test RENAME TO ${table}`);}}
 await pool.query("UPDATE server_migrations SET name='whatsapp_health_fixture' WHERE name='0008_whatsapp_alerts.sql'");try{check((await request("/api/health")).status===503,"health detects missing WhatsApp migration");}finally{await pool.query("UPDATE server_migrations SET name='0008_whatsapp_alerts.sql' WHERE name='whatsapp_health_fixture'");}
 check((await request("/api/health")).status===200,"health returns healthy after schema restoration");
 check((await request("/admin/settings",undefined,cookie)).status===200,"Settings page renders the integrated WhatsApp panel");
 // Restart the compiled application with its own worker enabled and verify packaged PDF delivery.
 await pool.query("UPDATE whatsapp_alert_delivery SET queued_at=now()-interval '2 minutes' WHERE kind='test'");
 server.kill();if(server.exitCode===null)await new Promise(resolve=>server.once("exit",resolve));
 server=spawn(process.execPath,[path.join(root,".next/standalone/server.js")],{cwd:root,env:{...serverEnv,WHATSAPP_ALERT_WORKER_DISABLED:"false"},stdio:["ignore","pipe","pipe"]});server.stdout.on("data",chunk=>logs+=chunk);server.stderr.on("data",chunk=>logs+=chunk);
 let workerReady=false;for(let attempt=0;attempt<60;attempt++){try{if((await fetch(origin+"/api/health")).status===200){workerReady=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,250));}assert.ok(workerReady,"compiled background-worker fixture starts");
 const packagedBefore=requests.length;check((await request("/api/whatsapp-alerts/test",testRevision,cookie)).status===202,"compiled server queues the PDF smoke test");
 const deliveryDeadline=Date.now()+20000;while(Date.now()<deliveryDeadline&&requests.length<packagedBefore+2)await new Promise(resolve=>setTimeout(resolve,250));
 check(requests.length===packagedBefore+2&&requests.slice(packagedBefore).every(item=>item.url.endsWith("/messages/document")&&Buffer.from(item.form.document,"base64").subarray(0,5).toString()==="%PDF-"),"compiled background worker sends valid PDFs using packaged font/logo assets");
 if(process.env.TEST_WHATSAPP_UI==="true"){
  const fixture=path.join(root,".server-runtime/whatsapp-ui.json"),resume=path.join(root,".server-runtime/whatsapp-ui-resume");await fs.unlink(resume).catch(()=>{});await fs.writeFile(fixture,JSON.stringify({origin,email:"admin@example.test",password,databaseName}));console.log("WhatsApp UI fixture ready");
  try{const deadline=Date.now()+600000;while(Date.now()<deadline){if(await fs.stat(resume).then(()=>true).catch(()=>false))break;await new Promise(resolve=>setTimeout(resolve,500));}check(await fs.stat(resume).then(()=>true).catch(()=>false),"browser verification completed before timeout");}finally{await fs.unlink(fixture).catch(()=>{});await fs.unlink(resume).catch(()=>{});}
 }
 console.log(`${checks} WhatsApp alert checks passed on isolated PostgreSQL and local HTTP provider.`);
}finally{
 if(server&&server.exitCode===null){server.kill();await new Promise(resolve=>server.once("exit",resolve));}
 await media?.dispose();
 if(provider){provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
 if(lib)await Promise.all([closeTestPool(lib.getPool()),closeTestPool(lib.getPool("sephora","alert-delivery"))]);await closeTestPool(pool);await adminPool.query('DROP DATABASE IF EXISTS "'+databaseName+'" WITH (FORCE)');await closeTestPool(adminPool);await fs.unlink(output).catch(()=>{});
}
