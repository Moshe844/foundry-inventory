'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest'),{randomUUID}=require('node:crypto');
const csrf=html=>/name="_csrf" value="([^"]+)"/.exec(html)?.[1];
test('customer progress never transports the growing native journal and retains fresh scope and approval delivery',{timeout:120000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 const keys=['STOCKCHIEF_RUNTIME_ENV','STOCKCHIEF_CODEX_PILOT','STOCKCHIEF_CODEX_PILOT_WORKSPACES','STOCKCHIEF_CODEX_PILOT_EMAILS'];
 const before=Object.fromEntries(keys.map(k=>[k,process.env[k]]));let app;
 t.after(async()=>{if(app)await app.locals.sessionStore.close();for(const [k,v]of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;await db.close();await cluster.stop();});
 await require('../../src/db/migrate-postgres').migratePostgres(db);
 const email=randomUUID()+'@example.test',password='Offline!'+randomUUID();
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Progress owner',businessName:'Testing',email,password});
 const other=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Other owner',businessName:'Other',email:randomUUID()+'@example.test',password});
 const ctx={workspaceId:owner.workspaceId,actorId:owner.userId},pilot=require('../../src/assistant/postgres-codex-pilot'),store=require('../../src/assistant/postgres-goal-store');
 process.env.STOCKCHIEF_RUNTIME_ENV='staging';Object.assign(process.env,(await require('../../scripts/provision-codex-staging').provision(db,{businessName:'Testing',emails:[email]})).environment);
 await db.query("UPDATE stockchief_runtime.codex_pilots SET enabled=true,stopped=false,ceiling_micro_usd=1000000,approval_reference='OFFLINE FAKE ONLY' WHERE workspace_id=$1",[ctx.workspaceId]);
 let fullReads=0;const measured={...db,query:async(sql,...args)=>{if(/SELECT\s+\*\s+FROM\s+stockchief_runtime\.assistant_goals/i.test(sql))fullReads++;return db.query(sql,...args);}};
 const goal=await store.create(db,ctx,'Investigate a customer request while the browser history grows.');
 const secret='PRIVATE_NATIVE_JOURNAL_'+randomUUID();
 await db.query("UPDATE stockchief_runtime.assistant_goals SET checkpoint=checkpoint||$2::jsonb WHERE id=$1",[goal.id,JSON.stringify({runtime:'codex-staging',harness:{candidate:'codex',sequence:0,calls:{},native:{codex:{files:{history:secret+'x'.repeat(2*1024*1024)}}}}})]);
 fullReads=0;const inbox=await pilot.inbox(measured,ctx,goal.id,{progress:true});
 assert.equal(inbox.goal.id,goal.id);assert.deepEqual(inbox.approvals,[]);assert.equal(fullReads,0);
 assert(!JSON.stringify(inbox.goal).includes(secret));assert(Buffer.byteLength(JSON.stringify(inbox.goal))<10000);
 await assert.rejects(pilot.inbox(measured,{workspaceId:other.workspaceId,actorId:other.userId},goal.id,{progress:true}));
 app=require('../../src/postgres-app').createPostgresApp({database:measured,env:'test',sessionSecret:randomUUID(),aiProvider:{complete:async()=>{throw Error('NO_MODEL_CALLS');}}});
 const web=request.agent(app),login=await web.get('/login');await web.post('/login').type('form').send({_csrf:csrf(login.text),email,password});
 fullReads=0;const response=await web.get('/ask/goals/'+goal.id);
 assert.equal(response.status,200);assert.equal(response.body.status,'READY');assert.equal(fullReads,0);
 assert(!JSON.stringify(response.body).includes(secret));assert(Buffer.byteLength(JSON.stringify(response.body))<10000);
 const answered=await store.create(db,ctx,'Read the warehouse record.');
 await db.query(`UPDATE stockchief_runtime.assistant_goals SET status='COMPLETED',answer='The warehouse is recorded.',
   checkpoint=checkpoint||$2::jsonb WHERE id=$1`,[answered.id,JSON.stringify({answerSources:[{href:'/inventory?location=checked-record',kind:'record',label:'Recorded warehouse'}]})]);
 const answeredProgress=await web.get('/ask/goals/'+answered.id).expect(200);
 assert.deepEqual(answeredProgress.body.sources,[{href:'/inventory?location=checked-record',kind:'record',label:'Recorded warehouse'}]);
 const subscribed=await db.query(`INSERT INTO account_subscriptions(id,account_id,plan_id,plan_version_id,status)
   SELECT $1,$2,'growth',id,'ACTIVE' FROM commercial_plan_versions WHERE plan_id='growth' AND status='ACTIVE'`,
   [randomUUID(),owner.accountId]);
 assert.equal(subscribed.rowCount,1);
 const priorAdaptive=process.env.STOCKCHIEF_ADAPTIVE_ASK,priorWorkspaces=process.env.STOCKCHIEF_ADAPTIVE_ASK_WORKSPACES;
 process.env.STOCKCHIEF_ADAPTIVE_ASK='1';process.env.STOCKCHIEF_ADAPTIVE_ASK_WORKSPACES=ctx.workspaceId;
 try{
   const decision=(action,input={})=>({action,progress:'Checking inventory.',query:'',steps:[],answer:'',evidence:[],...input});
   const decisions=[decision('discover',{query:'inventory_summary'}),
     decision('operate',{steps:[{capability:'read.inventory_summary',arguments:[],dependsOn:[]}]}),
     decision('finish',{answer:'No units are recorded.',evidence:[0]})];
   const usage=require('../helpers/postgres-model-fixture'),model={name:'anthropic',model:usage.PRICED_MODEL,
     async complete(req){return {usage:usage.pricedUsage(),data:req.schemaName==='stockchief_adaptive_verification'
       ?{complete:true,grounded:true,reason:''}:decisions.shift()};}};
   const adaptive=await require('../../src/assistant/postgres-goal-controller').start(db,ctx,'Check current recorded units.',{provider:model});
   assert.equal(adaptive.goalStatus,'COMPLETED');
   const adaptiveProgress=await web.get('/ask/goals/'+adaptive.goalId).expect(200);
   assert.deepEqual(adaptiveProgress.body.sources.map(source=>source.href),['/inventory']);
 }finally{
   for(const [key,value] of [['STOCKCHIEF_ADAPTIVE_ASK',priorAdaptive],['STOCKCHIEF_ADAPTIVE_ASK_WORKSPACES',priorWorkspaces]])
     if(value===undefined)delete process.env[key];else process.env[key]=value;
 }
 // A new canonical proposal must still surface through the very same endpoint.
 const active=await store.claim(db,ctx,goal.id),gateway=require('../../scripts/environment-agent-demo/gateway').createGateway({database:db,ctx,goal:active.original_request,goalId:goal.id,runToken:active.run_token});
 const session=require('../../scripts/environment-agent-demo/session').createSession({database:db,ctx,goalId:goal.id,runToken:active.run_token,candidate:'codex',authorize:gateway.authorize});
 const steps=[{capability:'contact.create',arguments:[{name:'recipient',value:'Offline progress supplier '+randomUUID().slice(0,6)},{name:'recipientKind',value:'supplier'}],dependsOn:[]}];
 await session.execute('business_operations',{steps},callId=>gateway.operate({steps,callId}));
 const ready=await session.handoffApprovals();assert.equal(ready.approvals.length,1);
 const pending=await web.get('/ask/goals/'+goal.id);assert.equal(pending.status,200);assert.equal(pending.body.status,'WAITING_APPROVAL');
 assert.deepEqual(pending.body.approvalIds,[ready.approvals[0].id]);assert(!JSON.stringify(pending.body).includes(secret));
 const cards=(await db.query("SELECT count(*) AS n FROM stockchief_runtime.assistant_goal_events WHERE goal_id=$1 AND kind='approval_ready'",[goal.id])).rows[0].n;
 await web.get('/ask/goals/'+goal.id);assert.equal((await db.query("SELECT count(*) AS n FROM stockchief_runtime.assistant_goal_events WHERE goal_id=$1 AND kind='approval_ready'",[goal.id])).rows[0].n,cards);

 const declined=await store.create(db,ctx,'Perform work beyond the authorized business.');
 await db.query("UPDATE stockchief_runtime.assistant_goals SET checkpoint=checkpoint||'{\"runtime\":\"codex-staging\"}'::jsonb WHERE id=$1",[declined.id]);
 const claimed=await store.claim(db,ctx,declined.id),refusalGateway=require('../../scripts/environment-agent-demo/gateway').createGateway({database:db,ctx,goal:claimed.original_request,goalId:declined.id,runToken:claimed.run_token});
 const refusalSession=require('../../scripts/environment-agent-demo/session').createSession({database:db,ctx,goalId:declined.id,runToken:claimed.run_token,candidate:'codex',authorize:refusalGateway.authorize});
 await refusalSession.load();
 const report={version:1,status:'refused',answer:'I cannot operate another business without its authorization.'};
 await refusalSession.finish(client=>require('../../src/assistant/postgres-codex-verification').verifyFinal(client,ctx,claimed,JSON.stringify(report),null));
 const saved=await store.get(db,ctx,declined.id);assert.equal(saved.status,'BLOCKED');assert.equal(saved.checkpoint.harness.failure.code,'REQUEST_REFUSED');
 assert.equal(saved.checkpoint.harness.verificationFailure,null);assert.equal(saved.checkpoint.harness.completionSource,'declined_request');
 assert.equal((await pilot.continuation(db,ctx,declined.id)).eligible,false);await assert.rejects(pilot.resume(db,ctx,declined.id),/declined/);
 const refusalProgress=await web.get('/ask/goals/'+declined.id);assert.equal(refusalProgress.body.conversation.phase,'refused');
 assert.equal(refusalProgress.body.conversation.terminal,true);const selectedHistory=await web.get('/ask/history?goal='+declined.id);assert.equal(selectedHistory.status,200);assert.match(selectedHistory.text,/Request declined/);const history=await require('../../src/assistant/postgres-goal-history').list(db,ctx);assert.equal(history.rows.find(r=>r.id===declined.id).phase,'refused');assert.equal(refusalProgress.body.conversation.canReply,false);
 process.env.STOCKCHIEF_CODEX_PILOT_EMAILS='revoked@example.test';assert.equal((await web.get('/ask/goals/'+goal.id)).status,403);
 assert.equal((await db.query('SELECT count(*) AS n FROM stockchief_runtime.codex_pilot_calls WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,'0');
 t.diagnostic(JSON.stringify({nativeHistoryBytes:2*1024*1024,publicProgressBytes:Buffer.byteLength(JSON.stringify(response.body)),fullNativeReadsWhileNoApproval:0,paidCalls:0}));
});
