import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import sharp from 'sharp';
import {migrate} from '../scripts/migrate-postgres.mjs';
import {queuedPostChecks} from './fixtures/queued-write.mjs';
import {closeTestPool} from './fixtures/postgres-pool.mjs';
import {createTestMediaStorage} from './fixtures/media-storage.mjs';
import {duplicateCmsPayload} from '../lib/cms-support.ts';
const name='sephora_cms_test_'+crypto.randomBytes(8).toString('hex');
const adminUrl=requireTestDatabaseUrl(); adminUrl.pathname='/postgres';
const testUrl=requireTestDatabaseUrl(); testUrl.pathname='/'+name;
const admin=new pg.Pool({connectionString:adminUrl.href}), pool=new pg.Pool({connectionString:testUrl.href});
let server,media,created=false,logs='',checks=0;
const check=(value,label)=>{assert.ok(value,label);checks++;console.log('PASS '+label)};
const root=path.resolve('.server-runtime/cms-review');fs.mkdirSync(root,{recursive:true});
try {
 media=await createTestMediaStorage();
 await admin.query(`CREATE DATABASE "${name}"`);created=true;await migrate(pool);await migrate(pool);
 const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
 const origin=`http://127.0.0.1:${port}`,token=crypto.randomBytes(32).toString('hex'),password='CMS-UI-Test-2026!';
 server=spawn(process.execPath,[path.resolve('.next/standalone/server.js')],{env:{...process.env,...media.env,COMPLAINT_ALERTS_ENABLED:'false',PORT:String(port),HOSTNAME:'127.0.0.1',DATABASE_URL:testUrl.href,AUTH_URL:origin,AUTH_ADDITIONAL_ORIGINS:'',TRUST_PROXY:'true',AUTH_SECRET:crypto.randomBytes(48).toString('hex'),AUTH_ADMIN_EMAIL:'cms-admin@example.test',AUTH_BOOTSTRAP_HASH:crypto.createHash('sha256').update(token).digest('hex'),AUTH_BOOTSTRAP_EXPIRES:String(Date.now()+600000),ONSIGN_API_TOKEN:'',ALERT_EMAIL_USER:'',ALERT_EMAIL_APP_PASSWORD:'',ULTRAMSG_TOKEN:''},stdio:['ignore','pipe','pipe']});
 server.stdout.on('data',b=>logs+=b);server.stderr.on('data',b=>logs+=b);
 let ready=false;for(let i=0;i<100;i++){try{if((await fetch(origin+'/api/health')).ok){ready=true;break}}catch{} await new Promise(r=>setTimeout(r,250));}
 assert.ok(ready,'server health: '+logs.slice(-2000));
 const request=(route,body,cookie='',extra={})=>fetch(origin+route,{method:body===undefined?'GET':'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
 check((await request('/api/cms-support')).status===401,'list requires a session');
 check((await request('/api/cms-support',{action:'create'})).status===401,'write requires a session');
 assert.ok((await request('/api/activate',{token,password})).ok);
 const login=await request('/api/auth/sign-in/email',{email:'cms-admin@example.test',password});assert.ok(login.ok);const cookie=login.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
 const verifyPost=queuedPostChecks(request,{email:'cms-admin@example.test',password},pool);
 const verifyCms=(body)=>verifyPost({
   route:'/api/cms-support', label:'CMS '+body.action, body,
   lock:"SELECT pg_advisory_xact_lock(724017,hashtext('sephora'))",
   snapshot:async()=>({
     updates:(await pool.query('SELECT * FROM cms_updates ORDER BY id')).rows,
     history:(await pool.query('SELECT * FROM cms_change_history ORDER BY id')).rows,
     reports:(await pool.query('SELECT * FROM cms_reports ORDER BY id')).rows,
     activity:(await pool.query("SELECT * FROM activity_log WHERE entity_type='cms' ORDER BY id")).rows,
   }),
 });
 const create=async(type,label,parentId=null)=>{const r=await request('/api/state',{action:'create',type,name:label,parentId},cookie);assert.ok(r.ok,await r.clone().text());return(await r.json()).entities.find(e=>e.name===label&&e.type===type)};
 const country=await create('country','UAE'),region=await create('region','Dubai',country.id),location=await create('store','Dubai Mall',region.id),screen=await create('screen','Popup Screen 01',location.id),screen2=await create('screen','Cash Screen 02',location.id);
 const now=new Date().toISOString();
 const payload={contentName:'Kayali',campaignName:'November campaign',videoUrl:'https://media.example.test/campaign.mp4?token=fixture',category:'Regional popup',receivedAt:'2026-10-19T17:21:00+04:00',missingReceivedAt:'2026-10-22T14:26:00+04:00',scheduledAt:'2026-10-23T10:00:00+04:00',playbackStart:'2026-10-24',playbackEnd:'2026-11-12',approvedBy:'Client approver',resizedBy:'CMS preparer',remarks:'Updated content scheduled for selected screens.',internalNotes:'INTERNAL-ONLY-NOTE-123',screens:[{screenId:screen.id,network:'Online',scheduling:'Scheduled',playback:'Verified',checkedAt:now,remarks:'Checked by CMS team'},{screenId:screen2.id,network:'Unstable',scheduling:'Pending',playback:'Not verified',checkedAt:'',remarks:'Awaiting connectivity'}]};
 check((await request('/api/cms-support',{action:'create',payload:{...payload,videoUrl:'javascript:alert(1)'}},cookie)).status===400,'unsafe video URL rejected');
 const metadata={action:'create',createKey:crypto.randomBytes(16).toString('hex'),payload,imageAction:'replace'};
 const bytes=await sharp({create:{width:900,height:500,channels:3,background:'#d5b67f'}}).png().toBuffer();fs.writeFileSync(path.join(root,'content-fixture.png'),bytes);
 const upload=(meta=metadata,buffer=bytes,type='image/png',session=cookie)=>{const f=new FormData();f.set('metadata',JSON.stringify(meta));f.set('image',new Blob([buffer],{type}),'campaign.png');return fetch(origin+'/api/cms-support',{method:'POST',headers:{Origin:origin,Cookie:session},body:f})};
 check((await request('/api/cms-support',{action:'create',payload},cookie,{Origin:'https://attacker.test'})).status===403,'cross-origin mutation blocked');
 check((await upload(metadata,bytes,'image/png','')).status===401,'image upload requires admin session');
 check((await upload(metadata,Buffer.from('<svg/>'))).status===400,'invalid image bytes rejected');
 check((await upload(metadata,bytes,'image/gif')).status===415,'unsupported image MIME rejected');
 check((await request('/api/cms-support',{action:'create',payload:{...payload,screens:[]}},cookie)).status===400,'empty screen set rejected');
 check((await request('/api/cms-support',{action:'create',payload:{...payload,playbackEnd:'2026-10-01'}},cookie)).status===400,'reversed playback period rejected');
 for(const resizedBy of [undefined,null,'','   ','A'.repeat(121)]) {
  const rejected=await request('/api/cms-support',{action:'create',payload:{...payload,resizedBy}},cookie);
  check(rejected.status===400&&/Prepared by/i.test((await rejected.json()).error),'create requires a valid Prepared by name');
 }
 await verifyCms({action:'create',payload});
 for(const createKey of [null,[], 'ab'.repeat(16)+'\n','0'.repeat(31)]) {
  check((await upload({...metadata,createKey})).status===400,'malformed create key rejected');
 }
 const [response,retry]=await Promise.all([upload(),upload()]);
 assert.ok(response.ok,await response.clone().text());
 assert.ok(retry.ok,await retry.clone().text());
 const saved=await response.json();
 assert.deepEqual(await retry.json(),saved,'overlapping retries return the original record, image status and version');
 check((await pool.query("SELECT count(*)::int AS total FROM cms_updates")).rows[0].total===1,'overlapping creates with one key save one record');
 check((await pool.query("SELECT count(*)::int AS total FROM activity_log WHERE entity_type='cms' AND entity_id=$1",[saved.id])).rows[0].total===1,'overlapping creates with one key write one audit entry');
 check((await upload({...metadata,payload:{...payload,contentName:'Changed draft'}})).status===409,'reusing a key with changed details cannot overwrite the saved record');
 const changedImage=await sharp({create:{width:900,height:500,channels:3,background:'#423000'}}).png().toBuffer();
 check((await upload(metadata,changedImage)).status===409,'reusing a key with changed image cannot overwrite the saved record');
 const get=async()=>{const r=await request('/api/cms-support?id='+saved.id,undefined,cookie);assert.ok(r.ok,await r.clone().text());return(await r.json()).record};
 let record=await get();check(record.hasImage&&record.payload.screens.length===2,'campaign image and screen records saved together');
 check(record.payload.resizedBy==='CMS preparer','preparer name persists in the compatible payload field');
 assert.deepEqual(saved.record, record, 'the create response contains the same record as the details endpoint');
 check(saved.id===record.id&&saved.version===record.version&&!Object.hasOwn(saved.record,'image'),'create returns the saved identity and private-image status');
 const cmsBefore=JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM cms_updates t WHERE id=$1',[saved.id])).rows);
 const cmsAuditBefore=(await pool.query("SELECT count(*)::int AS n FROM activity_log WHERE entity_type='cms'")).rows[0].n;
 for(const action of [['create'],['update'],['finalize'],{},null,123])check((await request('/api/cms-support',{action,id:saved.id,version:record.version,payload},cookie)).status===400,'CMS rejects non-string actions');
 for(const imageAction of [['keep'],['remove'],['replace'],{},123])check((await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload,imageAction},cookie)).status===400,'CMS rejects non-string image actions');
 for(const resizedBy of [undefined,null,'','   ','A'.repeat(121)]) {
  const rejected=await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload:{...payload,resizedBy}},cookie);
  check(rejected.status===400&&/Prepared by/i.test((await rejected.json()).error),'edit requires a valid Prepared by name');
 }
 for (const invalid of ['\u0000', '\uD800', '\uDFFF', '\u001f']) {
  const invalidEdit={...payload,contentName:`Invalid ${invalid}`};
  const rejected=await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload:invalidEdit},cookie);
  check(rejected.status===400&&Boolean((await rejected.json()).error),'CMS rejects malformed content text with a validation error');
  const invalidResult={...payload,screens:[{...payload.screens[0],remarks:invalid}]};
  const rejectedCreate=await request('/api/cms-support',{action:'create',payload:invalidResult},cookie);
  check(rejectedCreate.status===400&&Boolean((await rejectedCreate.json()).error),'CMS rejects malformed screen remarks with a validation error');
 }
 check(JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM cms_updates t WHERE id=$1',[saved.id])).rows)===cmsBefore,'malformed CMS actions preserve payload, image and version');
 check((await pool.query("SELECT count(*)::int AS n FROM activity_log WHERE entity_type='cms'")).rows[0].n===cmsAuditBefore,'malformed CMS actions create no audit events');
 check(record.payload.videoUrl===payload.videoUrl,'video URL persists with the content update');
 await pool.query("UPDATE cms_updates SET payload=payload-'videoUrl' WHERE id=$1",[saved.id]);
 const legacyPdf=await request('/api/cms-support/pdf?id='+saved.id,undefined,cookie);
 check(legacyPdf.ok&&!Buffer.from(await legacyPdf.arrayBuffer()).includes(Buffer.from('/URI (')),'older records without video generate PDFs without a video link');
 await pool.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{videoUrl}',$1::jsonb) WHERE id=$2",[JSON.stringify(payload.videoUrl),saved.id]);
 check(record.payload.screens.every(s=>s.country==='UAE'&&s.location==='Dubai Mall'),'server derives inventory hierarchy');
 const imageQuery=`/api/cms-support?id=${saved.id}&image=1`;
 const image=await request(imageQuery,undefined,cookie);const imageBytes=Buffer.from(await image.arrayBuffer());
 check(image.ok&&(await sharp(imageBytes).metadata()).format==='webp','private normalized image served');
 check(image.headers.get('cache-control').includes('no-store'),'image is not publicly cached');
 check((await request(imageQuery)).status===401,'image protected from anonymous access');
 const versionedImageQuery=`${imageQuery}&version=${record.version}`;
 const versionedImage=await request(versionedImageQuery,undefined,cookie);
 check(versionedImage.ok&&Buffer.from(await versionedImage.arrayBuffer()).equals(imageBytes),'strict image reuse returns the saved version of the image');
 check((await request(`${imageQuery}&version=invalid`,undefined,cookie)).status===400,'invalid image reuse version rejected');
 check((await request(`${imageQuery}&version=`,undefined,cookie)).status===400,'empty image reuse version rejected');
 check((await request(`${versionedImageQuery}&version=${record.version}`,undefined,cookie)).status===400,'ambiguous image reuse version rejected');
 check((await request(versionedImageQuery)).status===401,'strict image reuse protected from anonymous access');
 let list=await(await request('/api/cms-support?search=Kayali&country=UAE&status=Scheduled&start=2026-11-01&end=2026-11-03',undefined,cookie)).json();check(list.total===1&&list.updates[0].scheduled===1,'combined filters and scheduling counts');
 check((await(await request('/api/cms-support?search=does-not-exist',undefined,cookie)).json()).total===0,'search excludes unrelated records');
 check((await(await request('/api/cms-support?start=2027-01-01',undefined,cookie)).json()).total===0,'date filter uses playback overlap');
 check((await request('/api/cms-support?page=-1',undefined,cookie)).status===400,'invalid pagination rejected');
 check((await request('/api/cms-support?start=2026-02-30',undefined,cookie)).status===400,'impossible filter date rejected');
 check((await request('/api/cms-support?start=2027-01-01&end=2026-01-01',undefined,cookie)).status===400,'reversed filter range rejected');
 for (const filter of ['search','country','location']) {
  for (const invalid of ['\u0000', '\n', '\u007f', '\u001f']) {
   const malformed=await request('/api/cms-support?'+new URLSearchParams({[filter]:`Invalid${invalid}value`}),undefined,cookie);
   check(malformed.status===400&&Boolean((await malformed.json()).error),'malformed CMS '+filter+' filter receives a validation error');
  }
 }
 for (const filter of ['country','location']) {
  const oversized=await request('/api/cms-support?'+new URLSearchParams({[filter]:'x'.repeat(201)}),undefined,cookie);
  check(oversized.status===400,'oversized unknown CMS '+filter+' filter receives a validation error');
 }
 check((await(await request('/api/cms-support?location=Dubai%20Mall',undefined,cookie)).json()).total===1,'location filter uses historical names');
 check((await request('/api/cms-support?id='+crypto.randomUUID(),undefined,cookie)).status===404,'unknown record reference rejected');
 check((await request('/api/cms-support',{action:'create',payload:{...payload,screens:[payload.screens[0],payload.screens[0]]}},cookie)).status===400,'duplicate screen assignments rejected');
 check((await upload(metadata,Buffer.alloc(5*1024*1024+1))).status===413,'oversized content image rejected');

 const draft=await request('/api/cms-support/pdf?id='+saved.id,undefined,cookie);check(draft.ok&&draft.headers.get('content-type')==='application/pdf','draft preview PDF generated');fs.writeFileSync(path.join(root,'draft.pdf'),Buffer.from(await draft.arrayBuffer()));
 const filteredQuery=`/api/cms-support/pdf?id=${saved.id}&filtered=1&version=${record.version}`;
 const filteredPdf=await request(filteredQuery+'&network=Unstable&scheduling=Pending&playback=Not%20verified&search=Cash',undefined,cookie);
 check(filteredPdf.ok&&filteredPdf.headers.get('content-disposition').includes('-filtered.pdf'),'combined saved result filters export a PDF');
 fs.writeFileSync(path.join(root,'filtered.pdf'),Buffer.from(await filteredPdf.arrayBuffer()));
 check((await request(filteredQuery+'&network=Offline',undefined,cookie)).status===400,'empty filtered PDF rejected');
 check((await request(filteredQuery+'&network=invalid',undefined,cookie)).status===400,'invalid PDF status filter rejected');
 check((await request(filteredQuery.replace(record.version,crypto.randomUUID()),undefined,cookie)).status===409,'stale filtered export rejected');
 check((await request(filteredQuery)).status===401,'filtered export requires authentication');
 const finalize=()=>request('/api/cms-support',{action:'finalize',id:saved.id,version:record.version},cookie);
 await verifyCms({action:'finalize',id:saved.id,version:record.version});
 const finals=await Promise.all([finalize(),finalize()]);assert.ok(finals.every(r=>r.ok));const ids=await Promise.all(finals.map(r=>r.json()));check(ids[0].reportId===ids[1].reportId,'concurrent finalization does not duplicate a revision');
 const reportId=ids[0].reportId;const final=await request('/api/cms-support/pdf?reportId='+reportId,undefined,cookie);const finalBytes=Buffer.from(await final.arrayBuffer());check(final.ok&&finalBytes.subarray(0,4).toString()==='%PDF','final client PDF downloads');fs.writeFileSync(path.join(root,'client-report.pdf'),finalBytes);
 check((await request('/api/cms-support/pdf?reportId='+reportId+'&filtered=1',undefined,cookie)).status===400,'finalized report cannot be silently filtered');
 check(finalBytes.includes(Buffer.from('/URI ('+payload.videoUrl+')')),'PDF includes the clickable video destination');
 check((await request('/api/cms-support/pdf?reportId='+reportId)).status===401,'report download protected');
 check((await request('/api/cms-support',{action:'update',id:saved.id,version:crypto.randomUUID(),payload},cookie)).status===409,'stale update rejected');
 const edit={action:'update',id:saved.id,version:record.version,payload:{...payload,videoUrl:'https://media.example.test/revised.mp4',contentName:'Kayali revised'}};
 await verifyCms(edit);
 const changed=await request('/api/cms-support',edit,cookie);assert.ok(changed.ok,await changed.clone().text());const updated=await changed.json();
 assert.deepEqual(updated.record,await get(),'the update response includes the new version and existing reports');
 check((await request(versionedImageQuery,undefined,cookie)).status===409,'original image reuse rejects the version from before an edit');
 const currentImage=await request(`${imageQuery}&version=${updated.record.version}`,undefined,cookie);
 check(currentImage.ok&&Buffer.from(await currentImage.arrayBuffer()).equals(imageBytes),'original image reuse accepts the newer version');
 const legacyImage=await request(`${imageQuery}&v=${record.version}`,undefined,cookie);
 check(legacyImage.ok&&Buffer.from(await legacyImage.arrayBuffer()).equals(imageBytes),'legacy image preview cache-buster remains compatible after edits');
 const latestImage=await request(imageQuery,undefined,cookie);
 check(latestImage.ok&&Buffer.from(await latestImage.arrayBuffer()).equals(imageBytes),'image previews without version remain compatible after edits');
 check((await upload()).status===409,'an older create replay cannot undo a later edit');
 assert.deepEqual(await get(),updated.record);
 const finalAgain=await request('/api/cms-support/pdf?reportId='+reportId,undefined,cookie);check(Buffer.from(await finalAgain.arrayBuffer()).equals(finalBytes),'editing does not change finalized PDF bytes');
 record=await get();check(record.reports.length===1&&record.hasImage,'ordinary edit preserves image and report history');
 await pool.query('DELETE FROM entities WHERE id=$1',[screen.id]);
 check((await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload:record.payload},cookie)).ok,'deleted inventory screen retains historical CMS details');
 record=await get();
 const stripped=await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload:record.payload,imageAction:'remove'},cookie);assert.ok(stripped.ok);record=await get();check(!record.hasImage,'image removal is persisted');
 check((await request(`/api/cms-support?id=${saved.id}&image=1`,undefined,cookie)).status===404,'removed image no longer served');
 const second=await finalize();assert.ok(second.ok);record=await get();check(record.reports.length===2&&record.reports[0].revision===2,'later saved version creates second report revision');
 const controllerCreate=await request('/api/users',{action:'create',name:'CMS controller',email:'cms-controller@example.test',role:'controller',password},cookie);assert.ok(controllerCreate.ok);
 const controllerLogin=await request('/api/auth/sign-in/email',{email:'cms-controller@example.test',password});assert.ok(controllerLogin.ok);const controllerCookie=controllerLogin.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
 for(const route of ['/api/cms-support','/api/cms-support?id='+saved.id,'/api/cms-support?id='+saved.id+'&history=1','/api/cms-support/pdf?reportId='+reportId])check((await request(route,undefined,controllerCookie)).status===403,'controller denied '+route.split('?')[0]);
 check((await request('/api/cms-support',{action:'finalize',id:saved.id,version:record.version},controllerCookie)).status===403,'controller cannot finalize reports');
 check((await fetch(origin+'/admin/cms-support',{headers:{Cookie:controllerCookie},redirect:'manual'})).status===307,'CMS page requires admin role');
 const log=await pool.query("SELECT action FROM activity_log WHERE entity_type='cms'");check(log.rows.length>=5,'CMS changes and final reports audited');
 // Pagination and long-table rendering on the same production API.
 const rows=[];for(let i=0;i<70;i++)rows.push({id:crypto.randomUUID(),type:'screen',name:'Animation table '+String(i+1).padStart(3,'0'),parentId:location.id});
 for(const s of rows)await pool.query('INSERT INTO entities(id,type,name,parent_id,is_demo,created_at) VALUES($1,$2,$3,$4,0,$5)',[s.id,s.type,s.name,s.parentId,now]);
 const large={...payload,contentName:'Long campaign layout test',screens:rows.map((s,i)=>({screenId:s.id,network:i%4===0?'Offline':'Online',scheduling:i%4===0?'Pending':'Scheduled',playback:i%4===0?'Not verified':'Verified',checkedAt:i%4===0?'':now,remarks:i===4?'Long client remark '.repeat(14):''}))};
 const longSaved=await request('/api/cms-support',{action:'create',payload:large},cookie);assert.ok(longSaved.ok,await longSaved.clone().text());const longId=(await longSaved.json()).id;
 const longPdf=await request('/api/cms-support/pdf?id='+longId,undefined,cookie);assert.ok(longPdf.ok);fs.writeFileSync(path.join(root,'multipage.pdf'),Buffer.from(await longPdf.arrayBuffer()));check(true,'70-screen multipage PDF generated');
 for(let i=0;i<25;i++)await pool.query('INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,$4)',[crypto.randomUUID(),crypto.randomUUID(),JSON.stringify({...payload,contentName:'Paging '+i}),'fixture']);
 list=await(await request('/api/cms-support?page=2',undefined,cookie)).json();check(list.total===27&&list.updates.length===2,'list pagination bounded at 25 rows');
 // Date status filters must run before pagination and include both boundary dates.
 const gstToday=new Date(Date.now()+4*3600000).toISOString().slice(0,10);
 const shiftDay=offset=>new Date(Date.parse(gstToday+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
 for(let i=0;i<30;i++) {
  const dates=i<26?[shiftDay(1),shiftDay(2)]:i<28?[gstToday,gstToday]:[shiftDay(-2),shiftDay(-1)];
  await pool.query('INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,$4)',[crypto.randomUUID(),crypto.randomUUID(),JSON.stringify({...payload,screens:record.payload.screens,contentName:'Period fixture '+i,playbackStart:dates[0],playbackEnd:dates[1]}),'fixture']);
 }
 for(const [status,total] of [['Upcoming',26],['Active',2],['Expired',2]]) {
  const response=await request('/api/cms-support?search=Period+fixture&playbackStatus='+status,undefined,cookie);
  const data=await response.json();
  check(response.ok&&data.total===total&&data.updates.length===Math.min(total,25)&&data.updates.every(row=>row.playbackStatus===status),'date filter and returned status agree: '+status);
 }
 list=await(await request('/api/cms-support?search=Period+fixture&playbackStatus=Upcoming&page=2',undefined,cookie)).json();
 check(list.total===26&&list.updates.length===1&&list.updates[0].playbackStatus==='Upcoming','status pagination counts all matching rows');
 list=await(await request('/api/cms-support?search=Period+fixture&playbackStatus=Active&country=UAE&status=Scheduled&start='+gstToday+'&end='+gstToday,undefined,cookie)).json();
 check(list.total===2&&list.updates.every(row=>row.playbackStart===gstToday&&row.playbackEnd===gstToday),'same-day start and end are active with combined existing filters');
 list=await(await request('/api/cms-support?search=Period+fixture&playbackStatus=',undefined,cookie)).json();
 check(list.total===30,'clearing playback status restores every period');
 check((await request('/api/cms-support?playbackStatus=Running',undefined,cookie)).status===400,'invalid playback period status rejected');

 // Open-ended periods are stored as an empty end date and participate in overlap filters.
 const openMutation={action:'create',createKey:crypto.randomBytes(16).toString('hex'),payload:{...payload,contentName:'Ongoing fixture active',playbackStart:shiftDay(-10),playbackEnd:'',screens:[payload.screens[1]]}};
 const openResponse=await request('/api/cms-support',openMutation,cookie);
 assert.ok(openResponse.ok,await openResponse.clone().text());
 const openSaved=await openResponse.json();
 check(openSaved.record.payload.playbackEnd==='','standalone CMS update accepts and saves a blank playback end');
 const openRetry=await request('/api/cms-support',openMutation,cookie);
 assert.ok(openRetry.ok);assert.deepEqual(await openRetry.json(),openSaved);
 const futureResponse=await request('/api/cms-support',{action:'create',payload:{...openMutation.payload,contentName:'Ongoing fixture future',playbackStart:shiftDay(2),playbackEnd:undefined}},cookie);
 assert.ok(futureResponse.ok,await futureResponse.clone().text());
 const futureSaved=await futureResponse.json();
 check(futureSaved.record.payload.playbackEnd==='','omitted playback end is normalized to the blank end-date representation');
 check((await request('/api/cms-support',{action:'create',payload:{...openMutation.payload,playbackStart:''}},cookie)).status===400,'playback start is required even with no end date');
 check((await request('/api/cms-support',{action:'create',payload:{...openMutation.payload,playbackEnd:'2026-02-30'}},cookie)).status===400,'a supplied invalid playback end remains rejected');

 // Neither an absent JSON field nor a JSON null should make a historical open-ended period expire.
 const legacyOpenIds=[];
 for(const [index,end] of [undefined,null].entries()) {
  const id=crypto.randomUUID();legacyOpenIds.push(id);
  await pool.query('INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,$4)',[id,crypto.randomUUID(),JSON.stringify({...openSaved.record.payload,contentName:'Ongoing fixture legacy '+index,playbackEnd:end}),'fixture']);
  const legacyResponse=await request('/api/cms-support?id='+id,undefined,cookie);
  check(legacyResponse.ok&&(await legacyResponse.json()).record.payload.playbackEnd==='','legacy missing or null playback end is displayed as blank');
 }
 const withdrawnOpenId=crypto.randomUUID();
 await pool.query('INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,$4)',[withdrawnOpenId,crypto.randomUUID(),JSON.stringify({...openSaved.record.payload,contentName:'Ongoing fixture withdrawn',playbackStart:shiftDay(3),withdrawn:true}),'fixture']);
 const openList=async(filters={})=>{
  const response=await request('/api/cms-support?'+new URLSearchParams({search:'Ongoing fixture',...filters}),undefined,cookie);
  assert.ok(response.ok,await response.clone().text());
  return response.json();
 };
 const openStatuses=await openList();
 const statusById=new Map(openStatuses.updates.map(row=>[row.id,row.playbackStatus]));
 check(openStatuses.total===5&&openStatuses.updates.every(row=>row.playbackEnd==='')&&statusById.get(openSaved.id)==='Active'&&statusById.get(futureSaved.id)==='Upcoming'&&legacyOpenIds.every(id=>statusById.get(id)==='Active')&&statusById.get(withdrawnOpenId)==='Withdrawn','open-ended dates honor upcoming, active and withdrawn status');
 check((await openList({playbackStatus:'Expired'})).total===0,'open-ended updates never appear in the expired filter');
 check((await openList({playbackStatus:'Upcoming'})).total===1,'future open-ended updates appear in the upcoming filter');
 check((await openList({playbackStatus:'Active',country:'UAE',status:'Pending',start:shiftDay(1000)})).total===3,'open-ended active updates overlap future playback and existing inventory filters');
 check((await openList({playbackStatus:'Active',end:shiftDay(-11)})).total===0,'open-ended updates do not overlap periods before their playback start');
 check((await openList({playbackStatus:'Active',start:shiftDay(-10),end:shiftDay(-10)})).total===3,'open-ended playback includes its start date');

 const openPdf=await request('/api/cms-support/pdf?id='+openSaved.id,undefined,cookie);
 check(openPdf.ok&&Buffer.from(await openPdf.arrayBuffer()).subarray(0,4).toString()==='%PDF','open-ended draft PDF renders');
 const openFilteredPdf=await request('/api/cms-support/pdf?'+new URLSearchParams({id:openSaved.id,filtered:'1',version:openSaved.version,scheduling:'Pending'}),undefined,cookie);
 check(openFilteredPdf.ok&&Buffer.from(await openFilteredPdf.arrayBuffer()).subarray(0,4).toString()==='%PDF','open-ended filtered PDF renders');
 const openFinalize=await request('/api/cms-support',{action:'finalize',id:openSaved.id,version:openSaved.version},cookie);
 assert.ok(openFinalize.ok,await openFinalize.clone().text());
 const openReportId=(await openFinalize.json()).reportId;
 const openFinal=await request('/api/cms-support/pdf?reportId='+openReportId,undefined,cookie);
 const openFinalBytes=Buffer.from(await openFinal.arrayBuffer());
 check(openFinal.ok&&openFinalBytes.subarray(0,4).toString()==='%PDF','open-ended finalized PDF downloads');
 fs.writeFileSync(path.join(root,'open-ended-final.pdf'),openFinalBytes);

 const addEnd=await request('/api/cms-support',{action:'update',id:openSaved.id,version:openSaved.version,payload:{...openSaved.record.payload,playbackEnd:shiftDay(-1)}},cookie);
 assert.ok(addEnd.ok,await addEnd.clone().text());
 const ended=(await addEnd.json()).record;
 check(ended.payload.playbackEnd===shiftDay(-1)&&(await openList({playbackStatus:'Expired'})).updates.some(row=>row.id===openSaved.id),'adding an end date can expire an existing open-ended update');
 const clearEnd=await request('/api/cms-support',{action:'update',id:ended.id,version:ended.version,payload:{...ended.payload,playbackEnd:''}},cookie);
 assert.ok(clearEnd.ok,await clearEnd.clone().text());
 const reopened=(await clearEnd.json()).record;
 check(reopened.payload.playbackEnd===''&&(await openList({playbackStatus:'Active'})).updates.some(row=>row.id===openSaved.id),'clearing an end date restores ongoing playback status');
 check(reopened.reports.some(report=>report.id===openReportId),'changing the end date preserves report history');
 const openFinalAfterEdit=await request('/api/cms-support/pdf?reportId='+openReportId,undefined,cookie);
 check(openFinalAfterEdit.ok&&Buffer.from(await openFinalAfterEdit.arrayBuffer()).equals(openFinalBytes),'adding and clearing an end date leaves the finalized report immutable');

 const endFixture={...payload,contentName:'Screen end fixture',playbackStart:shiftDay(-10),playbackEnd:shiftDay(-1),screens:[{...payload.screens[0],screenId:rows[0].id},payload.screens[1]]};
 const endCreated=await request('/api/cms-support',{action:'create',payload:endFixture},cookie);
 assert.ok(endCreated.ok,await endCreated.clone().text());
 let endRecord=(await endCreated.json()).record;
 const firstEndReport=await request('/api/cms-support',{action:'finalize',id:endRecord.id,version:endRecord.version},cookie);
 assert.ok(firstEndReport.ok,await firstEndReport.clone().text());
 const firstEndReportId=(await firstEndReport.json()).reportId;
 const firstEndPdf=Buffer.from(await (await request('/api/cms-support/pdf?reportId='+firstEndReportId,undefined,cookie)).arrayBuffer());
 const endList=async(filters={})=>{
  const response=await request('/api/cms-support?'+new URLSearchParams({search:'Screen end fixture',...filters}),undefined,cookie);
  assert.ok(response.ok,await response.clone().text());return response.json();
 };
 const editEnd=async(change)=>{
  const response=await request('/api/cms-support',{action:'update',id:endRecord.id,version:endRecord.version,payload:{...endRecord.payload,...change}},cookie);
  assert.ok(response.ok,await response.clone().text());endRecord=(await response.json()).record;
 };
 check((await endList({playbackStatus:'Expired'})).total===1,'unmodified inherited screen dates initially expire');
 await editEnd({screens:endRecord.payload.screens.map(row=>row.screenId===screen2.id?{...row,playbackEndOverride:shiftDay(5),remarks:'Client requested the extension'}:row)});
 const extendedList=await endList({playbackStatus:'Active'});
 const extendedSummary=extendedList.updates[0];
 check(extendedList.total===1&&extendedSummary.playbackEnd===shiftDay(-1)&&extendedSummary.latestPlaybackEnd===shiftDay(5)&&extendedSummary.differingPlaybackEnds===1,'a screen extension preserves the default and keeps the campaign active');
 check((await endList({start:shiftDay(5),status:'Pending'})).total===1&&(await endList({start:shiftDay(5),status:'Scheduled'})).total===0,'overlap and scheduling filters refer to the same matching screen');
 check((await endList({start:shiftDay(6)})).total===0,'screen extension includes the last day only');
 const extendedExport=await request('/api/cms-support/pdf?'+new URLSearchParams({id:endRecord.id,version:endRecord.version,filtered:'1',scheduling:'Scheduled'}),undefined,cookie);
 check(extendedExport.ok&&Buffer.from(await extendedExport.arrayBuffer()).subarray(0,4).toString()==='%PDF','filtered PDF can include an inherited screen from a campaign with an extension');
 const secondEndReport=await request('/api/cms-support',{action:'finalize',id:endRecord.id,version:endRecord.version},cookie);
 assert.ok(secondEndReport.ok,await secondEndReport.clone().text());
 const secondEndReportId=(await secondEndReport.json()).reportId;
 check(secondEndReportId!==firstEndReportId&&Buffer.from(await (await request('/api/cms-support/pdf?reportId='+firstEndReportId,undefined,cookie)).arrayBuffer()).equals(firstEndPdf),'finalizing the extension leaves the prior PDF revision immutable');
 const legacyWriter=await pool.connect();
 try {
  await legacyWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await assert.rejects(legacyWriter.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{screens}',(SELECT jsonb_agg(s-'playbackEndOverride') FROM jsonb_array_elements(payload->'screens') s)) WHERE id=$1",[endRecord.id]),error=>error.code==='23514');
  await legacyWriter.query('ROLLBACK');
  await legacyWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await assert.rejects(legacyWriter.query("INSERT INTO cms_reports(id,update_id,revision,source_version,pdf,created_by) VALUES($1,$2,99,$3,$4,'old-app@example.test')",[crypto.randomUUID(),endRecord.id,crypto.randomUUID(),firstEndPdf]),error=>error.code==='23514');
 } finally {await legacyWriter.query('ROLLBACK');legacyWriter.release();}
 check(true,'rollback builds cannot discard overrides or finalize an incomplete report');
 await editEnd({screens:endRecord.payload.screens.map(row=>row.screenId===screen2.id?{...row,playbackEndOverride:''}:row)});
 check((await endList({playbackStatus:'Active',start:shiftDay(1000)})).updates[0]?.latestPlaybackEnd==='','an explicit open-ended screen keeps a finite campaign active');
 await editEnd({playbackEnd:'',screens:endRecord.payload.screens.map(row=>({...row,playbackEndOverride:shiftDay(-1)}))});
 check((await endList({playbackStatus:'Expired'})).updates[0]?.latestPlaybackEnd===shiftDay(-1),'when every screen has ended, a blank default does not keep the campaign active');
 await editEnd({screens:endRecord.payload.screens.map(row=>row.screenId===screen2.id?{...row,playbackEndOverride:undefined}:row)});
 check((await endList({playbackStatus:'Active'})).total===1&&!Object.hasOwn(endRecord.payload.screens.find(row=>row.screenId===screen2.id),'playbackEndOverride'),'reset restores inheritance from the blank default');
 check((await request('/api/cms-support',{action:'update',id:endRecord.id,version:endRecord.version,payload:{...endRecord.payload,screens:endRecord.payload.screens.map(row=>({...row,playbackEndOverride:shiftDay(-11)}))}},cookie)).status===400,'screen end before campaign start is rejected');
 check((await request('/api/cms-support',{action:'cancel',id:endRecord.id,version:endRecord.version,reason:'Client replaced extended campaign'},cookie)).status===400,'the retired campaign action is rejected');
 check((await endList({playbackStatus:'Active'})).total===1,'a rejected retired action preserves the live campaign status');

 const extraScreenIds=Array.from({length:430},()=>crypto.randomUUID());
 await pool.query(`INSERT INTO entities(id,type,name,parent_id,is_demo,created_at)
   SELECT id,'screen','Bulk screen ' || id,$2,0,$3 FROM unnest($1::text[]) AS id`,[extraScreenIds,location.id,now]);
 const multibyteRemark='画面切替確認済受信機再起動後テスト実施予定'.repeat(20).slice(0,300);
 const fullBatch={...payload,contentName:'500 screen multilingual fixture',screens:[...rows.map(row=>row.id),...extraScreenIds].map(screenId=>({
   ...payload.screens[0],screenId,remarks:multibyteRemark,
 }))};
 const fullBatchMutation={action:'create',payload:fullBatch};
 check(Buffer.byteLength(JSON.stringify(fullBatchMutation))>512000,'large batch exercises the previous metadata limit');
 const fullBatchResponse=await request('/api/cms-support',fullBatchMutation,cookie);
 assert.ok(fullBatchResponse.ok,await fullBatchResponse.clone().text());
 const fullBatchRecord=(await fullBatchResponse.json()).record;
 check(fullBatchRecord.payload.screens.length===500&&fullBatchRecord.payload.screens.every(row=>row.remarks===multibyteRemark),'500 screens can save 300 multibyte remarks characters each');
 const fullBatchImage=await upload({action:'update',id:fullBatchRecord.id,version:fullBatchRecord.version,payload:fullBatch,imageAction:'replace'});
 assert.ok(fullBatchImage.ok,await fullBatchImage.clone().text());
 check((await fullBatchImage.json()).record.hasImage,'large batch can save alongside an image');
 const oversizeJson = await request('/api/cms-support',{...fullBatchMutation,padding:'x'.repeat(2*1024*1024)},cookie);
 check(oversizeJson.status===413 && Boolean((await oversizeJson.json()).error),'oversize JSON metadata stays bounded');
 let sentChunks = 0;
 let tailSent = false;
 const oversizeStream = await fetch(origin+'/api/cms-support',{
   method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},duplex:'half',
   body:new ReadableStream({ async pull(controller) {
     if (sentChunks++ < 33) {
       controller.enqueue(new Uint8Array(64*1024));
       return;
     }
     await new Promise(resolve => setTimeout(resolve,100));
     controller.enqueue(new Uint8Array(64*1024));
     tailSent = true;
     controller.close();
   } }),
 });
 check(tailSent && oversizeStream.status===413 && Boolean((await oversizeStream.json()).error),'oversize streamed metadata is drained without keeping the data and returns a readable error');
 const oversizeImage = await upload(metadata,Buffer.alloc(5*1024*1024+1));
 check(oversizeImage.status===413 && Boolean((await oversizeImage.json()).error),'oversize raw image stays bounded');

 let receiptRecord = await get();
 let replacedImageEdit;
 const cmsEditCount = async () => (await pool.query("SELECT count(*)::int AS total FROM activity_log WHERE entity_type='cms' AND entity_id=$1 AND action='updated CMS update'", [saved.id])).rows[0].total;
 for (const imageAction of ['replace','keep','remove']) {
   const edit = { action:'update', id:receiptRecord.id, version:receiptRecord.version,
     payload:{...receiptRecord.payload, remarks:`CMS retry fixture for ${imageAction}`}, imageAction, updateKey:crypto.randomBytes(16).toString('hex') };
   const sendEdit = change => imageAction==='replace' ? upload(change) : request('/api/cms-support',change,cookie);
   const before = await cmsEditCount();
   const firstResponse = await sendEdit(edit);
   assert.ok(firstResponse.ok,await firstResponse.clone().text());
   const committed = await firstResponse.json();
   const replayResponse = await sendEdit(edit);
   assert.ok(replayResponse.ok,await replayResponse.clone().text());
   assert.deepEqual(await replayResponse.json(), committed);
   assert.equal(committed.record.hasImage, imageAction !== 'remove');
   assert.ok(!Object.hasOwn(committed.record,'image'));
   check(await cmsEditCount() === before+1,`exact CMS edit retry for ${imageAction} preserves the saved version and audit entry`);
   check((await sendEdit({...edit,payload:{...edit.payload,remarks:'Different edit'}})).status===409,'a changed edit cannot reuse the saved version');
   if (imageAction==='replace') {
     replacedImageEdit = edit;
     check((await upload(edit,changedImage)).status===409,'a different uploaded image cannot reuse the saved edit');
   }
   receiptRecord = committed.record;
 }
 check((await upload(replacedImageEdit)).status===409,'a later CMS edit supersedes an earlier exact retry');
 const invalidUpdateKey = { action:'update', id:receiptRecord.id, version:receiptRecord.version, payload:receiptRecord.payload,
   updateKey:'a'.repeat(32)+'\n' };
 check((await request('/api/cms-support',invalidUpdateKey,cookie)).status===400,'malformed CMS edit reference rejected');

 const originalBeforeDuplication=await get();
 const duplicateDraft={...duplicateCmsPayload(originalBeforeDuplication.payload),contentName:'Duplicated campaign',receivedAt:payload.receivedAt,playbackStart:'2026-12-20',playbackEnd:'2026-12-31',videoUrl:originalBeforeDuplication.payload.videoUrl};
 check(!duplicateDraft.resizedBy,'duplicate starts without the original preparer');
 duplicateDraft.resizedBy='Duplicate preparer';
 const duplicateMutation={action:'create',createKey:crypto.randomBytes(16).toString('hex'),payload:duplicateDraft,imageAction:'replace'};
 check((await upload(duplicateMutation,imageBytes,'image/webp')).status===400,'duplicate creation rejects deleted inventory screens');
 duplicateDraft.screens=duplicateDraft.screens.filter(row=>row.screenId!==screen.id);
 const incompleteDuplicate=await upload({...duplicateMutation,payload:{...duplicateDraft,resizedBy:''}},imageBytes,'image/webp');
 check(incompleteDuplicate.status===400&&/Prepared by/i.test((await incompleteDuplicate.json()).error),'duplicate creation requires a new preparer');
 const duplicateResponse=await upload(duplicateMutation,imageBytes,'image/webp');
 assert.ok(duplicateResponse.ok,await duplicateResponse.clone().text());
 const duplicateSaved=await duplicateResponse.json();
 check(duplicateSaved.id!==originalBeforeDuplication.id&&duplicateSaved.record.hasImage&&duplicateSaved.record.reports.length===0,'new duplicate has its own ID, reused image and fresh report history');
 check(duplicateSaved.record.payload.resizedBy==='Duplicate preparer','duplicate stores its own preparer');
 check(duplicateSaved.record.payload.screens.length===1&&duplicateSaved.record.payload.screens.every(row=>row.network==='Not checked'&&row.scheduling==='Pending'&&row.playback==='Not verified'&&!row.checkedAt&&!row.remarks),'duplicate saves current screens with fresh verification');
 assert.deepEqual(await (await upload(duplicateMutation,imageBytes,'image/webp')).json(),duplicateSaved,'duplicate save retries are idempotent');
 check(JSON.stringify(await get())===JSON.stringify(originalBeforeDuplication),'duplicate leaves the original update and finalized report metadata intact');
 const originalReportAfterDuplicate=await request('/api/cms-support/pdf?reportId='+reportId,undefined,cookie);
 check(Buffer.from(await originalReportAfterDuplicate.arrayBuffer()).equals(finalBytes),'duplicate leaves original report bytes intact');

 // Legacy inventory imports could contain empty names. Editing a historical CMS record must still work after the inventory is removed.
 const legacyInventoryIds=Array.from({length:4},()=>crypto.randomUUID());
 for (const [index,type] of ['country','region','store','screen'].entries()) {
  await pool.query('INSERT INTO entities(id,type,name,parent_id,is_demo,created_at) VALUES($1,$2,$3,$4,0,$5)',[legacyInventoryIds[index],type,'',legacyInventoryIds[index-1]??null,now]);
 }
 const legacyContentName='Legacy Unicode campaign\u0085 دبي 東京 😀';
 const legacySave=await request('/api/cms-support',{action:'create',payload:{...payload,contentName:legacyContentName,screens:[{...payload.screens[0],screenId:legacyInventoryIds[3],remarks:'😀 دبي'}]}},cookie);
 assert.ok(legacySave.ok,await legacySave.clone().text());
 const legacySaved=(await legacySave.json()).record;
 check(legacySaved.payload.contentName===legacyContentName&&legacySaved.payload.screens[0].remarks==='😀 دبي','CMS preserves valid Unicode text including supplementary characters');
 const unicodeList=await request('/api/cms-support?'+new URLSearchParams({search:'\u0085 دبي 東京 😀'}),undefined,cookie);
 const unicodeResults=await unicodeList.json();
 check(unicodeList.ok&&unicodeResults.total===1&&unicodeResults.updates[0].id===legacySaved.id,'CMS search preserves valid Unicode text');
 await pool.query('DELETE FROM entities WHERE id=ANY($1::text[])',[legacyInventoryIds]);
 const legacyEdit=await request('/api/cms-support',{action:'update',id:legacySaved.id,version:legacySaved.version,payload:{...legacySaved.payload,contentName:'Edited legacy campaign'}},cookie);
 assert.ok(legacyEdit.ok,await legacyEdit.clone().text());
 const legacyEdited=(await legacyEdit.json()).record;
 check(legacyEdited.payload.contentName==='Edited legacy campaign'&&['screenName','location','region','country'].every(key=>legacyEdited.payload.screens[0][key]===''),'editing a deleted legacy screen preserves empty historical snapshot names');
 assert.deepEqual(legacyEdited.payload.screens,legacySaved.payload.screens);

 // Legacy snapshots can retain exact names with controls or beyond current inventory input limits.
 const oldCountryName='Imported\nCountry',oldLocationName='Imported\tLocation '+'x'.repeat(201);
 const oldInventoryIds=Array.from({length:4},()=>crypto.randomUUID());
 for (const [index,type] of ['country','region','store','screen'].entries()) {
  await pool.query('INSERT INTO entities(id,type,name,parent_id,is_demo,created_at) VALUES($1,$2,$3,$4,0,$5)',[oldInventoryIds[index],type,[oldCountryName,'Legacy region',oldLocationName,'Legacy screen'][index],oldInventoryIds[index-1]??null,now]);
 }
 const oldSave=await request('/api/cms-support',{action:'create',payload:{...payload,contentName:'Imported location filter fixture',screens:[{...payload.screens[0],screenId:oldInventoryIds[3]}]}},cookie);
 assert.ok(oldSave.ok,await oldSave.clone().text());
 const oldSaved=(await oldSave.json()).record;
 await pool.query('DELETE FROM entities WHERE id=ANY($1::text[])',[oldInventoryIds]);
 const oldOptions=await (await request('/api/cms-support',undefined,cookie)).json();
 check(oldOptions.countries.includes(oldCountryName)&&oldOptions.locations.includes(oldLocationName),'historical CMS filter options preserve exact imported names');
 for (const filters of [{country:oldCountryName},{location:oldLocationName},{country:oldCountryName,location:oldLocationName}]) {
  const response=await request('/api/cms-support?'+new URLSearchParams(filters),undefined,cookie);
  const matched=await response.json();
  check(response.ok&&matched.total===1&&matched.updates[0].id===oldSaved.id,'CMS filters accept exact legacy snapshot names even after inventory deletion');
 }
 const legacySearch=await request('/api/cms-support?'+new URLSearchParams({search:oldCountryName}),undefined,cookie);
 check(legacySearch.status===400,'search still rejects controls even when a historical dropdown label contains them');

 // Preserve UTF-8 upload integrity and previous reports after retiring the campaign action.
 const encodingMetadata={action:'create',createKey:crypto.randomBytes(16).toString('hex'),imageAction:'replace',payload:{...payload,contentName:'Historical campaign fixture \uFFFD café',playbackStart:shiftDay(-1),playbackEnd:'',screens:[{...payload.screens[1],scheduling:'Scheduled',playback:'Verified',checkedAt:now}]}};
 const malformedMetadata=metadata=>{
   const [before,after]=JSON.stringify(metadata).split('\uFFFD');
   assert.ok(after!==undefined);
   return Buffer.concat([Buffer.from(before),Buffer.from([0xff]),Buffer.from(after)]);
 };
 const invalidMultipartBoundary='cms-encoding-test-boundary';
 const invalidMultipart=Buffer.concat([Buffer.from('--'+invalidMultipartBoundary+'\r\nContent-Disposition: form-data; name="image"; filename="campaign.png"\r\nContent-Type: image/png\r\n\r\n'),
   bytes,Buffer.from('\r\n--'+invalidMultipartBoundary+'\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n'),
   malformedMetadata(encodingMetadata),Buffer.from('\r\n--'+invalidMultipartBoundary+'--\r\n')]);
 check((await fetch(origin+'/api/cms-support',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'multipart/form-data; boundary='+invalidMultipartBoundary},body:invalidMultipart})).status===400,
   'CMS image uploads reject malformed raw UTF-8 metadata');
 check((await fetch(origin+'/api/cms-support',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:malformedMetadata({...encodingMetadata,imageAction:'keep'})})).status===400,
   'CMS JSON writes reject malformed raw UTF-8 metadata');
 const encodingCreate=await upload(encodingMetadata);assert.ok(encodingCreate.ok,await encodingCreate.clone().text());
 const campaign=(await encodingCreate.json()).record;
 check(campaign.payload.contentName===encodingMetadata.payload.contentName&&campaign.hasImage,'CMS multipart preserves literal replacement characters, Unicode and binary image');
 const campaignReport=await request('/api/cms-support',{action:'finalize',id:campaign.id,version:campaign.version},cookie);assert.ok(campaignReport.ok);
 const originalReportId=(await campaignReport.json()).reportId;
 const originalReportBytes=Buffer.from(await (await request('/api/cms-support/pdf?reportId='+originalReportId,undefined,cookie)).arrayBuffer());
 const campaignImage=Buffer.from(await (await request('/api/cms-support?id='+campaign.id+'&image=1&version='+campaign.version,undefined,cookie)).arrayBuffer());
 const retiredBody={action:'cancel',id:campaign.id,version:campaign.version,reason:'Previously supported campaign action'};
 const snapshot=async()=>(await pool.query('SELECT payload,version,image FROM cms_updates WHERE id=$1',[campaign.id])).rows[0];
 const beforeRetiredAction=await snapshot();
 check((await request('/api/cms-support',retiredBody)).status===401,'anonymous CMS mutation is denied');
 check((await request('/api/cms-support',retiredBody,controllerCookie)).status===403,'controller CMS mutation is denied');
 check((await request('/api/cms-support',retiredBody,cookie,{Origin:'https://attacker.test'})).status===403,'foreign-origin CMS mutation is denied');
 check((await request('/api/cms-support',retiredBody,cookie)).status===400,'the retired campaign action is rejected for an administrator');
 assert.deepEqual(await snapshot(),beforeRetiredAction,'a retired action cannot change the campaign or its image');
 check((await request('/api/cms-support?playbackStatus=Cancelled',undefined,cookie)).status===400,'the retired playback filter is rejected');
 const cancellation={reason:'Legacy stopped campaign',cancelledAt:now,cancelledBy:'old-app@example.test'};
 const runtimeWriter=await pool.connect();
 try {
  await runtimeWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await assert.rejects(runtimeWriter.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{cancellation}',$2::jsonb) WHERE id=$1",[campaign.id,JSON.stringify(cancellation)]),error=>error.code==='23514');
  await runtimeWriter.query('ROLLBACK');
  await runtimeWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await assert.rejects(runtimeWriter.query("INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,'old-app@example.test')",[crypto.randomUUID(),crypto.randomUUID(),JSON.stringify({...campaign.payload,cancellation})]),error=>error.code==='23514');
 } finally {await runtimeWriter.query('ROLLBACK');runtimeWriter.release();}
 check(true,'the database rejects new cancellation metadata from an earlier runtime');
 // Seed historical metadata as a migration administrator, as if from an earlier backup.
 const historicalVersion=crypto.randomUUID();
 await pool.query("UPDATE cms_updates SET version=$2,payload=jsonb_set(payload,'{cancellation}',$3::jsonb) WHERE id=$1",[campaign.id,historicalVersion,JSON.stringify(cancellation)]);
 const historicalResponse=await request('/api/cms-support?id='+campaign.id,undefined,cookie);
 assert.ok(historicalResponse.ok);
 const historical=(await historicalResponse.json()).record;
 check(historical.payload.cancellation.reason===cancellation.reason&&historical.hasImage,'earlier campaign data remains available for reference');
 check((await request('/api/cms-support',{action:'update',id:campaign.id,version:historicalVersion,payload:campaign.payload},cookie)).status===409,'historical stopped campaigns are read-only');
 check((await request('/api/cms-support/pdf?id='+campaign.id,undefined,cookie)).status===409,'historical stopped campaigns cannot generate a new preview');
 check((await request('/api/cms-support',{action:'finalize',id:campaign.id,version:historicalVersion},cookie)).status===409,'historical stopped campaigns cannot generate a new revision');
 check(Buffer.from(await (await request('/api/cms-support/pdf?reportId='+originalReportId,undefined,cookie)).arrayBuffer()).equals(originalReportBytes),'historic finalized report downloads are byte-identical');
 check(Buffer.from(await (await request('/api/cms-support?id='+campaign.id+'&image=1&version='+historicalVersion,undefined,cookie)).arrayBuffer()).equals(campaignImage),'the historical image remains accessible');
 for(const [status,total] of [['Active',0],['Upcoming',0],['Expired',0],['Withdrawn',1]]) {
  const result=await (await request('/api/cms-support?'+new URLSearchParams({search:'Historical campaign fixture',playbackStatus:status}),undefined,cookie)).json();
  check(result.total===total,'historical records are excluded from live period statuses: '+status);
 }
 const historicalWriter=await pool.connect();
 try {
  await historicalWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await assert.rejects(historicalWriter.query("UPDATE cms_updates SET payload=payload-'cancellation' WHERE id=$1",[campaign.id]),error=>error.code==='23514');
  await historicalWriter.query('ROLLBACK');
  await historicalWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await historicalWriter.query("SELECT set_config('pixcom.cms_cancellation_report','validated',true)");
  await assert.rejects(historicalWriter.query("INSERT INTO cms_reports(id,update_id,revision,source_version,pdf,created_by) VALUES($1,$2,99,$3,$4,'old-app@example.test')",[crypto.randomUUID(),campaign.id,historicalVersion,originalReportBytes]),error=>error.code==='23514');
 } finally {await historicalWriter.query('ROLLBACK');historicalWriter.release();}
 check(true,'earlier runtimes cannot rewrite historical metadata or generate new reports');
 const replacementResponse=await request('/api/cms-support',{action:'create',payload:{...duplicateCmsPayload(historical.payload),receivedAt:now,playbackStart:gstToday,playbackEnd:'',contentName:'Replacement campaign',resizedBy:'Replacement preparer'}},cookie);
 assert.ok(replacementResponse.ok);const replacement=(await replacementResponse.json()).record;
 check(replacement.id!==campaign.id&&!replacement.payload.cancellation&&replacement.payload.screens.every(row=>row.scheduling==='Pending'&&row.playback==='Not verified'),'duplicating historical data creates an independent update');

 // Reports created under the earlier optional preparer field remain available.
 const legacyPreparerId=crypto.randomUUID(),legacyPreparerVersion=crypto.randomUUID();
 const legacyPreparerPayload={...replacement.payload,contentName:'Legacy optional preparer fixture',resizedBy:undefined};
 await pool.query('INSERT INTO cms_updates(id,version,payload,updated_by) VALUES($1,$2,$3::jsonb,$4)',[legacyPreparerId,legacyPreparerVersion,JSON.stringify(legacyPreparerPayload),'fixture']);
 const legacyPreparerDetails=await request('/api/cms-support?id='+legacyPreparerId,undefined,cookie);
 assert.ok(legacyPreparerDetails.ok,await legacyPreparerDetails.clone().text());
 check(!(await legacyPreparerDetails.json()).record.payload.resizedBy,'older updates without a preparer remain readable');
 const legacyDraftUrl='/api/cms-support/pdf?id='+legacyPreparerId;
 const legacyFilteredUrl=legacyDraftUrl+'&filtered=1&version='+legacyPreparerVersion;
 const legacyFinalize={action:'finalize',id:legacyPreparerId,version:legacyPreparerVersion};
 for(const resizedBy of [undefined,'','   ']) {
  await pool.query('UPDATE cms_updates SET payload=$1::jsonb WHERE id=$2',[JSON.stringify({...legacyPreparerPayload,resizedBy}),legacyPreparerId]);
  for(const response of [await request(legacyDraftUrl,undefined,cookie),await request(legacyFilteredUrl,undefined,cookie),await request('/api/cms-support',legacyFinalize,cookie)]) {
   check(response.status===409&&/Prepared by/i.test((await response.json()).error),'new reports require a valid preparer even on an older update');
  }
 }
 const repairedPreparer=await request('/api/cms-support',{action:'update',id:legacyPreparerId,version:legacyPreparerVersion,payload:{...legacyPreparerPayload,resizedBy:'  Recorded preparer  '}},cookie);
 assert.ok(repairedPreparer.ok,await repairedPreparer.clone().text());
 const repairedRecord=(await repairedPreparer.json()).record;
 check(repairedRecord.payload.resizedBy==='Recorded preparer','saving a valid trimmed preparer repairs a legacy update');
 check((await request(legacyDraftUrl,undefined,cookie)).ok,'a repaired update can generate draft PDFs');
 check((await request(legacyFilteredUrl.replace(legacyPreparerVersion,repairedRecord.version),undefined,cookie)).ok,'a repaired update can export filtered PDFs');
 const repairedFinalize={...legacyFinalize,version:repairedRecord.version};
 const repairedFinal=await request('/api/cms-support',repairedFinalize,cookie);
 assert.ok(repairedFinal.ok,await repairedFinal.clone().text());
 const repairedReportId=(await repairedFinal.json()).reportId;
 const repairedReportUrl='/api/cms-support/pdf?reportId='+repairedReportId;
 const repairedReportBytes=Buffer.from(await (await request(repairedReportUrl,undefined,cookie)).arrayBuffer());
 await pool.query("UPDATE cms_updates SET payload=payload-'resizedBy' WHERE id=$1",[legacyPreparerId]);
 check(Buffer.from(await (await request(repairedReportUrl,undefined,cookie)).arrayBuffer()).equals(repairedReportBytes),'an existing finalized PDF stays downloadable and byte-identical without a saved preparer');
 const finalizedRetry=await request('/api/cms-support',repairedFinalize,cookie);
 check(finalizedRetry.ok&&(await finalizedRetry.json()).reportId===repairedReportId,'idempotent retry returns the existing finalized report');

 // Campaign detail history is independent of screen results and finalized PDFs.
 const historyCreated=await request('/api/cms-support',{action:'create',payload:{...payload,contentName:'Change history fixture',screens:[payload.screens[1]]}},cookie);
 assert.ok(historyCreated.ok,await historyCreated.clone().text());
 let historyRecord=(await historyCreated.json()).record;
 const historyUrl=(id=historyRecord.id,before)=>'/api/cms-support?'+new URLSearchParams({id,history:'1',...(before&&{before})});
 const readHistory=async(id=historyRecord.id,before,session=cookie)=>{
  const response=await request(historyUrl(id,before),undefined,session);
  assert.ok(response.ok,await response.clone().text());
  assert.match(response.headers.get('cache-control'),/private.*no-store/);
  return response.json();
 };
 check((await readHistory()).entries.length===0,'a newly created update starts with an empty history');
 check((await request(historyUrl())).status===401,'change history requires a session');
 check((await request(historyUrl(),undefined,controllerCookie)).status===403,'change history requires administrator access');
 check((await request(historyUrl(crypto.randomUUID()),undefined,cookie)).status===404,'unknown change history update rejected');
 for(const invalid of ['/api/cms-support?history=1',historyUrl()+'&history=1',historyUrl()+'&image=1',historyUrl(historyRecord.id,'invalid'),historyUrl(historyRecord.id,crypto.randomUUID())]) {
  check((await request(invalid,undefined,cookie)).status===400,'invalid history request rejected');
 }
 const historyFinal=await request('/api/cms-support',{action:'finalize',id:historyRecord.id,version:historyRecord.version},cookie);
 assert.ok(historyFinal.ok);const historyReportId=(await historyFinal.json()).reportId;
 const historyOriginalPdf=Buffer.from(await (await request('/api/cms-support/pdf?reportId='+historyReportId,undefined,cookie)).arrayBuffer());
 check((await readHistory()).entries.length===0,'finalizing a report alone records no detail change');
 const saveHistoryEdit=async(nextPayload,imageAction='keep')=>{
  const response=await request('/api/cms-support',{action:'update',id:historyRecord.id,version:historyRecord.version,payload:nextPayload,imageAction},cookie);
  assert.ok(response.ok,await response.clone().text());historyRecord=(await response.json()).record;
 };
 await saveHistoryEdit(historyRecord.payload);
 await saveHistoryEdit({...historyRecord.payload,screens:historyRecord.payload.screens.map(row=>({...row,network:'Offline',remarks:'Screen observation only'}))});
 check((await readHistory()).entries.length===0,'identical saves and screen-only changes do not create campaign detail revisions');
 const beforeDetails=historyRecord.payload;
 const revisedDetails={
  contentName:'Revised change history fixture',campaignName:'Revised campaign',category:'Video',
  receivedAt:'2026-10-20T08:00:00.000Z',missingReceivedAt:'2026-10-22T09:00:00.000Z',scheduledAt:'2026-10-23T12:00:00.000Z',
  playbackStart:'2026-10-25',playbackEnd:'2026-11-18',approvedBy:'Revised approver',resizedBy:'Revised designer',
  remarks:'Revised client remarks',internalNotes:'History internal fixture',videoUrl:'https://media.example.test/history-revised.mp4',
 };
 const historyEdit={action:'update',id:historyRecord.id,version:historyRecord.version,updateKey:crypto.randomBytes(16).toString('hex'),imageAction:'replace',payload:{...beforeDetails,...revisedDetails}};
 const detailEdit=await upload(historyEdit,bytes);assert.ok(detailEdit.ok,await detailEdit.clone().text());historyRecord=(await detailEdit.json()).record;
 let historyPage=await readHistory();
 check(historyPage.entries.length===1&&historyPage.nextCursor===null,'one saved edit creates one history entry');
 const firstHistory=historyPage.entries[0];
 check(firstHistory.changedBy==='cms-admin@example.test'&&firstHistory.changedAt===historyRecord.updatedAt,'history identifies the editor and saved revision time');
 const actualByField=Object.fromEntries(firstHistory.changes.map(change=>[change.field,change]));
 assert.deepEqual(Object.keys(actualByField).sort(),[...Object.keys(revisedDetails),'image'].sort());
 for(const field of Object.keys(revisedDetails)) assert.deepEqual(actualByField[field],{field,previous:beforeDetails[field],revised:historyRecord.payload[field]});
 assert.deepEqual(actualByField.image,{field:'image',previous:'No image',revised:'Image added'});
 check(true,'every campaign detail and image addition records exact previous and revised values without image bytes');
 const replay=await upload(historyEdit,bytes);assert.ok(replay.ok);assert.equal((await replay.json()).version,historyRecord.version);
 check((await readHistory()).entries.length===1,'a retried image and details save creates no duplicate history');
 check((await request('/api/cms-support',{action:'update',id:historyRecord.id,version:crypto.randomUUID(),payload:{...historyRecord.payload,remarks:'Stale history edit'}},cookie)).status===409,'a stale edit is rejected');
 check((await request('/api/cms-support',{action:'update',id:historyRecord.id,version:historyRecord.version,payload:{...historyRecord.payload,playbackEnd:'invalid'}},cookie)).status===400,'invalid history edit is rejected');
 check((await readHistory()).entries.length===1,'rejected edits do not create history');
 check(Buffer.from(await (await request('/api/cms-support/pdf?reportId='+historyReportId,undefined,cookie)).arrayBuffer()).equals(historyOriginalPdf),'campaign history edits leave the existing finalized PDF byte-identical');
 const nextHistoryPdf=await request('/api/cms-support/pdf?id='+historyRecord.id,undefined,cookie);
 check(nextHistoryPdf.ok&&Buffer.from(await nextHistoryPdf.arrayBuffer()).subarray(0,5).toString()==='%PDF-','updated campaign PDF remains available');
 const replaceImage=await upload({action:'update',id:historyRecord.id,version:historyRecord.version,payload:historyRecord.payload,imageAction:'replace'},changedImage);
 assert.ok(replaceImage.ok,await replaceImage.clone().text());historyRecord=(await replaceImage.json()).record;
 assert.deepEqual((await readHistory()).entries[0].changes,[{field:'image',previous:'Previous image',revised:'Image replaced'}]);
 await saveHistoryEdit(historyRecord.payload,'remove');
 assert.deepEqual((await readHistory()).entries[0].changes,[{field:'image',previous:'Image attached',revised:'Image removed'}]);
 check(true,'image replacement and removal are recorded without retaining duplicate private media');
 await saveHistoryEdit({...historyRecord.payload,playbackEnd:''});
 assert.deepEqual((await readHistory()).entries[0].changes,[{field:'playbackEnd',previous:'2026-11-18',revised:''}]);
 check(true,'clearing playback end is recorded as an open-ended revision');

 // Exercise the database trigger and keyset paging with many database edits in one transaction.
 const historyWriter=await pool.connect();
 try {
  await historyWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  await historyWriter.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{remarks}',to_jsonb('Rolled back'::text)),updated_by='fixture@example.test',updated_at=now() WHERE id=$1",[historyRecord.id]);
  await historyWriter.query('ROLLBACK');
  check((await readHistory()).entries.length===4,'rolling back a database edit also rolls back its history');
  for(const query of ["UPDATE cms_change_history SET changed_by='forged' WHERE update_id=$1","DELETE FROM cms_change_history WHERE update_id=$1","INSERT INTO cms_change_history(id,client_id,update_id,changed_at,changed_by,changes) VALUES(gen_random_uuid()::text,'sephora',$1,now(),'forged','[]'::jsonb)"]) {
   await historyWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
   await assert.rejects(historyWriter.query(query,[historyRecord.id]),error=>error.code==='42501');
   await historyWriter.query('ROLLBACK');
  }
  check(true,'workspace runtime can read history but cannot forge or modify it');
  await historyWriter.query('BEGIN; SET LOCAL ROLE pixcom_sephora_runtime');
  for(let i=0;i<21;i++) await historyWriter.query("UPDATE cms_updates SET version=gen_random_uuid()::text,payload=jsonb_set(payload,'{remarks}',to_jsonb($2::text)),updated_by='fixture@example.test',updated_at=now() WHERE id=$1",[historyRecord.id,'History page '+i]);
  await historyWriter.query('COMMIT');
 } finally {await historyWriter.query('ROLLBACK');historyWriter.release();}
 historyPage=await readHistory();
 assert.equal(historyPage.entries.length,20);
 assert.ok(historyPage.nextCursor);
 const newerIds=historyPage.entries.map(entry=>entry.id);
 const olderPage=await readHistory(historyRecord.id,historyPage.nextCursor);
 check(olderPage.entries.length===5&&olderPage.nextCursor===null&&new Set([...newerIds,...olderPage.entries.map(entry=>entry.id)]).size===25,'history pagination returns every revision exactly once');
 check((await request(historyUrl(saved.id,historyPage.nextCursor),undefined,cookie)).status===400,'another update cannot use a history cursor');

 // Provision a second client after migration and verify both API and database ownership.
 const historyClientResponse=await request('/api/clients',{action:'create',name:'History isolation fixture'},cookie);
 assert.equal(historyClientResponse.status,201,await historyClientResponse.clone().text());
 const {clientId:historyClient}=await historyClientResponse.json();
 const foreignCmsId=crypto.randomUUID();
 await pool.query('INSERT INTO cms_updates(client_id,id,version,payload,updated_by) VALUES($1,$2,$3,$4::jsonb,$5)',[historyClient,foreignCmsId,crypto.randomUUID(),JSON.stringify({...historyRecord.payload,contentName:'Other client fixture',screens:[]}),'other@example.test']);
 const otherRole='pixcom_client_'+crypto.createHash('md5').update(historyClient).digest('hex');
 const foreignWriter=await pool.connect();
 try {
  await foreignWriter.query(`BEGIN; SET LOCAL ROLE ${otherRole}`);
  await foreignWriter.query("UPDATE cms_updates SET version=gen_random_uuid()::text,payload=jsonb_set(payload,'{contentName}',to_jsonb('Other client revised'::text)),updated_by='other@example.test',updated_at=now() WHERE id=$1",[foreignCmsId]);
  const ownRows=await foreignWriter.query('SELECT update_id FROM cms_change_history');
  check(ownRows.rows.length===1&&ownRows.rows[0].update_id===foreignCmsId,'a newly provisioned workspace can record and read only its own history');
  await foreignWriter.query('COMMIT');
 } finally {await foreignWriter.query('ROLLBACK');foreignWriter.release();}
 check((await request(historyUrl(foreignCmsId),undefined,cookie)).status===404,'the current workspace cannot read another client history');
 const otherSelection=await request('/api/workspaces',{clientId:historyClient,next:'/admin/cms-support'},cookie);
 assert.ok(otherSelection.ok,await otherSelection.clone().text());
 const otherCookie=[cookie,...otherSelection.headers.getSetCookie().map(value=>value.split(';')[0])].join('; ');
 check((await request(historyUrl(historyRecord.id),undefined,otherCookie,{'x-client-id':historyClient})).status===404,'the other workspace cannot read this campaign history');
 check((await readHistory(foreignCmsId,undefined,otherCookie)).entries[0].changedBy==='other@example.test','the other workspace can view its own revision in the API');

 const uiRecord=await request('/api/cms-support',{action:'create',payload:{...payload,contentName:'Browser campaign',screens:[payload.screens[1]]}},cookie);assert.ok(uiRecord.ok);
 const historyMigrationRemoved=await pool.query("DELETE FROM server_migrations WHERE name='0067_cms_change_history.sql' RETURNING *");
 check(historyMigrationRemoved.rowCount===1,'change history migration was applied');
 try {check((await request('/api/health')).status===503,'health detects missing change history migration');}
 finally {const row=historyMigrationRemoved.rows[0];await pool.query('INSERT INTO server_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',[row.name,row.checksum,row.applied_at]);}
 await pool.query('REVOKE SELECT ON cms_change_history FROM pixcom_sephora_runtime');
 try {check((await request('/api/health')).status===503,'health detects missing runtime permission for change history');}
 finally {await pool.query("SELECT public.pixcom_grant_content_runtime('sephora')");}
 const migrationRemoved=await pool.query("DELETE FROM server_migrations WHERE name='0066_remove_cms_campaign_cancellation.sql' RETURNING *");
 check(migrationRemoved.rowCount===1,'campaign workflow migration was applied');
 try { check((await request('/api/health')).status===503,'health detects missing campaign workflow migration'); }
 finally {const row=migrationRemoved.rows[0];await pool.query('INSERT INTO server_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',[row.name,row.checksum,row.applied_at]);}
 const screenEndMigrationRemoved=await pool.query("DELETE FROM server_migrations WHERE name='0065_cms_screen_playback_end.sql' RETURNING *");
 check(screenEndMigrationRemoved.rowCount===1,'screen playback end migration was applied');
 try { check((await request('/api/health')).status===503,'health detects missing screen playback end migration'); }
 finally {const row=screenEndMigrationRemoved.rows[0];await pool.query('INSERT INTO server_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',[row.name,row.checksum,row.applied_at]);}
 await pool.query('ALTER TABLE cms_reports RENAME TO cms_reports_fixture');try{check((await request('/api/health')).status===503,'health detects missing CMS migration')}finally{await pool.query('ALTER TABLE cms_reports_fixture RENAME TO cms_reports')}
 check((await request('/api/health')).ok,'health recovers with CMS tables');
 console.log(`${checks} CMS server checks passed.`);
 if(process.argv.includes('--ui')){fs.writeFileSync(path.join(root,'ui.json'),JSON.stringify({origin,email:'cms-admin@example.test',password,fixture:path.join(root,'content-fixture.png')}));console.log('UI fixture: '+origin+'/login');const finished=path.join(root,'finished');fs.rmSync(finished,{force:true});const deadline=Date.now()+900000;while(Date.now()<deadline&&!fs.existsSync(finished))await new Promise(r=>setTimeout(r,500));}
} catch(error) {
 console.error(logs.slice(-1500));
 throw error;
} finally {
 if(server&&server.exitCode===null&&server.signalCode===null){
  const end=once(server,'exit');server.kill();await end;
 }
 try {
  await media?.dispose();
 } finally {
  try {
   await closeTestPool(pool);
   if(created)await admin.query(`DROP DATABASE "${name}" WITH(FORCE)`);
  } finally {
   await admin.end();
  }
 }
}
