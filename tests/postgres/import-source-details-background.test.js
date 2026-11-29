'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
// Writing each row's extra source columns inside the stock batches was about 13% of
// the database work of a 150,000-row import. Big imports now save them in a
// background step right after the stock commits, with exactly the same records;
// small imports still save them inline.
test('big imports save imported details in a background step with the same records; small imports save them inline',{timeout:300000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});await require('../../src/db/migrate-postgres').migratePostgres(db);
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Owner',businessName:'Background details',email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()});
 const ctx={workspaceId:owner.workspaceId,actorId:owner.userId},imports=require('../../src/imports/postgres-service'),details=require('../../src/imports/source-details'),queue=require('../../src/operations/postgres-job-queue');
 const csv=(n,tag)=>[['Name','SKU','Location','Qty','Source tag','Pallet tag'],...Array.from({length:n},(_,i)=>['Detail product '+tag+' '+i,'DET-'+tag+'-'+i,'Detail room',0,'Note '+i,'Pack '+i%7])].map(r=>r.join(',')).join('\n');
 const run=async(n,tag)=>{const plan=await imports.analyse(db,ctx,{text:csv(n,tag),allowModel:false});assert.equal(plan.recordsValid,n);await imports.approve(db,ctx,plan.id,plan.integrityHash);
  const result=await imports.execute(db,ctx,plan.id);assert(result.verified);return {plan,result};};
 const saved=async importId=>(await db.query(`SELECT s.code,f.location_id,f.attributes::jsonb AS attributes FROM catalog_source_facts f JOIN skus s ON s.id=f.sku_id
  WHERE f.workspace_id=$1 AND f.source_import_id=$2 AND f.attributes IS NOT NULL ORDER BY f.source_row`,[ctx.workspaceId,importId])).rows;
 const detailJobs=async()=>(await db.query("SELECT id FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.save-source-details'",[ctx.workspaceId])).rows;

 const small=await run(12,'small');
 assert.equal((await saved(small.plan.id)).length,12,'a small import saves its details inline');
 assert.equal(small.result.importedDetails,undefined);assert.equal((await detailJobs()).length,0);

 const big=await run(5000,'big');
 assert.equal(big.result.importedDetails.state,'QUEUED');
 assert.equal((await saved(big.plan.id)).length,0,'the stock batches no longer write the details');
 const job=await queue.get(db,big.result.importedDetails.jobId,ctx.workspaceId);assert.equal(job.kind,'import.save-source-details');assert.equal(job.status,'PENDING');
 // The real worker handler runs it on the maintenance lane and records the outcome.
 const handler=require('../../src/operations/postgres-runtime-handlers').create()[job.kind];assert.equal(handler.workerLane,'maintenance');
 await queue.processOne(db,{[job.kind]:handler},{owner:'source-details-fixture'});const done=await queue.get(db,job.id,ctx.workspaceId);
 assert.equal(done.status,'COMPLETED');assert.deepEqual(done.result,{state:'COMPLETE',saved:10000});
 const rows=await saved(big.plan.id),location=(await db.query("SELECT id FROM locations WHERE workspace_id=$1 AND name='Detail room'",[ctx.workspaceId])).rows[0].id;
 assert.equal(rows.length,5000);
 assert.deepEqual(rows[42],{code:'DET-big-42',location_id:location,attributes:{'Source tag':'Note 42','Pallet tag':'Pack 0'}});
 assert.deepEqual(rows.map(r=>r.attributes['Source tag']),Array.from({length:5000},(_,i)=>'Note '+i),'every row keeps its own details, in source order');
 // The same shape as an inline save: one compact record per source row and position.
 assert.deepEqual((await saved(small.plan.id))[3],{code:'DET-small-3',location_id:location,attributes:{'Source tag':'Note 3','Pallet tag':'Pack 3'}});
 // Re-running after a retry or a lost lease changes nothing.
 assert.deepEqual(await details.run(job,db),{state:'COMPLETE',saved:10000});assert.equal((await saved(big.plan.id)).length,5000);
 // An import that is not verified and succeeded saves nothing.
 assert.deepEqual(await details.run({...job,payload:{...job.payload,executionId:'missing'}},db),{state:'NOT_REQUIRED',saved:0});
});
