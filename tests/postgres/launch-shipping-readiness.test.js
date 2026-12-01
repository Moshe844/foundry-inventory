'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
test('shipping setup reflects each saved plan, Watch, postage limits and mailbox authority without buying labels',{timeout:240000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser}=f;
 const balances=await f.balance();
 for(const plan of ['starter','growth','pro']){
  await f.subscribe(plan);const page=await browser.get('/settings/shipping');assert.equal(page.status,200);
  assert.match(page.text,/data-shipping-automation/);assert.match(page.text,/Only test accounts are connected/);
  assert.match(page.text,/Choose a connected mailbox with sending permission/);
  if(plan==='starter'){assert.match(page.text,/You approve every label purchase/);assert.match(page.text,/Automatic parcel monitoring is included with Growth/);}
  else {assert.match(page.text,/Your plan includes label purchases/);assert.match(page.text,/late, stalled, lost, damaged, returned and held/);assert.match(page.text,/first 14 days/);}
 }
 await db.query("UPDATE accounts SET created_at=(now()-interval '20 days')::text WHERE id=$1",[f.owner.accountId]);
 await db.query("INSERT INTO workspace_autopilot(workspace_id,mode,paused,suspended,created_at,updated_at) VALUES($1,'POLICY_AUTOMATED',0,0,now(),now()) ON CONFLICT(workspace_id) DO UPDATE SET mode='POLICY_AUTOMATED',paused=0,suspended=0",[ctx.workspaceId]);
 const mailbox='readiness-mailbox';await db.query(`INSERT INTO workspace_connectors(id,workspace_id,connector_key,display_name,provider_type,provides,config,status,capabilities,setup_status,provider_account_id,authorized_by_user_id,created_at,updated_at)
  VALUES($1,$2,$1,'Dispatch','gmail','[]','{}','connected','["MAIL_SEND"]','CONNECTED','dispatch@example.test',$3,now(),now())`,[mailbox,ctx.workspaceId,ctx.actorId]);
 await db.query(`INSERT INTO customer_communication_policy(workspace_id,shipping_notice,exception_notice,connector_id,shipping_authorized_by,created_at,updated_at)
  VALUES($1,'send','send',$2,$3,now(),now()) ON CONFLICT(workspace_id) DO UPDATE SET shipping_notice='send',exception_notice='send',connector_id=$2,shipping_authorized_by=$3`,[ctx.workspaceId,mailbox,ctx.actorId]);
 let page=await browser.get('/settings/shipping');assert.equal(page.status,200);assert.match(page.text,/Automatic sending authorized/);assert.match(page.text,/Connected with sending permission/);
 await db.query("UPDATE workspace_connectors SET paused_at=now() WHERE id=$1",[mailbox]);
 page=await browser.get('/settings/shipping');assert.match(page.text,/Choose a connected mailbox with sending permission/);
 assert.equal(await f.balance(),balances);assert.equal((await db.query('SELECT count(*)::int n FROM shipping_label_transactions WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,0);
 assert.equal((await db.query('SELECT count(*)::int n FROM customer_communications WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,0);
 // Credit mode stays simple on the AI page, but its owner can reach and save
 // an exact hard processing budget in Advanced without buying credits.
 const advanced=await browser.get('/settings?section=advanced');assert.equal(advanced.status,200);
 assert.match(advanced.text,/data-ai-safety-limits/);assert.match(advanced.text,/name="workspaceLimit"/);
 assert.equal((await browser.post('/settings/ai-spending').type('form').send({_csrf:f.csrf(advanced.text),accountLimit:'50.00',workspaceLimit:'15.00',confirmed:'yes'})).status,303);
 const cost=await require('../../src/commercial/ai-spending-limits').availability(db,ctx.workspaceId,ctx.actorId);
 assert.equal(cost.workspaceCapMinor,1500);assert.equal(cost.accountCapMinor,5000);
 assert.equal((await db.query('SELECT count(*)::int n FROM commercial_model_cost_holds WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,0);
});
