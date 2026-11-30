'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
// On live, a million-row upload kept the one-CPU worker busy long enough for a
// database connection to time out. The reading job treated that one failed
// lease renewal as a lost lease and gave the whole upload up after 27 seconds.
test('a reading job rides out lease renewals that briefly cannot reach the database, and still stops when the lease is really gone',{timeout:180000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});await require('../../src/db/migrate-postgres').migratePostgres(db);
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Owner',businessName:'Lease hiccup',email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()});
 const ctx={workspaceId:owner.workspaceId,actorId:owner.userId},imports=require('../../src/imports/postgres-service'),uploads=require('../../src/imports/postgres-source-uploads'),jobs=require('../../src/operations/postgres-job-queue');
 const native=require('../../src/operations/postgres-runtime-handlers').create({})['import.analyse-source'],analyse=imports.analyse;
 const csv=tag=>'Name,SKU,Quantity\n'+Array.from({length:1307},(_,i)=>`Hiccup ${tag} ${i},HIC-${tag}-${i},0`).join('\n');
 // Hold the preview part-way, long enough for both lease renewers to tick.
 let holdMs=0;imports.analyse=(database,c,input)=>analyse(database,c,{...input,onProgress:async value=>{await input.onProgress?.(value);if(value.processedRows===500&&holdMs)await new Promise(r=>setTimeout(r,holdMs));}});
 t.after(()=>{imports.analyse=analyse;});
 let failing=0,refused=0;const renewal=sql=>/SET lease_expires_at = \$3/.test(sql);
 const flaky={...db,query:(sql,values)=>{if(renewal(sql)&&failing>0){failing-=1;refused+=1;return Promise.reject(Object.assign(new Error('Connection terminated due to connection timeout'),{code:'ECONNRESET'}));}return db.query(sql,values);}};
 const read=async tag=>{const saved=await uploads.enqueue(db,ctx,{text:csv(tag),requestKey:randomUUID(),allowModel:false});return {saved,run:jobs.processOne(flaky,{'import.analyse-source':native},{owner:'hiccup-'+tag})};};

 // Renewals fail for several seconds while the preview is held: the job keeps its lease and finishes.
 holdMs=7000;const first=await read('a');await new Promise(r=>setTimeout(r,300));failing=4;
 const done=await first.run;assert(refused>=2,'renewals were refused: '+refused);
 assert.equal(done.status,'COMPLETED',JSON.stringify(done.lastError));
 const plan=await imports.get(db,ctx.workspaceId,done.result.planId);assert.equal(plan.recordsValid,1307);assert.equal(plan.recordsInvalid,0);
 const shown=await uploads.get(db,ctx.workspaceId,first.saved.id);assert.equal(shown.status,'READY');assert.equal(shown.processedRows,1307);

 // A lease that has really expired still ends the attempt, and nothing is saved.
 failing=0;holdMs=4000;const second=await read('b');
 for(let i=0;i<50;i++){const row=(await db.query("SELECT status FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.analyse-source' AND status='RUNNING'",[ctx.workspaceId])).rows[0];if(row)break;await new Promise(r=>setTimeout(r,100));}
 await new Promise(r=>setTimeout(r,800));await db.query("UPDATE stockchief_runtime.jobs SET lease_expires_at=0 WHERE workspace_id=$1 AND kind='import.analyse-source' AND status='RUNNING'",[ctx.workspaceId]);
 await second.run.catch(()=>{});
 assert.equal((await db.query('SELECT plan_id FROM import_source_uploads WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,second.saved.id])).rows[0].plan_id,null);
 assert.equal((await db.query('SELECT count(*)::int n FROM import_plans WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,1,'only the first file became a preview');
});
