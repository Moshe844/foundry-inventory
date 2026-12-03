'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
// On live, the business reconciliation job metered its work against the two
// adversarial certification businesses while the check ran. Usage rows do not
// cascade, so the check's cleanup failed and left both businesses behind. The
// cleanup must remove them even when a worker is writing a usage row for one of
// them at that moment, and must leave every other business's usage alone.
test('adversarial cleanup removes its businesses while a worker is still metering them',{timeout:180000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),{openPostgres}=require('../../src/db/postgres');
 const db=openPostgres(cluster.connectionString),worker=openPostgres(cluster.connectionString);
 t.after(async()=>{await Promise.all([db.close(),worker.close()]);await cluster.stop();});
 await require('../../src/db/migrate-postgres').migratePostgres(db);
 const auth=require('../../src/domain/postgres-auth-service'),metrics=require('../../src/commercial/resource-metrics');
 const {removeCertificationBusinesses}=require('../../scripts/certify-adversarial-postgres');
 const make=label=>auth.createBusiness(db,{name:'Owner '+label,businessName:label+' '+randomUUID(),email:'cert-'+randomUUID()+'@example.test',password:'Cert-'+randomUUID()+'!'});
 const a=await make('Certification A'),b=await make('Certification B'),other=await make('Customer');
 const meter=owner=>metrics.measure(db,{runtimeKind:'worker',operation:'system.reconcile-business',scope:{accountId:owner.accountId,workspaceId:owner.workspaceId}},()=>db.query('SELECT 1'));
 for(const owner of [a,b,other])await meter(owner);
 const usage=async owners=>Number((await db.query('SELECT count(*) AS n FROM commercial_resource_measurements WHERE workspace_id=ANY($1::text[]) OR account_id=ANY($2::text[])',
  [owners.map(o=>o.workspaceId),owners.map(o=>o.accountId)])).rows[0].n);
 assert.equal(await usage([a,b]),2,'The fixture meters both certification businesses');
 // The previous cleanup deleted the businesses straight away and failed here.
 await assert.rejects(db.transaction(async c=>{
  await c.query('UPDATE accounts SET last_workspace_id=NULL WHERE id=ANY($1::text[])',[[a.accountId,b.accountId]]);
  await c.query('DELETE FROM workspaces WHERE id=ANY($1::text[])',[[a.workspaceId,b.workspaceId]]);
 },{isolation:'READ COMMITTED'}),{code:'23503',constraint:'commercial_resource_measurements_workspace_id_fkey'});

 // A worker is part-way through writing another usage row for business A.
 let commit;const inserted=new Promise(resolve=>{commit=resolve;});let wrote;const written=new Promise(resolve=>{wrote=resolve;});
 const meteringWorker=worker.transaction(async c=>{
  await c.query(`INSERT INTO commercial_resource_measurements(id,account_id,workspace_id,resource_id,runtime_kind,operation,started_at,finished_at,
   elapsed_microseconds,database_microseconds,database_queries,attribution,outcome) VALUES($1,$2,$3,'local:worker','worker','system.reconcile-business',now(),now(),1,1,1,'TENANT','COMPLETED')`,
   ['resource_'+randomUUID(),a.accountId,a.workspaceId]);
  wrote();await inserted;},{isolation:'READ COMMITTED'});
 await written;
 const cleanup=removeCertificationBusinesses(db,{accountIds:[a.accountId,b.accountId],workspaceIds:[a.workspaceId,b.workspaceId]});
 await new Promise(resolve=>setTimeout(resolve,500));commit();
 await Promise.all([meteringWorker,cleanup]);

 const left=(await db.query(`SELECT (SELECT count(*) FROM workspaces WHERE id=ANY($1::text[]))::int AS businesses,
  (SELECT count(*) FROM accounts WHERE id=ANY($2::text[]))::int AS accounts`,[[a.workspaceId,b.workspaceId],[a.accountId,b.accountId]])).rows[0];
 assert.deepEqual(left,{businesses:0,accounts:0},'Both certification businesses and accounts are gone');
 assert.equal(await usage([a,b]),0,'No usage row still points at them');
 assert.equal(await usage([other]),1,'Other businesses keep their usage');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM workspaces WHERE id=$1',[other.workspaceId])).rows[0].n,1);

 // A usage row written after the cleanup committed is refused instead of leaving a dangling business.
 await meter(a);assert.equal(await usage([a]),0);
 await removeCertificationBusinesses(db,{accountIds:[],workspaceIds:[]});
 t.diagnostic(JSON.stringify({removedWhileMetered:true,otherUsageKept:true,paidCalls:0}));
});
