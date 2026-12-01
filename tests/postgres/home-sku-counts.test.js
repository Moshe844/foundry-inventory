'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');

// Home's SKU counts (active SKUs, and active SKUs holding zero or less) used to
// join every SKU row to its stock total: 1.8 s for a 1,000,000-SKU business on
// live. They are now counted from indexes and the SKU stock summary. This
// proves they stay exactly the per-SKU reading of the stock positions in every
// state of the summary: not built yet, current, with queued changes (to a SKU
// that has a total and to one that has none), and folded again. It also covers
// an archived SKU still holding stock, an archived SKU holding none and a SKU
// below zero, and checks that Home reads no SKU row.
test('Home SKU counts equal the per-SKU reading in every state of the stock summary',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,ws=ctx.workspaceId;
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),stock=require('../../src/projections/postgres-sku-stock');
 const truth=async()=>(await db.query(`WITH by_sku AS(SELECT sku_id,sum(on_hand) quantity FROM balances WHERE workspace_id=$1 GROUP BY sku_id)
  SELECT count(*) FILTER(WHERE s.is_active=1)::int sku_count,count(*) FILTER(WHERE s.is_active=1 AND coalesce(b.quantity,0)<=0)::int zero_count
  FROM skus s LEFT JOIN by_sku b ON b.sku_id=s.id WHERE s.workspace_id=$1`,[ws])).rows[0];
 const counts=async()=>{const row=(await db.query(stock.skuCounts(),[ws])).rows[0];return {sku_count:Number(row.sku_count),zero_count:Number(row.zero_count)};};
 const same=async label=>{const want=await truth();assert.deepEqual(await counts(),want,label);return want;};
 const ready=async()=>Boolean((await db.query('SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ws])).rows[0]?.initialized);
 const pending=async()=>(await db.query('SELECT count(DISTINCT sku_id)::int n FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1',[ws])).rows[0].n;
 const build=async()=>{let done=false;for(let n=0;n<20&&!done;n++)done=(await stock.refresh(db,ws)).done;assert(done);assert(await ready());assert.equal(await pending(),0);};
 const at={locationId:f.location.id},make=async name=>(await catalog.createItem(db,ctx,{name,trackingMode:'quantity'})).skuIds[0];
 const receive=(skuId,quantity,key)=>engine.receive(db,ctx,{...at,skuId,quantity,idempotencyKey:'home-counts-'+key});
 const stocked=await make('Counts stocked'),empty=await make('Counts empty'),negative=await make('Counts below zero');
 const archivedFull=await make('Counts archived with stock'),archivedEmpty=await make('Counts archived empty'),late=await make('Counts first stock later');
 await receive(stocked,5,'stocked');await receive(negative,3,'negative');await receive(archivedFull,4,'archived-full');
 await db.query('UPDATE balances SET on_hand=-2 WHERE workspace_id=$1 AND sku_id=$2',[ws,negative]);
 await db.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND id=ANY($2)',[ws,[archivedFull,archivedEmpty]]);

 // Not built yet: the counts read the positions themselves.
 await db.query('DELETE FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ws]);assert.equal(await ready(),false);
 const first=await same('before the summary is built');
 assert(first.zero_count>=3,'empty, below-zero and first-stock-later SKUs hold nothing yet');

 // Current summary, then changes queued after it: one to a SKU with a total
 // (stocked goes to zero), one to a SKU without one (its first stock), and one
 // bringing the below-zero SKU above zero.
 await build();await same('summary current');
 await engine.issue(db,ctx,{...at,skuId:stocked,quantity:5,idempotencyKey:'home-counts-issue'});
 await receive(late,7,'late');await receive(negative,3,'negative-up');
 assert(await ready());assert.equal(await pending(),3,'three SKUs have queued changes');
 const queued=await same('changes queued after the summary');
 await build();assert.deepEqual(await same('queued changes folded'),queued);

 // The archived SKU's stock is still in the summary but never counted.
 assert.equal(Number((await db.query('SELECT on_hand FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1 AND sku_id=$2',[ws,archivedFull])).rows[0].on_hand),4);

 // Home reads no SKU row: every SKU read is answered from an index.
 await db.query('VACUUM(ANALYZE) skus');await db.query('VACUUM(ANALYZE) stockchief_runtime.sku_stock_totals');
 const plan=(await db.transaction(async c=>{await c.query('SET LOCAL enable_seqscan=off');return c.query('EXPLAIN(ANALYZE,FORMAT JSON) '+stock.skuCounts(),[ws]);},{readOnly:true,isolation:'READ COMMITTED',jit:false})).rows[0]['QUERY PLAN'][0],nodes=[];
 const visit=p=>{nodes.push(p);for(const child of p.Plans||[])visit(child);};visit(plan.Plan);
 const skuReads=nodes.filter(p=>p['Relation Name']==='skus'&&p['Actual Loops']>0);assert(skuReads.length);
 // A few pages changed since the last vacuum may still be checked; never the SKU table.
 assert(skuReads.every(p=>p['Node Type']==='Index Only Scan'&&p['Heap Fetches']<=Math.max(10,p['Actual Rows']*p['Actual Loops']/100)),'Home must count SKUs from indexes alone: '+JSON.stringify(skuReads.map(p=>[p['Node Type'],p['Index Name'],p['Heap Fetches']])));
 assert(skuReads.some(p=>p['Index Name']==='ix_skus_archived'),'archived SKUs are found through their own index');
 t.diagnostic(JSON.stringify({first,queued,skuIndexes:skuReads.map(p=>p['Index Name'])}));
});
