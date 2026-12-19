import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {build} from 'esbuild';
import sharp from 'sharp';
const out=path.resolve('.server-runtime/screen-details-pdf');fs.mkdirSync(out,{recursive:true});
await build({stdin:{contents:'export {renderScreenDetailsPdf} from "./lib/screen-details-pdf"; export {runWithWorkspace} from "./lib/client-workspace";',resolveDir:process.cwd(),loader:'ts'},outfile:path.join(out,'renderer.cjs'),bundle:true,platform:'node',format:'cjs',external:['pdfkit','sharp']});
const {renderScreenDetailsPdf,runWithWorkspace}=createRequire(import.meta.url)(path.join(out,'renderer.cjs'));
const portrait=await sharp({create:{width:400,height:900,channels:3,background:'#eec795'}}).webp().toBuffer();
const landscape=await sharp({create:{width:1200,height:400,channels:3,background:'#97badd'}}).png().toBuffer();
const base={id:'00000000-0000-4000-8000-000000000001',name:'Example Mall - Animation Table',screenType:'LCD',location:'Example Mall',region:'Dubai',country:'United Arab Emirates',hardware:{mediaPlayer:{model:'LCD shared player',cmsSoftware:'Onsign'},lcd:{tv_model:'QM32R',tv_size:'32',manufactured_by:'Samsung',installed_by:'PIXCOM'},ledDisplay:{manufacturer:'HIDDEN-LED-FIELD',resolution:'9999 x 9999'}},ppm:{ppmDate:'2026-11-03',overallStatus:'Follow-up',brightness_colour:'Fail',final_playback:'Pass',findings:'Colour mismatch.\nInspect the upper display.',correctiveAction:'Review colour calibration.'},locationDetails:{address:'Unit 10',contact_name:'Demo Contact',working_hours:'10:00–22:00',access_notes:'Arrange access ahead of the visit.'},screenPhotos:[{label:'Screen front',bytes:portrait},{label:'Connection diagram',bytes:landscape}],locationPhotos:[{label:'Store entrance',bytes:landscape}],includeLocationPhotos:false};
const wall={...base,screenType:'Video Wall',hardware:{mediaPlayer:{model:'Wall shared player'},video_wall:{display_qty:'25',resolution:'3840 × 2160',total_width_mm:'6500',total_height_mm:'3750'}}};
const cases=[
 ['lcd',{...base,hardware:{...base.hardware,lcd:{...base.hardware.lcd,resolution:'1920 × 1080'}}}],
 ['led',{...base,screenType:'LED',hardware:{ledDisplay:{manufacturer:'LED Brand',resolution:'2000 × 800',playback_resolution:'1920 × 1080',width_mm:'5100',height_mm:'2100',total_sqm:'10.71',pixelPitch:'2.5',dimensions:'DO-NOT-EXPORT-DERIVED'},ledController:{brand:'Novastar'},mediaPlayer:{model:'P388'},powerNetwork:{networkSwitch:'Aruba'}}}],
 ['wall',{...wall,hardware:{...wall.hardware,video_wall:{...wall.hardware.video_wall,playback_resolution:'5760 × 2160'}}}],
 ['legacy-wall',{...wall,screenPhotos:[]}],
 ['legacy-lcd',{...base,hardware:{lcd:base.hardware.lcd},screenPhotos:[]}],
 ['unknown',{...base,screenType:null,screenPhotos:[],locationPhotos:[]}],
 ['with-location',{...base,includeLocationPhotos:true}],
 ['missing',{...base,screenPhotos:[{label:'Missing file',bytes:null},{label:'Unreadable photo',bytes:Buffer.from('invalid')}],locationPhotos:[],includeLocationPhotos:true}],
 ['long',{...base,id:'long-'+ 'W'.repeat(220)+'-ID-END',name:'Long screen name '.repeat(10),ppm:{...base.ppm,findings:'Detail line\n'.repeat(300)+'FINDINGS-END',correctiveAction:'W'.repeat(3990)+'ACTION-END'},locationDetails:{access_notes:'Access detail\n'.repeat(140)+'ACCESS-END'}}],
 ['multiline-heading',{...base,name:'NAME-START'+'\n'.repeat(58)+'NAME-END',location:'LOCATION-START'+'\n'.repeat(48)+'LOCATION-END',screenPhotos:[]}],
 ['oversized-heading',{...base,name:'NAME-START '+'ក'.repeat(450)+' NAME-END',screenPhotos:[]}],
 ['multiline-id',{...base,id:'ID'+'\n'.repeat(240)+'ID-END',screenPhotos:[]}],
 ['wide-caption',{...base,screenPhotos:[],locationPhotos:[{label:'\u{10FFFD}'.repeat(40),bytes:landscape},{label:'Second location photo',bytes:portrait}],includeLocationPhotos:true}],
 ['wide-footer',{...base,screenPhotos:[]},'ក'.repeat(116)+'END'],
 ['many-photos',{...base,screenPhotos:Array.from({length:8},(_,i)=>({label:'Screen photo '+(i+1),bytes:i%2?portrait:landscape})),locationPhotos:Array.from({length:5},(_,i)=>({label:'Store photo '+(i+1),bytes:portrait})),includeLocationPhotos:true}],
];
for(const [name,data,clientName] of cases){const pdf=await runWithWorkspace({id:'sephora',name:clientName||'Sephora'},()=>renderScreenDetailsPdf(data,new Date('2026-11-03T12:00:00Z')));assert.ok(pdf.subarray(0,4).toString()==='%PDF');fs.writeFileSync(path.join(out,name+'.pdf'),pdf);}
execFileSync(process.env.PDF_TEST_PYTHON||'python',['-c',String.raw`import sys
from pathlib import Path
import pdfplumber
from pypdf import PdfReader
root=Path(sys.argv[1])
for name in ['lcd','led','wall','legacy-wall','legacy-lcd','unknown','with-location','missing','long','multiline-heading','oversized-heading','multiline-id','wide-caption','wide-footer','many-photos']:
 reader=PdfReader(root/(name+'.pdf')); text='\n'.join(p.extract_text() or '' for p in reader.pages)
 assert 'SCREEN DETAILS REPORT' in text and 'PPM inspection' in text and 'Location details' in text
 assert 'HIDDEN-LED-FIELD' not in text and 'DO-NOT-EXPORT-DERIVED' not in text
 assert 'Submitted' not in text and 'Entered in main system' not in text
 fonts={str(font.get_object().get('/BaseFont','')) for page in reader.pages for font in page['/Resources']['/Font'].get_object().values()}
 assert any('Outfit' in font and 'Regular' in font for font in fonts),fonts
 assert any('Outfit' in font and 'SemiBold' in font for font in fonts),fonts
 if name=='lcd':
  assert 'LCD TV' in text and 'QM32R' in text and 'Samsung' in text and 'LED display' not in text and 'Video Wall' not in text
  assert 'Playback resolution (px)\n1920 × 1080' in text.split('LCD TV',1)[0]
  assert text.count('1920 × 1080')==1
 if name in ['lcd','wall']:
  assert text.index('LCD TV' if name=='lcd' else 'Video Wall') < text.index('Media player') < text.index('PPM inspection')
  assert ('LCD shared player' if name=='lcd' else 'Wall shared player') in text
 if name=='legacy-lcd': assert 'Playback resolution (px)\nNot recorded' in text and 'Media player' in text
 if name=='led':
  for expected in ['LED display','Sending card & controller','Media player','Power & network','5100','2100','10.71']: assert expected in text,expected
  assert 'LCD TV' not in text
  summary,details=text.split('LED display',1)
  assert 'Screen resolution (px)\n2000 × 800' in summary
  assert 'Playback resolution (px) 1920 × 1080' in details and text.count('1920 × 1080')==1
  assert text.count('2000 × 800')==1 and text.count('Screen resolution (px)')==1
 if name in ['wall','legacy-wall']:
  assert '6500' in text and '3750' in text and 'LCD TV' not in text and 'LED display' not in text
  expected='5760 × 2160' if name=='wall' else 'Not recorded'
  assert 'Playback resolution (px)\n'+expected in reader.pages[0].extract_text()
  assert text.count('Playback resolution (px)')==1
  assert 'Resolution per display (px)' in text and text.count('3840 × 2160')==1
  assert text.count('5760 × 2160')==(1 if name=='wall' else 0)
 if name=='unknown': assert 'Not specified' in text and 'No screen photos added.' in text and 'LCD TV' not in text
 if name=='with-location': assert 'Store entrance' in text and 'Location photos (1)' in text
 elif name!='many-photos': assert 'Store entrance' not in text
 if name=='missing': assert text.count('Photo unavailable.')==2 and 'No location photos added.' in text
 if name=='long':
  for expected in ['ID-END','FINDINGS-END','ACTION-END','ACCESS-END','(continued)']: assert expected in text.replace('\n',''),expected
 if name in ['multiline-heading','oversized-heading']:
  for expected in ['NAME-START','NAME-END']: assert expected in text,expected
  if name=='multiline-heading': assert 'LOCATION-STARTLOCATION-END' in ''.join(text.split())
  else:
   original = [str(operands[1]['/ActualText']) for page in reader.pages for operands,operator in page.get_contents().operations
     if operator==b'BDC' and len(operands)==2 and isinstance(operands[1],dict) and '/ActualText' in operands[1]]
   assert ''.join(original).count('ក')==450
 if name=='multiline-id': assert 'ID-END' in text and 'Screen information (continued)' in text
 if name=='wide-footer': assert str(reader.metadata['/Author'].get_object()).count('ក')==116
 if name=='wide-caption':
  original = [str(operands[1]['/ActualText']) for page in reader.pages for operands,operator in page.get_contents().operations
    if operator==b'BDC' and len(operands)==2 and isinstance(operands[1],dict) and '/ActualText' in operands[1]]
  assert ''.join(original).count(chr(0x10FFFD))==40
 if name=='many-photos':
  for i in range(1,9): assert 'Screen photo '+str(i) in text
  for i in range(1,6): assert 'Store photo '+str(i) in text
 with pdfplumber.open(root/(name+'.pdf')) as pdf:
  if name not in ['oversized-heading','multiline-id']:
   first_words=pdf.pages[0].extract_words()
   id_label=next(w for w in first_words if w['text']=='ID')
   type_label=next(w for w in first_words if w['text']=='type')
   assert abs(id_label['top']-type_label['top'])<1 and type_label['x0']-id_label['x0']>200,(name,'summary columns')
  if name=='wide-caption':
   photo_page=pdf.pages[-1]
   caption_words=[w for w in photo_page.extract_words() if w['text'].startswith('[U+10FFFD]')]
   boxes=[curve for curve in photo_page.curves if curve['width']>500 and curve['height']>100]
   assert len(caption_words)>2 and len(boxes)==2 and len(photo_page.images)==2
   assert max(w['bottom'] for w in caption_words)<boxes[0]['top'], 'caption and image box overlap'
  for i,page in enumerate(pdf.pages):
   assert 'Page '+str(i+1)+' of '+str(len(pdf.pages)) in (page.extract_text() or '')
   assert '16:00 GST' in (page.extract_text() or '')
   for word in page.extract_words():
    assert word['x0']>=41 and word['x1']<=page.width-41,(name,i,word)
    assert word['bottom']<=page.height-10,(name,i,'out of page',word)
    if word['top']<page.height-45: assert word['bottom']<=page.height-65,(name,i,word)
   for image in page.images:
    if image['top']>90:
     assert abs(image['width']/image['height']-image['srcsize'][0]/image['srcsize'][1])<.01,(name,'photo aspect ratio')
     assert image['bottom']<=page.height-66,(name,'photo footer overlap')
 print(name+': contents, pagination, margins and photo proportions passed ('+str(len(reader.pages))+' pages)')
`,out],{stdio:'inherit'});
console.log('Screen details PDF regression checks passed.');
