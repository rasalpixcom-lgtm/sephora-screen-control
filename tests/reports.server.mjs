import assert from "node:assert/strict";
import { mock } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import pg from "pg";
import { contentRequests, screenPpmInspections } from "../db/postgres-schema.ts";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { createTestMediaStorage } from "./fixtures/media-storage.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";

const root=process.cwd(), databaseName="sephora_reports_test_"+crypto.randomBytes(8).toString("hex");
const adminUrl=requireTestDatabaseUrl(); adminUrl.pathname="/postgres";
const adminPool=new pg.Pool({connectionString:adminUrl.toString()});
const testUrl=requireTestDatabaseUrl(); testUrl.pathname="/"+databaseName;
const pool=new pg.Pool({connectionString:testUrl.toString()});
const bundlePath=new URL("../.server-runtime/reports-test.cjs",import.meta.url);
let checks=0; const check=(condition,name)=>{assert.ok(condition,name);checks++;console.log("PASS "+name);};
const now=Date.now();
const ids={country:"country",region:"region",location:"location",persist:"persist",old:"old",young:"young",older:"older"};
const tokenFor=id=>"report-token-"+id;
const liveUrl=id=>"https://app.onsign.tv/embed/"+tokenFor(id);
async function addEntity(id,type,name,parentId=null,url=null){await pool.query("INSERT INTO entities (id,type,name,parent_id,live_url,is_demo,created_at) VALUES ($1,$2,$3,$4,$5,0,$6)",[id,type,name,parentId,url,new Date(now).toISOString()]);}
let server, media, reportLib, created=false, logs="";
const failures=[];
async function cleanup(message, action) {
  try { await action(); }
  catch (cause) { failures.push(new Error(message,{cause})); }
}
try {
  await adminPool.query('CREATE DATABASE "'+databaseName+'"'); created=true;
  const repairOwnerMigration = "0063_ppm_repair_owner.sql";
  const listFiles = fs.readdirSync;
  const beforeRepairOwner = mock.method(fs, "readdirSync", (directory, ...args) => {
    const entries = listFiles(directory, ...args);
    return directory === "db/postgres-migrations" ? entries.filter(name => name !== repairOwnerMigration) : entries;
  });
  try { await migrate(pool); } finally { beforeRepairOwner.mock.restore(); }
  const legacyPpmScreen = "ppm-upgrade-fixture", legacyPpmVersion = crypto.randomUUID();
  await addEntity(legacyPpmScreen,"screen","PPM upgrade fixture");
  await pool.query("INSERT INTO screen_ppm_inspections(screen_id,fields,version) VALUES($1,$2,$3)",
    [legacyPpmScreen,{overallStatus:"Follow-up",repairOwner:"Original owner"},legacyPpmVersion]);
  await migrate(pool); await migrate(pool);
  const dialect = new PgDialect();
  for (const column of [contentRequests.sharedReportIds, screenPpmInspections.repairOwner]) {
    const table = getTableName(column.table);
    const { rows: [actual] } = await pool.query(`SELECT format_type(a.atttypid, a.atttypmod) AS type,
      a.attnotnull AS "notNull", pg_get_expr(d.adbin, d.adrelid) AS "default"
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1::regclass AND a.attname = $2 AND NOT a.attisdropped`, [`public.${table}`, column.name]);
    assert.deepEqual(actual, { type: column.getSQLType(), notNull: column.notNull,
      default: column.default ? dialect.sqlToQuery(column.default).sql : null });
    check(true, `${table}.${column.name}: Drizzle declaration matches the applied migration`);
  }
  const migratedPpm = (await pool.query("SELECT fields,repair_owner,version FROM screen_ppm_inspections WHERE screen_id=$1",[legacyPpmScreen])).rows[0];
  assert.deepEqual(migratedPpm,{fields:{overallStatus:"Follow-up"},repair_owner:"Original owner",version:legacyPpmVersion});
  check(true,"the repair-owner migration moves existing values and preserves the inspection version");
  await pool.query("DELETE FROM entities WHERE id=$1",[legacyPpmScreen]);
  process.env.DATABASE_URL=testUrl.toString(); process.env.DATABASE_SSL="false";
  await fsPromises.mkdir(new URL("../.server-runtime/",import.meta.url),{recursive:true});
  await build({stdin:{contents:'export * from "./lib/preview-incidents"; export * from "./lib/preview-report"; export { getPool } from "./lib/database";',resolveDir:root,loader:"ts"},outfile:fileURLToPath(bundlePath),platform:"node",format:"cjs",bundle:true,external:["pg"]});
  reportLib=createRequire(import.meta.url)(fileURLToPath(bundlePath));
  const migrationCount = fs.readdirSync("db/postgres-migrations").filter(name => name.endsWith(".sql")).length;
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM server_migrations")).rows[0].count===migrationCount,"migration is idempotent and records every current schema");
  const shortNameMigration = fs.readFileSync("db/postgres-migrations/0005_country_short_names.sql","utf8").replace(/\r\n/g,"\n");
  const migrationHash = content => crypto.createHash("sha256").update(content).digest("hex");
  await pool.query("UPDATE server_migrations SET checksum=$1 WHERE name='0005_country_short_names.sql'",[migrationHash(shortNameMigration.replace(/\n/g,"\r\n"))]);
  await migrate(pool);
  check(true,"identical migrations remain compatible with recorded Windows line-ending checksums");
  await pool.query("UPDATE server_migrations SET checksum=$1 WHERE name='0005_country_short_names.sql'",["0".repeat(64)]);
  await assert.rejects(migrate(pool),/Applied migration changed/); check(true,"migration checks still reject genuinely changed SQL");
  await pool.query("UPDATE server_migrations SET checksum=$1 WHERE name='0005_country_short_names.sql'",[migrationHash(shortNameMigration)]);
  const parsed=reportLib.parsePreviewReportQuery(new URLSearchParams("threshold=120&page=2&q=mall"));
  check(parsed.threshold===120&&parsed.page===2&&parsed.q==="mall","report query accepts supported filters");
  for(const query of ["threshold=30","duration=30","duration=","page=0","page="+"9".repeat(400),"q="+"x".repeat(121),"q=a%00b","countryId=a%00b","regionId=a%00b","locationId=a%00b"]) assert.throws(()=>reportLib.parsePreviewReportQuery(new URLSearchParams(query)));
  checks++; console.log("PASS report query rejects invalid values");
  await addEntity(ids.country,"country","United Arab Emirates"); await addEntity(ids.region,"region","Dubai",ids.country); await addEntity(ids.location,"store","Dubai Mall",ids.region);
  await addEntity(ids.persist,"screen","Persistence check",ids.location,liveUrl(ids.persist));
  await reportLib.recordPreviewResult({screenId:ids.persist,token:tokenFor(ids.persist),received:false,checkedAt:now-7200000});
  await reportLib.recordPreviewResult({screenId:ids.persist,token:tokenFor(ids.persist),received:false,checkedAt:now-7100000});
  let incidents=await pool.query("SELECT * FROM preview_incident WHERE screen_id=$1 ORDER BY started_at",[ids.persist]);
  check(incidents.rows.length===1&&incidents.rows[0].started_at.getTime()===now-7200000&&incidents.rows[0].last_checked_at.getTime()===now-7100000,"repeated failures preserve the original incident start");
  await reportLib.recordPreviewResult({screenId:ids.persist,token:tokenFor(ids.persist),received:true,checkedAt:now-7000000});
  incidents=await pool.query("SELECT * FROM preview_incident WHERE screen_id=$1",[ids.persist]);
  check(incidents.rows[0].resolution_reason==="recovered"&&incidents.rows[0].resolved_at,"a successful preview resolves the incident");
  await reportLib.recordPreviewResult({screenId:ids.persist,token:tokenFor(ids.persist),received:false,checkedAt:now-7100000});
  check((await pool.query("SELECT status FROM preview_screen_state WHERE screen_id=$1",[ids.persist])).rows[0].status==="available","a delayed old failure cannot overwrite a newer success");
  await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1",[ids.persist,"https://app.onsign.tv/embed/replacement-token"]);
  await reportLib.recordPreviewResult({screenId:ids.persist,token:tokenFor(ids.persist),received:false,checkedAt:now-6100000});
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM preview_incident WHERE screen_id=$1 AND resolved_at IS NULL",[ids.persist])).rows[0].count===0,"results from an obsolete preview link are ignored");
  await reportLib.recordPreviewResult({screenId:ids.persist,token:"replacement-token",received:false,checkedAt:now-6000000});
  await pool.query("UPDATE entities SET live_url=NULL WHERE id=$1",[ids.persist]);
  await reportLib.reconcilePreviewInventory(new Date(now-5900000));
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM preview_incident WHERE screen_id=$1 AND resolved_at IS NULL",[ids.persist])).rows[0].count===0,"removing or changing a preview source closes its open incident");

  for(const [id,name] of [[ids.old,"Window S-3 - Left"],[ids.young,"Recent interruption"],[ids.older,"Animation table"]]) await addEntity(id,"screen",name,ids.location,liveUrl(id));
  for(const [id,age] of [[ids.old,21],[ids.young,19],[ids.older,130]]) {
    const fingerprint=reportLib.previewSourceFingerprint(tokenFor(id));
    await pool.query("INSERT INTO preview_screen_state (screen_id,source_fingerprint,status,last_success_at,last_checked_at,updated_at) VALUES ($1,$2,'unavailable',$3,$4,$4)",[id,fingerprint,new Date(now-(age+8)*60000),new Date(now-60000)]);
    await pool.query("INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at,last_success_at) VALUES ($1,$2,$3,$4,$5,$6)",["incident-"+id,id,fingerprint,new Date(now-age*60000),new Date(now-60000),new Date(now-(age+8)*60000)]);
  }

  const probe=net.createServer(); await new Promise(resolve=>probe.listen(0,"127.0.0.1",resolve)); const port=probe.address().port; await new Promise(resolve=>probe.close(resolve));
  const origin="http://127.0.0.1:"+port, alias="http://localhost:"+port, bootstrap=crypto.randomBytes(32).toString("hex"), password=process.env.REPORT_BROWSER_CHECK==="true"?"Browser-report-test-2026!":crypto.randomBytes(24).toString("base64url");
  media = await createTestMediaStorage();
  const serverEnv={...process.env,...media.env,COMPLAINT_ALERTS_ENABLED:"false",PREVIEW_WORKER_DISABLED:"true",PORT:String(port),HOSTNAME:"127.0.0.1",DATABASE_URL:testUrl.toString(),AUTH_URL:origin,AUTH_ADDITIONAL_ORIGINS:alias,AUTH_SECRET:crypto.randomBytes(48).toString("hex"),AUTH_ADMIN_EMAIL:"admin@example.test",AUTH_BOOTSTRAP_HASH:crypto.createHash("sha256").update(bootstrap).digest("hex"),AUTH_BOOTSTRAP_EXPIRES:String(Date.now()+600000)};
  server=spawn(process.execPath,[path.join(root,".next/standalone/server.js")],{cwd:root,env:serverEnv,stdio:["ignore","pipe","pipe"]});
  server.stdout.on("data",data=>{logs+=data;}); server.stderr.on("data",data=>{logs+=data;});
  let ready=false; for(let attempt=0;attempt<60;attempt++){try{if((await fetch(origin+"/api/health")).status===200){ready=true;break;}}catch{} if(server.exitCode!==null)break; await new Promise(resolve=>setTimeout(resolve,500));}
  if(!ready)throw new Error("Test server failed to start: "+logs.slice(-2000));
  async function request(route,body,cookie=""){return fetch(origin+route,{method:body===undefined?"GET":"POST",headers:{Origin:origin,"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:"manual"});}
  async function put(route,body,cookie=""){return fetch(origin+route,{method:"PUT",headers:{Origin:origin,"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body),redirect:"manual"});}
  async function login(email){const response=await request("/api/auth/sign-in/email",{email,password});return {response,cookie:response.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ")};}
  check((await request("/api/reports/preview?threshold=20")).status===401,"anonymous report access is blocked");
  check((await request("/api/activate",{token:bootstrap,password})).status===200,"test Admin activates");
  const admin=await login("admin@example.test"); check(admin.response.status===200,"Admin signs in");
  check((await request("/api/users",{action:"create",name:"Controller",email:"controller@example.test",role:"controller",password},admin.cookie)).status===200,"Controller fixture is created");
  const controller=await login("controller@example.test");
  await pool.query(`INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at,resolved_at,resolution_reason)
    VALUES ('historical-window',$1,$2,$3,$4,$4,'recovered')`,[ids.old,reportLib.previewSourceFingerprint(tokenFor(ids.old)),new Date(now-7200000),new Date(now-3600000)]);
  const historyResponse=await request("/api/reports/preview?period=7d&duration=all",undefined,admin.cookie);
  const history=await historyResponse.json();
  check(historyResponse.status===200&&history.entries.some(item=>item.incidentId==="historical-window"&&item.resolvedAt&&item.incidentCount===2),"history includes ended outages and counts repeat incidents for the screen");
  const historyPdf=await request("/api/reports/preview/pdf?period=7d",undefined,admin.cookie);
  check(historyPdf.status===200&&Buffer.from(await historyPdf.arrayBuffer()).subarray(0,5).toString()==="%PDF-","preview history can be exported");
  check((await request("/api/clients/overview",undefined,controller.cookie)).status===403,"client overview requires an All clients Admin");
  const overview=await request("/api/clients/overview",undefined,admin.cookie);
  check(overview.status===200&&(await overview.json()).clients.find(client=>client.id==="sephora")?.attention?.recurring===1,"all-client overview counts screens with repeated preview issues");
  const noteScreenId="note-screen";
  await addEntity(noteScreenId,"screen","Note test screen",ids.location);
  for (const route of ["/api/screen-notes", "/api/screen-hardware", "/api/screen-ppm-inspection", "/api/screen-remote-access", "/api/screen-gallery", "/api/screen-photo", "/api/onsign", "/api/reports/screen-details/pdf"]) {
    check((await request(`${route}?screenId=a%00b`,undefined,admin.cookie)).status===400,`malformed screen reference rejected by ${route}`);
  }
  check((await request(`/api/location-photo?locationId=a%00b&id=${crypto.randomUUID()}`,undefined,admin.cookie)).status===400,"malformed location photo reference rejected");
  const detailWrites=[
    ["/api/screen-notes",{note:"Valid note",version:null}],
    ["/api/screen-hardware",{section:"ledDisplay",fields:{manufacturer:"Valid manufacturer"},version:null}],
    ["/api/screen-ppm-inspection",{fields:{findings:"Valid finding"},version:null}],
    ["/api/screen-remote-access",{fields:{teamViewerId:"12345",anyDeskId:"12345"},version:null}],
    ["/api/screen-gallery",{action:"remove",category:"front",expectedKey:null}],
  ];
  const invalidReferenceAudit=(await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  for (const screenId of ["a\0b","a\uD800b","a\uDC00b"]) {
    for (const [route,params] of detailWrites) check((await put(route,{screenId,...params},admin.cookie)).status===400,`malformed write reference rejected by ${route}`);
  }
  check((await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total===invalidReferenceAudit,"invalid detail references create no activity entries");
  for (const route of ["/api/reports/preview","/api/reports/preview/pdf"]) {
    for (const filter of ["q","countryId","regionId","locationId"]) check((await request(`${route}?${filter}=a%00b`,undefined,admin.cookie)).status===400,`malformed ${filter} query rejected by ${route}`);
  }
  const noteRoute="/api/screen-notes?screenId="+noteScreenId;
  check((await request(noteRoute)).status===401&&(await request(noteRoute,undefined,controller.cookie)).status===403,"screen notes require Admin access");
  const initialNote=await request(noteRoute,undefined,admin.cookie);
  check(initialNote.status===200&&(await initialNote.json()).note.text==="","a new screen has an empty note");
  check((await put("/api/screen-notes",{screenId:noteScreenId,note:"x".repeat(4001),version:null},admin.cookie)).status===400,"screen notes reject oversized text");
  const noteAuditsBeforeMalformedCreate=(await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  for (const note of ["Invalid \uD800note","Invalid \uDC00note"]) check((await put("/api/screen-notes",{screenId:noteScreenId,note,version:null},admin.cookie)).status===400,"screen note creation rejects malformed Unicode");
  check((await (await request(noteRoute,undefined,admin.cookie)).json()).note.version===null && (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total===noteAuditsBeforeMalformedCreate,"malformed note creation leaves notes and audit unchanged");
  const createdNote=await put("/api/screen-notes",{screenId:noteScreenId,note:" First line 📺\r\nSecond line ",version:null},admin.cookie);
  const createdNoteData=(await createdNote.json()).note;
  check(createdNote.status===200&&createdNoteData.text==="First line 📺\nSecond line"&&createdNoteData.version,"Admin can save a multiline Unicode note");
  const savedNote=(await (await request(noteRoute,undefined,admin.cookie)).json()).note;
  check(savedNote.text===createdNoteData.text&&savedNote.version===createdNoteData.version,"saved note loads independently");
  const noteAuditsBeforeMalformedEdit=(await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  for (const note of ["Invalid \uD800note","Invalid \uDC00note"]) check((await put("/api/screen-notes",{screenId:noteScreenId,note,version:savedNote.version},admin.cookie)).status===400,"screen note editing rejects malformed Unicode");
  assert.deepEqual((await (await request(noteRoute,undefined,admin.cookie)).json()).note,savedNote);
  check((await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total===noteAuditsBeforeMalformedEdit,"malformed note edits leave the saved note and audit unchanged");
  check((await put("/api/screen-notes",{screenId:noteScreenId,note:"Stale create",version:null},admin.cookie)).status===409,"a second create cannot overwrite an existing note");
  const updatedNote=await put("/api/screen-notes",{screenId:noteScreenId,note:"Updated",version:savedNote.version},admin.cookie);
  const updatedNoteData=(await updatedNote.json()).note;
  check(updatedNote.status===200&&updatedNoteData.text==="Updated"&&updatedNoteData.version!==savedNote.version,"Admin can edit a note");
  check((await put("/api/screen-notes",{screenId:noteScreenId,note:"Stale edit",version:savedNote.version},admin.cookie)).status===409,"stale edits cannot overwrite newer notes");
  check((await put("/api/screen-notes",{screenId:noteScreenId,note:"Not allowed",version:updatedNoteData.version},controller.cookie)).status===403,"Controller cannot edit notes");
  const ppmRoute="/api/screen-ppm-inspection?screenId="+noteScreenId;
  const ppmBody={screenId:noteScreenId,fields:{ppmDate:"2026-11-01",nextPpmDate:"2026-12-01",clientProject:"Sephora",overallStatus:"Follow-up",led_modules:"Pass",cabinet_alignment:"Fail",findings:"Loose cable \u{1F527}\nChecked",correctiveAction:"Secure cable",repairOwner:"Test technician"},version:null};
  check((await request(ppmRoute)).status===401&&(await request(ppmRoute,undefined,controller.cookie)).status===403,"PPM inspections require Admin access");
  const initialPpm=(await (await request(ppmRoute,undefined,admin.cookie)).json()).record;
  check(initialPpm.version===null&&Object.keys(initialPpm.fields).length===0,"a new screen has an empty PPM inspection");
  check((await put("/api/screen-ppm-inspection",{...ppmBody,fields:{...ppmBody.fields,nextPpmDate:"2026-10-01"}},admin.cookie)).status===400,"PPM inspection rejects a next date before the inspection date");
  check((await put("/api/screen-ppm-inspection",{...ppmBody,fields:{...ppmBody.fields,findings:"Invalid \ud800"}},admin.cookie)).status===400,"PPM create rejects malformed Unicode");
  assert.deepEqual((await (await request(ppmRoute,undefined,admin.cookie)).json()).record,initialPpm);
  const ppmSaved=await put("/api/screen-ppm-inspection",ppmBody,admin.cookie),ppmRecord=(await ppmSaved.json()).record;
  check(ppmSaved.status===200&&ppmRecord.fields.cabinet_alignment==="Fail"&&ppmRecord.version,"Admin can save PPM checks and findings");
  const ppmLoaded=(await (await request(ppmRoute,undefined,admin.cookie)).json()).record;
  check(ppmLoaded.version===ppmRecord.version&&ppmLoaded.fields.clientProject==="Sephora"&&ppmLoaded.fields.findings===ppmBody.fields.findings,"PPM inspection persists independently with valid Unicode and multiline findings");
  for (const key of ["findings","repairOwner"]) {
    check((await put("/api/screen-ppm-inspection",{...ppmBody,fields:{...ppmBody.fields,[key]:"Invalid \udc00"},version:ppmRecord.version},admin.cookie)).status===400,`PPM update rejects malformed Unicode in ${key}`);
  }
  assert.deepEqual((await (await request(ppmRoute,undefined,admin.cookie)).json()).record,ppmLoaded);
  check((await request("/api/reports/maintenance",undefined,controller.cookie)).status===403,"maintenance reports require Admin access");
  const maintenance=await request("/api/reports/maintenance",undefined,admin.cookie);
  check(maintenance.status===200&&(await maintenance.json()).screens.some(screen=>screen.id===noteScreenId&&screen.repairOwner==="Test technician"&&screen.lastService===ppmBody.fields.ppmDate&&screen.nextService===ppmBody.fields.nextPpmDate),"maintenance shows inspection dates and the saved repair owner");
  check((await put("/api/screen-ppm-inspection",ppmBody,admin.cookie)).status===409,"a stale PPM create cannot overwrite an inspection");
  const ppmUpdated=await put("/api/screen-ppm-inspection",{...ppmBody,fields:{...ppmBody.fields,overallStatus:"Pass"},version:ppmRecord.version},admin.cookie);
  const ppmUpdatedRecord=(await ppmUpdated.json()).record;
  check(ppmUpdated.status===200&&ppmUpdatedRecord.fields.overallStatus==="Pass"&&ppmUpdatedRecord.version!==ppmRecord.version,"Admin can update PPM inspections");
  check((await put("/api/screen-ppm-inspection",{...ppmBody,version:ppmRecord.version},admin.cookie)).status===409,"stale PPM edits cannot overwrite a newer inspection");
  check((await put("/api/screen-ppm-inspection",{...ppmBody,version:ppmUpdatedRecord.version},controller.cookie)).status===403,"Controller cannot edit PPM inspections");
  const savedFields = (await pool.query("SELECT fields,repair_owner FROM screen_ppm_inspections WHERE screen_id=$1", [noteScreenId])).rows[0];
  check(savedFields.repair_owner==="Test technician"&&!Object.hasOwn(savedFields.fields,"repairOwner"),"earlier builds receive only fields their PPM editor accepts");
  // Use the earlier build's update statement to verify that an app-only rollback preserves the owner.
  const rollbackVersion = crypto.randomUUID();
  const rollbackEdit = await pool.query("UPDATE screen_ppm_inspections SET fields=$1::jsonb,version=$2,updated_at=now() WHERE screen_id=$3 AND version=$4 RETURNING version",
    [{...savedFields.fields,overallStatus:"Follow-up"},rollbackVersion,noteScreenId,ppmUpdatedRecord.version]);
  assert.equal(rollbackEdit.rowCount,1);
  const restoredInspection = (await (await request(ppmRoute,undefined,admin.cookie)).json()).record;
  check(restoredInspection.version===rollbackVersion&&restoredInspection.fields.overallStatus==="Follow-up"&&restoredInspection.fields.repairOwner==="Test technician",
    "an earlier build's inspection edit preserves the repair owner for the restored app");
  const clearedOwner = await put("/api/screen-ppm-inspection",{...ppmBody,fields:{...ppmBody.fields,repairOwner:""},version:rollbackVersion},admin.cookie);
  check(clearedOwner.status===200&&!Object.hasOwn((await clearedOwner.json()).record.fields,"repairOwner"),"an administrator can clear the repair owner");
  const remoteRoute="/api/screen-remote-access?screenId="+noteScreenId;
  const remoteBody={screenId:noteScreenId,fields:{teamViewerId:"123 456 789",anyDeskId:"store-screen@ad"},version:null};
  check((await request(remoteRoute)).status===401&&(await request(remoteRoute,undefined,controller.cookie)).status===403,"remote IDs require Admin access");
  check((await put("/api/screen-remote-access",remoteBody)).status===401&&(await put("/api/screen-remote-access",remoteBody,controller.cookie)).status===403,"remote ID writes require Admin access");
  const initialRemote=(await (await request(remoteRoute,undefined,admin.cookie)).json()).record;
  check(initialRemote.version===null&&initialRemote.teamViewerId===""&&initialRemote.anyDeskId==="","new screens have empty remote IDs");
  check((await request("/api/screen-remote-access?screenId="+ids.location,undefined,admin.cookie)).status===404,"locations cannot expose screen remote IDs");
  check((await put("/api/screen-remote-access",{...remoteBody,fields:{teamViewerId:"bad",anyDeskId:""}},admin.cookie)).status===400,"invalid remote IDs are rejected");
  const remoteSaved=await put("/api/screen-remote-access",remoteBody,admin.cookie),remoteRecord=(await remoteSaved.json()).record;
  check(remoteSaved.status===200&&remoteRecord.teamViewerId==="123456789"&&remoteRecord.anyDeskId==="store-screen@ad"&&remoteRecord.updatedAt,"Admin can save normalized remote IDs and aliases");
  const remoteLoaded=(await (await request(remoteRoute,undefined,admin.cookie)).json()).record;
  check(remoteLoaded.version===remoteRecord.version&&remoteLoaded.anyDeskId===remoteRecord.anyDeskId,"remote IDs persist independently of Notes");
  check((await put("/api/screen-remote-access",remoteBody,admin.cookie)).status===409,"a stale create cannot overwrite remote IDs");
  const clearedRemote=await put("/api/screen-remote-access",{...remoteBody,fields:{teamViewerId:"",anyDeskId:""},version:remoteRecord.version},admin.cookie);
  check(clearedRemote.status===200&&(await clearedRemote.json()).record.teamViewerId==="","Admin can clear optional remote IDs");
  check((await put("/api/screen-remote-access",{...remoteBody,version:remoteRecord.version},admin.cookie)).status===409,"stale edits cannot overwrite remote IDs");
  check((await fetch(origin+"/api/screen-remote-access",{method:"PUT",headers:{Origin:"https://attacker.test","Content-Type":"application/json",Cookie:admin.cookie},body:JSON.stringify(remoteBody)})).status===403,"cross-origin remote ID writes are blocked");
  check(!(await (await request("/api/state",undefined,controller.cookie)).text()).includes("teamViewerId"),"Controller state does not expose remote IDs");
  const hardwareRoute="/api/screen-hardware?screenId="+noteScreenId;
  check((await request(hardwareRoute)).status===401&&(await request(hardwareRoute,undefined,controller.cookie)).status===403,"screen hardware requires Admin access");
  const initialHardware=await request(hardwareRoute,undefined,admin.cookie);
  check(initialHardware.status===200&&Object.keys((await initialHardware.json()).sections).length===0,"an unspecified screen exposes no hardware sections");
  await pool.query("UPDATE entities SET screen_type='LED' WHERE id=$1",[noteScreenId]);
  const ledFields={manufacturer:"معدات \u{1F527}",resolution:"2300 x 800",pixelPitch:"2.5",width_mm:"6000",height_mm:"2100",total_sqm:"12.7",dimensions:"999",totalSqm:"999"};
  check((await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:{...ledFields,manufacturer:"Invalid \ud800"},version:null},admin.cookie)).status===400,"hardware create rejects malformed Unicode");
  const emptyLedHardware=(await (await request(hardwareRoute,undefined,admin.cookie)).json()).sections.ledDisplay;
  assert.equal(emptyLedHardware.version,null);
  assert.deepEqual(emptyLedHardware.fields,{});
  const savedHardware=await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:ledFields,version:null},admin.cookie);
  const savedHardwareRecord=(await savedHardware.json()).record;
  check(savedHardware.status===200&&savedHardwareRecord.fields.width_mm==="6000"&&savedHardwareRecord.fields.total_sqm==="12.7"&&!savedHardwareRecord.fields.dimensions&&!savedHardwareRecord.fields.totalSqm,"server preserves manual LED dimensions and area independently of resolution and pitch");
  const loadedHardware=(await (await request(hardwareRoute,undefined,admin.cookie)).json()).sections.ledDisplay;
  check(loadedHardware.version===savedHardwareRecord.version&&loadedHardware.fields.total_sqm==="12.7"&&loadedHardware.fields.height_mm==="2100"&&loadedHardware.fields.manufacturer===ledFields.manufacturer,"saved manual hardware measurements and valid Unicode reload independently");
  check((await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:{...ledFields,manufacturer:"Invalid \udc00"},version:savedHardwareRecord.version},admin.cookie)).status===400,"hardware update rejects malformed Unicode");
  assert.deepEqual((await (await request(hardwareRoute,undefined,admin.cookie)).json()).sections.ledDisplay,loadedHardware);
  check((await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:ledFields,version:null},admin.cookie)).status===409,"stale hardware edits cannot overwrite saved details");
  check((await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:ledFields,version:savedHardwareRecord.version},controller.cookie)).status===403,"Controller cannot edit hardware details");
  const typedScreens = [[ids.old,"LCD","lcd",{resolution:"1920 x 1080"}],
    [ids.older,"Video Wall","video_wall",{resolution:"1920 x 1080",playback_resolution:"3840 x 2160"}],
    [ids.young,"LCD","lcd",{resolution:"1920 x 1080 or 3840 x 2160"}]];
  for (const [id,type,section,fields] of typedScreens) {
    await pool.query("UPDATE entities SET screen_type=$2 WHERE id=$1",[id,type]);
    await pool.query("INSERT INTO screen_hardware_sections (screen_id,section,fields,version,updated_at) VALUES ($1,$2,$3,$4,now())",[id,section,fields,crypto.randomUUID()]);
  }
  await pool.query("UPDATE entities SET name='Persistence check 1920 x 1080' WHERE id=$1",[ids.persist]);
  const inventoryRoute="/api/state?activity=none&includePlaybackResolution=1";
  const savedResolutions=async cookie=>{
    const response=await request(inventoryRoute,undefined,cookie);
    assert.equal(response.status,200);
    return Object.fromEntries((await response.json()).entities.map(item=>[item.id,item.hasSavedPlaybackResolution]));
  };
  const initialResolutions=await savedResolutions(admin.cookie);
  check(initialResolutions[ids.old]===true&&initialResolutions[ids.older]===true&&initialResolutions[ids.young]===false&&
    initialResolutions[ids.persist]===false&&initialResolutions[noteScreenId]===false&&initialResolutions[ids.location]===undefined,
  "inventory recognizes saved LCD and Video Wall resolutions and flags malformed, inferred, and LED full-display sizes");
  const savedLedPlayback=await put("/api/screen-hardware",{screenId:noteScreenId,section:"ledDisplay",fields:{...ledFields,playback_resolution:"1632 x 768"},version:savedHardwareRecord.version},admin.cookie);
  check(savedLedPlayback.status===200&&(await savedResolutions(admin.cookie))[noteScreenId]===true,"saving an LED playback resolution removes it from the filter");
  const createdScreenName="New screen resolution fixture";
  const createdScreen=await request("/api/state?includePlaybackResolution=1",{action:"create",type:"screen",name:createdScreenName,parentId:ids.location,screenType:"LCD"},admin.cookie);
  check(createdScreen.status===200&&(await createdScreen.json()).entities.find(item=>item.name===createdScreenName)?.hasSavedPlaybackResolution===false,
    "screen inventory writes retain playback filter status in their response");
  check(Object.values(await savedResolutions(controller.cookie)).every(status=>status===undefined),"Controller inventory omits playback filter metadata");
  await pool.query("DELETE FROM entities WHERE id=$1",[noteScreenId]);
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM screen_notes WHERE screen_id=$1",[noteScreenId])).rows[0].count===0,"deleting a screen removes its note");
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM screen_ppm_inspections WHERE screen_id=$1",[noteScreenId])).rows[0].count===0,"deleting a screen removes its PPM inspection");
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM screen_remote_access WHERE screen_id=$1",[noteScreenId])).rows[0].count===0,"deleting a screen removes remote IDs");
  check((await pool.query("SELECT COUNT(*)::integer AS count FROM screen_hardware_sections WHERE screen_id=$1",[noteScreenId])).rows[0].count===0,"deleting a screen removes its hardware details");
  check((await request("/api/reports/preview/pdf",undefined,controller.cookie)).status===403&&(await request("/api/reports/preview/pdf")).status===401,"PDF export enforces Admin access");
  check((await request("/api/reports/screens/pdf",undefined,controller.cookie)).status===403&&(await request("/api/reports/screens/pdf")).status===401,"Screens PDF export enforces Admin access");
  const inventoryPdf=await request("/api/reports/screens/pdf?countryId=country&regionId=region&storeId=location&search=Window",undefined,admin.cookie);
  const inventoryBytes=Buffer.from(await inventoryPdf.arrayBuffer());
  check(inventoryPdf.status===200&&inventoryPdf.headers.get("content-type")==="application/pdf"&&inventoryPdf.headers.get("cache-control")==="no-store"&&inventoryBytes.subarray(0,5).toString()==="%PDF-","Screens PDF exports filtered inventory as an uncached download");
  check(!inventoryBytes.includes(Buffer.from(tokenFor(ids.old))),"Screens PDF does not contain private preview tokens");
  const playbackPdf=await request("/api/reports/screens/pdf?storeId=location&needsPlaybackResolution=1",undefined,admin.cookie);
  check(playbackPdf.status===200&&Buffer.from(await playbackPdf.arrayBuffer()).subarray(0,5).toString()==="%PDF-","Screens PDF accepts the playback-resolution filter with geography");
  check((await request("/api/reports/screens/pdf?search="+"x".repeat(201),undefined,admin.cookie)).status===400,"Screens PDF rejects oversized search text");
  check((await request("/api/reports/preview?threshold=20",undefined,controller.cookie)).status===403,"Controller cannot read Admin reports");
  const response=await request("/api/reports/preview?threshold=20",undefined,admin.cookie), report=await response.json();
  check(response.status===200&&response.headers.get("cache-control")==="no-store"&&report.total===2&&report.entries[0].screenId===ids.older,"20 minute report is uncached and sorted longest first");
  try {
    for (const url of [null, "https://example.test/preview", "https://app.onsign.tv/embed/new-source"]) {
      await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [ids.old, url]);
      const current = await (await request("/api/reports/preview?threshold=20&page=2",undefined,admin.cookie)).json();
      check(current.total===1&&current.page===1&&current.entries[0]?.screenId===ids.older,
        "report counts and pages exclude an obsolete incident before the checker reconciles it");
      const history = await (await request("/api/reports/preview?period=7d&q=Window",undefined,admin.cookie)).json();
      check(history.total===1&&history.entries[0]?.incidentId==="historical-window"&&history.entries[0]?.incidentCount===1,
        "history keeps completed outages and excludes the stale open outage from the count");
    }
    const pdfFilters = reportLib.parsePreviewReportQuery(new URLSearchParams({ q:"Window S-3" }));
    const exportData = await reportLib.fetchPreviewReport(pdfFilters, { all:true });
    check(exportData.total===0&&exportData.entries.length===0,"PDF data excludes obsolete incidents before reconciliation");
    const historyExport = await reportLib.fetchPreviewReport({ ...pdfFilters, history: true }, { all:true });
    check(historyExport.total===1&&historyExport.entries[0]?.incidentId==="historical-window","history PDF data also excludes obsolete open incidents");
    const overview = await (await request("/api/clients/overview",undefined,admin.cookie)).json();
    check(overview.clients.find(client=>client.id==="sephora")?.attention.recurring===0,"the overview excludes stale open incidents from repeat issues");
    try {
      await pool.query("UPDATE preview_incident SET resolved_at=$1,resolution_reason='configuration_changed' WHERE id='incident-old'", [new Date(now)]);
      const history = await (await request("/api/reports/preview?period=7d&q=Window",undefined,admin.cookie)).json();
      check(history.total===2&&history.entries.every(row=>row.resolvedAt&&row.incidentCount===2),"history includes both completed outages after the obsolete link is reconciled");
      const overview = await (await request("/api/clients/overview",undefined,admin.cookie)).json();
      check(overview.clients.find(client=>client.id==="sephora")?.attention.recurring===1,"the overview counts two completed incidents on a replaced link");
    } finally {
      await pool.query("UPDATE preview_incident SET resolved_at=NULL,resolution_reason=NULL WHERE id='incident-old'");
    }
    await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [ids.old, `HTTPS://APP.ONSIGN.TV:443/embed/./${tokenFor(ids.old)}/?view=wall`]);
    const current = await (await request("/api/reports/preview?threshold=20",undefined,admin.cookie)).json();
    check(current.total===2&&current.entries.some(entry=>entry.screenId===ids.old),"report retains a current incident when an equivalent URL uses the same OnSign token");
  } finally { await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [ids.old, liveUrl(ids.old)]); }
  check((await (await request("/api/reports/preview?threshold=60",undefined,admin.cookie)).json()).total===1,"duration threshold is applied on the server");
  for(const threshold of [120,180,300,600]){
    const result=await (await request("/api/reports/preview?threshold="+threshold,undefined,admin.cookie)).json();
    check(result.total===(threshold===120?1:0),`${threshold} minute threshold returns the expected incidents`);
  }
  check((await (await request("/api/reports/preview?threshold=20&countryId=missing",undefined,admin.cookie)).json()).total===0,"location filters are applied on the server");
  for(const [duration,total] of [["all",2],["20",1],["60",0],["120",1],["180",0],["300",0],["600",0]]) {
    const result=await (await request("/api/reports/preview?duration="+duration,undefined,admin.cookie)).json();
    check(result.total===total,`duration ${duration} selects only its expected range`);
  }
  const rangePdf=await request("/api/reports/preview/pdf?duration=120",undefined,admin.cookie);
  const rangeBytes=Buffer.from(await rangePdf.arrayBuffer());
  check(rangePdf.status===200&&rangeBytes.subarray(0,5).toString()==="%PDF-","PDF accepts the same duration range as the report");
  fs.writeFileSync(path.join(root,".server-runtime","preview-report-range-sample.pdf"),rangeBytes);
  const boundaryIds=[];
  const ages=[19,20,59,60,119,120,179,180,299,300,599,600,601];
  for(const age of ages) {
    const id="boundary-"+age; boundaryIds.push(id);
    await addEntity(id,"screen",`Boundary ${age}`,ids.location,liveUrl(id));
    await pool.query("INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at) VALUES ($1,$2,$3,$4,$5)",[
      "incident-"+id,id,reportLib.previewSourceFingerprint(tokenFor(id)),new Date(now-age*60000),new Date(now)]);
  }
  mock.timers.enable({apis:["Date"],now});
  try {
    for(const [duration,expected] of [["all",ages.filter(age=>age>=20)],["20",[20,59]],["60",[60,119]],["120",[120,179]],["180",[180,299]],["300",[300,599]],["600",[600,601]]]) {
      const result=await reportLib.fetchPreviewReport(reportLib.parsePreviewReportQuery(new URLSearchParams({duration,q:"Boundary"})),{all:true});
      const found=result.entries.map(row=>Number(row.screenName.split(" ")[1])).sort((a,b)=>a-b);
      check(JSON.stringify(found)===JSON.stringify(expected),`exact boundaries for ${duration} include the lower limit and exclude the upper limit`);
    }
  } finally {mock.timers.reset();await pool.query("DELETE FROM entities WHERE id=ANY($1::text[])",[boundaryIds]);}
  check((await (await request("/api/reports/preview?threshold=20&q="+encodeURIComponent("100%_!"),undefined,admin.cookie)).json()).total===0,"report search treats wildcard characters literally");
  check((await request("/api/reports/preview?threshold=30",undefined,admin.cookie)).status===400,"invalid report duration is rejected");
  check((await request("/admin/reports",undefined,admin.cookie)).status===200,"Admin Reports page loads");
  const emptyPdf=await request("/api/reports/preview/pdf?threshold=600",undefined,admin.cookie),emptyBytes=Buffer.from(await emptyPdf.arrayBuffer());
  check(emptyPdf.status===200&&(emptyBytes.toString("latin1").match(/\/Type\s*\/Page\b/g)||[]).length===1,"an empty report exports a single PDF page");
  for(let index=1;index<=35;index++){
    const id="pdf-"+index, token=tokenFor(id), fingerprint=reportLib.previewSourceFingerprint(token);
    await addEntity(id,"screen",`PDF layout screen ${String(index).padStart(2,"0")}`,ids.location,liveUrl(id));
    await pool.query("INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at,last_success_at) VALUES ($1,$2,$3,$4,$5,$6)",["incident-"+id,id,fingerprint,new Date(now-(40+index)*60000),new Date(now-60000),new Date(now-(50+index)*60000)]);
  }
  const secondPage=await (await request("/api/reports/preview?threshold=20&page=2",undefined,admin.cookie)).json();
  check(secondPage.page===2&&secondPage.total===37&&secondPage.entries.length===12,"pagination includes all matching screens beyond the first 25");
  const pdfResponse=await request("/api/reports/preview/pdf?threshold=20",undefined,admin.cookie), pdf=Buffer.from(await pdfResponse.arrayBuffer());
  check(pdfResponse.status===200&&pdfResponse.headers.get("content-type")==="application/pdf"&&pdf.subarray(0,5).toString()==="%PDF-","PDF export returns a real PDF download");
  check((pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)||[]).length>=3,"PDF export paginates a long report");
  check(!pdf.includes(Buffer.from(tokenFor(ids.old)))&&!pdf.includes(Buffer.from("https://")),"PDF does not expose preview URLs or tokens");
  fs.writeFileSync(path.join(root,".server-runtime","preview-report-sample.pdf"),pdf);
  // Imported inventory may have opaque, maximum-length geography IDs that do not follow the UUID format.
  const importedCountryId = ` ${"c".repeat(254)} `;
  const importedRegionId = "r".repeat(256);
  const importedLocationId = ` ${"l".repeat(254)} `;
  const importedScreenId = "imported-geography-report-fixture";
  await addEntity(importedCountryId,"country","Imported report country");
  await addEntity(importedRegionId,"region","Imported report region",importedCountryId);
  await addEntity(importedLocationId,"store","Imported report location",importedRegionId);
  await addEntity(importedScreenId,"screen","Imported report screen",importedLocationId,liveUrl(importedScreenId));
  await pool.query("INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at) VALUES ($1,$2,$3,$4,$5)",[
    "incident-imported-geography-report",importedScreenId,reportLib.previewSourceFingerprint(tokenFor(importedScreenId)),new Date(now-60*60000),new Date(now-60000)]);
  try {
    const importedFilters = { countryId:importedCountryId, regionId:importedRegionId, locationId:importedLocationId };
    const importedQuery = new URLSearchParams(importedFilters).toString();
    const importedParsed = reportLib.parsePreviewReportQuery(new URLSearchParams(importedQuery));
    check(Object.entries(importedFilters).every(([key,value])=>importedParsed[key]===value),"report query preserves maximum-length and whitespace-bearing imported geography IDs");
    for (const [key,value] of Object.entries(importedFilters)) {
      const importedResponse = await request(`/api/reports/preview?${new URLSearchParams({[key]:value})}`,undefined,admin.cookie);
      const importedReport = await importedResponse.json();
      check(importedResponse.status===200&&importedReport.total===1&&importedReport.entries[0]?.screenId===importedScreenId,`preview report filters by exact imported ${key}`);
    }
    const importedPdf=await request(`/api/reports/preview/pdf?${importedQuery}`,undefined,admin.cookie);
    check(importedPdf.status===200&&importedPdf.headers.get("content-type")==="application/pdf"&&Buffer.from(await importedPdf.arrayBuffer()).subarray(0,5).toString()==="%PDF-","preview PDF supports maximum-length and whitespace-bearing imported geography IDs");
    const importedInventoryQuery=new URLSearchParams({countryId:importedCountryId,regionId:importedRegionId,storeId:importedLocationId});
    const importedInventory=await request(`/api/reports/screens/pdf?${importedInventoryQuery}`,undefined,admin.cookie);
    check(importedInventory.status===200&&importedInventory.headers.get("content-type")==="application/pdf"&&Buffer.from(await importedInventory.arrayBuffer()).subarray(0,5).toString()==="%PDF-","inventory PDF supports maximum-length and whitespace-bearing imported geography IDs");
  } finally { await pool.query("DELETE FROM entities WHERE id=ANY($1::text[])",[[importedCountryId,importedRegionId,importedLocationId,importedScreenId]]); }
  for (const [route,keys] of [
    ["/api/reports/preview",["countryId","regionId","locationId"]],
    ["/api/reports/preview/pdf",["countryId","regionId","locationId"]],
    ["/api/reports/screens/pdf",["countryId","regionId","storeId"]],
  ]) {
    for (const key of keys) check((await request(`${route}?${key}=${"x".repeat(257)}`,undefined,admin.cookie)).status===400,`oversized ${key} query rejected by ${route}`);
  }
  for (const key of ["search","countryId","regionId","storeId"]) check((await request(`/api/reports/screens/pdf?${key}=a%00b`,undefined,admin.cookie)).status===400,`malformed ${key} query rejected by inventory PDF`);
  for(const table of ["preview_screen_state","preview_incident","screen_hardware_sections","screen_notes","screen_ppm_inspections","location_photos","screen_remote_access"]) {
    await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_health_fixture`);
    try {check((await request("/api/health")).status===503,`health check detects missing ${table} migration`);}
    finally {await pool.query(`ALTER TABLE ${table}_health_fixture RENAME TO ${table}`);}
  }
  check((await request("/api/health")).status===200,"health check recovers after report tables are restored");
  await pool.query("ALTER TABLE entities RENAME COLUMN short_name TO short_name_health_fixture");
  try { check((await request("/api/health")).status===503,"health check detects a missing country short-name migration"); }
  finally { await pool.query("ALTER TABLE entities RENAME COLUMN short_name_health_fixture TO short_name"); }
  check((await request("/api/health")).status===200,"health check recovers after the short-name column is restored");
  if(process.env.REPORT_BROWSER_CHECK==="true"){
    const fixture=path.join(root,".server-runtime","reports-browser-fixture.json"),resume=path.join(root,".server-runtime","reports-browser-resume");
    fs.rmSync(resume,{force:true}); fs.writeFileSync(fixture,JSON.stringify({origin,email:"admin@example.test",password}));
    console.log("Disposable reports browser fixture ready; expires in five minutes.");
    const deadline=Date.now()+300000; while(Date.now()<deadline&&!fs.existsSync(resume))await new Promise(resolve=>setTimeout(resolve,500));
    check(fs.existsSync(resume),"browser verification completed before the fixture timeout");
    fs.rmSync(fixture,{force:true}); fs.rmSync(resume,{force:true});
  }
} catch(error){
  console.error(logs.slice(-4000));
  failures.push(error);
}

if (server && server.exitCode===null && server.signalCode===null) {
  await cleanup("Could not stop the Reports test server.",async()=>{
    const exit=once(server,"exit");
    server.kill();
    await exit;
  });
}
await cleanup("Could not dispose of the Reports media fixture.",()=>media?.dispose());
for (const file of ["reports-browser-fixture.json","reports-browser-resume"]) {
  await cleanup(`Could not remove ${file}.`,()=>fsPromises.rm(path.join(root,".server-runtime",file),{force:true}));
}
await cleanup("Could not remove the Reports test bundle.",()=>fsPromises.rm(bundlePath,{force:true}));
if (reportLib) await cleanup("Could not close the Reports application pool.",()=>closeTestPool(reportLib.getPool()));
await cleanup("Could not close the Reports fixture pool.",()=>closeTestPool(pool));
if (created) await cleanup("Could not drop the Reports test database.",()=>adminPool.query('DROP DATABASE "'+databaseName+'" WITH (FORCE)'));
await cleanup("Could not close the Reports administration pool.",()=>closeTestPool(adminPool));

if (failures.length>1) throw new AggregateError(failures,"Preview report integration and cleanup failed.");
if (failures.length===1) throw failures[0];
console.log(`\n${checks} preview report integration checks passed on isolated PostgreSQL.`);
