'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');

// Past the product limit the overview shows only its counts, so it must decide
// that before grouping stock, valuing it or adding up cost coverage. A
// 1,000,000-product business spent 5-6 s on every load doing that work.
test('an inventory past the overview limit is counted, not grouped, and crosses the line at the same size as before',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f;
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),presenters=require('../../src/web/postgres-presenters');
 assert.equal(presenters.OVERVIEW_PRODUCT_LIMIT,250000);
 for(const [name,quantity] of [['Large overview alpha',5],['large overview beta',0],['Large overview gamma',2]]){
  const item=await catalog.createItem(db,ctx,{name,trackingMode:'quantity'});
  if(quantity)await engine.receive(db,ctx,{skuId:item.skuIds[0],locationId:f.location.id,quantity,idempotencyKey:'large-'+name});
 }
 // Neither of these is a product the overview counts: an archived product, and
 // an active product whose only SKU is archived.
 const archived=await catalog.createItem(db,ctx,{name:'Archived overview product',trackingMode:'quantity'});
 await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,archived.itemId]);
 const skuless=await catalog.createItem(db,ctx,{name:'Overview product without an active SKU',trackingMode:'quantity'});
 await db.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,skuless.skuIds[0]]);
 // Another business's catalogue never counts here.
 const foreign=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Foreign large',businessName:'Other large business',email:randomUUID()+'@example.test',password:'ForeignLarge!'+randomUUID()});
 for(let n=0;n<4;n++)await catalog.createItem(db,{workspaceId:foreign.workspaceId,actorId:foreign.userId},{name:'Foreign product '+n,trackingMode:'quantity'});

 const spy=()=>{const statements=[];return {statements,db:{...db,query:(sql,values)=>{statements.push(String(sql));return db.query(sql,values);}}};};
 const full=spy(),summary=await presenters.inventoryPosition(full.db,ctx.workspaceId);
 assert.equal(summary.position.tooLarge,false);assert(summary.position.groups.length>0);
 assert(full.statements.some(sql=>sql.includes('WITH product_skus AS MATERIALIZED')),'Under the limit the full overview still runs');
 const {products,skus,locations}=summary.position.totals;
 const activeItems=Number((await db.query('SELECT count(*) n FROM items WHERE workspace_id=$1 AND is_active=1',[ctx.workspaceId])).rows[0].n);
 assert.equal(activeItems,products+1,'The product without an active SKU is active but is not counted as a product');

 // Past the limit: the same counts, read without touching stock, cost or orders.
 const large=spy(),position=await presenters.inventoryPosition(large.db,ctx.workspaceId,{productLimit:products-1});
 assert.equal(position.position.tooLarge,true);
 assert.deepEqual(position.position.groups,[]);
 assert.deepEqual(position.position.totals,{locations,products,skus});
 // The first products of the stock table, in its order.
 const tableOrder=(await db.query('SELECT name FROM items WHERE workspace_id=$1 AND is_active=1 ORDER BY name COLLATE stockchief_natural,id LIMIT 12',[ctx.workspaceId])).rows.map(r=>r.name);
 assert.deepEqual(position.position.productNames,tableOrder);
 assert.deepEqual([...position.position.productNames].sort(),[...summary.position.productNames].sort());
 assert.equal(position.stockValue,null);
 assert(large.statements.length<=4,`Counting a large inventory took ${large.statements.length} statements`);
 for(const sql of large.statements)assert.doesNotMatch(sql,/balances|sku_stock|sku_cost|sales_stock_commitments|purchase_order|cost_coverage|product_skus|product_stock/,'A too-large overview must not read stock, cost or orders');
 const firstLoad=large.statements.length;
 // Loading it again reads nothing; the overview is kept until the business changes.
 assert.deepEqual(await presenters.inventoryPosition(large.db,ctx.workspaceId,{productLimit:products-1}),position);
 assert.equal(large.statements.length,firstLoad,'A repeat load re-counts nothing');
 // Archiving a product changes the counts on the next load.
 const gone=(await db.query("SELECT id FROM items WHERE workspace_id=$1 AND name='Large overview gamma'",[ctx.workspaceId])).rows[0].id;
 await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,gone]);
 const fewer=await presenters.inventoryPosition(large.db,ctx.workspaceId,{productLimit:products-2});
 assert.deepEqual(fewer.position.totals,{locations,products:products-1,skus:skus-1});
 assert(!fewer.position.productNames.includes('Large overview gamma'));
 await db.query('UPDATE items SET is_active=1 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,gone]);
 t.diagnostic(JSON.stringify({products,skus,locations,activeItems,firstLoadStatements:firstLoad,names:position.position.productNames}));

 // More active products than the limit, but no more counted products than it:
 // the full overview, exactly as before.
 const edge=spy(),same=await presenters.inventoryPosition(edge.db,ctx.workspaceId,{productLimit:products});
 assert.equal(same.position.tooLarge,false);
 assert.deepEqual(same,summary);
 assert(edge.statements.some(sql=>sql.includes('WITH product_skus AS MATERIALIZED')));

 for(const productLimit of [-1,1.5,Number.NaN,'10'])await assert.rejects(presenters.inventoryPosition(db,ctx.workspaceId,{productLimit}),TypeError);
});
