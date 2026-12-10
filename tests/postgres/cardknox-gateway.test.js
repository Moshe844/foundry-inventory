'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
process.env.NODE_ENV='test';
test('Sola adapter uses isolated encrypted merchant keys and canonical payment accounting',{timeout:120000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t,{units:20}),{db,ctx}=f,gateway=require('../../src/payments/postgres-cardknox'),payments=require('../../src/payments/postgres-collection');
 const previous=process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED;process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED='true';t.after(()=>{if(previous===undefined)delete process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED;else process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED=previous;});
 let outsideCalls=0;const fetchMock=t.mock.method(globalThis,'fetch',async()=>{outsideCalls++;throw Error('connection setup must not contact a provider');});
 const saved=await gateway.connect(db,ctx,{apiKey:'private-fixture-key-one',ifieldsKey:'public-fixture-ifields',testMode:'true'});
 fetchMock.mock.restore();assert.equal(outsideCalls,0);assert.deepEqual(saved,{connected:true,credentialsSaved:true,transactionVerified:false});
 assert.equal((await gateway.describe(db,ctx.workspaceId)).lastVerifiedPaymentAt,null,'Saving keys is not a verified payment');
 assert.equal((await gateway.describe(db,'another-workspace')).lastVerifiedPaymentAt,null,'Payment proof is tenant-scoped');
 await t.test('only the owner can connect; credentials are encrypted and never inherited',async()=>{
  const rows=(await db.query("SELECT ciphertext FROM connection_credentials WHERE workspace_id=$1 AND credential_kind='provider'",[ctx.workspaceId])).rows;assert.ok(rows.every(r=>!r.ciphertext.includes('private-fixture')));
  await assert.rejects(gateway.connect(db,{workspaceId:ctx.workspaceId,actorId:'other-tenant-user'},{apiKey:'other',ifieldsKey:'public'}),/Only an owner/);
  await assert.rejects(payments.accountFor(db,'another-workspace','cardknox'),/own payment account/);assert.deepEqual(await payments.availableProviders(db,ctx.workspaceId),['cardknox']);
 });
 async function request(key,amount=1200){const order=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',fulfillmentLocationId:f.location.id,idempotencyKey:key,lines:[{skuId:f.item.skuIds[0],quantity:1,unitPriceMinor:amount}]});await f.workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+'-confirm'});await f.workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+'-fulfill',lines:[{lineId:order.lineIds[0],locationId:f.location.id,quantity:1}]});
  const queued=await payments.queueRequest(db,ctx,order.salesOrderId,{provider:'cardknox'});await payments.executeRequestEffect(db,ctx.workspaceId,queued.effectId,{accountContext:async account=>({...await gateway.context(db,account),publicOrigin:'http://127.0.0.1'})});const row=await payments.get(db,ctx.workspaceId,queued.request.id);return {row,token:new URL(row.hostedUrl).pathname.split('/').at(-1)};}
 const tokens={cardToken:'secure-sut-card-fixture-1234567890',cvvToken:'secure-sut-cvv-fixture-1234567890',expiry:'0130'};
 const first=await request('sola-first');
 await t.test('two submissions produce one gateway sale and one canonical receipt',async()=>{
  let calls=0;const sale=async(held,input)=>{assert.equal(held.cardknoxApiKey,'private-fixture-key-one');assert.equal(input.amountMinor,1200);calls++;return {xResult:'A',xRefNum:'sola-test-transaction-1',xAuthAmount:'12.00',xCurrency:'USD'};};
  await Promise.all([gateway.pay(db,first.token,tokens,{sale}),gateway.pay(db,first.token,tokens,{sale})]);await gateway.pay(db,first.token,{}, {sale});assert.equal(calls,1);
  const row=await payments.get(db,ctx.workspaceId,first.row.id);assert.equal(row.status,'PAID');assert.equal(row.paidMinor,1200);
  assert.ok((await gateway.describe(db,ctx.workspaceId)).lastVerifiedPaymentAt,'An approved, reconciled receipt proves the current merchant');
  const posted=(await db.query("SELECT count(*) n,sum(amount_minor) amount FROM accounting_payments WHERE workspace_id=$1 AND method='cardknox' AND direction='CUSTOMER_RECEIPT'",[ctx.workspaceId])).rows[0];assert.equal(Number(posted.n),1);assert.equal(Number(posted.amount),1200);
  const localCosts=(await db.query("SELECT amount_minor,detail FROM commercial_cost_events WHERE workspace_id=$1 AND provider='cardknox' AND operation='payment_webhook_reconciliation'",[ctx.workspaceId])).rows;
  assert.equal(localCosts.length,1,'Repeated confirmed receipt delivery records one local reconciliation cost');
  assert.equal(Number(localCosts[0].amount_minor),0,'Local bookkeeping makes no extra provider request');
  assert.equal(localCosts[0].detail.costBasis,'NO_EXTRA_CARDKNOX_LOCAL_RECONCILIATION_FEE');
  assert.equal(localCosts[0].detail.costConfidence,'HIGH');
 });
 await t.test('a partial or missing authorized amount cannot become a paid invoice',async()=>{
  for(const [key,extra] of [['partial',{xAuthAmount:'11.99'}],['missing',{}]]){
   const item=await request('sola-'+key);let count=0;
   const result=await gateway.pay(db,item.token,tokens,{sale:async()=>{count++;return {xResult:'A',xRefNum:'sola-'+key,...extra};}});
   assert.equal(result.status,'UNKNOWN');assert.equal((await payments.get(db,ctx.workspaceId,item.row.id)).paidMinor,0);
   await gateway.pay(db,item.token,tokens,{sale:async()=>{count++;}});assert.equal(count,1);
  }
 });
 await t.test('scoped sandbox capture uses the normal metered HTTP boundary once; live and changed keys remain closed',async()=>{
  const priorGate=process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED,priorRule=process.env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION;
  const native=await request('sola-http-sandbox',100),account=(await db.query("SELECT * FROM payment_connect_accounts WHERE workspace_id=$1 AND provider='cardknox'",[ctx.workspaceId])).rows[0];
  const now=Date.now(),rule={version:1,workspaceId:ctx.workspaceId,merchantFingerprint:account.provider_account_id,maximumAmountMinor:100,noSandboxFeeConfirmed:true,validFrom:new Date(now-1000).toISOString(),expiresAt:new Date(now+3600000).toISOString(),feeEvidence:'Isolated offline fixture contract confirms no sandbox provider fee; never a live rate.'};
  process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED='false';process.env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION=JSON.stringify(rule);
  let calls=0;const mock=t.mock.method(globalThis,'fetch',async(url,init)=>{calls++;assert.equal(url,'https://x1.cardknox.com/gatewayjson');const body=JSON.parse(init.body);assert.equal(body.xAmount,'1.00');assert.equal(body.xCommand,'cc:sale');assert.equal(body.xKey,'private-fixture-key-one');return new Response(JSON.stringify({xResult:'A',xRefNum:'sola-native-sandbox',xAuthAmount:'1.00',xCurrency:'USD',xInvoice:native.row.id}),{status:200,headers:{'content-type':'application/json'}});});
  try{
   assert.equal((await gateway.describe(db,ctx.workspaceId)).chargesEnabled,true);
   await gateway.pay(db,native.token,tokens);await gateway.pay(db,native.token,tokens);assert.equal(calls,1);assert.equal((await payments.get(db,ctx.workspaceId,native.row.id)).paidMinor,100);
   const cost=(await db.query("SELECT amount_minor,detail FROM commercial_cost_events WHERE workspace_id=$1 AND provider='cardknox' AND operation='http_request'",[ctx.workspaceId])).rows;
   assert.equal(cost.length,1);assert.equal(Number(cost[0].amount_minor),0);assert.equal(cost[0].detail.costBasis,'OWNER_CONFIRMED_NO_SOLA_SANDBOX_PROVIDER_FEE');
   process.env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION=JSON.stringify({...rule,expiresAt:new Date(now-1).toISOString()});
   assert.equal((await gateway.describe(db,ctx.workspaceId)).chargesEnabled,false);
   await gateway.pay(db,native.token,{});assert.equal(calls,1,'expiry still allows receipt readback without another provider request');
  }finally{mock.mock.restore();process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED=priorGate;if(priorRule===undefined)delete process.env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION;else process.env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION=priorRule;}
 });
 const second=await request('sola-uncertain');
 await t.test('unknown network outcomes retain the attempt and never charge again automatically',async()=>{
  let calls=0;const sale=async()=>{calls++;throw Error('timeout after provider accepted');};assert.equal((await gateway.pay(db,second.token,tokens,{sale})).status,'UNKNOWN');assert.equal((await gateway.pay(db,second.token,tokens,{sale})).status,'UNKNOWN');assert.equal(calls,1);assert.equal((await payments.get(db,ctx.workspaceId,second.row.id)).paidMinor,0);
 });
 const third=await request('sola-invalid');
 await t.test('raw PAN/CVV and changed invoice balances stop before any gateway call',async()=>{
  let calls=0;const sale=async()=>{calls++;};await assert.rejects(gateway.pay(db,third.token,{...tokens,cardToken:'4444333322221111'},{sale}),/secure Sola/);
  await db.query('UPDATE accounting_customer_invoices SET balance_minor=1000 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,third.row.invoiceId]);await assert.rejects(gateway.pay(db,third.token,tokens,{sale}),/balance changed/);assert.equal(calls,0);
 });
 await t.test('return refunds follow the original Sola payment and post once after confirmation',async()=>{
  const returns=require('../../src/operations/postgres-returns'),line=(await db.query('SELECT id FROM sales_order_lines WHERE workspace_id=$1 AND sales_order_id=$2',[ctx.workspaceId,first.row.salesOrderId])).rows[0];
  const r=await returns.requestCustomerReturn(db,ctx,{salesOrderId:first.row.salesOrderId,quarantineLocationId:f.location.id,resolution:'REFUND',lines:[{salesOrderLineId:line.id,quantity:1}],idempotencyKey:'sola-rma'});await returns.authorizeCustomerReturn(db,ctx,r.customerReturnId,{idempotencyKey:'sola-rma-authorize'});const record=await returns.getCustomerReturn(db,ctx.workspaceId,r.customerReturnId);
  await returns.receiveCustomerReturn(db,ctx,record.id,{lines:[{lineId:record.lines[0].id,quantity:1}],idempotencyKey:'sola-rma-receive'});await returns.inspectCustomerReturn(db,ctx,record.id,{lines:[{lineId:record.lines[0].id,restock:1,restockLocationId:f.location.id}],idempotencyKey:'sola-rma-inspect'});
  await db.query(`INSERT INTO commercial_plan_versions(id,plan_id,version_number,status,currency,monthly_amount_minor,annual_amount_minor,entitlements,meters)
   SELECT 'refund-disabled-fixture',plan_id,9999,'RETIRED',currency,monthly_amount_minor,annual_amount_minor,
   (SELECT jsonb_agg(CASE WHEN e->>'capability'='payments.customer' THEN e||'{"enabled":0}'::jsonb ELSE e END) FROM jsonb_array_elements(entitlements) e),meters
   FROM commercial_plan_versions WHERE plan_id='starter' AND status='ACTIVE'`);
  await db.query("INSERT INTO account_subscriptions(id,account_id,plan_id,plan_version_id,status) SELECT 'provider-refund-plan',owner_account_id,'starter','refund-disabled-fixture','ACTIVE' FROM workspaces WHERE id=$1",[ctx.workspaceId]);
  await assert.rejects(payments.queueCustomerReturnRefund(db,ctx,record.id,{}),error=>error.code==='entitlement_required');
  assert.equal(Number((await db.query('SELECT count(*) n FROM payment_refund_requests WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n),0,'a disabled accepted merchant capability cannot queue a card refund or substitute cash');
  await db.query("UPDATE account_subscriptions SET plan_version_id=(SELECT id FROM commercial_plan_versions WHERE plan_id='starter' AND status='ACTIVE') WHERE id='provider-refund-plan'");
  const queued=await payments.queueCustomerReturnRefund(db,ctx,record.id,{});assert.equal(queued.refund.provider,'cardknox');let calls=0;
  const options={accountContext:account=>gateway.context(db,account),provider:{refundPayment:async(context,input)=>{assert.equal(context.cardknoxApiKey,'private-fixture-key-one');assert.equal(input.externalPaymentId,'sola-test-transaction-1');assert.equal(input.amountMinor,1200);calls++;return {externalRefundId:'sola-test-refund-1'};}}};
  await payments.executeRefundEffect(db,ctx.workspaceId,queued.effectId,options);await payments.executeRefundEffect(db,ctx.workspaceId,queued.effectId,options);assert.equal(calls,1);assert.equal((await returns.getCustomerReturn(db,ctx.workspaceId,record.id)).status,'COMPLETED');
 });
 await t.test('merchant changes invalidate older payment links instead of using a new merchant key',async()=>{
  const mismatch=await request('sola-receipt-mismatch');const result=await gateway.pay(db,mismatch.token,tokens,{sale:async()=>({xResult:'A',xRefNum:'review-reference',xAmount:'12.00',xCurrency:'USD',xInvoice:'different-invoice'})});assert.equal(result.status,'UNKNOWN');assert.equal((await payments.get(db,ctx.workspaceId,mismatch.row.id)).paidMinor,0);
  await gateway.connect(db,ctx,{apiKey:'private-fixture-key-two',ifieldsKey:'public-fixture-second',testMode:'true'},{verify:async()=>{}});
  assert.equal((await gateway.describe(db,ctx.workspaceId)).lastVerifiedPaymentAt,null,'Rotating merchant keys cannot inherit the previous merchant payment proof');
  await assert.rejects(gateway.session(db,second.token),/expired or the merchant disconnected/);
 });
});

