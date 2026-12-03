'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,createHash}=require('node:crypto');
test('device document pickers expose Files without media filters and Android-style Excel uploads retain exact previews',{timeout:240000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser,csrf}=f;
 const agent='Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
 for(const route of ['/imports','/onboarding','/ask']){
  const page=await browser.get(route).set('User-Agent',agent).expect(200),inputs=[...page.text.matchAll(/<input\b[^>]*\btype="file"[^>]*>/g)].map(m=>m[0]).filter(tag=>tag.includes('data-device-file-picker'));
  assert(inputs.length>0,route+' must expose its native document picker');
  if(route==='/imports'){assert.match(page.text,/data-browse-document>Browse files<\/button>/);assert.match(page.text,/document-file-picker\.js/);const fallback=page.text.match(/<input\b[^>]*data-document-fallback[^>]*>/)?.[0];assert(fallback);assert.match(fallback,/application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/);assert.doesNotMatch(fallback,/image\/|video\/|\bcapture\s*=/);assert.match(fallback,/\bhidden\b/);assert.doesNotMatch(fallback,/\bname\s*=/);}
  for(const input of inputs)assert.doesNotMatch(input,/\b(?:accept|capture|webkitdirectory)\s*(?:=|>)/,route+' must not steer document selection into a media-only or directory picker');
 }
 const XLSX=require('xlsx'),book=XLSX.utils.book_new(),code='DL-'+randomUUID().slice(0,8);
 XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['Name','SKU','Quantity','Location'],['Android Downloads product',code,0,'Dispatch']]),'Inventory');
 const bytes=XLSX.write(book,{type:'buffer',bookType:'xlsx'}),before=(await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n;
 const imports=require('../../src/imports/postgres-service'),original=imports.analyse;
 // Deterministic headers do not need a model. Explicitly prohibit model work
 // in this synthetic upload test even if a developer has provider credentials.
 imports.analyse=(database,context,input)=>original(database,context,{...input,allowModel:false,provider:null});
 try{
  for(const mime of ['application/octet-stream','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']){
   const page=await browser.get('/imports').expect(200),response=await browser.post('/imports').set('User-Agent',agent).set('Accept','application/json')
    .field('_csrf',csrf(page.text)).field('uploadKey',randomUUID()).attach('file',bytes,{filename:'Android Downloads.xlsx',contentType:mime}).expect(202);
   assert.match(response.body.location,/^\/imports\/uploads\/upl_/);
   const uploads=require('../../src/imports/postgres-source-uploads'),saved=await uploads.get(db,ctx.workspaceId,response.body.location.split('/').at(-1));
   assert.equal(saved.sourceName,'Android Downloads.xlsx');
   const handler=require('../../src/operations/postgres-runtime-handlers').create({})['import.analyse-source'];
   const done=await require('../../src/operations/postgres-job-queue').processOne(db,{'import.analyse-source':handler},{owner:'synthetic-android-upload',kinds:['import.analyse-source']});
   assert.equal(done.status,'COMPLETED',JSON.stringify(done.lastError));
   const preview=await imports.get(db,ctx.workspaceId,done.result.planId);assert.equal(preview.recordsDetected,1);assert.equal(preview.recordsInvalid,0);assert.equal(preview.approvalStatus,'AWAITING_APPROVAL');assert.equal(preview.sourceHash,createHash('sha256').update(bytes).digest('hex'));
   const originalBytes=(await db.query('SELECT source_content FROM import_source_snapshots WHERE workspace_id=$1 AND import_id=$2',[ctx.workspaceId,preview.id])).rows[0].source_content;assert.deepEqual(originalBytes,bytes);
  }
 }finally{imports.analyse=original;}
 assert.equal((await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,before,'upload and preview do not silently create products');
 t.diagnostic(JSON.stringify({renderedAndroidUserAgentControls:true,genericMimeExcel:true,officialExcelMime:true,sourceBytesPreserved:true,approvalRequired:true,nativeAndroidPickerRequiresDeviceReadback:true,paidCalls:0}));
});
