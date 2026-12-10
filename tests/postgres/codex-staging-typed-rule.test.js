'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
test('embedded SDK prepares discovered typed rules with one intent check and canonical approval offline',{timeout:240000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 const keys=['STOCKCHIEF_RUNTIME_ENV','STOCKCHIEF_CODEX_PILOT','STOCKCHIEF_CODEX_PILOT_WORKSPACES','STOCKCHIEF_CODEX_PILOT_EMAILS','FOUNDRY_DATABASE_URL'];
 const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 t.after(async()=>{for(const [k,v]of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await db.close();cluster.stop();});
 await require('../../src/db/migrate-postgres').migratePostgres(db);
 const email=randomUUID()+'@example.test',password='Fake!'+randomUUID(),owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'SDK Staging owner',businessName:'Testing',email,password});
 const ctx={workspaceId:owner.workspaceId,actorId:owner.userId};process.env.STOCKCHIEF_RUNTIME_ENV='staging';
 Object.assign(process.env,(await require('../../scripts/provision-codex-staging').provision(db,{businessName:'Testing',emails:[email]})).environment);
 process.env.FOUNDRY_DATABASE_URL=cluster.connectionString;
 await db.query(`UPDATE stockchief_runtime.codex_pilots SET enabled=true,stopped=false,ceiling_micro_usd=500000,
  approval_reference='OFFLINE FAKE PROVIDER ONLY' WHERE workspace_id=$1`,[ctx.workspaceId]);
 await require('../../scripts/environment-agent-demo/run-pilot').seedPrices(db);
 const codes=['ONE-'+randomUUID().slice(0,6),'TWO-'+randomUUID().slice(0,6)],items=[];
 for(const code of codes)items.push(await require('../../src/domain/postgres-catalog-service').createItem(db,ctx,{name:code,baseCode:code,trackingMode:'quantity'}));
 const place=await require('../../src/domain/postgres-location-service').createLocation(db,ctx,{name:'Typed shelf',kind:'warehouse'});
 const inventory=require('../../src/domain/postgres-inventory-engine');
 for(const item of items)await inventory.receive(db,ctx,{skuId:item.skuIds[0],locationId:place.id,quantity:10,reference:'FIXTURE',idempotencyKey:item.itemId});
 // Native transport still reserves real included credits for this offline paid fixture.
 await db.query("INSERT INTO account_subscriptions(id,account_id,plan_id,status,billing_interval,source) VALUES($1,$2,'growth','COMP','CUSTOM','OFFLINE_FIXTURE') ON CONFLICT(account_id) DO NOTHING",[randomUUID(),owner.accountId]);
 const pilot=require('../helpers/codex-native-pilot'),store=require('../../src/assistant/postgres-goal-store');
 const original='Set up a warning whenever one of my products falls below 10 units, and make sure the warning actually works.';
 const changes=codes.map(sku=>({domain:'stock_alert',operation:'set',sku,notificationThreshold:10,notificationMetric:'on_hand',notificationComparator:'below'}));
 assert(JSON.stringify(changes).length<2000,'Existing argument-size ceiling is unchanged');
 assert.deepEqual(require('../../src/assistant/postgres-capability-registry').registry.get('policy.propose').fields,[],'Existing Ask retains its original planner contract');
 const started=await pilot.start(db,ctx,original);let sdkCalls=0,checks=0,counted=0,scopeCalls=0;
 const fake=async(_url,init)=>{const body=JSON.parse(init.body);
  if(body.text?.format?.name==='native_answer_scope_fit_v2'){scopeCalls++;return Response.json({id:'scope-'+scopeCalls,object:'response',status:'completed',model:body.model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify({grounded:true,complete:true,missingOutcomes:[],reason:''})}]}],usage:{input_tokens:200,output_tokens:40,total_tokens:240}});}
  if(body.text?.format?.type==='json_schema'&&!body.stream){
   assert.equal(body.text.format.name,'postgres_operating_instruction_effect_fit','No second model reinterpretation of the goal');checks++;
   const input=JSON.parse(body.input[0].content);assert.equal(input.ownerInstruction,original);assert.equal(input.enforcedEffects.length,2);
   return Response.json({id:'fit-'+checks,object:'response',status:'completed',model:body.model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify({equivalent:true,difference:''})}]}],usage:{input_tokens:200,output_tokens:40,total_tokens:240}});
  }
  sdkCalls++;
  if(sdkCalls===1)return require('../helpers/codex-offline-response')(body,1,
   `text(await tools.mcp__stockchief__environment_interfaces({search:'',offset:0,names:['policy.propose']}));text(await tools.mcp__stockchief__environment_browser({action:'inspect',ref:null,value:null}));text(await tools.mcp__stockchief__business_operations({stepsJson:JSON.stringify([{capability:'policy.propose',arguments:[{name:'ruleChanges',value:${JSON.stringify(JSON.stringify(changes))}}],dependsOn:[]}])}));`);
  if(sdkCalls===2)return require('../helpers/codex-offline-response')(body,2,'text(await tools.mcp__stockchief__business_operations({stepsJson:JSON.stringify([{capability:"read.operating_rules",arguments:[],dependsOn:[]}])}));');
  assert.equal(sdkCalls,3);
  const goal=await store.get(db,ctx,started.goalId),entry=Object.values(goal.checkpoint.harness.evidence).findLast(e=>e.name==='business_operations'),evidence=require('../../scripts/environment-agent-demo/source-references').present(entry,JSON.parse(entry.text));
  return require('../helpers/codex-offline-response').final(body,3,JSON.stringify({version:3,status:'completed',outcome:'answer',answer:'The approved stock warnings are active for both existing products at 10 units.',claims:evidence.outcomes[0].result.rows.flatMap(row=>['threshold','monitoringEnabled'].map(field=>({sourceRef:row[evidence._stockchiefSources.valueField][field],historical:false,value:row[field]})))}));
 };
 const options={image:process.env.STOCKCHIEF_OFFLINE_CODEX_IMAGE||JSON.parse(require('node:fs').readFileSync('data/environment-agent-demo/codex-sdk-approval-handoff/runtime.json')).image,apiKey:'FAKE',fetchImpl:async(...args)=>{try{return await fake(...args);}catch(error){t.diagnostic(error.stack);throw error;}},countInput:async()=>{counted++;return {object:'response.input_tokens',input_tokens:200};}};
 const first=await pilot.run(db,ctx,started.goalId,options);assert.equal(first.status,'WAITING_APPROVAL',JSON.stringify({status:first.status,answer:first.answer,interruption:first.checkpoint.harness?.interruption,failure:first.checkpoint.harness?.failure}));assert.equal(checks,1);assert.equal(sdkCalls,1);
 const prepared=await store.get(db,ctx,started.goalId),discovery=Object.values(prepared.checkpoint.harness.evidence).find(e=>e.name==='environment_interfaces');
 const contract=JSON.parse(discovery.text).operations[0];assert(contract.fields.ruleChanges.jsonSchema.items.properties.domain.enum.includes('stock_alert'));
 assert.match(contract.fields.ruleChanges.jsonSchema.items.properties.location.description,/entire business/,'The embedded SDK must receive the same omitted-location semantics as the canonical rule interpreter');
 await t.test('native rule approval stays with its request after a newer question, with no duplicate legacy rule card',async u=>{
  const next=await store.create(db,ctx,'Read my current products.');await db.query("UPDATE stockchief_runtime.assistant_goals SET status='COMPLETED',checkpoint=checkpoint||$2::jsonb WHERE id=$1",[next.id,JSON.stringify({runtime:'codex-staging',chatId:(await store.get(db,ctx,started.goalId)).checkpoint.chatId||started.goalId})]);
  const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:randomUUID(),aiProvider:{complete:async()=>{throw Error('NO_MODELS');}}});u.after(()=>app.locals.sessionStore.close());
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});u.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const browser=await require('playwright').chromium.launch({headless:true});u.after(()=>browser.close());const page=await browser.newPage();
  const agent=require('supertest').agent(app),login=await agent.get('/login'),token=/name="_csrf" value="([^"]+)"/.exec(login.text)[1];
  const signed=await agent.post('/login').type('form').send({_csrf:token,email,password});const cookie=signed.headers['set-cookie'].find(c=>c.startsWith('foundry.sid='));
  await page.context().addCookies([{name:'foundry.sid',value:cookie.split(';')[0].slice('foundry.sid='.length),url:`http://127.0.0.1:${server.address().port}`}]);
  await page.goto(`http://127.0.0.1:${server.address().port}/ask?goal=${started.goalId}`);
  const button=page.getByRole('button',{name:'Approve this change'});assert.equal(await button.count(),1);assert.equal(await button.evaluate(el=>Boolean(el.closest('.rm-history'))),false);
  assert.equal(await page.getByText('I read that as a standing rule. Is this right?',{exact:true}).count(),0,'Native proposal is not appended as the answer to an unrelated new question');
  const said=(await page.locator('.rm-turn--you .rm-turn__said').allTextContents()).map(s=>s.trim());assert.deepEqual(said,[original,'Read my current products.']);
  const card=(await pilot.inbox(db,ctx,started.goalId)).approvals[0],proposal=await require('../../src/manager/postgres-operating-instructions').get(db,ctx.workspaceId,card.proposalId);
  await db.query("UPDATE stockchief_runtime.assistant_goals SET status='CANCELLED' WHERE id=$1",[started.goalId]);
  try{
  const currentPage=await agent.get('/ask'),currentToken=/name="_csrf" value="([^"]+)"/.exec(currentPage.text)[1];
  const rejected=await agent.post(`/operating-instructions/${card.proposalId}/approve`).set('Accept','application/json').type('form').send({_csrf:currentToken,integrityHash:proposal.integrityHash});
  assert.equal(rejected.status,400,'A stale detail page cannot activate a rule after its agent goal is cancelled');
  assert.equal((await db.query('SELECT count(*) AS n FROM stockchief_runtime.stock_threshold_rules WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,'0');
  await page.goto(`http://127.0.0.1:${server.address().port}/operating-instructions/${card.proposalId}?from=ask`);
  assert.equal(await page.getByRole('button',{name:'Approve standing rule'}).count(),0);assert.equal(await page.getByRole('link',{name:'Return to this request'}).count(),1);
  }finally{await db.query("UPDATE stockchief_runtime.assistant_goals SET status='WAITING_APPROVAL' WHERE id=$1",[started.goalId]);}
 });
 assert.equal((await db.query('SELECT count(*) AS n FROM stockchief_runtime.stock_threshold_rules WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,'0');
 const card=(await pilot.inbox(db,ctx,started.goalId)).approvals[0];await pilot.decide(db,ctx,started.goalId,card.id,card.sha256,true,{responseReference:'OFFLINE owner approval'});
 const rules=(await db.query('SELECT * FROM stockchief_runtime.stock_threshold_rules WHERE workspace_id=$1',[ctx.workspaceId])).rows;assert.equal(rules.length,2);assert(rules.every(r=>Number(r.threshold)===10&&r.comparator==='below'&&r.metric==='on_hand'&&r.location_id===null),'An omitted optional location must preserve the canonical business-wide scope');
 const alerts=require('../../src/manager/postgres-stock-threshold-alerts');assert.equal((await alerts.evaluate(db,{workspaceId:ctx.workspaceId})).alerted,0);
 await inventory.issue(db,ctx,{skuId:items[0].skuIds[0],locationId:place.id,quantity:1,reasonCode:'other',reference:'BOUNDARY',idempotencyKey:'typed-boundary'});
 assert.equal((await alerts.evaluate(db,{workspaceId:ctx.workspaceId})).alerted,1);assert.equal((await alerts.evaluate(db,{workspaceId:ctx.workspaceId})).alerted,0);
 const completed=await pilot.run(db,ctx,started.goalId,options);assert.equal(completed.status,'COMPLETED',JSON.stringify({status:completed.status,answer:completed.answer,interruption:completed.checkpoint.harness?.interruption,failure:completed.checkpoint.harness?.failure}));assert.equal(checks,1);assert.equal(sdkCalls,3);assert.equal(scopeCalls,0,'Approved canonical rule effects use their deterministic receipt, without another semantic review');assert.equal(counted,4);
 assert.equal((await db.query('SELECT count(*) AS n FROM commercial_model_cost_holds WHERE goal_id=$1',[started.goalId])).rows[0].n,'4');
 await t.test('typed proposals cannot inject a tenant, omit the stock measure or substitute purchasing authority',async()=>{
  const claim=await store.claim(db,ctx,(await store.create(db,ctx,original)).id);let fitCalls=0;
  const provider=require('../../src/commercial/relay-provider').register({name:'openai',model:'gpt-6.1-sol',complete:async request=>{assert.equal(request.schemaName,'postgres_operating_instruction_effect_fit');fitCalls++;return {data:{equivalent:false,difference:'Automatic purchasing was not requested.'}};}});
  await assert.rejects(require('../../src/manager/postgres-operating-instructions').interpret(db,ctx,original+' '.repeat(2000)+'Never grant purchasing authority.',{provider,proposedChanges:changes}),e=>e.effectMayHaveOccurred===false);assert.equal(fitCalls,0,'Owner constraints cannot be silently truncated');
  const gateway=require('../../scripts/environment-agent-demo/gateway').createGateway({database:db,ctx,goal:original,goalId:claim.id,runToken:claim.run_token,provider});
  const invoke=value=>gateway.operate({steps:[{capability:'policy.propose',arguments:[{name:'ruleChanges',value:JSON.stringify(value)}],dependsOn:[]}]});
  await assert.rejects(invoke([{...changes[0],workspaceId:'foreign'}]),e=>e.effectMayHaveOccurred===false);assert.equal(fitCalls,0);
  await assert.rejects(invoke([{...changes[0],notificationMetric:undefined}]),e=>e.effectMayHaveOccurred===false);assert.equal(fitCalls,0);
  await require('../../src/operations/postgres-commerce').createSupplier(db,ctx,{name:'Test supplier'});
  await assert.rejects(invoke([{domain:'purchase_authority',operation:'set',supplier:'Test supplier',maximumValue:5000,weeklyValue:15000}]),e=>e.effectMayHaveOccurred===false);assert.equal(fitCalls,1);
  assert.equal((await db.query('SELECT count(*) AS n FROM operating_instruction_proposals WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,'1');
 });
 t.diagnostic(JSON.stringify({sdkCalls,intentChecks:checks,extractionCalls:0,counted,approvedRules:2,warningAt10:0,warningAt9:1,duplicateWarnings:0,paidProviderSpend:0}));
});
