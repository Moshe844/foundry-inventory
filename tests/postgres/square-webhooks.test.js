'use strict';

const crypto=require('node:crypto');
const test=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {startCluster}=require('../helpers/postgres-cluster');
const {openPostgres}=require('../../src/db/postgres');
const {migratePostgres}=require('../../src/db/migrate-postgres');
const {createPostgresApp}=require('../../src/postgres-app');
const credentialStore=require('../../src/connections/postgres-credential-store');
const locations=require('../../src/domain/postgres-location-service');
const catalog=require('../../src/domain/postgres-catalog-service');
const inventory=require('../../src/domain/postgres-inventory-engine');
const {newId,nowIso}=require('../../src/lib/util');

function signature(secret,url,body){
  return crypto.createHmac('sha256',secret).update(`${url}${body}`).digest('base64');
}

test('real Chromium qualifies signed Square sale, replay, forgery rejection and refund review without false stock',
  {timeout:180000},async(context)=>{
    const square=require('../../src/connections/providers/square'),metadata=square.metadata;
    context.mock.method(square,'metadata',options=>({...metadata(options),available:true}));
    const cluster=await startCluster();
    const database=openPostgres(cluster.connectionString,{applicationName:'stockchief-postgres-square-webhooks'});
    await migratePostgres(database);
    const app=createPostgresApp({database,env:'test',sessionSecret:'postgres-square-webhook-secret'});
    const server=await new Promise((resolve)=>{const started=app.listen(0,'127.0.0.1',()=>resolve(started));});
    const browser=await chromium.launch();
    context.after(async()=>{await browser.close();await new Promise((resolve)=>server.close(resolve));
      await app.locals.sessionStore.close();await database.close();cluster.stop();});
    const page=await browser.newPage({viewport:{width:1440,height:900}});const errors=[];
    page.on('pageerror',(error)=>errors.push(error.message));page.setDefaultTimeout(15000);
    const base=`http://127.0.0.1:${server.address().port}`;
    await page.goto(`${base}/register`);await page.getByLabel('Business name').fill('Square Webhook Business');
    await page.getByLabel('Your name').fill('Square Owner');await page.getByLabel('Work email').fill('square-webhook@example.test');
    await page.locator('input[name="password"]').fill('square-webhook-password');if(await page.locator('input[name="confirmPassword"]').count())await page.locator('input[name="confirmPassword"]').fill('square-webhook-password');
    await Promise.all([page.waitForURL(`${base}/onboarding`),page.getByRole('button',{name:'Create account'}).click()]);
    const identity=(await database.query(`SELECT w.id AS workspace_id,u.id AS actor_id FROM workspaces w
      JOIN users u ON u.workspace_id=w.id JOIN accounts a ON a.id=u.account_id WHERE a.email='square-webhook@example.test'`)).rows[0];
    const ctx={workspaceId:identity.workspace_id,actorId:identity.actor_id};
    const location=await locations.createLocation(database,ctx,{name:'Square Store',kind:'store'});
    const item=await catalog.createItem(database,ctx,{name:'Square Hat',baseCode:'SQ-HAT',trackingMode:'quantity',unitLabel:'unit'});
    const opening=await inventory.receive(database,ctx,{skuId:item.skuIds[0],locationId:location.id,quantity:5,
      reference:'OPENING',idempotencyKey:'square-webhook-opening'});
    await database.transaction(c=>require('../../src/accounting/postgres-costing').receiveInTransaction(c,ctx,{movementId:opening.movementId,unitCostMinor:400,sourceType:'opening_inventory',sourceRecordId:opening.movementId}));
    const connectorId=newId('con');const at=nowIso();const webhookSecret='square-webhook-signature-secret';
    await database.query(`INSERT INTO workspace_connectors
      (id,workspace_id,connector_key,display_name,provider_type,status,capabilities,provides,config,
       expected_interval_minutes,setup_status,authorized_by_user_id,provider_account_id,provider_account_name,created_at,updated_at)
      VALUES($1,$2,$3,'Square Store','square','connected','["WEBHOOKS"]','["completed POS sales","returns"]','{}',
        5,'CONNECTED',$4,'square-merchant-1','Square test merchant',$5,$5)`,
    [connectorId,ctx.workspaceId,`square:${connectorId}`,ctx.actorId,at]);
    await credentialStore.put(database,ctx.workspaceId,connectorId,'provider',{
      accessToken:'fixture-square-token',environment:'sandbox',authMode:'sandbox_personal',webhookSignatureKey:webhookSecret,
    });
    for(const [entityType,externalId,foundryRecordId] of [
      ['sku','square-variation-1',item.skuIds[0]],['location','square-location-1',location.id],
    ])await database.query(`INSERT INTO connection_mappings
      (id,workspace_id,connector_id,entity_type,external_id,foundry_record_id,confidence,approved_by_user_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,'approved',$7,$8,$8)`,
    [newId('cmap'),ctx.workspaceId,connectorId,entityType,externalId,foundryRecordId,ctx.actorId,at]);

    const endpoint=`${base}/api/v1/connections/square/webhooks/${connectorId}`;
    const saleBody=JSON.stringify({merchant_id:'square-merchant-1',event_id:'square-delivery-sale-1',type:'payment.updated',created_at:at,data:{object:{
      payment:{id:'square-payment-1',status:'COMPLETED',order_id:'square-order-1',location_id:'square-location-1',
        created_at:at,amount_money:{amount:2000,currency:'USD'}},
      order:{id:'square-order-1',version:2,state:'COMPLETED',location_id:'square-location-1',total_money:{amount:2000,currency:'USD'},line_items:[{uid:'order-line-1',catalog_object_id:'square-variation-1',
        quantity:'2',base_price_money:{amount:1000,currency:'USD'},total_money:{amount:2000,currency:'USD'}}]},
    }}});
    const send=async(body,token=signature(webhookSecret,endpoint,body))=>fetch(endpoint,{method:'POST',headers:{
      'content-type':'application/json','x-square-hmacsha256-signature':token},body});
    const accepted=await send(saleBody);assert.equal(accepted.status,202);const acceptedBody=await require('../helpers/provider-webhook-worker').result(database,accepted);assert.equal(acceptedBody.accepted,3,JSON.stringify(acceptedBody));
    const balance=async()=>Number((await database.query(`SELECT on_hand FROM balances
      WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3`,[ctx.workspaceId,item.skuIds[0],location.id])).rows[0].on_hand);
    assert.equal(await balance(),3);
    const replay=await send(saleBody);assert.equal(replay.status,200);assert.equal((await replay.json()).replayed,3);
    assert.equal(await balance(),3);
    const forged=await send(saleBody,'forged-signature');assert.equal(forged.status,401);assert.equal(await balance(),3);
    const wrongMerchant=JSON.parse(saleBody);wrongMerchant.merchant_id='another-merchant';assert.equal((await send(JSON.stringify(wrongMerchant))).status,401);
    const secondTender=JSON.parse(saleBody);secondTender.event_id='second-tender-delivery';secondTender.data.object.payment.id='second-tender-id';secondTender.data.object.payment.amount_money.amount=1000;
    const tenderResponse=await send(JSON.stringify(secondTender));assert.equal(tenderResponse.status,202);await require('../helpers/provider-webhook-worker').result(database,tenderResponse);assert.equal(await balance(),3,'A second tender must not issue the complete order again');

    const refundBody=JSON.stringify({merchant_id:'square-merchant-1',event_id:'square-delivery-refund-1',type:'refund.updated',created_at:at,data:{object:{
      refund:{id:'square-refund-1',status:'COMPLETED',payment_id:'square-payment-1',order_id:'square-order-1',
        created_at:at,updated_at:at,amount_money:{amount:1000,currency:'USD'},reason:'Customer returned one hat'},
    }}});
    const refund=await send(refundBody);assert.equal(refund.status,202);const refundResult=await require('../helpers/provider-webhook-worker').result(database,refund);
    assert.equal(refundResult.accepted,1);assert.equal(refundResult.results[0].status,'IGNORED');
    assert.equal(refundResult.results[0].requiresReview,true);assert.equal(await balance(),3);
    const refundReplay=await send(refundBody);assert.equal(refundReplay.status,200);
    assert.equal((await refundReplay.json()).replayed,1);assert.equal(await balance(),3);
    assert.equal((await database.query(`SELECT COUNT(*) AS count FROM connector_feed_events
      WHERE workspace_id=$1 AND connector_id=$2`,[ctx.workspaceId,connectorId])).rows[0].count,'5');
    assert.equal((await database.query("SELECT count(*) AS count FROM accounting_journal_entries WHERE workspace_id=$1 AND source_type='sale_fulfillment'",[ctx.workspaceId])).rows[0].count,'1');
    assert.equal((await database.query('SELECT count(*) AS count FROM accounting_customer_invoices WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].count,'1');
    assert.equal((await database.query(`SELECT COUNT(*) AS count FROM connection_issues
      WHERE workspace_id=$1 AND issue_type='RETURN_REVIEW_REQUIRED' AND status='OPEN'`,[ctx.workspaceId])).rows[0].count,'1');

    const shipment=JSON.parse(saleBody).data.object.order;
    shipment.id='checkout-shipping-order';shipment.state='OPEN';shipment.fulfillments=[{type:'SHIPMENT',state:'PROPOSED'}];
    shipment.line_items[0].uid='checkout-line';
    const checkout=JSON.parse(saleBody);
    checkout.event_id='checkout-payment-delivery';delete checkout.data.object.order;
    checkout.data.object.payment={...checkout.data.object.payment,id:'checkout-payment',order_id:shipment.id};
    const fetchLocal=globalThis.fetch;
    context.mock.method(globalThis,'fetch',async (url,options)=>{
      const target=new URL(url);
      if(target.hostname==='127.0.0.1')return fetchLocal(url,options);
      assert.equal(target.href,'https://connect.squareupsandbox.com/v2/orders/'+shipment.id);
      assert.equal(String(options?.method||'GET'),'GET');
      return Response.json({order:shipment});
    });
    const checkoutResponse=await send(JSON.stringify(checkout));assert.equal(checkoutResponse.status,202);
    const {receiptId}=await checkoutResponse.json();
    const queue=require('../../src/operations/postgres-job-queue');
    const handlers=require('../../src/operations/postgres-runtime-handlers').create();
    const run=()=>queue.processOne(database,{'provider.webhook-process':handlers['provider.webhook-process']},{owner:'square-address-retry-test'});
    const delayed=await run();assert.equal(delayed.status,'RETRY');assert.equal(delayed.lastError.code,'square_order_destination_pending');
    const held=(await database.query('SELECT status FROM connection_webhook_receipts WHERE id=$1',[receiptId])).rows[0];
    assert.equal(held.status,'RETRY_PENDING');assert.equal(await balance(),3);
    shipment.version++;shipment.fulfillments[0].shipment_details={recipient:{address:{address_line_1:'1 Example Way',locality:'Queens',country:'US'}}};
    await database.query('UPDATE stockchief_runtime.jobs SET available_at=0 WHERE id=$1',[delayed.id]);
    const completed=await run();assert.equal(completed.status,'COMPLETED',JSON.stringify(completed.lastError));
    const imported=(await database.query(`SELECT o.ship_to_address,o.status FROM sales_orders o JOIN connection_mappings m
      ON m.workspace_id=o.workspace_id AND m.foundry_record_id=o.id
      WHERE m.workspace_id=$1 AND m.connector_id=$2 AND m.entity_type='sales_order' AND m.external_id=$3`,[ctx.workspaceId,connectorId,shipment.id])).rows[0];
    assert.equal(imported.ship_to_address,'1 Example Way, Queens, US');assert.equal(imported.status,'CONFIRMED');
    assert.equal(await balance(),3,'A paid shipment still awaiting dispatch must not issue inventory');

    await page.goto(`${base}/needs-you`);
    const main=await page.locator('main').innerText();
    assert.match(main,/Square Store reported a refund that needs return confirmation/);
    assert.match(main,/StockChief has not increased stock/);
    assert.deepEqual(errors,[]);
  });


test('signed zero-dollar Square completion and repeated payment notifications issue stock once without an empty journal',{timeout:180000},async t=>{
  const square=require('../../src/connections/providers/square'),metadata=square.metadata;
  t.mock.method(square,'metadata',options=>({...metadata(options),available:true}));
  const cluster=await startCluster(),db=openPostgres(cluster.connectionString);
  let app,server;
  t.after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));if(app)await app.locals.sessionStore.close();await db.close();await cluster.stop();});await migratePostgres(db);
  const suffix=crypto.randomUUID(),owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Zero order owner',businessName:'Zero Square regression',email:suffix+'@example.test',password:'SquareZero!'+suffix});
  const ctx={workspaceId:owner.workspaceId,actorId:owner.userId},location=await locations.createLocation(db,ctx,{name:'Zero Square store',kind:'store'});
  const item=await catalog.createItem(db,ctx,{name:'Zero-value synthetic item',baseCode:'ZERO-SQUARE',trackingMode:'quantity'}),skuId=item.skuIds[0];
  const opening=await inventory.receive(db,ctx,{skuId,locationId:location.id,quantity:2,reference:'Synthetic regression',idempotencyKey:'zero:opening'});
  await db.transaction(c=>require('../../src/accounting/postgres-costing').receiveInTransaction(c,ctx,{movementId:opening.movementId,unitCostMinor:0,sourceType:'opening_inventory',sourceRecordId:opening.movementId}));
  const connectorId=newId('con'),at=nowIso(),secret='zero-square-signature';
  await db.query('INSERT INTO workspace_connectors(id,workspace_id,connector_key,display_name,provider_type,status,capabilities,provides,config,expected_interval_minutes,setup_status,authorized_by_user_id,provider_account_id,provider_account_name,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,5,$10,$11,$12,$13,$14,$14)',
    [connectorId,ctx.workspaceId,'square:'+connectorId,'Zero Square','square','connected','["WEBHOOKS"]','["completed POS sales","returns"]','{}','CONNECTED',ctx.actorId,'zero-merchant','Zero merchant',at]);
  await credentialStore.put(db,ctx.workspaceId,connectorId,'provider',{accessToken:'zero-fixture-token',environment:'sandbox',authMode:'sandbox_personal',webhookSignatureKey:secret});
  for(const [kind,external,native] of [['sku','zero-variation',skuId],['location','zero-location',location.id]])await db.query('INSERT INTO connection_mappings(id,workspace_id,connector_id,entity_type,external_id,foundry_record_id,confidence,approved_by_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)',
    [newId('cmap'),ctx.workspaceId,connectorId,kind,external,native,'approved',ctx.actorId,at]);
  app=createPostgresApp({database:db,env:'test',sessionSecret:'zero-square-webhook'});server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const base='http://127.0.0.1:'+server.address().port,endpoint=base+'/api/v1/connections/square/webhooks/'+connectorId,fetchLocal=globalThis.fetch;
  const order={id:'zero-order',version:1,state:'OPEN',location_id:'zero-location',reference_id:'ZERO-SYNTHETIC',created_at:at,updated_at:at,total_money:{amount:0,currency:'USD'},
    line_items:[{uid:'zero-line',catalog_object_id:'zero-variation',quantity:'1',base_price_money:{amount:0,currency:'USD'},total_money:{amount:0,currency:'USD'}}]};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const target=new URL(url);if(target.hostname==='127.0.0.1')return fetchLocal(url,options);
    assert.equal(target.href,'https://connect.squareupsandbox.com/v2/orders/zero-order');assert.equal(String(options?.method||'GET'),'GET');
    return Response.json({order:structuredClone(order)});
  });
  const send=body=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-square-hmacsha256-signature':signature(secret,endpoint,body)},body});
  const notification=(id,type,object)=>JSON.stringify({merchant_id:'zero-merchant',event_id:id,type,created_at:at,data:{object}});
  const opened=await send(notification('zero-created','order.created',{order_created:{order_id:order.id}}));assert.equal(opened.status,202);
  await require('../helpers/provider-webhook-worker').result(db,opened);
  const balance=async()=>Number((await db.query('SELECT on_hand FROM balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3',[ctx.workspaceId,skuId,location.id])).rows[0].on_hand);
  assert.equal(await balance(),2,'An open zero-dollar order reserves stock but does not issue it');
  order.state='COMPLETED';order.version=2;
  const completedBody=notification('zero-completed','order.updated',{order_updated:{order_id:order.id}});
  const completed=await send(completedBody);assert.equal(completed.status,202);
  await require('../helpers/provider-webhook-worker').result(db,completed);assert.equal(await balance(),1);
  const replay=await send(completedBody);assert.equal(replay.status,200);assert.equal(await balance(),1);
  for(const type of ['payment.created','payment.updated']){
    const paid=await send(notification('zero-'+type,type,{payment:{id:'zero-payment',status:'COMPLETED',order_id:order.id,location_id:order.location_id,created_at:at,amount_money:{amount:0,currency:'USD'}}}));
    assert.equal(paid.status,202);await require('../helpers/provider-webhook-worker').result(db,paid);
    assert.equal(await balance(),1,'A separate zero-dollar payment notification cannot issue the order again');
  }
  const native=(await db.query('SELECT o.id,o.status FROM sales_orders o JOIN connection_mappings m ON m.workspace_id=o.workspace_id AND m.foundry_record_id=o.id WHERE m.workspace_id=$1 AND m.connector_id=$2 AND m.entity_type=$3 AND m.external_id=$4',[ctx.workspaceId,connectorId,'sales_order',order.id])).rows[0];
  assert.equal(native.status,'FULFILLED');
  const invoice=(await db.query('SELECT total_minor,balance_minor FROM accounting_customer_invoices WHERE workspace_id=$1 AND sales_order_id=$2',[ctx.workspaceId,native.id])).rows;
  assert.equal(invoice.length,1);assert.equal(Number(invoice[0].total_minor),0);assert.equal(Number(invoice[0].balance_minor),0);
  assert.equal(Number((await db.query('SELECT count(*) n FROM accounting_journal_entries WHERE workspace_id=$1 AND source_type=$2 AND source_record_id=$3',[ctx.workspaceId,'sale_fulfillment',native.id])).rows[0].n),0,'Zero financial value must not fabricate a journal');
  const costs=(await db.query('SELECT quantity_delta,cost_delta_minor,journal_entry_id FROM accounting_inventory_cost_movements WHERE workspace_id=$1 AND sku_id=$2 AND cost_source_type=$3',[ctx.workspaceId,skuId,'sales_order_fulfillment'])).rows;
  assert.equal(costs.length,1);assert.equal(Number(costs[0].quantity_delta),-1);assert.equal(Number(costs[0].cost_delta_minor),0);assert.equal(costs[0].journal_entry_id,null);
  assert.equal(Number((await db.query('SELECT count(*) n FROM movements WHERE workspace_id=$1 AND sku_id=$2 AND quantity_delta<0',[ctx.workspaceId,skuId])).rows[0].n),1);
});
