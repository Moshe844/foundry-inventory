'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');

// "Cancel the rest" on a part-shipped order sets it to CANCELLED. The units that
// already left must still be returnable and creditable, while nothing beyond them
// can come back and a cancelled order that never shipped stays non-returnable.
test('goods that left a part-shipped order stay returnable and creditable after the rest is cancelled',{timeout:240000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t,{units:40}),{db,ctx,workflows}=f;
 const returns=require('../../src/operations/postgres-returns');
 const order=await workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',fulfillmentLocationId:f.location.id,idempotencyKey:'part-sale',lines:[{skuId:f.item.skuIds[0],quantity:30,unitPriceMinor:200}]});
 await workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:'part-sale-confirm'});
 await workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:'part-sale-fulfil',lines:[{lineId:order.lineIds[0],locationId:f.location.id,quantity:20}]});
 await workflows.cancelSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:'part-sale-cancel-rest'});
 const status=async id=>(await db.query('SELECT status FROM sales_orders WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id])).rows[0].status;
 assert.equal(await status(order.salesOrderId),'CANCELLED');
 assert.equal(await f.balance(),20);

 const requested=await returns.requestCustomerReturn(db,ctx,{salesOrderId:order.salesOrderId,quarantineLocationId:f.location.id,resolution:'REFUND',reason:'Damaged in transit',idempotencyKey:'part-return',lines:[{salesOrderLineId:order.lineIds[0],quantity:2}]});
 assert.equal(requested.status,'REQUESTED');
 await assert.rejects(returns.requestCustomerReturn(db,ctx,{salesOrderId:order.salesOrderId,quarantineLocationId:f.location.id,resolution:'REFUND',idempotencyKey:'part-return-too-many',lines:[{salesOrderLineId:order.lineIds[0],quantity:19}]}),/exceeds the quantity that actually left/);

 await returns.authorizeCustomerReturn(db,ctx,requested.customerReturnId,{idempotencyKey:'part-return-authorize'});
 let record=await returns.getCustomerReturn(db,ctx.workspaceId,requested.customerReturnId);
 await returns.receiveCustomerReturn(db,ctx,record.id,{idempotencyKey:'part-return-receive',lines:[{lineId:record.lines[0].id,quantity:2}]});
 record=await returns.getCustomerReturn(db,ctx.workspaceId,record.id);
 await returns.inspectCustomerReturn(db,ctx,record.id,{idempotencyKey:'part-return-inspect',lines:[{lineId:record.lines[0].id,restock:2,restockLocationId:f.location.id}]});
 record=await returns.getCustomerReturn(db,ctx.workspaceId,record.id);
 assert.equal(await f.balance(),22);
 if(!returns.refundSummary(record).posted)await returns.refundCustomerReturn(db,ctx,record.id,{idempotencyKey:'part-return-credit',destination:'AR'});
 record=await returns.getCustomerReturn(db,ctx.workspaceId,record.id);
 const credit=returns.refundSummary(record);
 assert.equal(credit.posted,true);
 assert.equal(credit.totalMinor,400);

 const unshipped=await workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',fulfillmentLocationId:f.location.id,idempotencyKey:'unshipped-sale',lines:[{skuId:f.item.skuIds[0],quantity:5,unitPriceMinor:200}]});
 await workflows.confirmSalesOrder(db,ctx,unshipped.salesOrderId,{idempotencyKey:'unshipped-sale-confirm'});
 await workflows.cancelSalesOrder(db,ctx,unshipped.salesOrderId,{idempotencyKey:'unshipped-sale-cancel'});
 assert.equal(await status(unshipped.salesOrderId),'CANCELLED');
 await assert.rejects(returns.requestCustomerReturn(db,ctx,{salesOrderId:unshipped.salesOrderId,quarantineLocationId:f.location.id,resolution:'REFUND',idempotencyKey:'unshipped-return',lines:[{salesOrderLineId:unshipped.lineIds[0],quantity:1}]}),/Only goods that actually left can be returned/);

 const capabilities=require('../../src/assistant/postgres-workflow-capabilities');
 const spec=capabilities.SPECS.find(s=>s.name==='customer_return.request');
 const numbers=Object.fromEntries((await db.query('SELECT id,order_number,status,customer_id,currency,version FROM sales_orders WHERE workspace_id=$1',[ctx.workspaceId])).rows.map(r=>[r.id,r]));
 const draft=await spec.build(db,ctx,numbers[order.salesOrderId],{sku:f.item.baseCode||undefined,quantity:1,reason:'Wrong size',location:'Dispatch',returnResolution:'refund'});
 assert.equal(draft.payload.lines[0].quantity,1);
 assert.equal(draft.payload.salesOrderId,order.salesOrderId);
 await assert.rejects(spec.build(db,ctx,numbers[unshipped.salesOrderId],{quantity:1,reason:'Wrong size',location:'Dispatch',returnResolution:'refund'}),/Nothing on this order left the warehouse/);
});
