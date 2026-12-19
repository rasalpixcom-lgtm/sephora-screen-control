import { cmsPlaybackDay, cmsPlaybackStatuses } from "../lib/cms-playback-status.ts";
import assert from 'node:assert/strict';
import { cmsAdditionalScreens, cmsScreenOptions, cmsResultScreens, cmsVisibleMarkedIds } from '../lib/cms-screen-selection.ts';
import { cmsEmptyDetails, cmsImageMime, cmsVideoUrl, duplicateCmsPayload, parseCmsPayload, cmsPlaybackEndLabel, cmsScreenLimit, cmsScreenPlaybackEnd, cmsLatestPlaybackEnd, cmsRecordWithdrawn, cmsScreenPeriodStatus } from '../lib/cms-support.ts';
const {build}=await import('esbuild');
const bundledFilters=await build({entryPoints:['lib/cms-result-filters.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const {filterCmsResults,emptyCmsResultFilters,parseCmsResultFilters,cmsResultFilterDescription}=await import('data:text/javascript;base64,'+Buffer.from(bundledFilters.outputFiles[0].contents).toString('base64'));
const inventory = [{ id:'c',type:'country',name:'UAE',parentId:null },{id:'r',type:'region',name:'Dubai',parentId:'c'},{id:'l',type:'store',name:'Mall',parentId:'r'},{id:'s',type:'screen',name:'Popup',parentId:'l'}];
const base = { ...cmsEmptyDetails, contentName:'Kayali', category:'Popup', receivedAt:'2026-10-19T17:21:00+04:00', playbackStart:'2026-10-24', playbackEnd:'2026-11-12', resizedBy:'CMS coordinator', screens:[{screenId:'s',screenName:'Spoofed',network:'Not checked',scheduling:'Pending',playback:'Not verified',checkedAt:'',remarks:''}] };
let checks=0;
function check(value){ assert.ok(value); checks++; }
function rejects(change){ assert.throws(()=>parseCmsPayload({...base,...change},inventory)); checks++; }
const parsed=parseCmsPayload(base,inventory);
check(parsed.screens[0].screenName==='Popup'); check(parsed.screens[0].country==='UAE'); check(parsed.receivedAt==='2026-10-19T13:21:00.000Z');
check(parsed.resizedBy === 'CMS coordinator');
for (const resizedBy of [undefined, null, '', '   ', 'A'.repeat(121)]) {
  assert.throws(() => parseCmsPayload({ ...base, resizedBy }, inventory), /Prepared by/i);
  checks++;
}
check(parseCmsPayload({ ...base, resizedBy: '  New preparer  ' }, inventory).resizedBy === 'New preparer');
const duplicateSource = {
  ...parsed, campaignName: 'Original campaign', missingReceivedAt: parsed.receivedAt, scheduledAt: parsed.receivedAt,
  approvedBy: 'Approver', resizedBy: 'Designer', remarks: 'Old remarks', internalNotes: 'Old notes',
  videoUrl: 'https://media.example.test/old.mp4', contentAssetId: 'request-video', requestNotes: 'Client request', withdrawn: true,
  screens: [{ ...parsed.screens[0], network: 'Online', scheduling: 'Scheduled', playback: 'Verified', checkedAt: parsed.receivedAt, remarks: 'Old result' }],
};
const sourceSnapshot = structuredClone(duplicateSource);
const duplicate = duplicateCmsPayload(duplicateSource);
assert.deepEqual(duplicate, { ...cmsEmptyDetails, contentName: parsed.contentName, campaignName: 'Original campaign', category: parsed.category, screens: parsed.screens });
checks++;
check(duplicate.screens[0] !== duplicateSource.screens[0]);
assert.deepEqual(duplicateSource, sourceSnapshot);
checks++;
check(parseCmsPayload({ ...duplicate, receivedAt: base.receivedAt, playbackStart: base.playbackStart, playbackEnd: base.playbackEnd, resizedBy: 'Duplicate preparer' }, inventory).screens[0].scheduling === 'Pending');

// A duplicate preserves all selected screen IDs at the record limit and starts each screen's results fresh.
const largeInventory = [...inventory.slice(0, 3), ...Array.from({ length: cmsScreenLimit }, (_, index) => ({
  id: `screen-${String(index).padStart(3, '0')}`, type: 'screen', name: `Screen ${String(index).padStart(3, '0')}`, parentId: 'l',
}))];
const largeSource = parseCmsPayload({ ...duplicateSource, screens: largeInventory.slice(3).map((screen, index) => ({
  ...duplicateSource.screens[0], screenId: screen.id, network: index % 2 ? 'Offline' : 'Online',
  scheduling: index % 2 ? 'Failed' : 'Scheduled', playback: index % 2 ? 'Issue' : 'Verified',
})) }, largeInventory);
const largeSourceSnapshot = structuredClone(largeSource);
const largeDuplicate = duplicateCmsPayload(largeSource);
assert.deepEqual(largeDuplicate.screens.map(row => row.screenId), largeSource.screens.map(row => row.screenId));
checks++;
check(largeDuplicate.screens.length === cmsScreenLimit && largeDuplicate.screens.every((row, index) =>
  row !== largeSource.screens[index] && row.network === 'Not checked' && row.scheduling === 'Pending' &&
  row.playback === 'Not verified' && row.checkedAt === '' && row.remarks === ''));
largeDuplicate.screens[0].remarks = 'New result only';
assert.deepEqual(largeSource, largeSourceSnapshot);
checks++;

const legacySource = { ...duplicateSource };
delete legacySource.videoUrl;
check(duplicateCmsPayload(legacySource).videoUrl === '');

// Required dates must be entered again. New per-screen results are subject to ordinary CMS validation.
const receivedAt = '2026-12-18T09:00:00+04:00';
assert.throws(() => parseCmsPayload(duplicate, inventory), /received date and time/i);
checks++;
assert.throws(() => parseCmsPayload({ ...duplicate, receivedAt }, inventory), /playback start date/i);
checks++;
const duplicateWithDates = { ...duplicate, receivedAt, playbackStart: '2026-12-20', playbackEnd: '2026-12-31' };
assert.throws(() => parseCmsPayload(duplicateWithDates, inventory), /Prepared by/i);
checks++;
const readyDuplicate = { ...duplicateWithDates, resizedBy: 'Duplicate preparer' };
for (const change of [{ contentName: '' }, { category: '' }, { playbackStart: '' }, { playbackEnd: '2026-12-19' }]) {
  assert.throws(() => parseCmsPayload({ ...readyDuplicate, ...change }, inventory));
  checks++;
}
check(parseCmsPayload({...readyDuplicate, playbackEnd: ''}, inventory).playbackEnd === '');
check(parseCmsPayload({ ...largeDuplicate, receivedAt, playbackStart: readyDuplicate.playbackStart, playbackEnd: readyDuplicate.playbackEnd, resizedBy: readyDuplicate.resizedBy }, largeInventory).screens.length === cmsScreenLimit);
const scheduledScreen = { ...readyDuplicate.screens[0], network: 'Online', scheduling: 'Scheduled' };
assert.throws(() => parseCmsPayload({ ...readyDuplicate, screens: [scheduledScreen] }, inventory), /scheduling completion date and time/i);
checks++;
const scheduledAt = '2026-12-19T14:00:00+04:00';
const verifiedScreen = { ...scheduledScreen, playback: 'Verified' };
assert.throws(() => parseCmsPayload({ ...readyDuplicate, scheduledAt, screens: [verifiedScreen] }, inventory), /verification time/i);
checks++;
const newResult = parseCmsPayload({ ...readyDuplicate, scheduledAt, screens: [{
  ...verifiedScreen, checkedAt: '2026-12-20T10:00:00+04:00', remarks: 'New verification',
}] }, inventory);
check(newResult.scheduledAt === '2026-12-19T10:00:00.000Z' && newResult.screens[0].network === 'Online' &&
  newResult.screens[0].scheduling === 'Scheduled' && newResult.screens[0].playback === 'Verified' &&
  newResult.screens[0].checkedAt === '2026-12-20T06:00:00.000Z' && newResult.screens[0].remarks === 'New verification');
assert.deepEqual(duplicateSource, sourceSnapshot);
checks++;

rejects({contentName:''}); rejects({category:''}); rejects({receivedAt:'2026-02-31T12:00:00Z'}); rejects({receivedAt:'2026-10-19T17:21'}); rejects({playbackStart:'2026-02-30'}); rejects({playbackEnd:'2026-10-01'}); rejects({missingReceivedAt:'2026-10-01T00:00:00Z'}); rejects({screens:[]}); rejects({screens:[base.screens[0],base.screens[0]]}); rejects({screens:Array(cmsScreenLimit+1).fill(base.screens[0])});
// A missing end is canonicalized for both new and historical records, while any provided date is validated.
for (const missingEnd of ['', undefined, null]) {
  check(parseCmsPayload({...base, playbackEnd:missingEnd},inventory).playbackEnd==='');
  check(cmsPlaybackEndLabel(missingEnd)==='No end date');
  rejects({playbackStart:missingEnd,playbackEnd:''});
}
for (const invalidEnd of [' ', '2026-02-30', '2026-11-31', '9999-01-01', '2026-10-23', false, 0, {}, []]) rejects({playbackEnd:invalidEnd});
check(parseCmsPayload({...base,playbackEnd:base.playbackStart},inventory).playbackEnd===base.playbackStart);
check(cmsPlaybackEndLabel(base.playbackEnd)===base.playbackEnd);
const ongoing=parseCmsPayload({...base,playbackEnd:''},inventory);
check(parseCmsPayload({...ongoing,playbackEnd:base.playbackEnd},[],ongoing).playbackEnd===base.playbackEnd);
check(parseCmsPayload({...parsed,playbackEnd:''},[],parsed).playbackEnd==='');
// Inheritance is dynamic, while an explicit date or open end survives default changes.
const screenEnd = '2026-11-30';
const extended = parseCmsPayload({...base,screens:[{...base.screens[0],playbackEndOverride:screenEnd}]},inventory);
check(extended.screens[0].playbackEndOverride===screenEnd);
check(cmsScreenPlaybackEnd(extended,extended.screens[0])===screenEnd && cmsLatestPlaybackEnd(extended)===screenEnd);
check(cmsLatestPlaybackEnd({...extended,playbackEnd:'2026-12-31'})===screenEnd);
const indefinite = parseCmsPayload({...base,screens:[{...base.screens[0],playbackEndOverride:''}]},inventory);
check(indefinite.screens[0].playbackEndOverride==='' && cmsLatestPlaybackEnd(indefinite)==='');
check(cmsLatestPlaybackEnd({...extended,screens:[extended.screens[0],parsed.screens[0]]})===screenEnd);
check(cmsLatestPlaybackEnd({...extended,screens:[extended.screens[0],indefinite.screens[0]]})==='');
check(cmsLatestPlaybackEnd({...extended,playbackEnd:'',screens:[extended.screens[0]]})===screenEnd);
const inherited = parseCmsPayload({...extended,screens:[{...extended.screens[0],playbackEndOverride:undefined}]},[],extended);
check(!Object.hasOwn(inherited.screens[0],'playbackEndOverride') && cmsLatestPlaybackEnd(inherited)===base.playbackEnd);
check(cmsLatestPlaybackEnd({...inherited,playbackEnd:'2026-12-31'})==='2026-12-31');
check(!Object.hasOwn(duplicateCmsPayload(extended).screens[0],'playbackEndOverride'));
for(const bad of [null, false, 0, [], {}, ' ', '2026-02-30', '2026-10-23', '9999-01-01']) rejects({screens:[{...base.screens[0],playbackEndOverride:bad}]});
check(parseCmsPayload({...base,screens:[{...base.screens[0],playbackEndOverride:base.playbackStart}]},inventory).screens[0].playbackEndOverride===base.playbackStart);
assert.throws(()=>parseCmsPayload({...extended,playbackStart:'2026-12-01',playbackEnd:'2026-12-31'},[],extended),/screen playback end/i);
checks++;
for(const key of ['network','scheduling','playback']) rejects({screens:[{...base.screens[0],[key]:'Unknown'}]});
rejects({screens:[{...base.screens[0],playback:'Verified'}]}); rejects({screens:[{...base.screens[0],scheduling:'Scheduled'}]}); rejects({internalNotes:'bad\u0000text'}); rejects({contentName:'x'.repeat(161)}); rejects({screens:[{...base.screens[0],remarks:'x'.repeat(301)}]});
for (const invalid of ['\uD800', '\uDFFF', 'broken\uD800text', '\u001f']) {
  rejects({ contentName:`Campaign ${invalid}` });
  rejects({ screens:[{...base.screens[0],remarks:invalid}] });
}
const validUnicode = 'دبي 東京 😀';
const unicodePayload = parseCmsPayload({...base, contentName:validUnicode, screens:[{...base.screens[0],remarks:validUnicode}]},inventory);
check(unicodePayload.contentName===validUnicode && unicodePayload.screens[0].remarks===validUnicode);
const legacyUnicode = 'Campaign\u0085name';
check(parseCmsPayload({...base, contentName:legacyUnicode},inventory).contentName===legacyUnicode);
check(parseCmsPayload({...base,scheduledAt:'2026-10-22T14:26:00+04:00',screens:[{...base.screens[0],network:'Offline',scheduling:'Scheduled',playback:'Verified',checkedAt:'2026-10-25T15:00:00+04:00'}]},inventory).screens[0].playback==='Verified');
check(parseCmsPayload(base,[],parsed).screens[0].screenName==='Popup');
const legacyBlankNames = parseCmsPayload(base,inventory.map(item=>({...item,name:''})));
for (const currentInventory of [[], inventory]) {
  const updatedLegacy = parseCmsPayload({...legacyBlankNames,contentName:'Edited legacy campaign'},currentInventory,legacyBlankNames);
  check(updatedLegacy.contentName==='Edited legacy campaign');
  assert.deepEqual(updatedLegacy.screens,legacyBlankNames.screens);
  check(['screenName','location','region','country'].every(key=>updatedLegacy.screens[0][key]===''));
}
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
const legacyStopped = {...parsed,cancellation:{reason:'Client replaced the campaign',cancelledAt:base.receivedAt,cancelledBy:'admin@example.test'}};
check(cmsRecordWithdrawn(legacyStopped));
check(!('cancellation' in duplicateCmsPayload(legacyStopped)));
check(!('cancellation' in parseCmsPayload({...base,cancellation:legacyStopped.cancellation},inventory)));
check(!cmsRecordWithdrawn(parsed) && cmsRecordWithdrawn({...parsed,withdrawn:true}));
check(cmsScreenPeriodStatus(parsed,parsed.screens[0],'2026-10-23')==='Upcoming');
check(cmsScreenPeriodStatus(parsed,parsed.screens[0],'2026-10-24')==='Active');
check(cmsScreenPeriodStatus(parsed,parsed.screens[0],'2026-11-12')==='Active');
check(cmsScreenPeriodStatus(parsed,parsed.screens[0],'2026-11-13')==='Expired');
check(cmsScreenPeriodStatus(parsed,{playbackEndOverride:'2026-11-20'},'2026-11-13')==='Active');
check(cmsScreenPeriodStatus(parsed,{playbackEndOverride:''},'2030-01-01')==='Active');
check(cmsScreenPeriodStatus(parsed,{playbackEndOverride:''},'2026-10-23')==='Upcoming');
check(cmsScreenPeriodStatus(legacyStopped,legacyStopped.screens[0],'2026-11-13')===undefined);
check(cmsScreenPeriodStatus({...parsed,withdrawn:true},parsed.screens[0],'2026-11-13')===undefined);
check(cmsScreenPeriodStatus({...parsed,playbackStart:''},parsed.screens[0],'2026-11-13')===undefined);
check(cmsScreenPeriodStatus(parsed,{playbackEndOverride:'2026-10-23'},'2026-11-13')===undefined);
check(cmsScreenPeriodStatus(parsed,{playbackEndOverride:'2026-02-31'},'2026-11-13')===undefined);
for(const network of ['Online','Offline','Unstable','Not checked']) for(const playback of ['Verified','Not verified','Issue','Not applicable']) {
  check(cmsScreenPeriodStatus(parsed,{...parsed.screens[0],network,playback},'2026-11-13')==='Expired');
}
for(const [utc,day] of [
 ['2026-11-10T19:59:59.999Z','2026-11-10'],
 ['2026-11-10T20:00:00.000Z','2026-11-11'],
 ['2026-12-31T20:00:00.000Z','2027-01-01'],
 ['2028-02-28T20:00:00.000Z','2028-02-29'],
 ['2028-02-29T20:00:00.000Z','2028-03-01']
]) check(cmsPlaybackDay(new Date(utc))===day);
console.log(checks+' CMS validation and screen selection checks passed.');
