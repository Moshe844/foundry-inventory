'use strict';process.env.NODE_ENV='test';const test=require('node:test'),assert=require('node:assert/strict'),stock=require('../../src/projections/postgres-sku-stock');
// A business whose first stock summary was never built (on live: a new
// 1,000,000-SKU business straight after its import) must get it built in
// bounded chunks, with totals exactly equal to its stock positions, while stock
// keeps moving.
async function quantities(db,id){return(await db.query('SELECT sku_id,quantity::text quantity FROM ('+stock.source()+') s WHERE quantity<>0 ORDER BY sku_id',[id])).rows.map(r=>[r.sku_id,Number(r.quantity)]);}
async function positions(db,id){return(await db.query('SELECT sku_id,sum(on_hand)::text quantity FROM balances WHERE workspace_id=$1 GROUP BY sku_id HAVING sum(on_hand)<>0 ORDER BY sku_id',[id])).rows.map(r=>[r.sku_id,Number(r.quantity)]);}
function counting(db,seen){return new Proxy(db,{get(target,prop){if(prop!=='transaction')return Reflect.get(target,prop);
 return (fn,options)=>target.transaction(c=>fn(new Proxy(c,{get(client,p){if(p!=='query')return Reflect.get(client,p);
  return (sql,params)=>{if(/WITH chunk AS/.test(sql))seen.fold++;if(/WITH listed AS[\s\S]*FROM stockchief_runtime\.sku_stock_pending/.test(sql))seen.clear++;if(/WITH listed AS[\s\S]*FROM stockchief_runtime\.sku_stock_totals\s/.test(sql))seen.drop++;
   if(/FROM balances WHERE workspace_id=\$1 GROUP BY|DELETE FROM stockchief_runtime\.sku_stock_(totals|pending) WHERE workspace_id=\$1(?! AND sku_id)/.test(sql))seen.whole++;return client.query(sql,params);};}})),options);}});}
test('A never-built stock summary is built in bounded chunks with exact totals while stock moves',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,engine=require('../../src/domain/postgres-inventory-engine'),catalog=require('../../src/domain/postgres-catalog-service'),places=require('../../src/domain/postgres-location-service');
 const locations=[f.location.id];for(const name of ['North bay','South bay'])locations.push((await places.createLocation(db,ctx,{name,kind:'warehouse'})).id);
 const skus=[f.item.skuIds[0]];for(let n=0;n<6;n++)skus.push((await catalog.createItem(db,ctx,{name:'Chunked stock '+n,baseCode:'CHUNK-'+n,trackingMode:'quantity'})).skuIds[0]);
 // Spread most SKUs over several locations, so chunk edges split one SKU's positions.
 let key=0;for(const [s,sku] of skus.entries())for(const [l,location] of locations.entries())if((s+l)%4!==3)await engine.receive(db,ctx,{skuId:sku,locationId:location,quantity:1+s*3+l,idempotencyKey:'chunk-seed-'+(++key)});
 await engine.issue(db,ctx,{skuId:skus[2],locationId:locations[0],quantity:2,idempotencyKey:'chunk-seed-issue'});
 const expectedPositions=Number((await db.query('SELECT count(*)::int n FROM balances WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n);assert(expectedPositions>=12);
 // Like the live business: no summary state, no totals, every change still queued.
 await db.query('DELETE FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ctx.workspaceId]);await db.query('DELETE FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1',[ctx.workspaceId]);
 const queued=Number((await db.query('SELECT count(*)::int n FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n);assert(queued>=skus.length);
 assert.deepEqual(await quantities(db,ctx.workspaceId),await positions(db,ctx.workspaceId));
 await assert.rejects(stock.refreshBatch(db,ctx.workspaceId,{bootstrapChunk:0}),TypeError);await assert.rejects(stock.refreshBatch(db,ctx.workspaceId,{bootstrapChunk:20001}),TypeError);
 const seen={fold:0,clear:0,drop:0,whole:0};
 await stock.refreshBatch(counting(db,seen),ctx.workspaceId,{bootstrapChunk:2,beforePublish:()=>engine.receive(db,ctx,{skuId:skus[1],locationId:locations[1],quantity:5,idempotencyKey:'chunk-race'})});
 assert.equal(seen.whole,0,'No statement totals every position at once');
 assert.equal(seen.fold,Math.ceil(expectedPositions/2)+1,'Positions are folded two at a time');assert(seen.clear>=Math.ceil(queued/2),'Queued changes are cleared two at a time');
 assert.equal((await db.query('SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].initialized,true);
 // Only the receipt that committed after the snapshot is still queued; everything else is in the totals.
 const left=(await db.query('SELECT sku_id,quantity_delta::text q FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1',[ctx.workspaceId])).rows;assert.deepEqual(left.map(r=>[r.sku_id,Number(r.q)]),[[skus[1],5]]);
 assert.deepEqual(await quantities(db,ctx.workspaceId),await positions(db,ctx.workspaceId));
 const totals=(await db.query('SELECT sku_id,on_hand::text q FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1 ORDER BY sku_id',[ctx.workspaceId])).rows.map(r=>[r.sku_id,Number(r.q)]);
 const before=(await positions(db,ctx.workspaceId)).map(([sku,q])=>[sku,sku===skus[1]?q-5:q]).filter(([,q])=>q!==0);assert.deepEqual(totals.filter(([,q])=>q!==0),before);
 // A later refresh folds the race receipt; the default chunk gives the same totals from scratch.
 assert((await stock.refresh(db,ctx.workspaceId)).done);assert.deepEqual(await quantities(db,ctx.workspaceId),await positions(db,ctx.workspaceId));
 const chunked=(await db.query('SELECT sku_id,on_hand::text q FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1 ORDER BY sku_id',[ctx.workspaceId])).rows;
 // A rebuild over existing totals drops them in chunks too, then gives the same totals as the default chunk.
 await db.query('UPDATE stockchief_runtime.sku_stock_state SET initialized=false WHERE workspace_id=$1',[ctx.workspaceId]);const rebuilt={fold:0,clear:0,drop:0,whole:0};
 await stock.refreshBatch(counting(db,rebuilt),ctx.workspaceId,{bootstrapChunk:2});assert.equal(rebuilt.whole,0);assert.equal(rebuilt.drop,Math.ceil(chunked.length/2)+1,'Old totals are dropped two at a time');
 assert.deepEqual(await quantities(db,ctx.workspaceId),await positions(db,ctx.workspaceId));
 await db.query('UPDATE stockchief_runtime.sku_stock_state SET initialized=false WHERE workspace_id=$1',[ctx.workspaceId]);await stock.refreshBatch(db,ctx.workspaceId);
 assert.deepEqual((await db.query('SELECT sku_id,on_hand::text q FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1 ORDER BY sku_id',[ctx.workspaceId])).rows,chunked);
 assert.deepEqual(await quantities(db,ctx.workspaceId),await positions(db,ctx.workspaceId));
 t.diagnostic(JSON.stringify({positions:expectedPositions,queued,foldStatements:seen.fold,clearStatements:seen.clear,dropStatements:rebuilt.drop,wholeStatements:seen.whole+rebuilt.whole,exact:true}));
});
