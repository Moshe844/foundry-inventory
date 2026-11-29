'use strict';const test=require('node:test'),assert=require('node:assert/strict'),{createCanvas}=require('@napi-rs/canvas'),images=require('../../src/imports/image-table');
const {GlobalFonts}=require('@napi-rs/canvas'),{readFileSync}=require('node:fs'),{resolve}=require('node:path');
// Use identical source glyphs on CI and Windows; keep exact source-value assertions.
assert.ok(GlobalFonts.register(readFileSync(resolve(__dirname,'../../src/web/public/fonts/inter-latin.woff2')),'ImageQualityFixture'));

for(const [cellValue,cellConfidence,expected] of [['7',96,'7'],['4',38,'2']])test('conflicting numeric OCR reads retain review evidence and select the stronger source: '+cellValue+'/'+cellConfidence,async()=>{
 const canvas=createCanvas(900,220);canvas.getContext('2d').fillStyle='#fff';canvas.getContext('2d').fillRect(0,0,900,220);
 const word=(text,x,y,width=70)=>({text,confidence:96,bbox:{x0:x,y0:y,x1:x+width,y1:y+20}});
 const header=[word('SKU',30,20),word('Product name',200,20,150),word('Quantity',600,20,90)];
 const responses=[
  [...header,word('FIXTURE-ROW',30,90,125),word('Canvas liner',200,90,140),word('7',600,90,15)],
  header,
  [word('FIXTURE-ROW',15,39,125)],
  [word('2',15,39,15)],
  [{...word(cellValue,10,10,20),confidence:cellConfidence}]
 ];
 const worker={async setParameters(){},async recognize(){assert(responses.length,'Unexpected additional OCR read');return {data:{blocks:[{paragraphs:[{lines:[{words:responses.shift()}]}]}]}};}};
 const table=await images.readStructuredTable(canvas,worker);
 assert.equal(table.rows[0].cells[2],expected);
 assert.deepEqual(table.rows[0].problems.find(p=>p.code==='image_number_uncertain')?.readings,['7','2',cellValue]);
 assert.equal(responses.length,0,'A numeric disagreement must re-read its source cell');
});
test('a light eighteen-pixel table retains names and eight unfamiliar SKU rows',{timeout:60000},async()=>{
 const c=createCanvas(1180,350),x=c.getContext('2d');x.fillStyle='white';x.fillRect(0,0,c.width,c.height);x.fillStyle='#111';x.font='18px Arial';const cols=[20,210,790,990],headers=['SKU','Product name','Qty on hand','Unit cost'];headers.forEach((h,i)=>x.fillText(h,cols[i],30));const names=['Blue fitting','Green connector','Small adapter','Large bracket','Round washer','Steel screw','Desk shelf','Mouse mat XL'];for(let i=0;i<8;i++)['SCN-'+String(i+17),names[i],String(7+i*9),(3.25+i*.5).toFixed(2)].forEach((v,j)=>x.fillText(v,cols[j],65+i*34));
 const source=await images.parse(c.toBuffer('image/png')),sheet=source.sheets[0],map=require('../../src/imports/fields').guessMappings(sheet.columns,sheet.rows).mappings;assert.equal(sheet.rows.length,8);assert.notEqual(map.name,undefined);assert.notEqual(map.quantity,undefined);for(let i=0;i<8;i++){assert.equal(sheet.rows[i].cells[map.code],'SCN-'+String(i+17));assert.equal(sheet.rows[i].cells[map.name],names[i]);assert.equal(sheet.rows[i].cells[map.quantity],String(7+i*9));}
});
test('tiny images and blank unreadable scans produce an actionable rejection',{timeout:60000},async()=>{const c=createCanvas(110,42);await assert.rejects(images.parse(c.toBuffer('image/png')),/too small/);const blank=createCanvas(900,500);blank.getContext('2d').fillStyle='white';blank.getContext('2d').fillRect(0,0,900,500);await assert.rejects(images.parse(blank.toBuffer('image/png')),/read.*table|blurry|read.*rows/);});
test('OCR preserves sparse integer business columns in different table orders, including zeroes',{timeout:120000},async()=>{
 const headings={name:'Product name',code:'SKU',quantity:'Quantity',reorderPoint:'Minimum stock',targetStock:'Target stock',safetyStock:'Safety stock',leadTimeDays:'Lead time',unitCost:'Unit cost'},source=[{name:'Canvas liner',code:'OCR-LINER-24',quantity:'7',reorderPoint:'0',targetStock:'8',safetyStock:'0',leadTimeDays:'2',unitCost:'1.10'},{name:'Packing clip',code:'OCR-CLIP-58',quantity:'0',reorderPoint:'1',targetStock:'9',safetyStock:'1',leadTimeDays:'3',unitCost:'0.00'},{name:'Folding case',code:'OCR-CASE-93',quantity:'12',reorderPoint:'2',targetStock:'10',safetyStock:'0',leadTimeDays:'4',unitCost:'1.50'}];
 for(const order of [['code','name','quantity','reorderPoint','targetStock','safetyStock','leadTimeDays','unitCost'],['name','code','leadTimeDays','quantity','targetStock','reorderPoint','unitCost','safetyStock']]){
  const canvas=createCanvas(1920,460),c=canvas.getContext('2d'),starts=[30,300,680,850,1040,1240,1430,1660];c.fillStyle='white';c.fillRect(0,0,canvas.width,canvas.height);c.fillStyle='#172c40';c.font='22px ImageQualityFixture';order.forEach((field,i)=>c.fillText(headings[field],starts[i],45));source.forEach((row,index)=>order.forEach((field,i)=>c.fillText(row[field],starts[i],108+index*70)));
  const parsed=await images.parse(canvas.toBuffer('image/png')),sheet=parsed.sheets[0],mapping=require('../../src/imports/fields').guessMappings(sheet.columns,sheet.rows).mappings;assert.equal(sheet.rows.length,3);
  source.forEach((expected,i)=>{for(const field of Object.keys(headings)){assert.notEqual(mapping[field],undefined,field+' must remain mapped');assert.equal(sheet.rows[i].cells[mapping[field]],expected[field],field+' must retain its actual source value');}});
 }
});
