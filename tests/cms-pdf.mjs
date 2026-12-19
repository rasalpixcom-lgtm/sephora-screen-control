import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
const root=process.cwd(), out=path.resolve('.server-runtime/cms-pdf-regression');
fs.mkdirSync(out,{recursive:true});
const bundle=path.join(out,'renderer.cjs');
await build({stdin:{contents:'export {renderCmsPdf} from "./lib/cms-pdf";',resolveDir:root,loader:'ts'},outfile:bundle,platform:'node',format:'cjs',bundle:true,external:['pdfkit','sharp']});
const {renderCmsPdf}=createRequire(import.meta.url)(bundle);
const now='2026-10-31T12:00:00Z';
const screen={screenId:'s',screenName:'W'.repeat(80),location:'W'.repeat(80),region:'W'.repeat(80),country:'W'.repeat(80),network:'Online',scheduling:'Scheduled',playback:'Verified',checkedAt:now,remarks:'W'.repeat(300)};
const payload={contentName:'W'.repeat(160),campaignName:'W'.repeat(160),category:'W'.repeat(100),receivedAt:now,missingReceivedAt:now,scheduledAt:now,playbackStart:'2026-10-31',playbackEnd:'2026-11-30',approvedBy:'W'.repeat(120),resizedBy:'W'.repeat(120),remarks:'W'.repeat(600),internalNotes:'PRIVATE-NOTE-DO-NOT-EXPORT',videoUrl:'https://media.example.test/ad.mp4?token=fixture',screens:[screen]};
const image=fs.readFileSync('public/led-display-sample.webp');
const legacy={...payload};delete legacy.videoUrl;
for(const [name,data,picture] of [['boundary',payload,image],['legacy',legacy,null],['many',{...payload,contentName:'Layout regression',screens:Array.from({length:70},(_,i)=>({...screen,screenId:'s'+i,screenName:'Screen '+String(i+1).padStart(3,'0'),remarks:''}))},image]])fs.writeFileSync(path.join(out,name+'.pdf'),await renderCmsPdf(data,picture,'CMS-REGRESSION',now,true));
const summaryPayload={...payload,contentName:'November campaign',campaignName:'Regional campaign',category:'Animation table',approvedBy:'Client approver',resizedBy:'CMS team',remarks:'',screens:['Online','Online','Offline','Unstable','Not checked'].map((network,i)=>({...screen,screenId:'summary-'+i,screenName:'Screen '+(i+1),location:'Example store',region:'Dubai',country:'United Arab Emirates',network,scheduling:i<3?'Scheduled':'Pending',playback:i<2?'Verified':'Not verified',remarks:''}))};
for(const [name,data] of [['summary',summaryPayload],['unchecked',{...summaryPayload,screens:[{...summaryPayload.screens[0],network:'Not checked',scheduling:'Pending',playback:'Not verified'}]}],['failed',{...summaryPayload,screens:[summaryPayload.screens[0],{...summaryPayload.screens[1],scheduling:'Failed',playback:'Not verified'}]}],['max-counts',{...summaryPayload,screens:Array.from({length:500},(_,i)=>({...summaryPayload.screens[0],screenId:'max-'+i,screenName:'Screen '+(i+1)}))}]])fs.writeFileSync(path.join(out,name+'.pdf'),await renderCmsPdf(data,image,'CMS-SUMMARY',now,true));
fs.writeFileSync(path.join(out,'filtered.pdf'),await renderCmsPdf({...summaryPayload,screens:[summaryPayload.screens[2]]},image,'CMS-FILTERED',now,true,{description:'Network: Offline | Search: Example store',total:5,schedulingTimeLabel:'Scheduling recorded'}));
const openEnded={...summaryPayload,playbackEnd:''};
fs.writeFileSync(path.join(out,'open-ended-preview.pdf'),await renderCmsPdf(openEnded,image,'CMS-OPEN-ENDED',now,true));
fs.writeFileSync(path.join(out,'open-ended-finalized.pdf'),await renderCmsPdf(openEnded,null,'CMS-OPEN-ENDED / R1',now));
fs.writeFileSync(path.join(out,'open-ended-filtered.pdf'),await renderCmsPdf({...openEnded,screens:[openEnded.screens[2]]},image,'CMS-OPEN-ENDED',now,true,{description:'Network: Offline | Search: Example store',total:5,schedulingTimeLabel:'Scheduling recorded'}));
const missingEnd={...openEnded};delete missingEnd.playbackEnd;
fs.writeFileSync(path.join(out,'open-ended-legacy.pdf'),await renderCmsPdf(missingEnd,null,'CMS-OPEN-ENDED',now,true));
fs.writeFileSync(path.join(out,'open-ended-null.pdf'),await renderCmsPdf({...openEnded,playbackEnd:null},null,'CMS-OPEN-ENDED',now,true));
fs.writeFileSync(path.join(out,'request-notes.pdf'),await renderCmsPdf({
  ...summaryPayload, requestNotes:'Client rotation instructions.\nCall the store before playback.', remarks:'Staff scheduling remarks.',
},image,'CMS-REQUEST-NOTES',now,true));
const thaiPlace = 'สยามราชธานี'.repeat(7).slice(0,80);
const fallbackPlace = '\u{10330}'.repeat(40);
fs.writeFileSync(path.join(out,'inventory-unicode.pdf'),await renderCmsPdf({
  ...summaryPayload, screens: [
    {...summaryPayload.screens[0],screenName:'Thai inventory fixture',country:thaiPlace,region:thaiPlace},
    {...summaryPayload.screens[1],screenName:'Tall fallback fixture',country:fallbackPlace,region:fallbackPlace},
    {...summaryPayload.screens[2],screenName:'After tall fixture',country:'Oman',region:'Muscat'},
  ],
},null,'CMS-UNICODE-INVENTORY',now,true));
const screenEnds={...summaryPayload,screens:summaryPayload.screens.map((row,i)=>({
  ...row,...(i===1?{playbackEndOverride:'2026-11-15'}:i===2?{playbackEndOverride:'2026-12-10'}:i===3?{playbackEndOverride:''}:{}),
}))};
const screenEndSelection={description:'Network: Online',total:screenEnds.screens.length,schedulingTimeLabel:'Scheduling recorded',campaignPlaybackEnd:{latestEnd:'',differingScreens:3}};
const fixedScreenEnds={...openEnded,screens:openEnded.screens.map((row,i)=>({...row,playbackEndOverride:i===2?'2026-12-10':'2026-11-15'}))};
const afterDefaultEnd='2026-11-30T20:00:00Z'; // 1 December in GST.
for (const [name,data,picture,time,draft,selection] of [
  ['screen-ends-preview',screenEnds,image,afterDefaultEnd,true],
  ['screen-ends-finalized',fixedScreenEnds,null,afterDefaultEnd,false],
  ['screen-ends-filtered',{...screenEnds,screens:[screenEnds.screens[0]]},image,afterDefaultEnd,true,screenEndSelection],
  ['screen-ends-last-day',screenEnds,image,'2026-11-30T19:59:59Z',true],
  ['screen-ends-upcoming',screenEnds,image,'2026-10-30T19:59:59Z',true],
  ['screen-ends-boundary',{...payload,screens:[{...screen,playbackEndOverride:''}]},image,now,true],
  ['screen-ends-tall',{...summaryPayload,screens:[
    {...summaryPayload.screens[0],screenName:'Tall screen end fixture',country:fallbackPlace,region:fallbackPlace,playbackEndOverride:'2026-12-10',remarks:'Original screen remark.'},
    {...summaryPayload.screens[1],screenName:'After tall screen end fixture'},
  ]},null,now,true],
  ['screen-ends-max',{...summaryPayload,screens:Array.from({length:500},(_,i)=>({...summaryPayload.screens[0],screenId:'end-'+i,screenName:'Screen '+String(i+1).padStart(3,'0'),...(i===499?{playbackEndOverride:'2026-12-10'}:{})}))},null,now,true],
]) fs.writeFileSync(path.join(out,name+'.pdf'),await renderCmsPdf(data,picture,'CMS-SCREEN-ENDS',time,draft,selection));
fs.writeFileSync(path.join(out,'screen-ends-same-default.pdf'),await renderCmsPdf({...summaryPayload,screens:summaryPayload.screens.map(row=>({...row,playbackEndOverride:summaryPayload.playbackEnd}))},image,'CMS-SUMMARY',now,true));
// An expired, offline and unverified screen retains both of those results next to its date status.
fs.writeFileSync(path.join(out,'inherited-expired.pdf'),await renderCmsPdf({...summaryPayload,screens:[summaryPayload.screens[2]]},image,'CMS-INHERITED',afterDefaultEnd,true));
fs.writeFileSync(path.join(out,'inherited-upcoming.pdf'),await renderCmsPdf({...openEnded,screens:[summaryPayload.screens[2]]},image,'CMS-INHERITED','2026-10-30T19:59:59Z',true));
const python=process.env.PDF_TEST_PYTHON||'python';
execFileSync(python,['-c',String.raw`import sys
from pathlib import Path
import pdfplumber
from pypdf import PdfReader
root=Path(sys.argv[1])
for name in ['boundary','legacy','many','summary','unchecked','failed','max-counts','filtered','request-notes','inventory-unicode','open-ended-preview','open-ended-finalized','open-ended-filtered','open-ended-legacy','open-ended-null']:
 r=PdfReader(root/(name+'.pdf'))
 text=''.join(p.extract_text() or '' for p in r.pages)
 links=[a.get_object().get('/A',{}).get('/URI') for p in r.pages for a in p.get('/Annots',[])]
 assert 'PRIVATE-NOTE-DO-NOT-EXPORT' not in text
 assert 'https://media.example.test' not in text
 assert 'Content status' in text and 'Network status' in text
 assert 'scheduled*' in text and 'playback verified*' in text
 normalized=' '.join(text.split())
 assert 'Until further notice' not in normalized,name
 assert 'Prepared by' in normalized and 'Resized by' not in normalized,name
 if name=='summary': assert 'Prepared by CMS team' in normalized,name
 assert 'Playback end' in normalized and 'Active' in normalized,name
 if name.startswith('open-ended-'):
  assert 'Playback period' in normalized
  assert '31 Oct 2026 to No end date' in normalized,(name, 'open-ended playback period')
  assert '30 Nov 2026' not in normalized
  assert ('DRAFT PREVIEW' in text)==(name!='open-ended-finalized'),name
 else:
  assert '31 Oct 2026 to 30 Nov 2026' in normalized,(name, 'fixed playback period')
  assert 'No end date' not in normalized
 for page in r.pages:
  page_text=page.extract_text() or ''
  for expected in ['* Note:', 'uploaded and scheduled in the CMS.', 'Offline devices must reconnect', 'playback was checked by our support team.', 'Playback period status reflects the dates at report creation.']: assert expected in ' '.join(page_text.split()),(name,expected)
 if name=='legacy': assert not links and 'Watch content video' not in text
 else: assert 'https://media.example.test/ad.mp4?token=fixture' in links and 'Watch content video' in text
 with pdfplumber.open(root/(name+'.pdf')) as pdf:
  summary_page=next(page for page in pdf.pages if 'Content status' in (page.extract_text() or ''))
  summary_words=summary_page.extract_words()
  content=next(w for w,following in zip(summary_words,summary_words[1:])
               if w['text']=='Content' and following['text']=='status' and abs(w['top']-following['top'])<1)
  network=next(w for w in summary_words if w['text']=='Network' and abs(w['top']-content['top'])<1)
  assert network['x0']>content['x0']+200,(name,'summaries are side by side')
  for page in pdf.pages:
   note=next(w for w in page.extract_words() if w['text']=='Note:')
   # Body and table text must stop above the reserved note area.
   body=[w for w in page.extract_words() if w['top']<note['top']-1]
   assert all(w['bottom']<=note['top']-10 for w in body),(name,'body overlaps footer note')
   words=[w for w in page.extract_words() if w['top']<page.height-45]
   for word in words:
    assert word['x0']>=35 and word['x1']<=page.width-35 and word['bottom']<=page.height-54,(name,word)
 if name=='many':
  assert len(r.pages)>1
  for i in range(1,71): assert 'Screen '+str(i).zfill(3) in text
 if name in ['filtered','open-ended-filtered']:
  for expected in ['Filtered screen list: 1 of 5 screens. Network: Offline','Search: Example store','1 screen','0 online','1 offline','0 unstable','Screen 3']: assert expected in text,expected
  assert 'Screen 1' not in text and 'Screen 2' not in text
 if name=='summary':
  for expected in ['5 screens','3 scheduled','2 playback verified','2 online','1 offline','1 unstable','1 not checked']: assert expected in text,expected
 if name=='request-notes':
  for expected in ['Request notes: Client rotation instructions.','Call the store before playback.','Remarks: Staff scheduling remarks.']: assert expected in text,expected
 if name=='inventory-unicode':
  for expected in ['Thai inventory fixture','สยาม','Tall fallback fixture','After tall fixture','Screen result','[U+10330]']: assert expected in normalized,expected
  assert '[U+0E' not in text
 if name=='unchecked':
  for expected in ['1 screen','0 scheduled','0 playback verified','0 online','0 offline','0 unstable','1 not checked']: assert expected in text,expected
 if name=='max-counts':
  for expected in ['500 screens','500 scheduled','500 playback verified','500 online','0 offline','0 unstable']: assert expected in text,expected
 if name in ['boundary','legacy','many','max-counts']: assert 'not checked' not in text
 complete=name in ['boundary','legacy','many','max-counts','inventory-unicode']
 assert ('Scheduling completed 31 Oct 2026, 16:00 GST' if complete else 'Scheduling recorded 31 Oct 2026, 16:00 GST') in text,name
 assert ('Scheduling recorded' if complete else 'Scheduling completed') not in text,name
 print(name+': PDF links, privacy and page boundaries passed')
for name in ['screen-ends-preview','screen-ends-finalized','screen-ends-filtered','screen-ends-last-day','screen-ends-upcoming','screen-ends-boundary','screen-ends-tall','screen-ends-max']:
 r=PdfReader(root/(name+'.pdf'))
 text=''.join(p.extract_text() or '' for p in r.pages)
 normalized=' '.join(text.split())
 assert 'Until further notice' not in normalized,name
 assert 'Prepared by' in normalized and 'Resized by' not in normalized,name
 assert 'Default playback period' in normalized,name
 assert 'Latest campaign screen end' in normalized,name
 assert 'Playback end' in normalized,name
 assert 'PRIVATE-NOTE-DO-NOT-EXPORT' not in text,name
 assert ('DRAFT PREVIEW' in text)==(name!='screen-ends-finalized'),name
 if name in ['screen-ends-preview','screen-ends-last-day','screen-ends-upcoming']:
  assert '31 Oct 2026 to 30 Nov 2026' in normalized and 'No end date. 3 of 5 screens differ from default.' in normalized,name
  statuses={
   'screen-ends-preview':['Expired','Expired','Active','Active','Expired'],
   'screen-ends-last-day':['Active','Expired','Active','Active','Active'],
   'screen-ends-upcoming':['Upcoming']*5,
  }[name]
  for i,(expected,status) in enumerate(zip(['30 Nov 2026','15 Nov 2026','10 Dec 2026','No end date','30 Nov 2026'],statuses),1):
   row=normalized.split(f'Screen {i}',1)[1]
   if i<5: row=row.split(f'Screen {i+1}',1)[0]
   assert expected+' '+status in row,(name,i,row)
 if name=='screen-ends-finalized':
  assert '31 Oct 2026 to No end date' in normalized and '10 Dec 2026. 5 of 5 screens differ from default.' in normalized,name
  assert normalized.count('No end date')==1,name
  assert normalized.count('15 Nov 2026 Expired')==4 and normalized.count('10 Dec 2026 Active')==1,name
 if name=='screen-ends-filtered':
  assert 'Filtered screen list: 1 of 5 screens. Network: Online' in normalized,name
  assert 'No end date. 3 of 5 screens differ from default.' in normalized,name
  assert '30 Nov 2026 Expired' in normalized.split('Screen 1',1)[1],name
  assert 'Screen 2' not in text and 'Screen 3' not in text,name
 if name=='screen-ends-boundary':
  assert len(r.pages)>1 and 'No end date. 1 of 1 screen differs from default.' in normalized,name
  row_remarks=text.rsplit('Remarks:',1)[1].split('* Note:',1)[0]
  assert ''.join(row_remarks.split())=='W'*300,name
 if name=='screen-ends-tall':
  assert 'Screen result' in normalized and 'Tall screen end fixture' in normalized and 'After tall screen end fixture' in normalized,name
  assert 'Playback end: 10 Dec 2026 Active' in normalized and 'Remarks: Original screen remark.' in normalized,name
 if name=='screen-ends-max':
  assert len(r.pages)>1 and '10 Dec 2026. 1 of 500 screens differs from default.' in normalized,name
  for i in range(1,501): assert 'Screen '+str(i).zfill(3) in text,(name,i)
 with pdfplumber.open(root/(name+'.pdf')) as pdf:
  for page in pdf.pages:
   note=next(w for w in page.extract_words() if w['text']=='Note:')
   body=[w for w in page.extract_words() if w['top']<note['top']-1]
   assert all(w['bottom']<=note['top']-10 for w in body),(name,'body overlaps footer note')
   for word in [w for w in page.extract_words() if w['top']<page.height-45]:
    assert word['x0']>=35 and word['x1']<=page.width-35 and word['bottom']<=page.height-54,(name,word)
 print(name+': screen playback dates, selection scope, margins and pagination passed')
for name,end,status in [('inherited-expired','30 Nov 2026','Expired'),('inherited-upcoming','No end date','Upcoming')]:
 with pdfplumber.open(root/(name+'.pdf')) as pdf:
  page=pdf.pages[0]
  text=' '.join((page.extract_text() or '').split())
  assert 'Until further notice' not in text,name
  assert 'Playback period' in text and 'Latest campaign screen end' not in text,name
  assert 'Offline Scheduled Not verified' in text,name
  words=page.extract_words()
  status_word=next(word for word in words if word['text']==status)
  end_word=next(word for word in words if word['text']==end.split()[0] and abs(word['x0']-status_word['x0'])<1 and 0<status_word['top']-word['top']<27)
  assert end_word['bottom']<status_word['top'],(name,'status must appear below the end date')
 print(name+': inherited date and period status retain network and verification results')
with pdfplumber.open(root/'summary.pdf') as original, pdfplumber.open(root/'screen-ends-same-default.pdf') as redundant:
 assert len(original.pages)==len(redundant.pages)
 for a,b in zip(original.pages,redundant.pages):
  assert a.extract_words()==b.extract_words(),'equivalent screen defaults changed report layout'
 print('screen-ends-same-default: equivalent effective dates retain original report layout')
`,out],{stdio:'inherit'});
assert.ok(fs.statSync(path.join(out,'boundary.pdf')).size>0);
console.log('CMS PDF boundary/link regressions passed.');
