import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";
import { queuedPostChecks } from "./fixtures/queued-write.mjs";
import { createTestMediaStorage } from "./fixtures/media-storage.mjs";

const root=process.cwd(),databaseName="sephora_email_test_"+crypto.randomBytes(8).toString("hex");
const adminUrl=requireTestDatabaseUrl();adminUrl.pathname="/postgres";
const testUrl=requireTestDatabaseUrl();testUrl.pathname="/"+databaseName;
const adminPool=new pg.Pool({connectionString:adminUrl.toString()}),pool=new pg.Pool({connectionString:testUrl.toString()});
await adminPool.query('CREATE DATABASE "'+databaseName+'"');
await migrate(pool);await migrate(pool);
// A workspace provider entry takes precedence over the loopback SMTP fixture's credentials.
process.env.PIXCOM_CLIENT_INTEGRATIONS="";
process.env.DATABASE_URL=testUrl.toString();process.env.ALERT_EMAIL_USER="alerts@example.test";process.env.ALERT_EMAIL_APP_PASSWORD="fake-test-secret";
const output=new URL("../.server-runtime/email-alert-test.cjs",import.meta.url);
await fs.mkdir(new URL("../.server-runtime/",import.meta.url),{recursive:true});
await build({stdin:{contents:'export * from "./lib/email-alert-server"; export * from "./lib/email-alert-shared"; export * from "./lib/alert-mail"; export * from "./lib/preview-incidents"; export {getPool} from "./lib/database";',resolveDir:root,loader:"ts"},outfile:fileURLToPath(output),platform:"node",format:"cjs",bundle:true,external:["pg","nodemailer"]});
const lib=createRequire(import.meta.url)(fileURLToPath(output));
let checks=0,server,media,logs="";
const check=(value,message)=>{assert.ok(value,message);checks++;console.log("PASS "+message);};
const base=Date.now(),at=minutes=>new Date(base+minutes*60000);
const sent=[];const send=async mail=>{sent.push(mail);return {accepted:mail.recipients,rejected:[]};};
const smtpMessages=[],connections=new Set();let smtpMode="accept",greetingTimeouts=0,greetingBytes=0;
const smtp=net.createServer(socket=>{
  connections.add(socket);socket.on("close",()=>connections.delete(socket));socket.on("error",()=>{});
  if (smtpMode==="greeting-timeout") {
    greetingTimeouts++;
    socket.on("data",chunk=>{greetingBytes+=chunk.length;});
    return;
  }
  let buffer="",data=false,message=[],recipients=[];
  socket.write("220 localhost test SMTP\r\n");
  socket.on("data",chunk=>{
    buffer+=chunk.toString();let split;
    while((split=buffer.indexOf("\r\n"))>=0){
      const line=buffer.slice(0,split);buffer=buffer.slice(split+2);
      if(data){
        if(line!=="."){message.push(line);continue;}
        data=false;smtpMessages.push({data:message.join("\r\n"),recipients:[...recipients]});message=[];
        if(smtpMode==="uncertain"){socket.destroy();return;}
        socket.write(smtpMode==="reject"?"450 temporarily rejected\r\n":"250 accepted\r\n");continue;
      }
      if(/^EHLO/i.test(line))socket.write("250-localhost\r\n250 8BITMIME\r\n");
      else if(/^MAIL FROM:/i.test(line)){recipients=[];socket.write("250 sender accepted\r\n");}
      else if(/^RCPT TO:/i.test(line)){
        if(smtpMode==="partial"&&line.includes("two@example.test"))socket.write("450 temporarily rejected\r\n");
        else{recipients.push(line);socket.write("250 recipient accepted\r\n");}
      }
      else if(/^DATA/i.test(line)){data=true;socket.write("354 send data\r\n");}
      else if(/^QUIT/i.test(line))socket.end("221 bye\r\n");
      else socket.write("250 OK\r\n");
    }
  });
});
await new Promise(resolve=>smtp.listen(0,"127.0.0.1",resolve));
process.env.ALERT_SMTP_TEST_HOST="127.0.0.1";process.env.ALERT_SMTP_TEST_PORT=String(smtp.address().port);
async function entity(id,type,parentId=null,url=null){await pool.query("INSERT INTO entities (id,type,name,parent_id,live_url,is_demo,created_at) VALUES ($1,$2,$3,$4,$5,0,$6)",[id,type,id==="a"?"Screen <script>":id,parentId,url,at(0).toISOString()]);}
const token=id=>"email-test-"+id;
async function screen(id){await entity(id,"screen","mall","https://app.onsign.tv/embed/"+token(id));}
async function observe(id,minutes,received=false){await lib.recordPreviewResult({screenId:id,token:token(id),checkedAt:at(minutes).getTime(),received});}
async function refresh(ids,minutes){for(const id of ids)await observe(id,minutes);}
async function settings(change){await pool.query("UPDATE email_alert_settings SET enabled=$1,threshold_minutes=$2,grouping_minutes=$3,recovery_email=$4,recipients=$5,updated_at=$6,revision=$7,recovery_enabled_at=CASE WHEN $1 AND $4 THEN $8::timestamptz END WHERE id='main'",[change.enabled??true,change.thresholdMinutes??20,change.groupingMinutes??5,change.recoveryEmail??true,JSON.stringify(change.recipients??["one@example.test","two@example.test"]),at(-1),crypto.randomUUID(),at(change.recoveryEnabledMinute??-1)]);}
try {
  const defaults=await lib.emailAlertSnapshot();
  check(!defaults.settings.enabled&&defaults.settings.thresholdMinutes===20&&defaults.settings.groupingMinutes===5,"alerts default disabled with 20-minute qualification and 5-minute grouping");
  check(!JSON.stringify(defaults).includes("fake-test-secret"),"sender password is never returned by the settings snapshot");
  const valid={...defaults.settings,enabled:true,recipients:["one@example.test"]};
  check(lib.parseEmailAlertSettings(valid).recipients[0]==="one@example.test","valid saved recipients and settings are accepted");
  for(const patch of [{thresholdMinutes:0},{thresholdMinutes:1441},{groupingMinutes:0},{groupingMinutes:61},{enabled:"true"},{recipients:[]},{recipients:["invalid"]},{recipients:["one@example.test","ONE@example.test"]},{recipients:["victim@example.test\r\nBcc:other@example.test"]},{recipients:Array(21).fill("one@example.test")}]){
    assert.throws(()=>lib.parseEmailAlertSettings({...valid,...patch}));checks++;
  }
  await entity("country","country");await entity("region","region","country");await entity("mall","store","region");
  for(const id of ["a","b","c","early"])await screen(id);
  await entity("missing","screen","mall");await entity("unsupported","screen","mall","https://example.test/preview");
  await observe("a",0);await observe("b",0);await observe("early",0);await observe("c",3);
  await settings({});
  await refresh(["a","b","early"],19);await lib.processEmailAlerts({now:at(19),send});
  check((await pool.query("SELECT COUNT(*)::int AS count FROM email_alert_queue")).rows[0].count===0,"no notification qualifies before the selected outage threshold");
  await refresh(["a","b","early"],20);await lib.processEmailAlerts({now:at(20),send});
  check(sent.length===0&&(await pool.query("SELECT COUNT(*)::int AS count FROM email_alert_queue")).rows[0].count===3,"qualified issues are queued without sending before the grouping window");
  await refresh(["a","b","c"],23);await lib.processEmailAlerts({now:at(23),send});
  await observe("early",24,true);await refresh(["a","b","c"],24.99);await lib.processEmailAlerts({now:at(24.99),send});
  check(sent.length===0,"grouping does not send early");
  await refresh(["a","b","c"],25);await lib.processEmailAlerts({now:at(25),send});
  check(sent.length===1&&sent[0].rows.length===3,"one email combines issues qualifying at different times within the window");
  check(!sent[0].rows.some(row=>row.screenName==="early"),"a preview recovered before send is excluded");
  check(!JSON.stringify(sent[0]).includes("liveUrl")&&!JSON.stringify(sent[0]).includes("email-test-"),"email payloads do not contain preview links or tokens");
  await refresh(["a","b","c"],26);await lib.processEmailAlerts({now:at(26),send});
  check(sent.length===1,"subsequent checks do not repeat the same outage alert");
  await observe("a",27,true);await refresh(["b","c"],27);await lib.processEmailAlerts({now:at(27),send});
  await pool.query("UPDATE email_alert_settings SET updated_at=$1,recipients=$2 WHERE id='main'",[at(28),JSON.stringify(["two@example.test","edited@example.test"])]);
  await observe("a",32,true);await refresh(["b","c"],32);await lib.processEmailAlerts({now:at(32),send});
  check(sent.length===2&&sent[1].kind==="recovery"&&sent[1].rows.length===1,"recovery emails are grouped only for previously notified incidents");
  check(JSON.stringify(sent[1].recipients)===JSON.stringify(["two@example.test"]),"settings edits preserve a queued recovery for current recipients who received the outage");
  await observe("a",33);await observe("a",53);await lib.processEmailAlerts({now:at(53),send});
  await observe("a",58);await lib.processEmailAlerts({now:at(58),send});
  check(sent.length===3,"a separate later outage can send a new alert");
  const content=lib.alertMailContent(sent[0]);
  check(content.html.includes("&lt;script&gt;")&&!content.html.includes("Screen <script>"),"screen and location text is escaped in HTML email");
  check(content.text.includes("GST")&&content.text.includes("Preview unavailable")&&content.subject.includes("3 screens"),"email includes grouped screen counts and GST timestamps");
  const templateRows=[
    {screenName:"Short outage",locationName:"Dalma Mall",regionName:"Abu Dhabi",countryName:"United Arab Emirates",startedAt:at(10).toISOString(),lastCheckedAt:at(25).toISOString(),resolvedAt:null},
    {screenName:"Long outage with a very long screen name & <special> characters",locationName:"Mall of the Emirates with a long location name",regionName:"Dubai",countryName:"United Arab Emirates",startedAt:at(0).toISOString(),lastCheckedAt:at(25).toISOString(),resolvedAt:null},
  ];
  const sample={...sent[0],rows:templateRows,generatedAt:at(25)};
  const outageTemplate=lib.alertMailContent(sample);
  check(outageTemplate.html.indexOf("Long outage")<outageTemplate.html.indexOf("Short outage")&&outageTemplate.text.indexOf("Long outage")<outageTemplate.text.indexOf("Short outage"),"HTML and plain text list longest outages first");
  check(outageTemplate.html.includes("Screen / location")&&!outageTemplate.html.includes('<th scope="col" style="padding:12px;text-align:left;background:#edf4f0;width:40%">Location</th>'),"email combines screen and location in a narrower three-column table");
  check((outageTemplate.html.match(/All times GST/g)||[]).length===1&&outageTemplate.html.includes("UTC+4"),"email states the timezone once");
  check(lib.alertMailContent({...sample,rows:[templateRows[0]]}).text.startsWith("Preview unavailable · 1 screen\n"),"single-screen headings use singular wording");
  const recoveryTemplate=lib.alertMailContent({...sample,kind:"recovery",rows:templateRows.map(row=>({...row,resolvedAt:at(20).toISOString()}))});
  check(recoveryTemplate.html.includes("Outage duration")&&recoveryTemplate.html.includes("<strong>Recovered</strong>")&&recoveryTemplate.html.includes("#208766"),"recovery template includes green status and recovery timestamps");
  check(!lib.alertMailContent(sample,false).html.includes("cid:"),"missing logo falls back to readable text branding");
  const logoData="data:image/png;base64,"+(await fs.readFile(path.join(root,"public/images/pixcom-report-logo.png"))).toString("base64");
  for(const [name,template] of [["outage",outageTemplate],["recovery",recoveryTemplate],["test",lib.alertMailContent({...sample,kind:"test",rows:[]})]])await fs.writeFile(path.join(root,".server-runtime","email-template-"+name+".html"),template.html.replace("cid:pixcom-alert-logo",logoData));
  await lib.sendAlertMail(sent[0]);
  check(smtpMessages.length===1&&smtpMessages[0].recipients.length===2,"actual SMTP delivery targets all saved recipients in one message");
  check(!smtpMessages[0].data.includes("two@example.test")&&!/\r\nBcc:/i.test(smtpMessages[0].data),"recipient addresses remain private in delivered message headers");
  check(smtpMessages[0].data.includes("Content-ID: <pixcom-alert-logo>")&&smtpMessages[0].data.includes("Content-Type: image/png"),"SMTP includes the brand logo as an inline attachment");
  smtpMode="partial";
  assert.deepEqual(await lib.sendAlertMail(sent[0]),{accepted:["one@example.test"],rejected:["two@example.test"]});
  check(smtpMessages.at(-1).recipients.length===1,"SMTP returns separate accepted and rejected envelope recipients");
  smtpMode="reject";await assert.rejects(lib.sendAlertMail(sent[0]),error=>error.code==="rejected"&&!error.uncertain);checks++;
  smtpMode="uncertain";await assert.rejects(lib.sendAlertMail(sent[0]),error=>error.uncertain);checks++;smtpMode="accept";
  // Separate fresh incident for bounded retry and ambiguous-delivery behavior.
  await screen("retry");await observe("retry",60);await observe("retry",80);await lib.processEmailAlerts({now:at(80),send});
  await observe("retry",85);let failures=0;
  await lib.processEmailAlerts({now:at(85),send:async()=>{failures++;throw new lib.AlertMailError("connection");}});
  await observe("retry",85.5);await lib.processEmailAlerts({now:at(85.5),send});
  check(failures===1&&sent.length===3,"failed delivery is deferred until its retry time");
  await observe("retry",86);await lib.processEmailAlerts({now:at(86),send});
  check(sent.length===4,"a definite delivery failure retries without losing the incident");
  await screen("uncertain");await observe("uncertain",90);await observe("uncertain",110);await lib.processEmailAlerts({now:at(110),send});
  await observe("uncertain",115);await lib.processEmailAlerts({now:at(115),send:async()=>{throw new lib.AlertMailError("uncertain",true);}});
  await observe("uncertain",116);await lib.processEmailAlerts({now:at(116),send});
  check(sent.length===4&&(await pool.query("SELECT count(*)::int AS count FROM email_alert_queue WHERE status='uncertain'")).rows[0].count===1,"ambiguous sends are not automatically repeated");
  await screen("changed");await observe("changed",120);await observe("changed",140);await lib.processEmailAlerts({now:at(140),send});
  await pool.query("UPDATE entities SET live_url='https://app.onsign.tv/embed/replaced' WHERE id='changed'");
  await lib.processEmailAlerts({now:at(145),send});
  check(sent.length===4,"changed preview links cannot send an obsolete incident alert");
  await screen("stale");await observe("stale",150);await lib.processEmailAlerts({now:at(180),send});
  check(!(await pool.query("SELECT q.id FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id='stale'")).rowCount,"stale observations do not create an alert");
  await screen("concurrent");await observe("concurrent",190);await observe("concurrent",210);await lib.processEmailAlerts({now:at(210),send});
  await observe("concurrent",215);await Promise.all([lib.processEmailAlerts({now:at(215),send}),lib.processEmailAlerts({now:at(215),send})]);
  check(sent.length===5,"concurrent workers cannot send the same queued outage twice");
  await settings({enabled:false});
  await screen("disabled");await observe("disabled",220);await observe("disabled",240);await lib.processEmailAlerts({now:at(240),send});
  check(sent.length===5,"disabled settings stop background alerts");
  const before=await lib.emailAlertSnapshot();
  await lib.saveEmailAlertSettings({...before.settings,recipients:["new@example.test"]},"Test Admin");
  await assert.rejects(lib.saveEmailAlertSettings(before.settings,"Test Admin"),error=>error.status===409);checks++;
  check((await lib.emailAlertSnapshot()).settings.recipients[0]==="new@example.test","Admins can edit the saved recipient list with concurrent-edit protection");
  await settings({recipients:["old@example.test"]});
  await screen("recipient-edit");await observe("recipient-edit",250);await observe("recipient-edit",270);await lib.processEmailAlerts({now:at(270),send});
  await settings({recipients:["latest@example.test"]});await observe("recipient-edit",275);await lib.processEmailAlerts({now:at(275),send});
  check(sent.at(-1).recipients[0]==="latest@example.test","recipient edits apply to a queued batch before delivery");
  await screen("restart");await observe("restart",280);await observe("restart",300);await lib.processEmailAlerts({now:at(300),send});
  const orphanId=crypto.randomUUID();
  await pool.query("INSERT INTO email_alert_delivery (id,kind,status,recipients,screen_count,started_at) VALUES ($1,'unavailable','sending','[]',1,$2)",[orphanId,at(305)]);
  await pool.query("UPDATE email_alert_queue q SET status='sending',delivery_id=$1 FROM preview_incident i WHERE q.incident_id=i.id AND i.screen_id='restart'",[orphanId]);
  const countBeforeRestart=sent.length;await observe("restart",305);await lib.processEmailAlerts({now:at(305),send});
  check(sent.length===countBeforeRestart&&(await pool.query("SELECT status FROM email_alert_delivery WHERE id=$1",[orphanId])).rows[0].status==="uncertain","a sender restart records an interrupted send without repeating it");
  const fakePassword=process.env.ALERT_EMAIL_APP_PASSWORD;delete process.env.ALERT_EMAIL_APP_PASSWORD;
  check(!lib.alertSender().configured,"missing Gmail credentials are reported as unconfigured");
  const missingConfig=await lib.emailAlertSnapshot();
  await assert.rejects(lib.saveEmailAlertSettings(missingConfig.settings,"Test Admin"),error=>error.status===400);checks++;
  await assert.rejects(lib.sendTestAlert(),error=>error.status===400);checks++;
  process.env.ALERT_EMAIL_APP_PASSWORD=fakePassword;
  await settings({enabled:false});

  await screen("manual");await observe("manual",310);
  const manualBeforeQueue=JSON.stringify((await pool.query("SELECT * FROM email_alert_queue ORDER BY id")).rows);
  const manualPreview=await lib.previewManualAlert({now:at(310)});
  check(manualPreview.screenCount===1&&manualPreview.recipientCount===2,"manual preview includes a fresh outage below the duration threshold while automatic alerts are disabled");
  const manualBeforeSent=sent.length;
  const manualResult=await lib.sendManualAlert(manualPreview.confirmationToken,{now:at(310),send});
  check(manualResult.status==="sent"&&sent.length===manualBeforeSent+1&&sent.at(-1).kind==="manual","manual reports send immediately without grouping");
  check(JSON.stringify((await pool.query("SELECT * FROM email_alert_queue ORDER BY id")).rows)===manualBeforeQueue,"manual sends do not modify the automatic queue or notification state");
  await assert.rejects(lib.sendManualAlert(manualPreview.confirmationToken,{now:at(310.5),send}),error=>error.status===429);checks++;
  await lib.sendManualAlert(manualPreview.confirmationToken,{now:at(311.1),send});
  check(sent.length===manualBeforeSent+2,"a previously emailed current outage may be manually sent again after the rate limit");
  const beforeEdit=await lib.previewManualAlert({now:at(311.2)});await settings({enabled:false,recipients:["changed@example.test"]});
  await assert.rejects(lib.sendManualAlert(beforeEdit.confirmationToken,{now:at(312.2),send}),error=>error.status===409);checks++;
  const beforeRecovery=await lib.previewManualAlert({now:at(312.2)});await observe("manual",312.3,true);
  await assert.rejects(lib.sendManualAlert(beforeRecovery.confirmationToken,{now:at(312.4),send}),error=>error.status===409);checks++;
  await observe("manual",314);
  const beforeWriterLock=await lib.previewManualAlert({now:at(314)});
  const deliveriesBeforeWriterLock=(await pool.query("SELECT id FROM email_alert_delivery WHERE kind='manual'")).rowCount;
  await assert.rejects(lib.sendManualAlert(beforeWriterLock.confirmationToken,{now:at(314.5),send,
    lock:async()=>{await observe("manual",314.1,true);}}),error=>error.status===409);
  check((await pool.query("SELECT id FROM email_alert_delivery WHERE kind='manual'")).rowCount===deliveriesBeforeWriterLock,
    "recovery during the manual writer check requests a fresh email confirmation without recording a delivery");
  const emptyManual=await lib.previewManualAlert({now:at(320)});
  check(emptyManual.screenCount===0,"manual reports exclude recovered, changed-source and stale previews");
  await assert.rejects(lib.sendManualAlert(emptyManual.confirmationToken,{now:at(320),send}),error=>error.status===400);checks++;
  check(lib.alertMailContent({...sample,kind:"manual"}).subject.includes("Manual report"),"manual emails are clearly distinguished from automatic notifications");
  await observe("manual",330);const nextManual=await lib.previewManualAlert({now:at(330)});
  const beforeConcurrentManual=sent.length;
  const sending=Promise.withResolvers(), finishSend=Promise.withResolvers();
  const firstManual=lib.sendManualAlert(nextManual.confirmationToken,{now:at(330),send:async mail=>{
    sending.resolve();await finishSend.promise;return send(mail);
  }});
  try {
    await Promise.race([sending.promise,firstManual]);
    const applicationPool=lib.getPool();
    check(applicationPool.idleCount===applicationPool.totalCount && (await lib.emailAlertSnapshot()).settings.recipients.length===1,
      "a slow email delivery holds no application connection and settings remain readable");
    await assert.rejects(lib.sendManualAlert(nextManual.confirmationToken,{now:at(330),send}),error=>error.status===409);
  } finally {finishSend.resolve();await firstManual;}
  check(sent.length===beforeConcurrentManual+1,"concurrent manual requests still send only one email");
  await observe("manual",350);await settings({});await lib.processEmailAlerts({now:at(350),send});await observe("manual",355);await lib.processEmailAlerts({now:at(355),send});
  check(sent.at(-1).kind==="unavailable"&&sent.at(-1).rows.some(row=>row.screenName==="manual"),"manual sending does not suppress a later automatic notification");
  await settings({enabled:false});

  // Review regressions: stale recovery notifications and clock-skewed checks.
  await settings({});await screen("review-recovery");await observe("review-recovery",360);await observe("review-recovery",380);await lib.processEmailAlerts({now:at(380),send});await observe("review-recovery",385);await lib.processEmailAlerts({now:at(385),send});
  await observe("review-recovery",386,true);await lib.processEmailAlerts({now:at(386),send});const beforeSupersededRecovery=sent.length;
  await observe("review-recovery",387);await observe("review-recovery",392,true);await lib.processEmailAlerts({now:at(392),send});
  check(sent.length===beforeSupersededRecovery,"an older queued email recovery is excluded after a newer outage starts");
  await screen("review-future");await observe("review-future",400);await observe("review-future",430);await lib.processEmailAlerts({now:at(420),send});
  check(!(await pool.query("SELECT q.id FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id='review-future'")).rowCount,"future-dated checks cannot qualify automatic outage emails");
  await screen("review-future-recovery");await observe("review-future-recovery",440);await observe("review-future-recovery",460);await lib.processEmailAlerts({now:at(460),send});await observe("review-future-recovery",465);await lib.processEmailAlerts({now:at(465),send});await observe("review-future-recovery",470,true);await lib.processEmailAlerts({now:at(469),send});
  check(!(await pool.query("SELECT q.id FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id='review-future-recovery' AND q.kind='recovery'")).rowCount,"future recovery timestamps cannot qualify automatic recovery emails");

  const one="one@example.test",two="two@example.test",three="three@example.test";
  const recipients=[one,two,three], attempts=[];
  async function processRecipientAlerts(minutes,result) {
    await lib.processEmailAlerts({now:at(minutes),send:async mail=>{
      attempts.push({kind:mail.kind,recipients:mail.recipients,screens:mail.rows.map(row=>row.screenName)});
      return result ?? {accepted:mail.recipients,rejected:[]};
    }});
  }
  async function progress(screenId) {
    return (await pool.query(`SELECT q.status,q.attempts,q.pending_recipients,q.accepted_recipients
      FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id
      WHERE i.screen_id=$1 AND q.kind='unavailable'`,[screenId])).rows[0];
  }
  await settings({thresholdMinutes:1,groupingMinutes:1,recipients});
  await screen("partial-outage");await observe("partial-outage",500);await observe("partial-outage",501);await processRecipientAlerts(501);
  await observe("partial-outage",502);await processRecipientAlerts(502,{accepted:[one],rejected:[two,three]});
  assert.deepEqual(await progress("partial-outage"),{status:"pending",attempts:1,pending_recipients:[two,three],accepted_recipients:[one]});
  check(attempts.length===1,"a partial outage persists the accepted and explicitly rejected recipients");

  const retrySettings=(await lib.emailAlertSnapshot()).settings;
  await lib.saveEmailAlertSettings({...retrySettings,recipients:[one,two]},"Test Admin");
  await lib.saveEmailAlertSettings({...(await lib.emailAlertSnapshot()).settings,recipients},"Test Admin");
  assert.deepEqual((await progress("partial-outage")).pending_recipients,[two]);
  await screen("fresh-outage");await observe("fresh-outage",501.5);await observe("fresh-outage",502.75);await processRecipientAlerts(502.75);
  check(attempts.length===1,"partial retries respect backoff and a removed address stays out of that attempt");
  await refresh(["partial-outage","fresh-outage"],504);await processRecipientAlerts(504);
  await processRecipientAlerts(504.25);
  assert.deepEqual(attempts.slice(1),[
    {kind:"unavailable",recipients:[two],screens:["partial-outage"]},
    {kind:"unavailable",recipients,screens:["fresh-outage"]},
  ]);
  assert.deepEqual(await progress("partial-outage"),{status:"sent",attempts:2,pending_recipients:[],accepted_recipients:[one,two]});
  check(true,"a rejected-recipient retry and a fresh outage keep their different envelopes and incident lists");

  await screen("partial-then-recovered");await observe("partial-then-recovered",520);await observe("partial-then-recovered",521);await processRecipientAlerts(521);
  await observe("partial-then-recovered",522);await processRecipientAlerts(522,{accepted:[one],rejected:[two]});
  assert.deepEqual(await progress("partial-then-recovered"),{status:"pending",attempts:1,pending_recipients:[two],accepted_recipients:[one]});
  check(true,"an unreported recipient is excluded while an explicitly rejected recipient remains eligible for retry");
  await observe("partial-then-recovered",522.5,true);await processRecipientAlerts(522.5);
  await observe("partial-then-recovered",523.5,true);await processRecipientAlerts(523.5);
  assert.deepEqual(attempts.slice(3),[
    {kind:"unavailable",recipients,screens:["partial-then-recovered"]},
    {kind:"recovery",recipients:[one],screens:["partial-then-recovered"]},
  ]);
  assert.deepEqual(await progress("partial-then-recovered"),{status:"cancelled",attempts:1,pending_recipients:[],accepted_recipients:[one]});
  check(true,"recovery cancels the outage retry and reaches only the confirmed outage recipient");

  for (const id of ["recovery-before-settings-edit", "recovery-during-disabled-period"]) {
    const before = sent.length;
    await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEnabledMinute:-13});
    await screen(id);
    await observe(id,-10);await observe(id,-9);await lib.processEmailAlerts({now:at(-9),send});
    await observe(id,-8);await lib.processEmailAlerts({now:at(-8),send});
    assert.equal(sent[before].kind,"unavailable");
    assert.equal(sent[before].rows[0].screenName,id);
    if (id === "recovery-before-settings-edit") {
      await observe(id,-.5,true);
      await lib.saveEmailAlertSettings({...((await lib.emailAlertSnapshot()).settings),groupingMinutes:2},"Test admin");
      const afterEdit = (await pool.query("SELECT updated_at,recovery_enabled_at FROM email_alert_settings")).rows[0];
      check(afterEdit.updated_at > at(-.5) && afterEdit.recovery_enabled_at.getTime()===at(-13).getTime(),
        "an ordinary email settings save leaves the recovery enable time unchanged");
      await lib.processEmailAlerts({now:at(0),send});
      await observe(id,2,true);await lib.processEmailAlerts({now:at(2),send});
      check(sent.length===before+2&&sent.at(-1).kind==="recovery","a settings edit before scheduling preserves an eligible email recovery");
    } else {
      await lib.saveEmailAlertSettings({...((await lib.emailAlertSnapshot()).settings),enabled:false},"Test admin");
      const paused = Promise.withResolvers(), proceed = Promise.withResolvers();
      const enable = {...((await lib.emailAlertSnapshot()).settings),enabled:true};
      const save = lib.saveEmailAlertSettings(enable,"Test admin",async () => { paused.resolve(); await proceed.promise; });
      let recoveredMinute;
      try {
        await Promise.race([paused.promise, save]);
        await pool.query("SELECT pg_sleep(0.02)");
        recoveredMinute = (Date.now() - base) / 60000;
        await observe(id,recoveredMinute,true);
        assert.equal((await pool.query("SELECT enabled FROM email_alert_settings")).rows[0].enabled,false);
      } finally { proceed.resolve(); await save; }
      const {recovery_enabled_at} = (await pool.query("SELECT recovery_enabled_at FROM email_alert_settings")).rows[0];
      assert.ok(recovery_enabled_at > at(recoveredMinute));
      await lib.processEmailAlerts({now:at(recoveredMinute+.1),send});
      await lib.processEmailAlerts({now:at(recoveredMinute+1.1),send});
      check(sent.length===before+1,"re-enabling email alerts excludes a recovery recorded while the save was waiting");
    }
  }
  async function recoverDuringClaim(screenId, minute) {
    const settingsBlocker=await pool.connect();
    let pendingClaim;
    try {
      await settingsBlocker.query("BEGIN");
      await settingsBlocker.query("SELECT id FROM email_alert_settings WHERE id='main' FOR UPDATE");
      pendingClaim=lib.processEmailAlerts({now:at(minute),send});
      pendingClaim.catch(()=>{});
      let blocked=false;
      const deadline=Date.now()+4000;
      while (Date.now()<deadline) {
        const {rows}=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",[settingsBlocker.processID]);
        if (rows.length) {blocked=true;break;}
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.equal(blocked,true,"the automatic claim waits on the settings row");
      await observe(screenId,minute+.1,true);
      await settingsBlocker.query("COMMIT");
      await pendingClaim;
    } finally {
      try {await settingsBlocker.query("ROLLBACK");} finally {settingsBlocker.release();}
      await pendingClaim?.catch(()=>{});
    }
  }
  const claimScreens = ["recovered-during-email-claim", "still-unavailable-during-email-claim"];
  await settings({ recipients:[one], thresholdMinutes:1, groupingMinutes:1 });
  for (const id of claimScreens) await screen(id);
  await refresh(claimScreens,560);await refresh(claimScreens,561);
  await lib.processEmailAlerts({now:at(561),send});
  const beforeBlockedClaim=sent.length;
  await recoverDuringClaim(claimScreens[0],562);
  check(sent.length===beforeBlockedClaim+1 && sent.at(-1).rows.length===1 && sent.at(-1).rows[0].screenName===claimScreens[1],
    "automatic email rechecks incident eligibility under the settings lock and still delivers eligible rows");
  await lib.processEmailAlerts({now:at(563),send});
  const recoveredQueue=(await pool.query("SELECT q.status,q.attempts FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id=$1 AND q.kind='unavailable'",[claimScreens[0]])).rows[0];
  check(recoveredQueue?.status==="cancelled" && recoveredQueue.attempts===0 && sent.length===beforeBlockedClaim+1,
    "the recovered row is cancelled without an attempt and the sent row is deduplicated");
  const staggeredScreens = ["email-group-first", "email-group-later"];
  for (const id of staggeredScreens) await screen(id);
  await observe(staggeredScreens[0],570);
  await observe(staggeredScreens[1],570.5);
  await observe(staggeredScreens[0],571);
  await lib.processEmailAlerts({now:at(571),send});
  await observe(staggeredScreens[1],571.5);
  await lib.processEmailAlerts({now:at(571.5),send});
  const staggeredQueue=(await pool.query("SELECT i.screen_id,q.queued_at FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id=ANY($1::text[]) AND q.kind='unavailable' ORDER BY q.queued_at",[staggeredScreens])).rows;
  assert.deepEqual(staggeredQueue.map(row=>[row.screen_id,row.queued_at.getTime()]), [[staggeredScreens[0],at(571).getTime()],[staggeredScreens[1],at(571.5).getTime()]],
    "the two email incidents enter the queue at different times");
  const beforeStaggeredClaim=sent.length;
  await recoverDuringClaim(staggeredScreens[0],572);
  const stillQueued=(await pool.query("SELECT q.status,q.attempts,q.queued_at FROM email_alert_queue q JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id=$1 AND q.kind='unavailable'",[staggeredScreens[1]])).rows[0];
  check(sent.length===beforeStaggeredClaim&&stillQueued.status==="pending"&&stillQueued.attempts===0&&stillQueued.queued_at.getTime()===at(571.5).getTime(),
    "the later email incident stays queued without an attempt if the incident that started its window recovers");
  await lib.processEmailAlerts({now:at(572.49),send});
  check(sent.length===beforeStaggeredClaim,"the remaining email batch is held until its own grouping window ends");
  await lib.processEmailAlerts({now:at(572.5),send});
  check(sent.length===beforeStaggeredClaim+1&&sent.at(-1).rows.length===1&&sent.at(-1).rows[0].screenName===staggeredScreens[1],
    "the later email incident is sent when its grouping window ends");

  const completedRecovery = "email-poll-completed-recovery";
  const oldRecovery = "email-poll-old-recovery";
  const pendingRecovery = "email-poll-pending-recovery";
  const notifiedOutage = "email-poll-notified-outage";
  const priorPollScreens = [completedRecovery, oldRecovery, pendingRecovery, notifiedOutage];
  const newPollScreens = ["email-poll-outage-one", "email-poll-outage-two"];
  const pollScreenIds = new Set([...priorPollScreens, ...newPollScreens]);
  const pollingSettings = { recipients:[one], thresholdMinutes:1, groupingMinutes:1 };
  await settings(pollingSettings);
  for (const id of priorPollScreens) await screen(id);
  await refresh(priorPollScreens,600);await refresh(priorPollScreens,601);
  await lib.processEmailAlerts({now:at(601),send});
  await refresh(priorPollScreens,602);await lib.processEmailAlerts({now:at(602),send});
  await observe(completedRecovery,603,true);await lib.processEmailAlerts({now:at(603),send});
  await observe(completedRecovery,604,true);await lib.processEmailAlerts({now:at(604),send});
  await observe(pendingRecovery,604.1,true);await lib.processEmailAlerts({now:at(604.1),send});
  await settings({...pollingSettings,recoveryEmail:false});
  await observe(oldRecovery,604.4,true);
  for (const id of newPollScreens) {await screen(id);await observe(id,604);}

  async function inspectEmailPoll(minute) {
    const candidates = [], insertions = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function(sql, ...args) {
      const result = query.call(this, sql, ...args);
      if (typeof sql !== "string") return result;
      if (sql.startsWith('SELECT i.id, i.screen_id AS "screenId"') && !sql.includes("WHERE i.id=ANY")) {
        return result.then(response => {candidates.push(...response.rows.map(row => row.screenId));return response;});
      }
      if (sql.startsWith("INSERT INTO email_alert_queue ")) {
        return result.then(response => {insertions.push(response.rowCount);return response;});
      }
      return result;
    };
    try {await lib.processEmailAlerts({now:at(minute),send});}
    finally {pg.Client.prototype.query = query;}
    return {candidates:candidates.filter(id => pollScreenIds.has(id)).sort(),insertions};
  }
  await refresh([notifiedOutage,...newPollScreens],605);
  assert.deepEqual(await inspectEmailPoll(605),{candidates:newPollScreens,insertions:[2]});
  check(true,"the recovery-disabled poll reads only eligible open rows and queues new outages in one write");
  await settings({...pollingSettings,recoveryEnabledMinute:605.2});
  await refresh([notifiedOutage,...newPollScreens],606);
  for (const id of [completedRecovery,oldRecovery,pendingRecovery]) await observe(id,606,true);
  const beforeEnabledPoll = sent.length;
  assert.deepEqual(await inspectEmailPoll(606),{candidates:[...newPollScreens,pendingRecovery],insertions:[]});
  assert.deepEqual(sent.slice(beforeEnabledPoll).map(mail => [mail.kind,mail.rows.map(row => row.screenName).sort()]),
    [["unavailable",newPollScreens],["recovery",[pendingRecovery]]]);
  check(true,"the recovery-enabled poll ignores completed and pre-enable history while preserving pending delivery without reinsertion");
  await settings({enabled:false});

  async function emailSourceAfterWait(startedAt, orderOrIds, operation) {
    const blocker = await pool.connect();
    const sourceLocked = Promise.withResolvers();
    const query = pg.Client.prototype.query, RealDate = Date;
    let clock = startedAt, pending;
    try {
      globalThis.Date = new Proxy(RealDate,{
        construct(target,args) {return Reflect.construct(target,args.length ? args : [clock]);},
        get(target,key,receiver) {return key==="now" ? () => clock : Reflect.get(target,key,receiver);},
      });
      pg.Client.prototype.query = function(sql,...args) {
        if (typeof sql === "string" && sql.startsWith("SELECT i.id, i.screen_id") && sql.includes(orderOrIds)) {
          return (async () => {
            await blocker.query("BEGIN");
            await blocker.query("LOCK TABLE preview_incident IN ACCESS EXCLUSIVE MODE");
            sourceLocked.resolve();
            return query.call(this,sql,...args);
          })();
        }
        return query.call(this,sql,...args);
      };
      pending = operation();
      pending.catch(()=>{});
      await Promise.race([sourceLocked.promise,pending]);
      let waiting = false;
      for (let attempt=0;attempt<160&&!waiting;attempt++) {
        const {rows} = await pool.query("SELECT query FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",[blocker.processID]);
        waiting = rows.some(row => row.query.startsWith("SELECT i.id, i.screen_id"));
        if (!waiting) await new Promise(resolve=>setTimeout(resolve,25));
      }
      assert.equal(waiting,true,"the email source read waited for the fixture lock");
      clock += 120;
      await blocker.query("COMMIT");
      return await pending;
    } finally {
      pg.Client.prototype.query = query;
      globalThis.Date = RealDate;
      try {await blocker.query("ROLLBACK");} finally {blocker.release();}
      await pending?.catch(()=>{});
    }
  }

  const manualClock = at(660).getTime();
  const staleManual = "email-manual-preview-expires", freshManual = "email-manual-preview-stays-fresh";
  await screen(staleManual);await screen(freshManual);
  await lib.recordPreviewResult({screenId:staleManual,token:token(staleManual),checkedAt:manualClock-179_940,received:false});
  await observe(freshManual,660);
  const originalReview = await lib.previewManualAlert({now:new Date(manualClock)});
  assert.equal(originalReview.screenCount,2);
  const revisedReview = await emailSourceAfterWait(manualClock,"ORDER BY i.started_at,i.screen_id",()=>lib.previewManualAlert());
  assert.equal(revisedReview.screenCount,1);
  assert.notEqual(revisedReview.confirmationToken,originalReview.confirmationToken);
  check(true,"manual preview excludes an observation that expires while its source read waits");
  const beforeDelayedManual = sent.length;
  await assert.rejects(emailSourceAfterWait(manualClock,"ORDER BY i.started_at,i.screen_id",
    ()=>lib.sendManualAlert(originalReview.confirmationToken,{send})),error=>error.status===409);
  assert.equal(sent.length,beforeDelayedManual);
  await lib.sendManualAlert(revisedReview.confirmationToken,{now:new Date(manualClock+120),send});
  assert.deepEqual(sent.at(-1).rows.map(row => row.screenName),[freshManual]);
  check(true,"manual send rejects stale confirmation and a reviewed fresh subset can still be sent");

  const automaticClock = at(680).getTime();
  const staleAutomatic = "email-automatic-preview-expires", freshAutomatic = "email-automatic-preview-stays-fresh";
  await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEmail:false});
  for (const id of [staleAutomatic,freshAutomatic]) {await screen(id);await observe(id,670);}
  await lib.recordPreviewResult({screenId:staleAutomatic,token:token(staleAutomatic),checkedAt:automaticClock-179_940,received:false});
  await observe(freshAutomatic,679);
  await lib.processEmailAlerts({now:at(679),send});
  const beforeDelayedAutomatic = sent.length;
  await emailSourceAfterWait(automaticClock,"WHERE i.id=ANY",()=>lib.processEmailAlerts({send}));
  assert.deepEqual(sent.slice(beforeDelayedAutomatic).map(mail => mail.rows.map(row => row.screenName)),[[freshAutomatic]]);
  const {rows:[deferredEmail]} = await pool.query(`SELECT q.status,q.attempts FROM email_alert_queue q
    JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id=$1 AND q.kind='unavailable'`,[staleAutomatic]);
  assert.deepEqual(deferredEmail,{status:"pending",attempts:0});
  check(true,"automatic claim sends fresh previews and leaves expired ones pending without a send attempt");
  await settings({enabled:false});

  const reviewedEmailRevision=(await lib.emailAlertSnapshot()).settings.revision;
  const beforeTestRevision = {
    sent:smtpMessages.length,
    deliveries:(await pool.query("SELECT id FROM email_alert_delivery ORDER BY id")).rows,
  };
  const emailRevisionWriter=await pool.connect();
  let delayedTest;
  try {
    await emailRevisionWriter.query("BEGIN");
    await emailRevisionWriter.query("UPDATE email_alert_settings SET recipients=$1,revision=$2 WHERE id='main'",
      [JSON.stringify([two]),crypto.randomUUID()]);
    delayedTest=lib.sendTestAlert(undefined,reviewedEmailRevision);
    delayedTest.catch(()=>{});
    let waiting=false;
    for (let attempt=0;attempt<160&&!waiting;attempt++) {
      waiting=(await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
        [emailRevisionWriter.processID])).rowCount>0;
      if (!waiting) await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.equal(waiting,true,"the Email test claim waits for the settings transaction");
    await emailRevisionWriter.query("COMMIT");
    await assert.rejects(delayedTest,error=>error.status===409&&error.code==="alert_settings_changed");
  } finally {
    try {await emailRevisionWriter.query("ROLLBACK");} finally {emailRevisionWriter.release();}
    await delayedTest?.catch(()=>{});
  }
  await assert.rejects(lib.previewManualAlert({revision:reviewedEmailRevision}),
    error=>error.status===409&&error.code==="alert_settings_changed");
  assert.deepEqual((await pool.query("SELECT id FROM email_alert_delivery ORDER BY id")).rows,beforeTestRevision.deliveries);
  check(smtpMessages.length===beforeTestRevision.sent,"Email preview and locked test claim reject a stale settings revision without sending");

  await settings({recipients:[one],thresholdMinutes:1,groupingMinutes:1,recoveryEmail:false});
  const greetingScreen="email-smtp-greeting-timeout";
  await screen(greetingScreen);await observe(greetingScreen,700);await observe(greetingScreen,701);
  await lib.processEmailAlerts({now:at(701)});
  const beforeGreetingRetry=smtpMessages.length;
  smtpMode="greeting-timeout";
  try {
    await observe(greetingScreen,702);await lib.processEmailAlerts({now:at(702)});
  } finally {smtpMode="accept";}
  const {rows:[greetingFailure]}=await pool.query(`SELECT d.status AS delivery_status,d.error_code,q.status,q.attempts,q.retry_at
    FROM email_alert_queue q JOIN email_alert_delivery d ON d.id=q.delivery_id
    JOIN preview_incident i ON i.id=q.incident_id WHERE i.screen_id=$1`,[greetingScreen]);
  assert.deepEqual(greetingFailure,{delivery_status:"failed",error_code:"connection",status:"pending",attempts:1,retry_at:at(703)});
  check(greetingTimeouts===1&&greetingBytes===0&&smtpMessages.length===beforeGreetingRetry,
    "an SMTP greeting timeout transmits no message and leaves the automatic alert pending for retry");
  await observe(greetingScreen,702.5);await lib.processEmailAlerts({now:at(702.5)});
  assert.equal(smtpMessages.length,beforeGreetingRetry);
  await observe(greetingScreen,703);await lib.processEmailAlerts({now:at(703)});
  assert.deepEqual(await progress(greetingScreen),{status:"sent",attempts:2,pending_recipients:[],accepted_recipients:[one]});
  check(smtpMessages.length===beforeGreetingRetry+1&&smtpMessages.at(-1).data.includes(greetingScreen),
    "the automatic retry delivers the alert when the SMTP server resumes greeting");
  await settings({enabled:false});

  // Exercise real API permissions and test-mail endpoint against the compiled application.
  const portProbe=net.createServer();await new Promise(resolve=>portProbe.listen(0,"127.0.0.1",resolve));const port=portProbe.address().port;await new Promise(resolve=>portProbe.close(resolve));
  const origin="http://127.0.0.1:"+port,password=crypto.randomBytes(24).toString("base64url"),bootstrap=crypto.randomBytes(32).toString("hex");
  media=await createTestMediaStorage();
  // The fixture supplies preview observations directly and never probes its OnSign-shaped URLs.
  const serverEnv={...process.env,...media.env,COMPLAINT_ALERTS_ENABLED:"false",PORT:String(port),HOSTNAME:"127.0.0.1",DATABASE_URL:testUrl.toString(),AUTH_URL:origin,AUTH_ADDITIONAL_ORIGINS:"",ALLOW_LAN_HTTP:"false",AUTH_SECRET:crypto.randomBytes(48).toString("hex"),AUTH_ADMIN_EMAIL:"admin@example.test",AUTH_BOOTSTRAP_HASH:crypto.createHash("sha256").update(bootstrap).digest("hex"),AUTH_BOOTSTRAP_EXPIRES:String(Date.now()+600000),PREVIEW_WORKER_DISABLED:"true",EMAIL_ALERT_WORKER_DISABLED:"true",WHATSAPP_ALERT_WORKER_DISABLED:"true"};
  server=spawn(process.execPath,[path.join(root,".next/standalone/server.js")],{cwd:root,env:{...serverEnv,TRUST_PROXY:"true"},stdio:["ignore","pipe","pipe"]});server.stdout.on("data",chunk=>logs+=chunk);server.stderr.on("data",chunk=>logs+=chunk);
  let ready=false;for(let attempt=0;attempt<60;attempt++){try{if((await fetch(origin+"/api/health")).status===200){ready=true;break;}}catch{}if(server.exitCode!==null)break;await new Promise(resolve=>setTimeout(resolve,500));}
  assert.ok(ready,"compiled test server starts: "+logs.slice(-1000));
  const request=(route,body,cookie="",extra={})=>fetch(origin+route,{method:body===undefined?"GET":"POST",headers:{Origin:origin,"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
  check((await request("/api/email-alerts")).status===401,"anonymous settings reads are blocked");
  check((await request("/api/email-alerts/test",{})).status===401,"anonymous test sends are blocked");
  assert.equal((await request("/api/activate",{token:bootstrap,password})).status,200);
  const login=await request("/api/auth/sign-in/email",{email:"admin@example.test",password});const cookie=login.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ");
  const verifyPost=queuedPostChecks(request,{email:"admin@example.test",password},pool);
  const alertSnapshot=async()=>({
    settings:(await pool.query("SELECT * FROM email_alert_settings ORDER BY client_id,id")).rows,
    deliveries:(await pool.query("SELECT * FROM email_alert_delivery ORDER BY id")).rows,
    queue:(await pool.query("SELECT * FROM email_alert_queue ORDER BY id")).rows,
    activity:(await pool.query("SELECT * FROM activity_log WHERE entity_name='Email alerts' ORDER BY id")).rows,
    sent:smtpMessages.length,
  });
  const verifySend=(route,body)=>verifyPost({
    route, body, snapshot:alertSnapshot,
    lock:"SELECT id FROM auth_user WHERE email=$1 FOR UPDATE", lockParams:["admin@example.test"],
  });
  check((await request("/api/users",{action:"create",name:"Controller",email:"controller@example.test",role:"controller",password},cookie)).status===200,"Controller fixture is created");
  const controllerLogin=await request("/api/auth/sign-in/email",{email:"controller@example.test",password});const controllerCookie=controllerLogin.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ");
  check((await request("/api/email-alerts",undefined,controllerCookie)).status===403&&(await request("/api/email-alerts/test",{},controllerCookie)).status===403,"Controller cannot read recipients or send test emails");
  const snapshotResponse=await request("/api/email-alerts",undefined,cookie);const snapshot=await snapshotResponse.json();
  check(snapshotResponse.status===200&&snapshotResponse.headers.get("cache-control")==="no-store"&&!JSON.stringify(snapshot).includes("fake-test-secret"),"Admin snapshot is uncached and excludes mail credentials");
  check((await request("/api/email-alerts",snapshot.settings,cookie,{Origin:"https://attacker.test"})).status===403,"cross-origin settings writes are rejected");
  check((await request("/api/email-alerts/test",{},cookie,{Origin:"https://attacker.test"})).status===403,"cross-origin email sends are rejected");
  check((await request("/api/email-alerts",{...snapshot.settings,thresholdMinutes:0},cookie)).status===400,"API validates alert duration bounds");
  const settingsEdit={...snapshot.settings,enabled:false,recipients:["one@example.test","two@example.test"]};
  await verifyPost({route:"/api/email-alerts",body:settingsEdit,snapshot:alertSnapshot,lock:"SELECT id FROM email_alert_settings WHERE client_id='sephora' AND id='main' FOR UPDATE"});
  const saved=await request("/api/email-alerts",settingsEdit,cookie);check(saved.status===200,"Admin can save multiple recipients while alerts are disabled");
  const savedRevision=(await saved.json()).settings.revision;
  const testRevision={revision:savedRevision};
  check((await request("/api/email-alerts",snapshot.settings,cookie)).status===409,"API rejects a stale settings revision");
  check((await request("/api/email-alerts/test",{...testRevision,recipient:"outside@example.test"},cookie)).status===400,"test sends cannot override the saved recipients");
  for (const body of [{},{revision:"-".repeat(36)}]) {
    check((await request("/api/email-alerts/test",body,cookie)).status===400,"test sends require a valid reviewed revision");
  }
  const staleTest=await request("/api/email-alerts/test",{revision:snapshot.settings.revision},cookie);
  check(staleTest.status===409&&(await staleTest.json()).code==="alert_settings_changed","test sends reject a revision shown before the recipients changed");
  await pool.query("INSERT INTO email_alert_delivery (id,kind,status,recipients,screen_count,started_at) VALUES ('interrupted-fixture','test','sending','[]',0,now()-interval '2 minutes')");
  await verifySend("/api/email-alerts/test",testRevision);
  const smtpBefore=smtpMessages.length;
  check((await request("/api/email-alerts/test",testRevision,cookie)).status===200&&smtpMessages.length===smtpBefore+1,"test endpoint sends one real message to the local SMTP fixture");
  check((await pool.query("SELECT status FROM email_alert_delivery WHERE id='interrupted-fixture'")).rows[0].status==="uncertain","an authorized send still recovers an interrupted delivery");
  check((await request("/api/email-alerts/test",testRevision,cookie)).status===429,"test sends are rate limited across requests");
  check((await request("/api/email-alerts/manual")).status===401&&(await request("/api/email-alerts/manual",{confirmationToken:"0".repeat(64)})).status===401,"anonymous manual previews and sends are blocked");
  check((await request("/api/email-alerts/manual",undefined,controllerCookie)).status===403&&(await request("/api/email-alerts/manual",{confirmationToken:"0".repeat(64)},controllerCookie)).status===403,"Controller cannot preview or send manual reports");
  check((await request("/api/email-alerts/manual",{confirmationToken:"0".repeat(64)},cookie,{Origin:"https://attacker.test"})).status===403,"cross-origin manual sends are rejected");
  check((await request("/api/email-alerts/manual",{recipient:"override@example.test"},cookie)).status===400,"manual requests cannot supply arbitrary recipients");
  for (const suffix of ["","?revision=invalid",`?revision=${savedRevision}&revision=${savedRevision}`]) {
    check((await request("/api/email-alerts/manual"+suffix,undefined,cookie)).status===400,"manual preview requires one valid reviewed revision");
  }
  const stalePreview=await request(`/api/email-alerts/manual?revision=${snapshot.settings.revision}`,undefined,cookie);
  check(stalePreview.status===409&&(await stalePreview.json()).code==="alert_settings_changed","manual preview rejects a revision shown before the recipients changed");
  await screen("api-manual");await lib.recordPreviewResult({screenId:"api-manual",token:token("api-manual"),checkedAt:Date.now()-30000,received:false});
  const manualApiResponse=await request(`/api/email-alerts/manual?revision=${savedRevision}`,undefined,cookie),manualApi=await manualApiResponse.json();
  check(manualApiResponse.status===200&&manualApiResponse.headers.get("cache-control")==="no-store"&&manualApi.screenCount===1&&!JSON.stringify(manualApi).includes("email-test-"),"manual confirmation provides uncached counts without preview secrets");
  // Return the fake-clock delivery history to wall time before API assertions.
  await pool.query("UPDATE email_alert_delivery SET started_at=now()-interval '2 minutes'");
  await verifySend("/api/email-alerts/manual",{confirmationToken:manualApi.confirmationToken});
  const beforeSettingsRace=await alertSnapshot();
  const settingsWriter=await pool.connect();
  let staleManualSend;
  try {
    await settingsWriter.query("BEGIN");
    await settingsWriter.query("UPDATE email_alert_settings SET recipients=$1,revision=$2 WHERE id='main'",[JSON.stringify([one]),crypto.randomUUID()]);
    staleManualSend=request("/api/email-alerts/manual",{confirmationToken:manualApi.confirmationToken},cookie);
    staleManualSend.catch(()=>{});
    let waiting=false;
    for(let attempt=0;attempt<160&&!waiting;attempt++){
      waiting=(await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",[settingsWriter.processID])).rowCount>0;
      if(!waiting)await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.ok(waiting,"the manual claim waits for the recipient settings save");
    await settingsWriter.query("COMMIT");
  } catch(error) {
    await settingsWriter.query("ROLLBACK");
    await staleManualSend?.catch(()=>{});
    throw error;
  } finally {settingsWriter.release();}
  const afterSettingsRace=await alertSnapshot();
  check((await staleManualSend).status===409&&afterSettingsRace.sent===beforeSettingsRace.sent,"a recipient edit before claim invalidates the stale manual confirmation");
  assert.deepEqual((await alertSnapshot()).deliveries,beforeSettingsRace.deliveries,"a stale confirmation cannot create a delivery");
  const currentRevision=(await (await request("/api/email-alerts",undefined,cookie)).json()).settings.revision;
  const currentManualApi=await (await request(`/api/email-alerts/manual?revision=${currentRevision}`,undefined,cookie)).json();
  const beforeManualSmtp=smtpMessages.length;
  check((await request("/api/email-alerts/manual",{confirmationToken:currentManualApi.confirmationToken},cookie)).status===200&&smtpMessages.length===beforeManualSmtp+1,"Admin manual endpoint sends the current report through local SMTP");
  check(smtpMessages.at(-1).recipients.length===1&&smtpMessages.at(-1).recipients[0].includes(one),"the removed address is excluded from the renewed manual send");
  check((await request("/api/email-alerts/manual",{confirmationToken:currentManualApi.confirmationToken},cookie)).status===429,"manual rate limit persists across API requests");
  check((await(await request("/api/email-alerts",undefined,cookie)).json()).deliveries.some(item=>item.kind==="manual"),"manual sends appear separately in recent delivery history");
  check((await request("/admin/settings",undefined,cookie)).status===200,"Admin Settings page includes the alert panel route");
  for(const table of ["email_alert_settings","email_alert_queue","email_alert_delivery"]){
    await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_health_test`);
    try{check((await request("/api/health")).status===503,"health detects missing "+table);}
    finally{await pool.query(`ALTER TABLE ${table}_health_test RENAME TO ${table}`);}
  }
  check((await request("/api/health")).status===200,"health recovers after alert tables are restored");
  await pool.query("UPDATE server_migrations SET name='manual_alert_health_fixture' WHERE name='0007_manual_email_alerts.sql'");
  try{check((await request("/api/health")).status===503,"health detects a missing manual-alert migration");}
  finally{await pool.query("UPDATE server_migrations SET name='0007_manual_email_alerts.sql' WHERE name='manual_alert_health_fixture'");}
  if(process.env.TEST_EMAIL_ALERT_UI==="true"){
    const fixture=path.join(root,".server-runtime","email-alert-ui.json"),resume=path.join(root,".server-runtime","email-alert-ui-resume");
    await fs.unlink(resume).catch(()=>{});
    await fs.writeFile(fixture,JSON.stringify({origin,email:"admin@example.test",password}));
    console.log("Email alert UI fixture ready");
    try {
      const deadline=Date.now()+600000;
      while(Date.now()<deadline){if(await fs.stat(resume).then(()=>true).catch(()=>false))break;await new Promise(resolve=>setTimeout(resolve,500));}
      check(await fs.stat(resume).then(()=>true).catch(()=>false),"browser verification completed before the fixture timeout");
    }finally{await fs.unlink(fixture).catch(()=>{});await fs.unlink(resume).catch(()=>{});}
  }
  console.log(`${checks} email alert checks passed on isolated PostgreSQL and local SMTP.`);
} finally {
  if(server&&server.exitCode===null){server.kill();await new Promise(resolve=>server.once("exit",resolve));}
  try {
    for(const socket of connections)socket.destroy();await new Promise(resolve=>smtp.close(resolve));
    await Promise.all([closeTestPool(lib.getPool()),closeTestPool(lib.getPool("sephora","alert-delivery"))]);await closeTestPool(pool);await adminPool.query('DROP DATABASE "'+databaseName+'" WITH (FORCE)');await adminPool.end();await fs.unlink(output).catch(()=>{});
  } finally {await media?.dispose();}
}
