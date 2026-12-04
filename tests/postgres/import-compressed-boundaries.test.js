'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),zlib=require('node:zlib'),crypto=require('node:crypto'),{EventEmitter}=require('node:events');
test('compressed HTTP uploads preserve bytes and CSRF, refuse malformed streams and retain a genuine 429 under memory pressure',{timeout:180000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser}=f;await f.subscribe('pro');
 const original=Buffer.from('Product,SKU,Location,Quantity\n'+'Copper elbow,CE-050,Main Warehouse,140\n'.repeat(5000)),packed=zlib.gzipSync(original);
 const page=await browser.get('/imports').expect(200),csrf=f.csrf(page.text);
 const post=(bytes,{token=csrf,key='valid',encoding='gzip',length=original.length}={})=>{
  let request=browser.post('/imports').set('Accept','application/json');if(token)request=request.field('_csrf',token);
  return request.field('uploadKey',key).field('fileEncoding',encoding).field('fileBytes',String(length)).attach('file',bytes,{filename:'Compressed source.csv',contentType:'text/csv'});
 };
 await post(packed,{token:'wrong',key:'csrf-refusal'}).expect(403);
 await post(packed.subarray(0,packed.length-10),{key:'truncated'}).expect(400);
 await post(packed,{key:'size-refusal',length:original.length-1}).expect(400);
 assert.equal((await db.query('SELECT count(*)::int n FROM import_source_uploads WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,0);
 const multipart=require('../../src/web/multipart'),held=new EventEmitter(),complete=multipart.admitExpanded(held,multipart.DEFAULT_LIMIT-4096,multipart.DEFAULT_LIMIT);assert.equal(typeof complete,'function');
 try{const blocked=await post(packed,{key:'memory-refusal'}).expect(429);assert.equal(blocked.body.error.code,'rate_limited');}
 finally{held.emit('close');complete();}
 const accepted=await post(packed).expect(202);assert.match(accepted.body.location,/^\/imports\/uploads\/upl_/);
 const saved=(await db.query('SELECT source_content,source_hash,source_bytes FROM import_source_uploads WHERE workspace_id=$1',[ctx.workspaceId])).rows;
 assert.equal(saved.length,1);assert.deepEqual(saved[0].source_content,original);assert.equal(saved[0].source_hash,crypto.createHash('sha256').update(original).digest('hex'));assert.equal(Number(saved[0].source_bytes),original.length);
 // Rejection and persistence both finish their expansion leases, so another
 // request can use the full extra-memory budget without a leaked reservation.
 const free=new EventEmitter(),done=multipart.admitExpanded(free,multipart.DEFAULT_LIMIT,multipart.DEFAULT_LIMIT);assert.equal(typeof done,'function');done();free.emit('finish');
 assert.equal((await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,1,'File intake does not create inventory');
});
