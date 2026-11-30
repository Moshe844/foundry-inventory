'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
// Live, 2026-11-30: deleting a 1,000,000-SKU inventory never got past planning.
// Planning reads every table that can refer to the inventory, including whole
// tables other businesses write to, and it ran as one SERIALIZABLE transaction
// for minutes. Ordinary serializable work by another business that committed
// meanwhile (reading the closing inventory row, writing its own SKUs) cancelled
// it with 40001 on every retry. This drives the real owner-console deletion while
// such a transaction commits in the middle of planning and of the final step.
test('owner-console deletion finishes while other businesses keep committing serializable work',{timeout:300000},async t=>{
 const oldEnvironment=process.env.STOCKCHIEF_RUNTIME_ENV,oldAdmins=process.env.STOCKCHIEF_COMMERCIAL_ADMIN_EMAILS;process.env.STOCKCHIEF_RUNTIME_ENV='staging';
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{process.env.STOCKCHIEF_RUNTIME_ENV=oldEnvironment;if(oldAdmins===undefined)delete process.env.STOCKCHIEF_COMMERCIAL_ADMIN_EMAILS;else process.env.STOCKCHIEF_COMMERCIAL_ADMIN_EMAILS=oldAdmins;await db.close();await cluster.stop();});
 await require('../../src/db/migrate-postgres').migratePostgres(db);
 const auth=require('../../src/domain/postgres-auth-service'),access=require('../../src/domain/postgres-account-access'),deletion=require('../../src/domain/postgres-developer-accounts'),mfa=require('../../src/platform-owner/auth');
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),places=require('../../src/domain/postgres-location-service');
 const password='OwnerAccess!'+randomUUID(),actors={};
 for(const name of ['owner','customer','other']){const actor=await auth.createBusiness(db,{name,businessName:name+' business',email:randomUUID()+'@example.test',password,timeZone:'America/New_York'});actors[name]=actor;await db.query("INSERT INTO account_subscriptions(id,account_id,plan_id,status,billing_interval,source) VALUES($1,$2,'growth','COMP','CUSTOM','OFFLINE_TEST')",[randomUUID(),actor.accountId]);}
 process.env.STOCKCHIEF_COMMERCIAL_ADMIN_EMAILS=actors.owner.email;
 const pending=await mfa.start(db,{email:actors.owner.email,password,ip:'isolated-test'}),challenge=await mfa.challenge(db,pending.challenge);assert((await mfa.verify(db,pending.challenge,mfa.codeAt(mfa.unseal(challenge.sealed_secret),Math.floor(Date.now()/30000)),pending.passwordVersion)).accountId);
 const stocked=async(actor,count)=>{const ctx={workspaceId:actor.workspaceId,actorId:actor.userId},place=await places.createLocation(db,ctx,{name:'Shelf',kind:'warehouse'});
  for(let i=0;i<count;i++){const item=await catalog.createItem(db,ctx,{name:'Product '+i,baseCode:'P'+i+'-'+randomUUID().slice(0,6),trackingMode:'quantity'});await engine.receive(db,ctx,{skuId:item.skuIds[0],locationId:place.id,quantity:i+1,idempotencyKey:'stock-'+i});}};
 await stocked(actors.customer,8);await stocked(actors.other,4);
 const counts=async workspaceId=>(await db.query(`SELECT (SELECT count(*)::int FROM items WHERE workspace_id=$1) items,(SELECT count(*)::int FROM skus WHERE workspace_id=$1) skus,
  (SELECT count(*)::int FROM movements WHERE workspace_id=$1) movements,(SELECT coalesce(sum(on_hand),0)::int FROM balances WHERE workspace_id=$1) units`,[workspaceId])).rows[0];
 const otherBefore=await counts(actors.other.workspaceId);
 await access.change(db,actors.owner.accountId,actors.customer.accountId,{action:'disable',revision:0,reason:'Isolated concurrent deletion verification.',confirmed:'yes',confirmEmail:actors.customer.email,requestKey:randomUUID()});
 const review=await deletion.review(db,actors.owner.accountId,actors.customer.email,{platformOwner:true});assert.equal(review.canDelete,true,review.blockers.join(' '));
 process.env.STOCKCHIEF_RUNTIME_ENV='production';
 const requested=await deletion.queue(db,actors.owner.accountId,{email:actors.customer.email,confirmEmail:actors.customer.email,password,confirmed:'yes',reviewHash:review.reviewHash,reason:'Remove an inventory while others keep working.',requestKey:randomUUID()},{platformOwner:true});

 // Another business's ordinary serializable work: it reads the closing inventory's
 // row (as a page or job does) and changes its own SKUs, which the cross-business
 // link check reads. It commits while the deletion's planning transaction is open.
 let commits=0;
 const otherBusinessWork=()=>db.transaction(async c=>{
  await c.query('SELECT deletion_requested_at FROM workspaces WHERE id=$1',[actors.customer.workspaceId]);
  await c.query('UPDATE skus SET code=code WHERE workspace_id=$1',[actors.other.workspaceId]);
  commits++;});
 // Every attempt of every planning transaction meets that commit at its first
 // cross-business check, the way steady live traffic did.
 const busy=new Proxy(db,{get(target,prop){
  if(prop==='transaction')return(fn,settings)=>target.transaction(c=>{let met=false;
   return fn({...c,query:async(sql,values)=>{if(!met&&typeof sql==='string'&&sql.includes('IS DISTINCT FROM')){met=true;await otherBusinessWork();}return c.query(sql,values);}});},settings);
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}});

 const result=await deletion.execute(busy,requested.requestId,{purge:{batchRows:3}});
 assert.equal(result.signInAccountRemoved,true);
 assert(commits>=2,'Another business committed during planning and during the final step ('+commits+')');
 assert.deepEqual(await counts(actors.customer.workspaceId),{items:0,skus:0,movements:0,units:0});
 assert.equal((await db.query('SELECT 1 FROM workspaces WHERE id=$1',[actors.customer.workspaceId])).rows.length,0);
 assert.equal((await db.query('SELECT 1 FROM accounts WHERE id=$1',[actors.customer.accountId])).rows.length,0);
 assert.deepEqual(await counts(actors.other.workspaceId),otherBefore,'Another owner keeps every record');
 assert.equal((await db.query("SELECT status FROM developer_account_deletions WHERE id=$1",[requested.requestId])).rows[0].status,'COMPLETED');
 t.diagnostic(JSON.stringify({actualPostgreSQL:true,concurrentSerializableCommits:commits,deleted:true,otherOwnerUntouched:true}));
});
