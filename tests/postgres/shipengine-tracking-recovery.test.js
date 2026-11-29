'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
test('ShipEngine sandbox recovers pending setup and schedules matched tracking without moving stock',{timeout:120000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t,{provider:'shipengine'}),{db,ctx,shipping}=f;
 const accounts=require('../../src/shipping/postgres-accounts'),setup=require('../../src/shipping/postgres-webhook-setup'),queue=require('../../src/operations/postgres-job-queue');
 const account=await accounts.forWorkspace(db,ctx.workspaceId);
 await db.query("INSERT INTO shipping_webhook_setups(workspace_id,connector_id,status,updated_at) VALUES($1,$2,'PENDING',$3)",[ctx.workspaceId,account.connectorId,new Date().toISOString()]);
 await db.transaction(client=>setup.schedule(client,{publicOrigin:'https://stockchief.example.test'}));
 await db.transaction(client=>setup.schedule(client,{publicOrigin:'https://stockchief.example.test'}));
 const setupJobs=(await db.query("SELECT * FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='shipping.webhook.setup'",[ctx.workspaceId])).rows;
 assert.equal(setupJobs.length,1);
 const handlers=require('../../src/operations/postgres-runtime-handlers').create(undefined);
 const job=await queue.processOne(db,{'shipping.webhook.setup':handlers['shipping.webhook.setup']},{owner:'engine-recovery'});
 assert.equal(job.status,'COMPLETED');
 assert.equal((await db.query('SELECT status FROM shipping_webhook_setups WHERE workspace_id=$1 AND connector_id=$2',[ctx.workspaceId,account.connectorId])).rows[0].status,'POLLING');
 assert.equal((await db.transaction(client=>setup.schedule(client,{publicOrigin:'https://stockchief.example.test'}))).queued,0);
 let trackingReads=0;
 const provider={async quote(){return {rates:[{rateId:'sandbox-rate',carrier:'usps',service:'Ground',amountMinor:100,currency:'USD'}]};},
  async buy(){return {providerShipmentId:'sandbox-label',trackingNumber:'SANDBOX-TRACK',labelUrl:'https://example.test/label.pdf',amountMinor:100,currency:'USD'};},
  async track(_ctx,input){trackingReads++;assert.equal(input.trackingNumber,'SANDBOX-TRACK');return {status:'IN_TRANSIT',occurredAt:new Date().toISOString()};}};
 const p=await f.parcel(),rates=await shipping.quote(db,ctx,p.shipmentId,{provider});
 await shipping.buyLabel(db,ctx,p.shipmentId,rates.rates[0].id,{idempotencyKey:'sandbox-buy'},{provider});
 const tracking=require('../../src/shipping/postgres-tracking');
 assert.equal((await db.transaction(client=>tracking.schedule(client))).queued,1);
 const trackingHandlers=require('../../src/operations/postgres-runtime-handlers').create(undefined,{shippingProviderResolver:()=>provider});
 const read=await queue.processOne(db,{'shipping.tracking.check':trackingHandlers['shipping.tracking.check']},{owner:'engine-tracking'});
 assert.equal(read.status,'COMPLETED');assert.equal(trackingReads,1);
 const saved=await shipping.requireShipment(db,ctx.workspaceId,p.shipmentId);
 assert.equal(saved.tracking_status,'IN_TRANSIT');assert.equal(saved.status,'PACKED');assert.equal(await f.balance(),4);
 const locations=require('../../src/domain/postgres-location-service');
 const disposable=await locations.createLocation(db,ctx,{name:'Disposable shipping origin',kind:'warehouse'});
 await locations.setLocationActive(db,ctx,disposable.id,false);
 const archived=(await locations.listHierarchy(db,ctx.workspaceId,{includeInactive:true})).find(row=>row.id===disposable.id);
 assert.equal(archived.is_active,0);
 assert(!(await locations.listHierarchy(db,ctx.workspaceId)).some(row=>row.id===disposable.id));
});
