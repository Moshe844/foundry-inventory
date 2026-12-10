'use strict';
process.env.NODE_ENV='test';
// Historical filename: new subscribers now use the hosted business agent.
// Native SDK and restricted-browser compatibility have separate real-SDK tests.
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
test('a fresh subscriber uses the default hosted worker, current inventory and ordinary credits without an identity allowlist',{timeout:180000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 const keys=['STOCKCHIEF_RUNTIME_ENV','STOCKCHIEF_CODEX_PILOT','STOCKCHIEF_CODEX_PILOT_WORKSPACES','STOCKCHIEF_CODEX_PILOT_EMAILS','FOUNDRY_DATABASE_URL','STOCKCHIEF_CODEX_CUSTOMER_ACCESS','STOCKCHIEF_STAGING_CERTIFICATION_FUNDING_WORKSPACE','STOCKCHIEF_AI_METER'],old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));let runtime;
 t.after(async()=>{await runtime?.stop();for(const[k,v]of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await db.close();await cluster.stop();});
 await require('../../src/db/migrate-postgres').migratePostgres(db);
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'New subscriber',businessName:'Fresh subscriber '+randomUUID(),email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()}),ctx={workspaceId:owner.workspaceId,actorId:owner.userId};
 const offer=(await db.query("SELECT id FROM commercial_plan_versions WHERE plan_id='starter' AND status='ACTIVE' ORDER BY version_number DESC LIMIT 1")).rows[0];
 await db.query("INSERT INTO account_subscriptions(id,account_id,plan_id,plan_version_id,status,billing_interval,source) VALUES($1,$2,'starter',$3,'COMP','CUSTOM','OFFLINE_TEST')",[randomUUID(),owner.accountId,offer.id]);
 process.env.STOCKCHIEF_RUNTIME_ENV='staging';process.env.STOCKCHIEF_CODEX_CUSTOMER_ACCESS='1';process.env.STOCKCHIEF_AI_METER='credits';process.env.STOCKCHIEF_CODEX_PILOT='0';delete process.env.STOCKCHIEF_CODEX_PILOT_WORKSPACES;delete process.env.STOCKCHIEF_CODEX_PILOT_EMAILS;process.env.FOUNDRY_DATABASE_URL=cluster.connectionString;
 const sponsor=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Cost fixture',businessName:'Installation budget fixture '+randomUUID(),email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()});
 await db.query("INSERT INTO stockchief_runtime.codex_pilots(workspace_id,enabled,authorized_actor_ids,approved_by,period_ends_at,ceiling_micro_usd,approval_reference,stopped) VALUES($1,true,$2::jsonb,$3,now()+interval '1 hour',1000000,'OFFLINE_FIXED_APPROVAL',false)",[sponsor.workspaceId,JSON.stringify([sponsor.userId]),sponsor.userId]);process.env.STOCKCHIEF_STAGING_CERTIFICATION_FUNDING_WORKSPACE=sponsor.workspaceId;
 await require('../../scripts/environment-agent-demo/run-pilot').seedPrices(db);
 const pilot=require('../../src/assistant/postgres-codex-pilot'),store=require('../../src/assistant/postgres-goal-store');
 const started=await pilot.start(db,ctx,'Create a product named First subscriber product with SKU FIRST-SUBSCRIBER, then verify how many products and physical units are recorded.');
 assert.equal((await store.get(db,ctx,started.goalId)).checkpoint.runtime,'hosted-business','Exercise the default customer route, with no forced legacy runtime');
 let calls=0,stage=0;const errors=[],{PRICED_MODEL,pricedUsage}=require('../helpers/postgres-model-fixture');
 const decision=(action,extra={})=>({action,progress:'Reading current recorded inventory.',query:'',steps:[],answer:'',evidence:[],...extra});
 const provider={name:'anthropic',model:PRICED_MODEL,async complete(request){calls++;if(request.schemaName==='stockchief_adaptive_verification')return{usage:pricedUsage(),data:{complete:true,grounded:true,reason:''}};
  assert.equal(request.schemaName,'stockchief_adaptive_goal');const data=[decision('discover',{query:'catalog.create_item'}),decision('operate',{steps:[{capability:'catalog.create_item',arguments:[{name:'search',value:'First subscriber product'},{name:'baseCode',value:'FIRST-SUBSCRIBER'}],dependsOn:[]}]}),decision('discover',{query:'read.inventory_summary'}),decision('operate',{steps:[{capability:'read.inventory_summary',arguments:[],dependsOn:[]}]}),decision('finish',{answer:'One active product is recorded, with zero physical units on hand.',evidence:[1]})][stage++];assert(data,'No unbounded model loop');return{usage:pricedUsage(),data};}};
 const businessHandler=require('../../src/operations/postgres-runtime-handlers').create(undefined,{aiProvider:provider})['assistant.run-goal'];
 runtime=await require('../../src/assistant/postgres-hosted-read-worker').start(db,{businessHandler,concurrency:1,intervalMs:20,onError:error=>errors.push(error),runtime:{apiKey:'FAKE'}});
 const wait=async(states)=>{for(const deadline=Date.now()+15000;Date.now()<deadline;){const goal=await store.get(db,ctx,started.goalId);if(states.includes(goal.status))return goal;await new Promise(resolve=>setTimeout(resolve,20));}assert.fail('Hosted request did not reach '+states.join(', ')+': '+errors.map(e=>e.message).join('; '));};
 const pending=await wait(['WAITING_APPROVAL','BLOCKED']);assert.equal(pending.status,'WAITING_APPROVAL',JSON.stringify(pending.checkpoint));assert.equal((await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,0,'The agent cannot approve its own product creation');
 const proposalId=pending.checkpoint.waiting.proposalIds[0];assert(proposalId);
 // This disposable fixture represents the owner's explicit individual approval.
 await require('../../src/assistant/postgres-service').executeProposal(db,ctx,proposalId);const ready=await require('../../src/assistant/postgres-goal-resume').refresh(db,ctx,started.goalId);assert.equal(ready.status,'READY');await store.enqueue(db,ready);runtime.wake();
 const done=await wait(['COMPLETED','BLOCKED']);assert.equal(done.status,'COMPLETED',JSON.stringify({answer:done.answer,checkpoint:done.checkpoint,errors:errors.map(e=>e.message)}));assert.equal(calls,6);assert.deepEqual(errors,[]);await runtime.stop();
 assert.match(done.answer,/One active product/);assert.match(done.answer,/zero physical units/);
 const evidence=done.checkpoint.observations.find(o=>o.capability==='read.inventory_summary');assert(evidence);assert.equal(evidence.result.rows[0].products,1);assert.equal(evidence.result.rows[0].onHand,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM stockchief_runtime.assistant_action_proposals WHERE workspace_id=$1 AND status='EXECUTED'",[ctx.workspaceId])).rows[0].n,1);
 for(const table of ['movements'])assert.equal((await db.query('SELECT count(*) AS n FROM '+table+' WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,'0');
 const credits=await require('../../src/commercial/entitlements').meterState(db,{accountId:owner.accountId,workspaceId:owner.workspaceId},'ai_work_credits');
 const receipts=(await db.query("SELECT units,status FROM commercial_usage_events WHERE account_id=$1 AND workspace_id=$2 AND meter='ai_work_credits' ORDER BY occurred_at,id",[owner.accountId,ctx.workspaceId])).rows;
 assert(receipts.length>0);assert(receipts.every(r=>r.status==='COMMITTED'&&Number(r.units)>0));assert.equal(credits.used,receipts.reduce((n,r)=>n+Number(r.units),0));assert.equal(credits.reserved,0);
 assert.equal((await db.query('SELECT admission_kind FROM stockchief_runtime.codex_pilots WHERE workspace_id=$1',[owner.workspaceId])).rows[0].admission_kind,'COMMERCIAL');assert.equal(await pilot.view(db,ctx),null);
 t.diagnostic(JSON.stringify({freshAutomaticCommercialEnrollment:true,defaultHostedWorker:true,currentInventoryVerified:true,ordinaryCreditsUsed:credits.used,identityAllowlistEntries:0,providerCalls:calls,paidCalls:0,approvedProducts:1,unapprovedProducts:0,stockMovements:0}));
});
