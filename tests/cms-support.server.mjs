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
     reports:(await pool.query('SELECT * FROM cms_reports ORDER BY id')).rows,
     activity:(await pool.query("SELECT * FROM activity_log WHERE entity_type='cms' ORDER BY id")).rows,
   }),
 });
 const create=async(type,label,parentId=null)=>{const r=await request('/api/state',{action:'create',type,name:label,parentId},cookie);assert.ok(r.ok,await r.clone().text());return(await r.json()).entities.find(e=>e.name===label&&e.type===type)};
 const country=await create('country','UAE'),region=await create('region','Dubai',country.id),location=await create('store','Dubai Mall',region.id),screen=await create('screen','Popup Screen 01',location.id),screen2=await create('screen','Cash Screen 02',location.id);
 const now=new Date().toISOString();
 const payload={contentName:'Kayali',campaignName:'November campaign',videoUrl:'https://media.example.test/campaign.mp4?token=fixture',category:'Regional popup',receivedAt:'2026-10-19T17:21:00+04:00',missingReceivedAt:'2026-10-22T14:26:00+04:00',scheduledAt:'2026-10-23T10:00:00+04:00',playbackStart:'2026-10-24',playbackEnd:'2026-11-12',approvedBy:'Client approver',resizedBy:'Not required',remarks:'Updated content scheduled for selected screens.',internalNotes:'INTERNAL-ONLY-NOTE-123',screens:[{screenId:screen.id,network:'Online',scheduling:'Scheduled',playback:'Verified',checkedAt:now,remarks:'Checked by CMS team'},{screenId:screen2.id,network:'Unstable',scheduling:'Pending',playback:'Not verified',checkedAt:'',remarks:'Awaiting connectivity'}]};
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
 assert.deepEqual(saved.record, record, 'the create response contains the same record as the details endpoint');
 check(saved.id===record.id&&saved.version===record.version&&!Object.hasOwn(saved.record,'image'),'create returns the saved identity and private-image status');
 const cmsBefore=JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM cms_updates t WHERE id=$1',[saved.id])).rows);
 const cmsAuditBefore=(await pool.query("SELECT count(*)::int AS n FROM activity_log WHERE entity_type='cms'")).rows[0].n;
 for(const action of [['create'],['update'],['finalize'],{},null,123])check((await request('/api/cms-support',{action,id:saved.id,version:record.version,payload},cookie)).status===400,'CMS rejects non-string actions');
 for(const imageAction of [['keep'],['remove'],['replace'],{},123])check((await request('/api/cms-support',{action:'update',id:saved.id,version:record.version,payload,imageAction},cookie)).status===400,'CMS rejects non-string image actions');
 check(JSON.stringify((await pool.query('SELECT to_jsonb(t) AS row FROM cms_updates t WHERE id=$1',[saved.id])).rows)===cmsBefore,'malformed CMS actions preserve payload, image and version');
 check((await pool.query("SELECT count(*)::int AS n FROM activity_log WHERE entity_type='cms'")).rows[0].n===cmsAuditBefore,'malformed CMS actions create no audit events');
 check(record.payload.videoUrl===payload.videoUrl,'video URL persists with the content update');
 await pool.query("UPDATE cms_updates SET payload=payload-'videoUrl' WHERE id=$1",[saved.id]);
 const legacyPdf=await request('/api/cms-support/pdf?id='+saved.id,undefined,cookie);
 check(legacyPdf.ok&&!Buffer.from(await legacyPdf.arrayBuffer()).includes(Buffer.from('/URI (')),'older records without video generate PDFs without a video link');
 await pool.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{videoUrl}',$1::jsonb) WHERE id=$2",[JSON.stringify(payload.videoUrl),saved.id]);
 check(record.payload.screens.every(s=>s.country==='UAE'&&s.location==='Dubai Mall'),'server derives inventory hierarchy');
 const image=await request(`/api/cms-support?id=${saved.id}&image=1`,undefined,cookie);const imageBytes=Buffer.from(await image.arrayBuffer());
 check(image.ok&&(await sharp(imageBytes).metadata()).format==='webp','private normalized image served');
 check(image.headers.get('cache-control').includes('no-store'),'image is not publicly cached');
 check((await request(`/api/cms-support?id=${saved.id}&image=1`)).status===401,'image protected from anonymous access');
 let list=await(await request('/api/cms-support?search=Kayali&country=UAE&status=Scheduled&start=2026-11-01&end=2026-11-03',undefined,cookie)).json();check(list.total===1&&list.updates[0].scheduled===1,'combined filters and scheduling counts');
 check((await(await request('/api/cms-support?search=does-not-exist',undefined,cookie)).json()).total===0,'search excludes unrelated records');
 check((await(await request('/api/cms-support?start=2027-01-01',undefined,cookie)).json()).total===0,'date filter uses playback overlap');
 check((await request('/api/cms-support?page=-1',undefined,cookie)).status===400,'invalid pagination rejected');
 check((await request('/api/cms-support?start=2026-02-30',undefined,cookie)).status===400,'impossible filter date rejected');
 check((await request('/api/cms-support?start=2027-01-01&end=2026-01-01',undefined,cookie)).status===400,'reversed filter range rejected');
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
 for(const route of ['/api/cms-support','/api/cms-support?id='+saved.id,'/api/cms-support/pdf?reportId='+reportId])check((await request(route,undefined,controllerCookie)).status===403,'controller denied '+route.split('?')[0]);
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

 const uiRecord=await request('/api/cms-support',{action:'create',payload:{...payload,contentName:'Browser campaign',screens:[payload.screens[1]]}},cookie);assert.ok(uiRecord.ok);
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
