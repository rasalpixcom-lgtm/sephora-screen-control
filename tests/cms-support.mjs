import { cmsPlaybackDay, cmsPlaybackStatuses } from "../lib/cms-playback-status.ts";
import assert from 'node:assert/strict';
import { cmsAdditionalScreens, cmsScreenOptions, cmsResultScreens, cmsVisibleMarkedIds } from '../lib/cms-screen-selection.ts';
import { cmsEmptyDetails, cmsImageMime, cmsVideoUrl, parseCmsPayload, cmsScreenLimit } from '../lib/cms-support.ts';
const {build}=await import('esbuild');
const bundledFilters=await build({entryPoints:['lib/cms-result-filters.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const {filterCmsResults,emptyCmsResultFilters,parseCmsResultFilters,cmsResultFilterDescription}=await import('data:text/javascript;base64,'+Buffer.from(bundledFilters.outputFiles[0].contents).toString('base64'));
const inventory = [{ id:'c',type:'country',name:'UAE',parentId:null },{id:'r',type:'region',name:'Dubai',parentId:'c'},{id:'l',type:'store',name:'Mall',parentId:'r'},{id:'s',type:'screen',name:'Popup',parentId:'l'}];
const base = { ...cmsEmptyDetails, contentName:'Kayali', category:'Popup', receivedAt:'2026-10-19T17:21:00+04:00', playbackStart:'2026-10-24', playbackEnd:'2026-11-12', screens:[{screenId:'s',screenName:'Spoofed',network:'Not checked',scheduling:'Pending',playback:'Not verified',checkedAt:'',remarks:''}] };
let checks=0;
function check(value){ assert.ok(value); checks++; }
function rejects(change){ assert.throws(()=>parseCmsPayload({...base,...change},inventory)); checks++; }
const parsed=parseCmsPayload(base,inventory);
check(parsed.screens[0].screenName==='Popup'); check(parsed.screens[0].country==='UAE'); check(parsed.receivedAt==='2026-10-19T13:21:00.000Z');
rejects({contentName:''}); rejects({category:''}); rejects({receivedAt:'2026-02-31T12:00:00Z'}); rejects({receivedAt:'2026-10-19T17:21'}); rejects({playbackStart:'2026-02-30'}); rejects({playbackEnd:'2026-10-01'}); rejects({missingReceivedAt:'2026-10-01T00:00:00Z'}); rejects({screens:[]}); rejects({screens:[base.screens[0],base.screens[0]]}); rejects({screens:Array(cmsScreenLimit+1).fill(base.screens[0])});
for(const key of ['network','scheduling','playback']) rejects({screens:[{...base.screens[0],[key]:'Unknown'}]});
rejects({screens:[{...base.screens[0],playback:'Verified'}]}); rejects({screens:[{...base.screens[0],scheduling:'Scheduled'}]}); rejects({internalNotes:'bad\u0000text'}); rejects({contentName:'x'.repeat(161)}); rejects({screens:[{...base.screens[0],remarks:'x'.repeat(301)}]});
check(parseCmsPayload({...base,scheduledAt:'2026-10-22T14:26:00+04:00',screens:[{...base.screens[0],network:'Offline',scheduling:'Scheduled',playback:'Verified',checkedAt:'2026-10-25T15:00:00+04:00'}]},inventory).screens[0].playback==='Verified');
check(parseCmsPayload(base,[],parsed).screens[0].screenName==='Popup');
assert.throws(()=>parseCmsPayload(base,[]));checks++;
check(cmsImageMime('test.PNG','')==='image/png');
check(cmsImageMime('test.jpg','application/octet-stream')==='image/jpeg');
check(cmsImageMime('test.webp','image/webp')==='image/webp');
check(cmsImageMime('test.svg','')==='');
check(cmsImageMime('test.png','image/gif')==='');
// Campaigns can span locations and groups without changing saved screen selections.
const row=(id,country,region,location)=>({screen:{id,name:'Screen '+id},country:{id:country,name:country},region:{id:region,name:region},location:{id:location,name:location}});
const choices=[row('a','UAE','Dubai','Mall 1'),row('b','UAE','Abu Dhabi','Mall 2'),row('c','KSA','Riyadh','Mall 3'),row('d','UAE','Dubai','Mall 1')];
const membership=[{groupId:'animation',screenId:'a'},{groupId:'animation',screenId:'c'},{groupId:'animation',screenId:'a'},{groupId:'popup',screenId:'a'},{groupId:'popup',screenId:'b'},{groupId:'animation',screenId:'deleted-screen'}];
const filters={group:'',country:'',region:'',location:'',search:''};
const ids=rows=>rows.map(row=>row.screen.id).join(',');
check(ids(cmsScreenOptions(choices,membership,filters))==='a,b,c,d');
const group1=cmsScreenOptions(choices,membership,{...filters,group:'animation'});
check(ids(group1)==='a,c');
check(ids(cmsScreenOptions(choices,membership,{...filters,group:'animation',country:'UAE'}))==='a');
check(ids(cmsScreenOptions(choices,membership,{...filters,group:'popup',region:'Abu Dhabi',location:'Mall 2'}))==='b');
check(ids(cmsScreenOptions(choices,membership,{...filters,group:'popup',search:'  MALL 1  '}))==='a');
check(cmsScreenOptions(choices,membership,{...filters,group:'empty'}).length===0);
check(cmsScreenOptions(choices,membership,{...filters,group:'animation',country:'KSA',region:'Dubai'}).length===0);
const savedIds=group1.map(row=>row.screen.id);
const group2=cmsScreenOptions(choices,membership,{...filters,group:'popup'});
check(ids(cmsAdditionalScreens(choices,savedIds,group2.map(row=>row.screen.id)))==='b');
check(cmsAdditionalScreens(choices,savedIds,['a','a','missing']).length===0);
check(ids(cmsAdditionalScreens(choices,[],['b','b']))==='b');
check(cmsScreenOptions(choices,[],{...filters,group:'animation'}).length===0 && savedIds.join(',')==='a,c');
const results=[{screenId:'a',screenName:'Animation Table',location:'Mall One',region:'Dubai',country:'UAE',remarks:'Keep draft'}, {screenId:'b',screenName:'Cash',location:'Mall Two',region:'Riyadh',country:'KSA',remarks:''}];
check(cmsResultScreens(results,'')===results);
check(cmsResultScreens(results,'  ')===results);
check(cmsResultScreens(results,' animation ')[0]===results[0]);
check(cmsResultScreens(results,'MALL TWO')[0]===results[1]);
check(cmsResultScreens(results,'riyadh')[0]===results[1]);
check(cmsResultScreens(results,'uae')[0]===results[0]);
check(cmsResultScreens(results,'missing').length===0);
check(cmsResultScreens(results,'keep draft').length===0);
check(cmsVisibleMarkedIds(cmsResultScreens(results,'Dubai'),['a','b','a','deleted']).join(',')==='a');
check(cmsVisibleMarkedIds([],['a','b']).length===0);
check(results.length===2 && results[0].remarks==='Keep draft');
check(cmsVideoUrl(undefined)==='');
check(cmsVideoUrl('   ')==='');
check(cmsVideoUrl(' https://media.example.test/ad.mp4?token=abc%2Fdef ')==='https://media.example.test/ad.mp4?token=abc%2Fdef');
check(cmsVideoUrl('http://media.example.test/ad.mp4')==='http://media.example.test/ad.mp4');
for(const url of ['javascript:alert(1)','data:video/mp4;base64,AAAA','file:///C:/ad.mp4','//media.example.test/ad.mp4','https://user:secret@media.example.test/ad.mp4','https://media.example.test/\nvideo','https://media.example.test/'+'a'.repeat(4096),null,42]) { assert.throws(()=>cmsVideoUrl(url)); checks++; }
check(parseCmsPayload({...base,videoUrl:undefined},inventory).videoUrl==='');
check(parseCmsPayload({...base,videoUrl:'https://media.example.test/ad.mp4'},inventory).videoUrl==='https://media.example.test/ad.mp4');
const statusRows=results.map((row,i)=>({...row,network:i?'Offline':'Online',scheduling:i?'Pending':'Scheduled',playback:i?'Not verified':'Verified'}));
const resultFilters=emptyCmsResultFilters();
check(filterCmsResults(statusRows,resultFilters).length===2);
check(filterCmsResults(statusRows,{...resultFilters,network:'Offline'})[0].screenId==='b');
check(filterCmsResults(statusRows,{...resultFilters,network:'Offline',search:'Dubai'}).length===0);
check(filterCmsResults(statusRows,{...resultFilters,search:' MALL TWO ',network:'Offline',scheduling:'Pending',playback:'Not verified'})[0].screenId==='b');
check(cmsVisibleMarkedIds(filterCmsResults(statusRows,{...resultFilters,network:'Online'}),['a','b']).join(',')==='a');
check(statusRows.length===2 && statusRows[0].remarks==='Keep draft');
check(parseCmsResultFilters(new URLSearchParams('search=+Cash+&network=Offline')).search==='Cash');
check(cmsResultFilterDescription({...resultFilters,network:'Offline'})==='Network: Offline');
for(const query of ['network=unknown','scheduling=Verified','playback=Online','search='+ 'x'.repeat(201),'search=a%0Ab']) { assert.throws(()=>parseCmsResultFilters(new URLSearchParams(query))); checks++; }
check(cmsPlaybackStatuses.join(',')==='Upcoming,Active,Expired,Withdrawn');
for(const [utc,day] of [
 ['2026-11-10T19:59:59.999Z','2026-11-10'],
 ['2026-11-10T20:00:00.000Z','2026-11-11'],
 ['2026-12-31T20:00:00.000Z','2027-01-01'],
 ['2028-02-28T20:00:00.000Z','2028-02-29'],
 ['2028-02-29T20:00:00.000Z','2028-03-01']
]) check(cmsPlaybackDay(new Date(utc))===day);
console.log(checks+' CMS validation and screen selection checks passed.');
