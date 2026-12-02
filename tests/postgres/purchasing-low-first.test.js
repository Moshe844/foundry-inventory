'use strict';process.env.NODE_ENV='test';
// What to order leads with the SKUs already at or below their reorder point. It
// found them with its own pass over every rule and stock position: 4.3 s for a
// million-SKU import, whose SKUs each get a rule, next to the 1.1 s low-stock
// count Buy shows beside it. Unsearched, it now takes them from that count's
// reading. The old pass is kept here as the reference.
const test=require('node:test'),assert=require('node:assert/strict');
const OLD_AT_OR_BELOW=`WITH low AS MATERIALIZED(
  SELECT p.sku_id FROM reorder_policies p LEFT JOIN balances b ON b.workspace_id=p.workspace_id AND b.sku_id=p.sku_id AND b.location_id=p.location_id
  WHERE p.workspace_id=$1 AND p.location_id IS NOT NULL AND p.reorder_point IS NOT NULL AND coalesce(b.on_hand,0)<=p.reorder_point
   AND p.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1))
  UNION
  SELECT p.sku_id FROM reorder_policies p WHERE p.workspace_id=$1 AND p.location_id IS NULL AND p.reorder_point IS NOT NULL
   AND (SELECT coalesce(sum(b.on_hand),0) FROM balances b WHERE b.workspace_id=$1 AND b.sku_id=p.sku_id
    AND b.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1)))<=p.reorder_point)
  SELECT s.id,count(*) OVER()::int AS total FROM low JOIN skus s ON s.workspace_id=$1 AND s.id=low.sku_id JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
  WHERE s.is_active=1 AND i.is_active=1 AND ($2='' OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%' OR s.variant_label ILIKE '%'||$2||'%')
  ORDER BY s.id LIMIT 100`;
test('What to order leads with the same low SKUs as before, read once with the low-stock count',{timeout:240000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,ws=ctx.workspaceId;
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine');
 const lowCount=require('../../src/reports/low-stock-count'),shortages=require('../../src/purchasing/postgres-shortage-list');
 for(const meter of ['active_skus','products'])await db.query("INSERT INTO commercial_entitlement_overrides(id,account_id,meter,limit_units,reason) VALUES($1,$2,$3,NULL,'What to order fixture')",[require('node:crypto').randomUUID(),f.owner.accountId,meter]);
 const annex=await require('../../src/domain/postgres-location-service').createLocation(db,ctx,{name:'Annex',kind:'warehouse'});
 // 130 variants with a warehouse rule (the kind an import sets), more than the 100 the page leads with.
 const item=await catalog.createItem(db,ctx,{name:'Reorder lead',baseCode:'REORDER-LEAD',trackingMode:'quantity',hasVariants:true,
  options:[{name:'Size',values:Array.from({length:130},(_,i)=>'S'+String(i).padStart(3,'0')).join(',')}]});
 await db.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,target_stock,safety_stock,source,created_at,updated_at)
  SELECT 'lead-'||s.id,s.workspace_id,s.id,$2,2,6,0,'manual',now()::text,now()::text FROM skus s WHERE s.workspace_id=$1 AND s.item_id=$3`,[ws,f.location.id,item.itemId]);
 // Some are stocked above their point, some whole-business rules, an archived variant and an archived product.
 for(const [n,skuId] of item.skuIds.entries())if(n%5===0)await engine.receive(db,ctx,{skuId,locationId:f.location.id,quantity:3+n%4,idempotencyKey:'lead-'+n});
 const other=await catalog.createItem(db,ctx,{name:'Whole business rule',trackingMode:'quantity'}),retired=await catalog.createItem(db,ctx,{name:'Retired lead',trackingMode:'quantity'});
 await engine.receive(db,ctx,{skuId:other.skuIds[0],locationId:annex.id,quantity:1,idempotencyKey:'lead-other'});
 for(const skuId of [other.skuIds[0],retired.skuIds[0]])await db.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,target_stock,safety_stock,source,created_at,updated_at)
  VALUES($1,$2,$3,NULL,4,8,0,'manual',now()::text,now()::text)`,['lead-whole-'+skuId,ws,skuId]);
 await db.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,item.skuIds[1]]);
 await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,retired.itemId]);
 const before=(await db.query(OLD_AT_OR_BELOW,[ws,''])).rows;
 assert.equal(before.length,100);assert(before[0].total>100,'more low SKUs than the page leads with');
 const computed=await lowCount.compute(db,ws);
 assert.deepEqual(computed.firstSkuIds,before.map(r=>r.id),'the same first low SKUs in the same order');
 assert.equal(computed.items,before[0].total,'the same number of low SKUs');
 // The page reads them through the low-stock count, not a second pass over the rules.
 const seen=[],spy={...db,query:(sql,values)=>{seen.push(String(sql));return db.query(sql,values);}};
 const page=await shortages.read(spy,ws,{});
 assert(!seen.some(sql=>sql.includes('WITH low AS MATERIALIZED(')),'no second pass over every rule');
 assert.equal(page.atOrBelowTotal,before[0].total);
 const leading=new Set(before.map(r=>r.id));assert(page.rows.length>0&&page.rows.some(r=>leading.has(r.sku_id)),'the low SKUs lead the page');
 // A search still finds low SKUs by name, code or variant.
 const searched=await shortages.read(db,ws,{q:'S00'});
 const expected=(await db.query(OLD_AT_OR_BELOW,[ws,'S00'])).rows;
 assert.equal(searched.atOrBelowTotal,expected[0]?.total||0);
 t.diagnostic(JSON.stringify({low:computed.items,leading:computed.firstSkuIds.length,shown:page.rows.length,searchedLow:searched.atOrBelowTotal}));
});
