// Disposable database and photo folders only; all external integrations disabled.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {pathToFileURL} from "node:url";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import sharp from "sharp";
import {migrate} from "../scripts/migrate-postgres.mjs";
const name="sephora_photos_test_"+crypto.randomBytes(8).toString("hex");
const url=requireTestDatabaseUrl(),adminUrl=new URL(url);adminUrl.pathname="/postgres";url.pathname="/"+name;
const admin=new pg.Pool({connectionString:adminUrl.href}),pool=new pg.Pool({connectionString:url.href});
const runtime=path.resolve(".server-runtime"),root=path.join(runtime,name);await fs.mkdir(root,{recursive:true});
const screenDir=path.join(root,"screens"),locationDir=path.join(root,"locations");
const commitGate = path.join(root, "commit-gate");
const videoDir = path.join(root, "videos");
const videoMarker = path.join(videoDir, ".content-video-active");
await fs.mkdir(videoDir);
await fs.writeFile(videoMarker, "");
for(const dir of [screenDir,locationDir]){await fs.mkdir(path.join(dir,"clients/client-other"),{recursive:true});}
let server,created=false,logs="",checks=0;
const check=(ok,label)=>{assert.ok(ok,label);checks++;console.log("PASS "+label);};
const hash=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
async function diskSnapshot(){const out={};async function visit(folder){for(const entry of await fs.readdir(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);if(entry.isDirectory())await visit(file);else out[path.relative(root,file).replaceAll(path.sep,"/")]=hash(await fs.readFile(file));}}await visit(root);return out;}
try{
 await admin.query(`CREATE DATABASE "${name}"`);created=true;await migrate(pool);
 const probe=net.createServer();await new Promise(r=>probe.listen(0,"127.0.0.1",r));const port=probe.address().port;await new Promise(r=>probe.close(r));const origin=`http://127.0.0.1:${port}`;
 const token=crypto.randomBytes(32).toString("hex"),password="Photo-Isolation-Test-2026!";
 const commitFault = pathToFileURL(path.resolve("tests/fixtures/lose-photo-commit.mjs")).href;
 server=spawn(process.execPath,[`--import=${commitFault}`,path.resolve(".next/standalone/server.js")],{windowsHide:true,env:{...process.env,COMPLAINT_ALERTS_ENABLED:"false",PORT:String(port),HOSTNAME:"127.0.0.1",DATABASE_URL:url.href,AUTH_URL:origin,AUTH_ADDITIONAL_ORIGINS:"",AUTH_SECRET:crypto.randomBytes(48).toString("hex"),AUTH_ADMIN_EMAIL:"photo-admin@example.test",AUTH_BOOTSTRAP_HASH:hash(token),AUTH_BOOTSTRAP_EXPIRES:String(Date.now()+600000),SCREEN_PHOTO_DIR:screenDir,LOCATION_PHOTO_DIR:locationDir,CONTENT_VIDEO_DIR:videoDir,CONTENT_VIDEO_ARCHIVE_DIR:"",PHOTO_COMMIT_TEST_GATE:commitGate,PIXCOM_CLIENT_INTEGRATIONS:'{"sephora":{}}',PREVIEW_WORKER_DISABLED:"true",EMAIL_ALERT_WORKER_DISABLED:"true",WHATSAPP_ALERT_WORKER_DISABLED:"true"},stdio:["ignore","pipe","pipe"]});
 server.stdout.on("data",b=>logs+=b);server.stderr.on("data",b=>logs+=b);
 let ready=false;for(let i=0;i<100;i++){try{if((await fetch(origin+"/api/health")).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,200));}check(ready,"production server starts with scoped storage");
 await fs.unlink(videoMarker);
 try { check((await fetch(origin+"/api/health")).status===503,"readiness rejects an unmarked active video path without archive storage"); }
 finally { await fs.writeFile(videoMarker, ""); }
 await pool.query("ALTER TABLE content_requests RENAME COLUMN correction_draft TO correction_draft_fixture");
 try { check((await fetch(origin+"/api/health")).status===503,"readiness checks for the private correction column even when its migration is logged"); }
 finally { await pool.query("ALTER TABLE content_requests RENAME COLUMN correction_draft_fixture TO correction_draft"); }
 check((await fetch(origin+"/api/health")).ok,"readiness recovers with usable storage and schema");
 let cookie="";
 const json=(route,body,session=cookie,extra={},method="POST")=>fetch(origin+route,{method,headers:{Cookie:session,Origin:origin,"Content-Type":"application/json",...extra},body:JSON.stringify(body)});
 check((await json("/api/activate",{token,password})).ok,"existing bootstrap grants workspace membership");
 const login=await json("/api/auth/sign-in/email",{email:"photo-admin@example.test",password});check(login.ok,"photo admin signs in");cookie=login.headers.getSetCookie().map(x=>x.split(";")[0]).join("; ");
 await pool.query("INSERT INTO clients(id,slug,name) VALUES('other','other','Foreign client')");
 const establishedVideo = crypto.randomUUID();
 const establishedFolder = path.join(videoDir,"clients/client-other");
 const establishedPath = path.join(establishedFolder,establishedVideo+".mp4");
 await pool.query(`INSERT INTO content_media(id,client_id,uploaded_by,upload_key,name,size,received_bytes,status,width,height)
   VALUES ($1,'other','fixture','readiness-fixture','fixture.mp4',1,1,'ready',1,1)`,[establishedVideo]);
 try {
  check((await fetch(origin+"/api/health")).status===503,"readiness rejects a marked but empty active mount for another workspace");
  await fs.mkdir(establishedFolder,{recursive:true});
  await fs.writeFile(establishedPath,Buffer.alloc(1));
  check((await fetch(origin+"/api/health")).ok,"readiness accepts the matching existing file on the marked active volume");
 } finally {
  await pool.query("DELETE FROM content_media WHERE id=$1",[establishedVideo]);
  await fs.rm(establishedPath,{force:true});
 }
 for(const client of ["sephora","other"]){for(const [id,type,parent] of [["country","country",null],["region","region","country"],["store","store","region"],["screen","screen","store"]])await pool.query("INSERT INTO entities(id,type,name,parent_id,screen_type,client_id,is_demo,created_at) VALUES($1,$2,$3,$4,$5,$6,0,now())",[client+"-"+id,type,client+" "+id,parent?client+"-"+parent:null,type==="screen"?"LED":null,client]);}
 const ownFront=crypto.randomUUID(),ownRef=crypto.randomUUID(),ownLocation=crypto.randomUUID(),foreignKey=crypto.randomUUID(),foreignLocation=crypto.randomUUID(),foreignOnlyKey=crypto.randomUUID();
 const image=await sharp({create:{width:120,height:180,channels:3,background:"#206e57"}}).webp().toBuffer();
 const different=await sharp({create:{width:180,height:120,channels:3,background:"#902050"}}).webp().toBuffer();
 for(const [dir,key,bytes] of [[screenDir,ownFront,image],[screenDir,ownRef,image],[locationDir,ownLocation,image],[path.join(screenDir,"clients/client-other"),ownFront,different],[path.join(screenDir,"clients/client-other"),ownRef,different],[path.join(screenDir,"clients/client-other"),foreignKey,different],[path.join(screenDir,"clients/client-other"),foreignOnlyKey,different],[path.join(locationDir,"clients/client-other"),ownLocation,different],[path.join(locationDir,"clients/client-other"),foreignLocation,different]]){for(const small of [false,true])await fs.writeFile(path.join(dir,key+(small?"-thumb":"")+".webp"),bytes);}
 await pool.query("UPDATE entities SET photo_key=$1 WHERE id='sephora-screen'",[ownFront]);await pool.query("UPDATE entities SET photo_key=$1 WHERE id='other-screen'",[foreignKey]);
 await pool.query("INSERT INTO screen_reference_photos(screen_id,category,photo_key,client_id) VALUES('sephora-screen','media_player',$1,'sephora'),('other-screen','media_player',$2,'other')",[ownRef,foreignKey]);
 await pool.query("INSERT INTO location_photos(id,location_id,position,label,client_id) VALUES($1,'sephora-store',0,'Own location','sephora'),($2,'other-store',0,'Foreign location','other')",[ownLocation,foreignLocation]);
 const foreignRows=async()=>JSON.stringify((await pool.query("SELECT to_jsonb(t) AS row FROM entities t WHERE client_id='other' ORDER BY id")).rows.concat((await pool.query("SELECT to_jsonb(t) AS row FROM screen_reference_photos t WHERE client_id='other'")).rows,(await pool.query("SELECT to_jsonb(t) AS row FROM location_photos t WHERE client_id='other'")).rows));
 const beforeForeign=await foreignRows(),beforeDisk=await diskSnapshot(),foreignFiles=Object.fromEntries(Object.entries(beforeDisk).filter(([file])=>file.includes("client-other")));
 const get=(route,session=cookie,extra={})=>fetch(origin+route,{headers:{Cookie:session,...extra}});
 const front=(id,key,small=false)=>`/api/screen-photo?screenId=${id}&v=${key}&size=${small?"thumbnail":"full"}`;
 const gallery=(id,key,small=false)=>`/api/screen-gallery?screenId=${id}&category=media_player&v=${key}&size=${small?"thumbnail":"full"}`;
 const location=(id,key,small=false)=>`/api/location-photo?locationId=${id}&id=${key}&size=${small?"thumbnail":"full"}`;
 const pdf=id=>`/api/reports/screen-details/pdf?screenId=${id}&locationPhotos=1`;
 for(const route of [front("sephora-screen",ownFront),gallery("sephora-screen",ownRef),location("sephora-store",ownLocation)]){
  check((await get(route,"")).status===401,"anonymous private photo denied");
  const response=await get(route);check(response.ok&&hash(Buffer.from(await response.arrayBuffer()))===hash(image),"existing flat Sephora image served byte-for-byte");
  check(response.headers.get("cache-control")==="private, no-store"&&response.headers.get("x-content-type-options")==="nosniff","private photo response headers retained");
  check((await get(route,cookie,{"x-client-id":"other"})).status===403,"request header cannot switch photo workspace");
 }
 for(const route of [front("sephora-screen",ownFront,true),gallery("sephora-screen",ownRef,true),location("sephora-store",ownLocation,true)])check((await get(route)).ok,"old thumbnail remains accessible");
 for(const route of [front("other-screen",foreignKey),gallery("other-screen",foreignKey),location("other-store",foreignLocation),pdf("other-screen")])check((await get(route)).status===404,"foreign metadata/file/PDF unavailable despite known IDs");
 check((await get(location("sephora-store",foreignLocation))).status===404,"foreign location photo cannot be attached to own location URL");
 check((await get(front("sephora-screen",foreignKey))).status===404,"foreign version key cannot read another file");
 for(const route of ["/uploads/screen-photos/"+ownFront+".webp","/uploads/screen-photos/clients/client-other/"+foreignKey+".webp","/uploads/location-photos/"+ownLocation+".webp"])check((await get(route)).status===404,"private upload folder has no public route");
 const ownPdf=await get(pdf("sephora-screen"));check(ownPdf.ok&&Buffer.from(await ownPdf.arrayBuffer()).subarray(0,4).toString()==="%PDF","screen PDF can embed existing screen, player and location photos");
 // Authorized metadata must still not grant access to another client's namespace.
 await pool.query("UPDATE entities SET photo_key=$1 WHERE id='sephora-screen'",[foreignOnlyKey]);
 check((await get(front("sephora-screen",foreignOnlyKey))).status===404,"foreign-only file not readable even if own row references same key");
 check((await get(pdf("sephora-screen"))).ok,"missing own photo produces valid PDF without foreign file access");
 await pool.query("UPDATE entities SET photo_key=$1 WHERE id='sephora-screen'",[ownFront]);
 async function inventory() {
  const response = await get("/api/state?activity=none");
  assert.ok(response.ok);
  return response.json();
 }
 function deleteCountry(opening) {
  const target = opening.entities.find(entity => entity.id === "sephora-country");
  return json("/api/state", { action: "delete", id: target.id, expectedDeleteVersion: target.deletePreview.version });
 }
 async function verifyStaleDeletion(opening, label) {
  const beforeFiles = await diskSnapshot();
  const beforeAudits = (await pool.query("SELECT count(*)::int AS n FROM activity_log")).rows[0].n;
  const response = await deleteCountry(opening);
  check(response.status === 409 && (await response.json()).error.includes("review the deletion again"), label);
  check(JSON.stringify(await diskSnapshot()) === JSON.stringify(beforeFiles), "stale deletion leaves the photo files untouched");
  check((await pool.query("SELECT count(*)::int AS n FROM activity_log")).rows[0].n === beforeAudits, "stale deletion creates no inventory audit event");
 }
 const upload=(route,metadata,session=cookie,requestOrigin=origin)=>{const form=new FormData();form.set("metadata",JSON.stringify(metadata));form.set("photo",new Blob([image],{type:"image/webp"}),"photo.webp");return fetch(origin+route,{method:route==="/api/state"?"POST":"PUT",headers:{Cookie:session,Origin:requestOrigin},body:form});};
 const mutation={action:"replace",screenId:"sephora-screen",category:"media_player",expectedKey:ownRef};
 const galleryRowsBefore=JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM screen_reference_photos t ORDER BY screen_id,category')).rows);
 const galleryAuditBefore=(await pool.query('SELECT count(*)::int AS n FROM activity_log')).rows[0].n;
 for(const action of [["remove"],["replace"],{},null,123])check((await json("/api/screen-gallery",{...mutation,action},cookie,{},"PUT")).status===400,"gallery rejects non-string actions");
 check(JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM screen_reference_photos t ORDER BY screen_id,category')).rows)===galleryRowsBefore,"malformed gallery actions preserve photo references");
 check(JSON.stringify(await diskSnapshot())===JSON.stringify(beforeDisk),"malformed gallery actions preserve every existing photo file");
 check((await pool.query('SELECT count(*)::int AS n FROM activity_log')).rows[0].n===galleryAuditBefore,"malformed gallery actions create no audit events");
 check((await upload("/api/screen-gallery",mutation,"",origin)).status===401,"anonymous upload denied");
 check((await upload("/api/screen-gallery",mutation,cookie,"https://attacker.test")).status===403,"cross-origin upload denied");
 check((await upload("/api/screen-gallery",{...mutation,screenId:"other-screen",expectedKey:foreignKey})).status===404,"foreign gallery replacement denied");
 check(JSON.stringify(await diskSnapshot())===JSON.stringify(beforeDisk),"denied foreign replacement removes only its staged upload");
 const beforeReferenceReplacement = await inventory();
 const changed=await upload("/api/screen-gallery",mutation);const next=(await changed.json()).key;check(changed.ok&&next!==ownRef,"reference photo replaces successfully");
 await verifyStaleDeletion(beforeReferenceReplacement, "replacing a descendant's reference photo invalidates parent deletion");
 check((await fs.readFile(path.join(screenDir,"clients/client-sephora",next+".webp"))).length>0,"new reference upload saved under Sephora folder");
 check((await get(gallery("sephora-screen",ownRef))).status===404,"replaced reference URL revoked");
 check(!Object.keys(await diskSnapshot()).some(file=>file==="screens/"+ownRef+".webp"),"authorized replacement removes legacy reference");
 const stagedBefore=await diskSnapshot();check((await upload("/api/screen-gallery",mutation)).status===409,"stale gallery edit rejected");check(JSON.stringify(await diskSnapshot())===JSON.stringify(stagedBefore),"stale upload leaves existing files unchanged");
 const openingState=await inventory();
 const {entities:openingEntities}=openingState;
 const stateBody={action:"update",type:"screen",id:"sephora-screen",name:"sephora screen",parentId:"sephora-store",photoAction:"replace",photoExpectedKey:ownFront,expectedVersion:openingEntities.find(e=>e.id==="sephora-screen").editVersion};
 const replaced=await upload("/api/state",stateBody);const replacedState=await replaced.json();
 const replacedScreen=replacedState.entities.find(e=>e.id==="sephora-screen");const newFront=replacedScreen.photoKey;check(replaced.ok&&newFront!==ownFront,"existing screen front replaced");
 check(replacedScreen.editVersion === stateBody.expectedVersion, "photo replacement preserves the ordinary inventory edit version");
 await verifyStaleDeletion(openingState, "replacing a descendant's front photo invalidates parent deletion");
 check((await get(front("sephora-screen",newFront))).ok&&(await get(front("sephora-screen",newFront,true))).ok,"new screen front full and thumbnail served");
 const locationBody={action:"update",type:"store",id:"sephora-store",name:"sephora store",parentId:"sephora-region",locationPhotos:[{uploadIndex:0,label:"New own location 📍"}],locationPhotoExpected:[{id:ownLocation,label:"Own location"}],expectedVersion:openingEntities.find(e=>e.id==="sephora-store").editVersion};
 const uploadLocation=metadata=>{const form=new FormData();form.set("metadata",JSON.stringify(metadata));form.set("locationPhoto0",new Blob([image],{type:"image/webp"}),"location.webp");return fetch(origin+"/api/state",{method:"POST",headers:{Cookie:cookie,Origin:origin,"x-location-photos":"1"},body:form});};
 const locationRows=async()=>JSON.stringify((await pool.query("SELECT to_jsonb(t) AS row FROM location_photos t ORDER BY id")).rows);
 const beforeMalformedLabels=await locationRows(),beforeMalformedLabelFiles=await diskSnapshot();
 const beforeMalformedLabelAudits=(await pool.query("SELECT count(*)::int AS n FROM activity_log")).rows[0].n;
 for(const label of ["Invalid \uD800label","Invalid \uDC00label"]){
  const locationPhotos=[{uploadIndex:0,label}];
  check((await uploadLocation({action:"create",type:"store",name:"Malformed photo label location",parentId:"sephora-region",locationPhotos})).status===400,"location photo creation rejects malformed Unicode labels");
  check((await uploadLocation({...locationBody,locationPhotos})).status===400,"location photo replacement rejects malformed Unicode labels");
  check((await json("/api/state",{...locationBody,locationPhotos:[{id:ownLocation,label}]})).status===400,"existing photo label editing rejects malformed Unicode");
 }
 check(await locationRows()===beforeMalformedLabels && JSON.stringify(await diskSnapshot())===JSON.stringify(beforeMalformedLabelFiles),"malformed photo labels preserve the stored gallery and files");
 check((await pool.query("SELECT count(*)::int AS n FROM entities WHERE name='Malformed photo label location'")).rows[0].n===0 && (await pool.query("SELECT count(*)::int AS n FROM activity_log")).rows[0].n===beforeMalformedLabelAudits,"malformed photo labels create no location or audit entries");
 const locationUpdate=await uploadLocation(locationBody);const locationState=await locationUpdate.json();check(locationUpdate.ok,"existing location photo replaced");
 check(locationState.locationPhotos.find(p=>p.locationId==="sephora-store").label==="New own location 📍" && (await inventory()).locationPhotos.find(p=>p.locationId==="sephora-store").label==="New own location 📍","valid supplementary Unicode photo label is preserved after persistence");
 const newLocation=locationState.locationPhotos.find(p=>p.locationId==="sephora-store").id;
 await verifyStaleDeletion(replacedState, "replacing a descendant's location photo invalidates parent deletion");
 check((await fs.stat(path.join(locationDir,"clients/client-sephora",newLocation+".webp"))).isFile(),"new location photo saved under Sephora folder");
 check((await get(location("sephora-store",newLocation))).ok&&(await get(location("sephora-store",newLocation,true))).ok,"new location full and thumbnail served");
 check((await get(pdf("sephora-screen"))).ok,"PDF embeds newly namespaced photos");
 check((await json("/api/screen-gallery",{...mutation,screenId:"other-screen",expectedKey:foreignKey,action:"remove"},cookie,{},"PUT")).status===404,"foreign photo removal denied");
 check((await json("/api/state",{action:"delete",id:"other-country"})).status===404,"foreign parent deletion denied");
 // Permissions are checked before private bytes, independent of valid photo keys.
 check((await json("/api/users",{action:"create",name:"Photo Controller",email:"photo-controller@example.test",role:"controller",password})).ok,"test controller created");
 const limited=await json("/api/auth/sign-in/email",{email:"photo-controller@example.test",password});const controller=limited.headers.getSetCookie().map(x=>x.split(";")[0]).join("; ");
 for(const route of [front("sephora-screen",newFront),gallery("sephora-screen",next),location("sephora-store",newLocation),pdf("sephora-screen")])check((await get(route,controller)).status===403,"controller cannot read admin photos or PDF");
 check((await upload("/api/screen-gallery",{...mutation,expectedKey:next},controller)).status===403,"controller cannot replace photos");
 check((await json("/api/screen-gallery",{...mutation,expectedKey:next,action:"remove"},cookie,{},"PUT")).ok,"reference photo can be removed");
 await verifyStaleDeletion(locationState, "removing a descendant's reference photo invalidates parent deletion");
 const beforeReferenceAddition = await inventory();
 check((await upload("/api/screen-gallery",{...mutation,expectedKey:null})).ok,"reference photo can be added");
 await verifyStaleDeletion(beforeReferenceAddition, "adding a descendant's reference photo invalidates parent deletion");

 const screenId = "sephora-screen";
 const beforeInspection = await inventory();
 const inspection = { overallStatus: "Pass", findings: "Completed maintenance after deletion confirmation opened." };
 check((await json("/api/screen-ppm-inspection", { screenId, version: null, fields: inspection }, cookie, {}, "PUT")).ok, "PPM inspection can be saved after opening a deletion confirmation");
 await verifyStaleDeletion(beforeInspection, "a new inspection on a descendant invalidates parent deletion");
 const storedInspection = await (await get(`/api/screen-ppm-inspection?screenId=${screenId}`)).json();
 check(storedInspection.record.fields.findings === inspection.findings, "stale deletion preserves the newly saved inspection");

 const initialNote = await json("/api/screen-notes", { screenId, version: null, note: "Original note" }, cookie, {}, "PUT");
 assert.ok(initialNote.ok);
 const { note: { version: noteVersion } } = await initialNote.json();
 const beforeNoteChange = await inventory();
 const updatedNote = "Technician report updated while parent deletion confirmation was open.";
 check((await json("/api/screen-notes", { screenId, version: noteVersion, note: updatedNote }, cookie, {}, "PUT")).ok, "current screen note can be edited");
 await verifyStaleDeletion(beforeNoteChange, "editing a descendant's existing screen note invalidates parent deletion");
 const storedNote = await (await get(`/api/screen-notes?screenId=${screenId}`)).json();
 check(storedNote.note.text === updatedNote, "stale deletion preserves the edited screen note");

 // Relocation must keep the actual private files, database records, groups and
 // historical CMS snapshots. The catalog destinations are initially unlinked.
 await pool.query("UPDATE entities SET live_url='https://example.test/relocation',onsign_player_id='fixture-player' WHERE id=$1 AND client_id='sephora'",[screenId]);
 await pool.query("INSERT INTO screen_hardware_sections(client_id,screen_id,section,fields,version,updated_at) VALUES ('sephora',$1,'ledDisplay',$2,$3,now())",[screenId,{playback_resolution:"1920 x 1080"},crypto.randomUUID()]);
 await pool.query("INSERT INTO screen_remote_access(client_id,screen_id,teamviewer_id,anydesk_id,version,updated_at) VALUES ('sephora',$1,'123456','fixture-desk',$2,now())",[screenId,crypto.randomUUID()]);
 await pool.query("INSERT INTO location_details(client_id,location_id,fields,version,updated_at) VALUES ('sephora','sephora-store',$1,$2,now())",[{address:"Original address"},crypto.randomUUID()]);
 await pool.query("INSERT INTO entities(client_id,id,type,name,is_demo,created_at) VALUES ('sephora','relocation-group','group','Relocation fixture group',0,now())");
 await pool.query("INSERT INTO group_members(client_id,group_id,screen_id) VALUES ('sephora','relocation-group',$1)",[screenId]);
 const cmsId=crypto.randomUUID(),cmsVersion=crypto.randomUUID(),cmsReportId=crypto.randomUUID();
 const cmsPayload={contentName:"Relocation history fixture",campaignName:"Original campaign",category:"LED",receivedAt:"2026-12-08T09:00:00Z",playbackStart:"2026-12-10",playbackEnd:"2026-12-15",resizedBy:"Fixture preparer",screens:[{screenId,screenName:"sephora screen",locationName:"sephora store",network:"Offline",scheduling:"Scheduled",playback:"Not verified"}]};
 await pool.query("INSERT INTO cms_updates(client_id,id,version,payload,updated_by) VALUES ('sephora',$1,$2,$3,'fixture@example.test')",[cmsId,cmsVersion,cmsPayload]);
 await pool.query("INSERT INTO cms_reports(client_id,id,update_id,revision,source_version,pdf,created_by) VALUES ('sephora',$1,$2,1,$3,$4,'fixture@example.test')",[cmsReportId,cmsId,cmsVersion,Buffer.from("%PDF-1.7\nHistorical relocation fixture\n%%EOF")]);
 async function relocationSnapshot() {
  const saved={};
  for(const id of [screenId,"sephora-store"]){
   saved[id]=(await pool.query("SELECT to_jsonb(t)-'parent_id' AS row FROM entities t WHERE client_id='sephora' AND id=$1",[id])).rows;
  }
  for(const table of ["screen_reference_photos","screen_hardware_sections","screen_ppm_inspections","screen_notes","screen_remote_access","group_members"]){
   saved[table]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE client_id='sephora' AND screen_id=$1 ORDER BY row`,[screenId])).rows;
  }
  for(const table of ["location_details","location_photos"]){
   saved[table]=(await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE client_id='sephora' AND location_id='sephora-store' ORDER BY row`)).rows;
  }
  saved.cms=(await pool.query("SELECT to_jsonb(t) AS row FROM cms_updates t WHERE client_id='sephora' AND id=$1",[cmsId])).rows;
  saved.report=(await pool.query("SELECT to_jsonb(t) AS row FROM cms_reports t WHERE client_id='sephora' AND id=$1",[cmsReportId])).rows;
  return saved;
 }
 const savedRelocation=await relocationSnapshot(), savedRelocationFiles=await diskSnapshot();
 async function sharedPlace(type,name,parentId=null){
  const response=await json("/api/geography",{action:"create",type,name,parentId});
  const result=await response.json();assert.equal(response.status,201,result.error);return result.place;
 }
 async function editInventory(id,changes,session=cookie){
  const {entities}=await inventory();const item=entities.find(entity=>entity.id===id);assert.ok(item);
  return json("/api/state",{action:"update",id,type:item.type,name:item.name,parentId:item.parentId,expectedVersion:item.editVersion,...changes},session);
 }
 async function deleteInventory(id){
  const target=(await inventory()).entities.find(entity=>entity.id===id);assert.ok(target);
  return json("/api/state",{action:"delete",id,expectedDeleteVersion:target.deletePreview.version});
 }
 const sharedCountry=await sharedPlace("country","Relocation destination country");
 const sharedRegion=await sharedPlace("region","Canonical Riyadh",sharedCountry.id);
 const sharedStore=await sharedPlace("store","Canonical destination store",sharedRegion.id);
 check((await editInventory(screenId,{parentId:null,sharedLocationId:sharedRegion.id})).status===409,"a region cannot be selected as a shared screen location");
 check((await editInventory(screenId,{sharedLocationId:sharedStore.id})).status===400,"screen relocation rejects competing client and shared destinations");
 check((await editInventory(screenId,{parentId:null,sharedLocationId:sharedStore.id},controller)).status===403,"Controller cannot relocate screens");
 const movedScreenResponse=await editInventory(screenId,{parentId:null,sharedLocationId:sharedStore.id});
 const movedScreenState=await movedScreenResponse.json();assert.ok(movedScreenResponse.ok,movedScreenState.error);
 const movedScreen=movedScreenState.entities.find(item=>item.id===screenId);
 const destinationStore=movedScreenState.entities.find(item=>item.id===movedScreen.parentId);
 const destinationRegion=movedScreenState.entities.find(item=>item.id===destinationStore.parentId);
 const destinationCountry=movedScreenState.entities.find(item=>item.id===destinationRegion.parentId);
 check(destinationStore.name===sharedStore.name&&destinationRegion.name===sharedRegion.name&&destinationCountry.name===sharedCountry.name,"existing screen moves to a newly linked shared country, region and store");
 check(movedScreen.liveUrl==='https://example.test/relocation'&&movedScreen.onsignPlayerId==='fixture-player',"relocation preserves omitted existing preview and player fields");
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.deepEqual(await diskSnapshot(),savedRelocationFiles);
 check((await get(front(screenId,newFront))).ok&&(await get(pdf(screenId))).ok,"screen photo and detailed PDF remain accessible after shared relocation");
 const sameDestination=await editInventory(screenId,{parentId:null,sharedLocationId:sharedStore.id});
 check(sameDestination.ok&&(await sameDestination.json()).entities.find(item=>item.id===screenId).parentId===destinationStore.id,"reselecting a shared location reuses the same client inventory");
 check((await editInventory(screenId,{parentId:"sephora-store"})).ok,"existing client location relocation remains available");
 const duplicateLocationResponse=await json("/api/state",{action:"create",type:"store",name:"sephora store",parentId:destinationRegion.id});
 assert.ok(duplicateLocationResponse.ok);
 const duplicateLocation=(await duplicateLocationResponse.json()).entities.find(item=>item.type==="store"&&item.parentId===destinationRegion.id&&item.name==="sephora store");
 check((await editInventory("sephora-store",{parentId:null,sharedRegionId:sharedRegion.id})).status===409,"location relocation refuses to overwrite another location with the same name");
 assert.ok((await inventory()).entities.some(item=>item.id==="sephora-store"&&item.parentId==="sephora-region"));
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.ok((await deleteInventory(duplicateLocation.id)).ok);
 // The shared catalog treats repeated whitespace as one space. Client moves
 // must not leave two locations that would match the same shared destination.
 const spacedName="SePhOrA   STORE";
 const spacedResponse=await json("/api/state",{action:"create",type:"store",name:spacedName,parentId:destinationRegion.id});
 assert.ok(spacedResponse.ok,"the same location name is allowed in a different region");
 const spacedStore=(await spacedResponse.json()).entities.find(item=>item.type==="store"&&item.parentId===destinationRegion.id&&item.name===spacedName);
 assert.ok(spacedStore,"comparison does not change the saved spelling or spacing");
 check((await editInventory("sephora-store",{parentId:null,sharedRegionId:sharedRegion.id})).status===409,"shared region move rejects a location differing only by case and repeated spaces");
 check((await editInventory("sephora-store",{parentId:destinationRegion.id})).status===400,"existing client region move rejects the same duplicate");
 check((await json("/api/state",{action:"create",type:"store",name:"  sephora store  ",parentId:destinationRegion.id})).status===400,"creating a duplicate location ignores surrounding whitespace");
 check((await editInventory(destinationStore.id,{name:"Sephora  Store"})).status===400,"renaming a location cannot introduce a whitespace duplicate");
 assert.ok((await editInventory(spacedStore.id,{name:"Sephora Store"})).ok,"a location can correct its own spacing");
 assert.ok((await editInventory(spacedStore.id,{name:spacedName})).ok);
 // Simulate a pre-existing duplicate from before validation was tightened.
 const importedName="  sephora store  ";
 await pool.query("INSERT INTO entities(id,type,name,parent_id,client_id,is_demo,created_at) VALUES ('legacy-store','store',$2,$1,'sephora',0,now())",[destinationRegion.id,importedName]);
 check((await editInventory(spacedStore.id,{locationDetails:{address:"Unit 1"}})).ok,"existing duplicate locations still allow unrelated detail edits");
 const paddedEdit=await editInventory("legacy-store",{locationDetails:{address:"Unit 2"}});
 check(paddedEdit.ok,"editing an imported address succeeds even with a matching sibling");
 const paddedState=await paddedEdit.json();
 assert.equal(paddedState.locationDetails["legacy-store"].fields.address,"Unit 2");
 assert.equal(paddedState.entities.find(item=>item.id==="legacy-store").name,importedName);
 check((await editInventory("legacy-store",{parentId:"sephora-region"})).status===400,"preserving an imported name does not bypass duplicate checks on a move");
 check((await editInventory("legacy-store",{name:"sephora store"})).status===400,"explicitly trimming a legacy name still checks for duplicates");
 assert.ok((await deleteInventory("legacy-store")).ok);
 const afterConflict=(await inventory()).entities;
 assert.equal(afterConflict.find(item=>item.id==="sephora-store").parentId,"sephora-region");
 assert.equal(afterConflict.find(item=>item.id===spacedStore.id).name,spacedName);
 assert.equal(afterConflict.find(item=>item.id===destinationStore.id).name,destinationStore.name);
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.deepEqual(await diskSnapshot(),savedRelocationFiles);
 assert.ok((await deleteInventory(spacedStore.id)).ok);
 // A pasted nonbreaking space must match the same location through either picker.
 const pastedName="Nakheel\u00a0Mall";
 const pastedResponse=await json("/api/state",{action:"create",type:"store",name:pastedName,parentId:destinationRegion.id});
 assert.ok(pastedResponse.ok);
 const pastedState=await pastedResponse.json();
 const pastedStore=pastedState.entities.find(item=>item.parentId===destinationRegion.id&&item.name===pastedName);
 assert.ok(pastedStore);
 const catalogStore=await sharedPlace("store","Nakheel Mall",sharedRegion.id);
 check((await json("/api/state",{action:"create",type:"store",name:catalogStore.name,parentId:destinationRegion.id})).status===400,"manual creation rejects a nonbreaking-space duplicate");
 const selectCatalogStore=()=>editInventory(screenId,{parentId:null,sharedLocationId:catalogStore.id});
 await pool.query("INSERT INTO entities(id,type,name,parent_id,client_id,is_demo,created_at) VALUES ('ambiguous-store','store','Nakheel Mall',$1,'sephora',0,now())",[destinationRegion.id]);
 check((await selectCatalogStore()).status===409,"shared selection rejects ambiguous locations instead of guessing");
 assert.equal((await inventory()).entities.find(item=>item.id===screenId).parentId,"sephora-store");
 assert.ok((await deleteInventory("ambiguous-store")).ok);
 const reused=await selectCatalogStore();
 assert.ok(reused.ok);
 const reusedState=await reused.json();
 check(reusedState.entities.find(item=>item.id===screenId).parentId===pastedStore.id,"shared selection reuses the location with a nonbreaking space");
 assert.equal(reusedState.entities.length,pastedState.entities.length);
 assert.equal(reusedState.entities.find(item=>item.id===pastedStore.id).name,pastedName);
 assert.ok((await editInventory(screenId,{parentId:"sephora-store"})).ok);
 assert.ok((await deleteInventory(pastedStore.id)).ok);
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.deepEqual(await diskSnapshot(),savedRelocationFiles);
 const newCountry=await sharedPlace("country","Whole location destination country");
 const newRegion=await sharedPlace("region","Whole location destination region",newCountry.id);
 check((await editInventory("sephora-store",{parentId:null,sharedRegionId:sharedStore.id})).status===409,"a shared store cannot be selected as a destination region");
 check((await editInventory("sephora-store",{parentId:null,sharedRegionId:newRegion.id},controller)).status===403,"Controller cannot relocate entire locations");
 const selected={countryId:"sephora-country",regionId:"sephora-region",storeId:"sephora-store",screenIds:[screenId]};
 assert.ok((await json("/api/state",{action:"display",selection:selected,intervalSeconds:20})).ok);
 // Even a client that includes unchanged detail and gallery fields must keep
 // the original record versions and photo creation timestamps on relocation.
 const currentLocation=await inventory();
 const gallerySnapshot=currentLocation.locationPhotos.filter(p=>p.locationId==="sephora-store").map(({id,label})=>({id,label}));
 const movedLocationResponse=await editInventory("sephora-store",{parentId:null,sharedRegionId:newRegion.id,locationDetails:currentLocation.locationDetails["sephora-store"].fields,locationDetailsExpected:currentLocation.locationDetails["sephora-store"].version,locationPhotos:gallerySnapshot,locationPhotoExpected:gallerySnapshot});
 const movedLocationState=await movedLocationResponse.json();assert.ok(movedLocationResponse.ok,movedLocationState.error);
 const movedLocation=movedLocationState.entities.find(item=>item.id==="sephora-store");
 const movedRegion=movedLocationState.entities.find(item=>item.id===movedLocation.parentId);
 const movedCountry=movedLocationState.entities.find(item=>item.id===movedRegion.parentId);
 check(movedRegion.name===newRegion.name&&movedCountry.name===newCountry.name&&movedLocationState.entities.find(item=>item.id===screenId).parentId===movedLocation.id,"entire location moves under a newly linked region while its screen keeps the same location ID");
 assert.deepEqual(movedLocationState.display.selection,{...selected,countryId:movedCountry.id,regionId:movedRegion.id});
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.deepEqual(await diskSnapshot(),savedRelocationFiles);
 check((await get(location("sephora-store",newLocation))).ok&&(await get(front(screenId,newFront))).ok,"moving a location preserves access to its reference photos and the original screen");
 for(const id of [movedCountry.id,movedRegion.id,movedLocation.id]) check((await deleteInventory(id)).status===409,"fresh deletion is blocked while the geography contains relocated inventory");
 // The original region and country have become empty. Removing them must not
 // remove the moved store, its screens, or private data.
 for(const id of ["sephora-region","sephora-country",destinationStore.id,destinationRegion.id,destinationCountry.id]) assert.ok((await deleteInventory(id)).ok);
 assert.deepEqual(await relocationSnapshot(),savedRelocation);
 assert.deepEqual(await diskSnapshot(),savedRelocationFiles);
 check((await inventory()).entities.some(item=>item.id===screenId),"empty duplicate geography cleanup preserves the relocated screen and all saved records");
 // Explicitly delete the synthetic screen, then the empty location and its
 // parents to continue the original private-photo cleanup regression.
 for(const id of [screenId,"sephora-store",movedRegion.id,movedCountry.id,"relocation-group"]) assert.ok((await deleteInventory(id)).ok);
 check((await get(front("sephora-screen",newFront))).status===404,"deleted screen file URL revoked");
 const finalDisk=await diskSnapshot();check(!Object.keys(finalDisk).some(file=>file.includes("client-sephora")||/^screens\/[a-f0-9-]+(?:-thumb)?\.webp$/.test(file)||/^locations\/[a-f0-9-]+(?:-thumb)?\.webp$/.test(file)),"explicit screen and empty location deletion clean namespaced and legacy photo pairs");
 check(JSON.stringify(Object.fromEntries(Object.entries(finalDisk).filter(([file])=>file.includes("client-other"))))===JSON.stringify(foreignFiles),"foreign same-key full/thumbnail bytes unchanged after all mutations");
 check(await foreignRows()===beforeForeign,"foreign database ownership and photo references unchanged");

 for(const [id,type,parent] of [["country","country",null],["region","region","country"],["store","store","region"],["screen","screen","store"]]) {
  await pool.query("INSERT INTO entities(id,type,name,parent_id,screen_type,is_demo,created_at) VALUES($1,$2,$3,$4,$5,0,now())",["sephora-"+id,type,"sephora "+id,parent?"sephora-"+parent:null,type==="screen"?"LED":null]);
 }
 await fs.writeFile(commitGate, "screen_reference_photos");
 const uncertainGallery = await upload("/api/screen-gallery", {...mutation,expectedKey:null});
 check(uncertainGallery.status===503,"gallery reports an unconfirmed commit without claiming success");
 const {rows:[savedReference]} = await pool.query("SELECT photo_key FROM screen_reference_photos WHERE screen_id='sephora-screen' AND category='media_player'");
 check(savedReference && (await get(gallery("sephora-screen",savedReference.photo_key))).ok && (await get(gallery("sephora-screen",savedReference.photo_key,true))).ok,
  "gallery retains the full image and thumbnail after the commit acknowledgement is lost");

 const recreated = await (await get("/api/state")).json();
 await fs.writeFile(commitGate, "location_photos");
 const uncertainForm = new FormData();
 uncertainForm.set("metadata",JSON.stringify({...locationBody,locationPhotoExpected:[],expectedVersion:recreated.entities.find(entity=>entity.id==="sephora-store").editVersion}));
 uncertainForm.set("locationPhoto0",new Blob([image],{type:"image/webp"}),"location.webp");
 const uncertainLocation = await fetch(origin+"/api/state",{method:"POST",headers:{Cookie:cookie,Origin:origin,"x-location-photos":"1"},body:uncertainForm});
 check(uncertainLocation.status===503,"inventory reports an unconfirmed commit without claiming success");
 const {rows:[savedLocation]} = await pool.query("SELECT id FROM location_photos WHERE location_id='sephora-store'");
 check(savedLocation && (await get(location("sephora-store",savedLocation.id))).ok && (await get(location("sephora-store",savedLocation.id,true))).ok,
  "inventory retains location photo files after the commit acknowledgement is lost");
 console.log(checks+" client photo HTTP/PDF isolation checks passed.");
} catch(error){console.error(logs.slice(-1200));throw error;}
finally{
 if(server){server.kill();if(server.exitCode===null)await once(server,"exit");}
 await pool.end();if(created)await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);await admin.end();
 if(!root.startsWith(runtime+path.sep)||path.basename(root)!==name)throw new Error("Unsafe photo fixture cleanup");await fs.rm(root,{recursive:true,force:true});
}
