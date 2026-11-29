'use strict';
// On 28 Nov 2026, after a 21-hour outage, Graph answered HTTP 400 when StockChief
// extended a mailbox's alert subscription. Renewal only started afresh on 404, so
// the mailbox went without instant alerts until the old subscription expired.
const test=require('node:test'),assert=require('node:assert/strict');
const adapter=require('../../src/connections/providers/microsoft365');
const saved=()=>({accessToken:'saved-access',refreshToken:'saved-refresh',expiresAt:Date.now()+3600000,
 mailbox:'owner@example.test',deliveryMode:'push',subscriptionId:'old-watch',
 subscriptionExpiresAt:'2026-11-29T06:00:25.000Z',webhookClientState:'old-client-state'});
const webhookUrl='https://app.example.test/webhooks/microsoft365/con_test';

function graph(t,answers){
 const calls=[];
 t.mock.method(global,'fetch',async(url,options={})=>{
  const method=String(options.method||'GET').toUpperCase(),path=new URL(url).pathname.replace('/v1.0','');
  calls.push(method+' '+path);const answer=answers[method+' '+path];
  if(!answer)throw new Error('unexpected Graph call '+method+' '+path);
  const [status,body]=typeof answer==='function'?answer(options):answer;
  return status===204?new Response(null,{status}):Response.json(body,{status});
 });
 return calls;
}

test('a refused renewal removes the old subscription and starts a fresh one',async t=>{
 const calls=graph(t,{'PATCH /subscriptions/old-watch':[400,{error:{code:'ExtensionError',message:'Operation: Update'}}],
  'DELETE /subscriptions/old-watch':[204],
  'POST /subscriptions':options=>{const body=JSON.parse(options.body);assert.equal(body.notificationUrl,webhookUrl);
   assert.equal(body.resource,"me/mailFolders('Inbox')/messages");assert.notEqual(body.clientState,'old-client-state');
   return [201,{id:'new-watch',expirationDateTime:'2026-12-01T12:00:00.000Z'}];}});
 const credentials=saved(),before=structuredClone(credentials);
 const result=await adapter.renewWebhooks({credentials,webhookUrl});
 assert.deepEqual(calls,['PATCH /subscriptions/old-watch','DELETE /subscriptions/old-watch','POST /subscriptions']);
 assert.equal(result.credentials.subscriptionId,'new-watch');assert.equal(result.credentials.deliveryMode,'push');
 assert.equal(result.credentials.subscriptionExpiresAt,'2026-12-01T12:00:00.000Z');
 assert.notEqual(result.credentials.webhookClientState,'old-client-state');
 assert.equal(result.credentials.refreshToken,'saved-refresh');assert.deepEqual(credentials,before);
 // A notification the old subscription still sends carries the old client state.
 assert.throws(()=>adapter.verifyWebhook({body:{value:[{clientState:'old-client-state'}]},credentials:result.credentials}),/client state/);
 adapter.verifyWebhook({body:{value:[{clientState:result.credentials.webhookClientState}]},credentials:result.credentials});
});

test('a fresh subscription is still created when the old one cannot be removed',async t=>{
 const calls=graph(t,{'PATCH /subscriptions/old-watch':[400,{}],'DELETE /subscriptions/old-watch':[404,{}],
  'POST /subscriptions':[201,{id:'new-watch',expirationDateTime:'2026-12-01T12:00:00.000Z'}]});
 assert.equal((await adapter.renewWebhooks({credentials:saved(),webhookUrl})).credentials.subscriptionId,'new-watch');
 assert.deepEqual(calls,['PATCH /subscriptions/old-watch','DELETE /subscriptions/old-watch','POST /subscriptions']);
});

test('if Graph refuses the fresh subscription too, that refusal is reported',async t=>{
 graph(t,{'PATCH /subscriptions/old-watch':[400,{}],'DELETE /subscriptions/old-watch':[204],
  'POST /subscriptions':[400,{error:{message:'Subscription validation request failed.'}}]});
 await assert.rejects(adapter.renewWebhooks({credentials:saved(),webhookUrl}),error=>error.status===400);
});

test('an expired subscription is recreated without a removal, and refused access stays visible',async t=>{
 await t.test('expired',async t=>{
  const calls=graph(t,{'PATCH /subscriptions/old-watch':[404,{}],
   'POST /subscriptions':[201,{id:'new-watch',expirationDateTime:'2026-12-01T12:00:00.000Z'}]});
  assert.equal((await adapter.renewWebhooks({credentials:saved(),webhookUrl})).credentials.subscriptionId,'new-watch');
  assert.deepEqual(calls,['PATCH /subscriptions/old-watch','POST /subscriptions']);
 });
 for(const status of [401,403])await t.test(String(status),async t=>{
  const calls=graph(t,{'PATCH /subscriptions/old-watch':[status,{}]});
  await assert.rejects(adapter.renewWebhooks({credentials:saved(),webhookUrl}),error=>error.status===status);
  assert.deepEqual(calls,['PATCH /subscriptions/old-watch']);
 });
});

test('a healthy renewal only extends the existing subscription',async t=>{
 const calls=graph(t,{'PATCH /subscriptions/old-watch':[200,{id:'old-watch',expirationDateTime:'2026-12-01T12:00:00.000Z'}]});
 const result=await adapter.renewWebhooks({credentials:saved(),webhookUrl});
 assert.deepEqual(calls,['PATCH /subscriptions/old-watch']);
 assert.equal(result.credentials.subscriptionId,'old-watch');assert.equal(result.credentials.webhookClientState,'old-client-state');
});
