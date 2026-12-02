'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');

// The low-stock count (Buy, the Reports card, the low-stock report headline)
// added up each whole-business rule's positions across active warehouses, rule
// by rule: 1.6-1.8 s for the first Reports load of a 50,000-variant business
// whose every variant has one. It now joins the rules to the SKU stock summary
// less inactive warehouses. The old query is kept here as the reference; the
// counts must be identical in every state of the summary.
const BEFORE=`WITH active AS MATERIALIZED (SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1),
 local AS MATERIALIZED (SELECT p.sku_id,p.location_id FROM reorder_policies p JOIN active a ON a.id=p.location_id
   LEFT JOIN balances b ON b.workspace_id=$1 AND b.location_id=p.location_id AND b.sku_id=p.sku_id
   WHERE p.workspace_id=$1 AND p.reorder_point IS NOT NULL AND coalesce(b.on_hand,0)<=p.reorder_point),
 whole AS MATERIALIZED (SELECT p.sku_id,NULL::text AS location_id FROM reorder_policies p
   WHERE p.workspace_id=$1 AND coalesce(p.location_id,'')='' AND p.location_id IS NULL AND p.reorder_point IS NOT NULL
   AND (SELECT coalesce(sum(b.on_hand),0) FROM balances b WHERE b.workspace_id=$1 AND b.sku_id=p.sku_id
     AND b.location_id IN (SELECT id FROM active))<=p.reorder_point),
 archived AS MATERIALIZED (SELECT s.id FROM skus s LEFT JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id
   WHERE s.workspace_id=$1 AND (s.is_active<>1 OR i.is_active IS DISTINCT FROM 1)),
 low AS MATERIALIZED (SELECT x.sku_id,x.location_id FROM (SELECT * FROM local UNION ALL SELECT * FROM whole) x
   WHERE NOT EXISTS (SELECT 1 FROM archived WHERE archived.id=x.sku_id))
 SELECT 'total' AS kind,NULL::text AS location_id,NULL::text AS location,(SELECT count(*) FROM (SELECT DISTINCT sku_id FROM low) items)::int AS items
 UNION ALL
 SELECT 'location' AS kind,low.location_id,coalesce(l.name,'Whole business') AS location,count(*)::int AS items
 FROM low LEFT JOIN locations l ON l.workspace_id=$1 AND l.id=low.location_id GROUP BY low.location_id,l.name`;

