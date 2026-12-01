'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');

// A 200,000-product, 1,000,000-SKU business took 5.1 s per Stock overview on
// live: every SKU row was built, held and read twice before being added into
// its product, and the stock totals waited for that to finish. The overview is
// now added up per product in one pass, every read starts at once, and the
// result is kept per business until something it reads changes.
test('the full overview adds variant SKUs into their products exactly, reads at once and is kept until the business changes',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f;
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),presenters=require('../../src/web/postgres-presenters');
 // Four variant SKUs in one product. The overview reads each product's stock
 // from its rollup, which holds every SKU: that equals its active SKUs' stock
 // only because a variant holding stock cannot be archived.
 const tee=await catalog.createItem(db,ctx,{name:'Overview tee',baseCode:'OV-TEE',trackingMode:'quantity',hasVariants:true,options:[{name:'Size',values:['Small','Large']},{name:'Color',values:['Blue','Red']}]});
 assert.equal(tee.skuIds.length,4);
 for(const [n,quantity] of [[0,3],[1,0],[2,5],[3,7]])if(quantity)await engine.receive(db,ctx,{skuId:tee.skuIds[n],locationId:f.location.id,quantity,idempotencyKey:'overview-tee-'+n});
 const variants=require('../../src/domain/postgres-sku-maintenance');
 await assert.rejects(variants.update(db,ctx,tee.itemId,tee.skuIds[3],{active:false}),/remaining stock/);
 await variants.update(db,ctx,tee.itemId,tee.skuIds[1],{active:false});
 assert.equal(Number((await db.query('SELECT is_active FROM skus WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,tee.skuIds[1]])).rows[0].is_active),0);
 // A two-SKU product with no stock at all.
 const empty=await catalog.createItem(db,ctx,{name:'Overview empty pair',baseCode:'OV-PAIR',trackingMode:'quantity',hasVariants:true,options:[{name:'Size',values:['Small','Large']}]});
 assert.equal(empty.skuIds.length,2);

 // Products, SKUs, promised, incoming and every group equal an independent per-SKU reference.
 const checks=require('../helpers/inventory-overview-aggregation-checks');
 const proof=await checks.check(db,ctx);t.diagnostic(JSON.stringify(proof));

 // Every read starts before any of them finishes.
 const events=[],spy={...db,query:(sql,values)=>{events.push('start');return db.query(sql,values).finally(()=>events.push('end'));}};
 const first=await presenters.inventoryPosition(spy,ctx.workspaceId);
 const firstStatements=events.filter(e=>e==='start').length;
 const sizeCheck=events.indexOf('end');assert(sizeCheck>=0);
 const afterSize=events.slice(sizeCheck+1),firstEnd=afterSize.indexOf('end');
 assert(afterSize.slice(0,firstEnd).filter(e=>e==='start').length>=5,`The overview reads ran one after another: ${events.join(',')}`);
 assert.equal(first.position.totals.skus,proof.overviewSkus);

 // Kept: a repeat load reads nothing.
 assert.deepEqual(await presenters.inventoryPosition(spy,ctx.workspaceId),first);
 assert.equal(events.filter(e=>e==='start').length,firstStatements,'A repeat load re-read the business');

 // Stock arriving changes the next load.
 await engine.receive(db,ctx,{skuId:empty.skuIds[0],locationId:f.location.id,quantity:4,idempotencyKey:'overview-pair-arrives'});
 const received=await presenters.inventoryPosition(spy,ctx.workspaceId);
 assert.equal(received.position.totals.onHand,first.position.totals.onHand+4);
 assert(events.filter(e=>e==='start').length>firstStatements,'New stock must be read, not served from the kept overview');
 const groups=g=>Object.fromEntries(g.position.groups.map(x=>[x.key,x.count]));
 assert.equal((groups(received).empty||0),(groups(first).empty||0)-1,'The pair is no longer out of stock');

 // A placed purchase order changes the next load's incoming units.
 const po=await f.workflows.createPurchaseOrder(db,ctx,{supplierId:'fixture-supplier',destinationLocationId:f.location.id,idempotencyKey:'overview-full-po',lines:[{skuId:tee.skuIds[0],quantityUnits:6,unitCost:1}]});
 await f.workflows.approvePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'overview-full-approve'});await f.workflows.placePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'overview-full-place'});
 const ordered=await presenters.inventoryPosition(spy,ctx.workspaceId);
 assert.equal(ordered.position.totals.incoming,received.position.totals.incoming+6);
 await checks.check(db,ctx);
});
