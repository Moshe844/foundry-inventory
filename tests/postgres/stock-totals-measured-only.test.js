'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');

// The business stock total used to read every product row by key, only to tell
// counted from measured units: 2 s for a 200,000-product business on live, on
// Home and Stock overview alike. It now takes the whole rollup total, which
// reads no product, and looks up measured products only. This proves the
// figures are exactly the old ones and that counted products are not read.
const before=(workspace,location=null)=>{const where=`r.workspace_id=${workspace}${location?` AND r.location_id=${location}`:''}`,MEASURED='coalesce(i.quantity_precision,0)>0';
 return `(SELECT jsonb_build_object('units',coalesce(sum(t.quantity) FILTER(WHERE NOT t.measured),0),
    'measured',coalesce(jsonb_agg(jsonb_build_object('unit',t.unit,'quantity',t.quantity) ORDER BY t.unit) FILTER(WHERE t.measured AND t.quantity<>0),'[]'::jsonb))
  FROM (SELECT ${MEASURED} AS measured,CASE WHEN ${MEASURED} THEN coalesce(nullif(i.unit_label,''),'measured') END AS unit,sum(r.on_hand) AS quantity
    FROM item_location_balances r CROSS JOIN LATERAL(SELECT i.workspace_id,i.quantity_precision,i.unit_label FROM items i WHERE i.id=r.item_id OFFSET 0) i
    WHERE ${where} AND i.workspace_id=r.workspace_id GROUP BY 1,2) t)`;};

test('the business stock total equals the per-product reading and looks up measured products only',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f;
 const catalog=require('../../src/domain/postgres-catalog-service'),receipt=require('../../src/accounting/postgres-stock-receipt'),locations=require('../../src/domain/postgres-location-service'),stock=require('../../src/domain/stock-totals');
 const annex=await locations.createLocation(db,ctx,{name:'Annex',kind:'warehouse'});
 const receive=(skuId,locationId,quantity,key)=>receipt.receive(db,ctx,{skuId,locationId,quantity,unitCost:'1.00',idempotencyKey:'stock-total-'+key});
 const measured=async(name,unitLabel)=>{const item=await catalog.createItem(db,ctx,{name,trackingMode:'quantity'});
  await db.transaction(c=>require('../../src/domain/stock-quantity').save(c,ctx,item.itemId,{unitLabel,quantityPrecision:3,quantityIncrement:'0.001'}));return item;};
 // Counted products at two locations, one of them archived (its stock still counts, as before).
 const pairs=await catalog.createItem(db,ctx,{name:'Stock total pairs',trackingMode:'quantity'});
 await receive(pairs.skuIds[0],f.location.id,5,'pairs-main');await receive(pairs.skuIds[0],annex.id,2,'pairs-annex');
 const old=await catalog.createItem(db,ctx,{name:'Stock total archived',trackingMode:'quantity'});
 await receive(old.skuIds[0],annex.id,4,'archived');await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,old.itemId]);
 // Measured products: kilograms at both locations, metres, a blank unit label (saved as "unit"), and one holding nothing.
 const kg=await measured('Stock total flour','kg');await receive(kg.skuIds[0],f.location.id,'3.75','kg-main');await receive(kg.skuIds[0],annex.id,'0.5','kg-annex');
 const metres=await measured('Stock total cable','m');await receive(metres.skuIds[0],annex.id,'12.125','m-annex');
 const blank=await measured('Stock total resin','');await receive(blank.skuIds[0],f.location.id,'1.5','blank-main');
 await measured('Stock total empty','l');
 // Another business's stock never counts here.
 const foreign=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Foreign totals',businessName:'Other totals business',email:randomUUID()+'@example.test',password:'ForeignTotals!'+randomUUID()});
 const foreignCtx={workspaceId:foreign.workspaceId,actorId:foreign.userId},foreignShelf=await locations.createLocation(db,foreignCtx,{name:'Foreign shelf',kind:'warehouse'});
 const foreignItem=await catalog.createItem(db,foreignCtx,{name:'Foreign stock',trackingMode:'quantity'});
 await require('../../src/domain/postgres-inventory-engine').receive(db,foreignCtx,{skuId:foreignItem.skuIds[0],locationId:foreignShelf.id,quantity:999,idempotencyKey:'stock-total-foreign'});

 const read=async sql=>(await db.query(sql,[ctx.workspaceId])).rows[0].totals;
 const now=await read(`SELECT ${stock.totalsSql('$1')} AS totals`),then=await read(`SELECT ${before('$1')} AS totals`);
 assert.deepEqual(now,then,'The business total changed');
 assert(Number(now.units)>0);assert.deepEqual(now.measured.map(m=>m.unit),['kg','m','unit']);
 assert.deepEqual(await stock.forBusiness(db,ctx.workspaceId),stock.read(then));
 // Per location, as the location list and Ask read it.
 for(const location of [f.location.id,annex.id]){
  const rows=(await db.query(`SELECT ${stock.totalsSql('l.workspace_id','l.id')} AS now,${before('l.workspace_id','l.id')} AS then FROM locations l WHERE l.workspace_id=$1 AND l.id=$2`,[ctx.workspaceId,location])).rows[0];
  assert.deepEqual(rows.now,rows.then,'A location total changed');
 }
 // Per business, as the business list reads it.
 const listed=(await db.query(`SELECT w.id,${stock.totalsSql('w.id')} AS now,${before('w.id')} AS then FROM workspaces w WHERE w.id=ANY($1)`,[[ctx.workspaceId,foreign.workspaceId]])).rows;
 for(const row of listed)assert.deepEqual(row.now,row.then,'A business list total changed');

 // Only measured products are read; counted ones never are.
 const measuredProducts=Number((await db.query('SELECT count(*) n FROM items WHERE workspace_id=$1 AND quantity_precision>0',[ctx.workspaceId])).rows[0].n);
 const plan=(await db.query(`EXPLAIN (ANALYZE,FORMAT JSON) SELECT ${stock.totalsSql('$1')} AS totals`,[ctx.workspaceId])).rows[0]['QUERY PLAN'][0];
 const nodes=[];const visit=n=>{nodes.push(n);for(const p of n.Plans||[])visit(p);};visit(plan.Plan);
 const productRows=nodes.filter(n=>n['Relation Name']==='items').reduce((sum,n)=>sum+Number(n['Actual Rows'])*Number(n['Actual Loops']||1),0);
 assert(productRows<=measuredProducts,`Read ${productRows} product rows for ${measuredProducts} measured products`);
 t.diagnostic(JSON.stringify({totals:now,measuredProducts,productRowsRead:productRows}));
});
