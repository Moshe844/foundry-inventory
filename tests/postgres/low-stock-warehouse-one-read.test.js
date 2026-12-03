'use strict';process.env.NODE_ENV='test';const test=require('node:test'),assert=require('node:assert/strict');
// A freshly imported rule table can look nearly empty to the planner, and a left join
// from rules to stock then probes stock once per rule (50,000 probes in the round-17
// cold qualification). Turning hash and merge joins off makes per-rule probes the
// planner's only cheap choice here; the whole-inventory reading must still read each
// warehouse's stock range once and return the same rows.
test('whole-inventory low stock reads warehouse stock once even when the planner prefers per-rule probes',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,locations=require('../../src/domain/postgres-location-service'),receipt=require('../../src/accounting/postgres-stock-receipt'),catalog=require('../../src/domain/postgres-catalog-service'),low=require('../../src/reports/low-stock-source');
 const annex=await locations.createLocation(db,ctx,{name:'Annex',kind:'warehouse'}),sku={};
 for(const name of ['low','covered','empty','elsewhere'])sku[name]=(await catalog.createItem(db,ctx,{name:'One read '+name,baseCode:'ONE-READ-'+name.toUpperCase(),trackingMode:'quantity',purchaseCost:'1'})).skuIds[0];
 for(const [name,locationId,quantity]of [['low',f.location.id,2],['covered',f.location.id,10],['elsewhere',f.location.id,5],['elsewhere',annex.id,1]])await receipt.receive(db,ctx,{skuId:sku[name],locationId,quantity,idempotencyKey:'one-read-'+name+'-'+locationId});
 await db.transaction(c=>require('../../src/operations/postgres-reorder-policies').setManyInTransaction(c,ctx,[
  {skuId:sku.low,locationId:f.location.id,reorderPoint:3,targetStock:6},{skuId:sku.covered,locationId:f.location.id,reorderPoint:3,targetStock:6},
  {skuId:sku.empty,locationId:f.location.id,reorderPoint:0,targetStock:2},{skuId:sku.elsewhere,locationId:annex.id,reorderPoint:1,targetStock:4},
  {skuId:f.item.skuIds[0],reorderPoint:10,targetStock:12}]));
 const itemIds=(await db.query('SELECT id FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows.map(r=>r.id);
 const report=rows=>rows.map(r=>[r.product,r.location,Number(r.on_hand),Number(r.reorder_point)].join('|')).sort(),ids=rows=>rows.map(r=>r.sku_id).sort();
 const read=async(c,options,values=[ctx.workspaceId])=>(await c.query(`SELECT * FROM (${low.source(options)}) x`,values)).rows;
 const stockLoops=async(c,options)=>{const plan=(await c.query(`EXPLAIN (ANALYZE,FORMAT JSON) SELECT * FROM (${low.source(options)}) x`,[ctx.workspaceId])).rows[0]['QUERY PLAN'][0].Plan,nodes=[];
  const visit=n=>{nodes.push(n);for(const child of n.Plans||[])visit(child);};visit(plan);return nodes.filter(n=>n['Relation Name']==='balances'&&n['Actual Loops']>0).map(n=>n['Actual Loops']);};
 const expected=['One read elsewhere|Annex|1|1','One read empty|Dispatch|0|0','One read low|Dispatch|2|3','Parcel item|Whole business|4|10'];
 await db.transaction(async c=>{
  assert.deepEqual(report(await read(c,{})),expected);
  assert.deepEqual(report(await read(c,{scopeItems:true},[ctx.workspaceId,itemIds])),expected,'The item-scoped reading agrees with the whole inventory');
  assert.deepEqual(ids(await read(c,{skuIdsOnly:true})),[sku.low,sku.empty,sku.elsewhere,f.item.skuIds[0]].sort());
  await c.query('SET LOCAL enable_hashjoin=off');await c.query('SET LOCAL enable_mergejoin=off');
  for(const options of [{},{skuIdsOnly:true}]){const loops=await stockLoops(c,options);
   assert(loops.length>0,'The warehouse rules read stock');assert(loops.every(n=>n===1),'Read each warehouse stock range once, not once per rule: '+JSON.stringify(loops));}
  assert.deepEqual(report(await read(c,{})),expected,'Forced plans return the same rows');
  assert.deepEqual(ids(await read(c,{skuIdsOnly:true})),[sku.low,sku.empty,sku.elsewhere,f.item.skuIds[0]].sort());
 });
 // Whole-business rules alone never read warehouse stock positions.
 await db.query('DELETE FROM reorder_policies WHERE workspace_id=$1 AND location_id IS NOT NULL',[ctx.workspaceId]);
 await db.transaction(async c=>{for(const options of [{},{skuIdsOnly:true}]){const plan=(await c.query(`EXPLAIN (ANALYZE,FORMAT JSON) SELECT * FROM (${low.source(options)}) x`,[ctx.workspaceId])).rows[0]['QUERY PLAN'][0].Plan,nodes=[];
  const visit=n=>{nodes.push(n);for(const child of n.Plans||[])visit(child);};visit(plan);
  assert(!nodes.some(n=>n['Relation Name']==='balances'&&n['Actual Loops']>0&&/location_id = ANY/.test((n['Index Cond']||'')+' '+(n.Filter||''))),'No warehouse rule, no warehouse stock read');}
  assert.deepEqual(report(await read(c,{})),['Parcel item|Whole business|4|10']);});
 t.diagnostic(JSON.stringify({warehouseStockReadOnce:true,forcedPlansExact:true,paidCalls:0}));
});