test('the low-stock count equals the per-rule reading in every state of the stock summary',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,ws=ctx.workspaceId;
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),locations=require('../../src/domain/postgres-location-service');
 const lowCount=require('../../src/reports/low-stock-count'),stock=require('../../src/projections/postgres-sku-stock');
 const shape=rows=>rows.map(r=>[r.kind,r.location_id,r.location,Number(r.items)]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 // What to order leads with the first low items in SKU order, from the same reading.
 const BEFORE_FIRST=BEFORE.slice(0,BEFORE.indexOf(" SELECT 'total'"))+` SELECT sku_id FROM (SELECT DISTINCT sku_id FROM low) x ORDER BY sku_id LIMIT ${lowCount.FIRST}`;
 const same=async label=>{const want=shape((await db.query(BEFORE,[ws])).rows),got=shape((await db.query(lowCount.QUERY,[ws])).rows.filter(r=>r.kind!=='first'));assert.deepEqual(got,want,label);
  const firstWant=(await db.query(BEFORE_FIRST,[ws])).rows.map(r=>r.sku_id),computed=await lowCount.compute(db,ws);
  assert.deepEqual(computed.firstSkuIds,firstWant,label+': the first low items in SKU order');assert(firstWant.length>0,label+': some items are low');
  return want;};
 const ready=async()=>Boolean((await db.query('SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ws])).rows[0]?.initialized);
 const build=async()=>{let done=false;for(let n=0;n<20&&!done;n++)done=(await stock.refresh(db,ws)).done;assert(done);assert(await ready());};
 const annex=await locations.createLocation(db,ctx,{name:'Annex',kind:'warehouse'}),closing=await locations.createLocation(db,ctx,{name:'Closing',kind:'warehouse'});
 const make=async name=>(await catalog.createItem(db,ctx,{name,trackingMode:'quantity'})).skuIds[0];
 const receive=(skuId,locationId,quantity,key)=>engine.receive(db,ctx,{skuId,locationId,quantity,idempotencyKey:'low-count-'+key});
 const rule=(skuId,locationId,point)=>db.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,target_stock,created_at,updated_at)
  VALUES($1,$2,$3,$4,$5::int,$6::int,now()::text,now()::text)`,['low-count-rule-'+skuId+'-'+(locationId||'all'),ws,skuId,locationId,point,point*2]);
 // Whole-business rules: low across warehouses, comfortably stocked, exactly at
 // the point, never stocked, stocked mostly in a warehouse that will close, and
 // archived (never counted). Local rules keep their own path.
 const low=await make('Low overall'),plenty=await make('Plenty overall'),edge=await make('At the point'),none=await make('Never stocked');
 const closingHeavy=await make('Mostly in closing'),archived=await make('Archived low'),local=await make('Local rule');
 await receive(low,f.location.id,2,'low-main');await receive(low,annex.id,1,'low-annex');
 await receive(plenty,f.location.id,20,'plenty');await receive(edge,annex.id,5,'edge');
 await receive(closingHeavy,closing.id,9,'closing-heavy');await receive(closingHeavy,f.location.id,1,'closing-heavy-main');
 await receive(archived,f.location.id,1,'archived');await receive(local,annex.id,2,'local');
 for(const [sku,point] of [[low,5],[plenty,5],[edge,5],[none,5],[closingHeavy,5],[archived,5]])await rule(sku,null,point);
 await rule(local,annex.id,3);await rule(plenty,f.location.id,25);
 await db.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,archived]);
 // A product archived as a whole: its variants are not counted either.
 const retired=await make('Retired product');await receive(retired,f.location.id,1,'retired');await rule(retired,null,5);await rule(retired,annex.id,5);
 await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=(SELECT item_id FROM skus WHERE id=$2)',[ws,retired]);

 // Not built yet: positions are added up per rule, as before.
 await db.query('DELETE FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ws]);assert.equal(await ready(),false);
 const first=await same('before the summary is built');
 // Built, then changes queued after it: the low variant is restocked above its
 // point, the never-stocked one gets its first stock, the edge one drops below.
 await build();await same('summary current');
 await receive(low,annex.id,10,'low-restock');await receive(none,annex.id,2,'none-first');
 await engine.issue(db,ctx,{skuId:edge,locationId:annex.id,quantity:1,idempotencyKey:'low-count-edge-issue'});
 assert((await db.query('SELECT count(*)::int n FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1',[ws])).rows[0].n>0,'changes are queued');
 const queued=await same('changes queued after the summary');
 // A warehouse closes with stock still in it: that stock no longer counts.
 await db.query('UPDATE locations SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,closing.id]);
 const closed=await same('a warehouse holding stock is inactive');
 await build();assert.deepEqual(await same('queued changes folded'),closed);
 assert.notDeepEqual(queued,first,'queued changes move the counts');assert.notDeepEqual(closed,queued,'closing a warehouse moves the counts');

 // With the summary current and no inactive warehouse, whole-business rules
 // read no stock positions at all.
 await db.query('UPDATE locations SET is_active=1 WHERE workspace_id=$1 AND id=$2',[ws,closing.id]);
 await db.query('DELETE FROM reorder_policies WHERE workspace_id=$1 AND location_id IS NOT NULL',[ws]);await same('whole-business rules only');
 const plan=(await db.query('EXPLAIN(ANALYZE,FORMAT JSON) '+lowCount.QUERY,[ws])).rows[0]['QUERY PLAN'][0],nodes=[];
 const visit=p=>{nodes.push(p);for(const child of p.Plans||[])visit(child);};visit(plan.Plan);
 const positionReads=nodes.filter(p=>p['Relation Name']==='balances'&&p['Actual Loops']>0);
 assert.deepEqual(positionReads.map(p=>[p['Node Type'],p['Actual Loops']]),[],'whole-business rules must come from the SKU stock summary');
 t.diagnostic(JSON.stringify({first,queued,closed}));
});
