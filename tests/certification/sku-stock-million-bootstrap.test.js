'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
// On live, a new 1,000,000-SKU business could never build its first stock
// summary: the one-statement build hit the 15 s statement limit (57014) on every
// attempt. This builds it through the real refresh, under that same limit, from
// positions and queued changes that arrived in import-sized transactions.
const count=Number(process.env.STOCKCHIEF_STOCK_SUMMARY_POSITIONS||1000000);
test('a 1,000,000-position business builds its first stock summary within the statement limit, exactly',
 {skip:process.env.STOCKCHIEF_RUN_LARGE_STOCK_SUMMARY!=='1',timeout:60*60*1000},async t=>{
 assert(Number.isSafeInteger(count)&&count>=1000&&count<=2000000);
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});await require('../../src/db/migrate-postgres').migratePostgres(db);
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Scale owner',businessName:'Stock summary certification',email:randomUUID()+'@example.test',password:randomUUID()+'!A'});
 const workspaceId=owner.workspaceId,locationId=(await require('../../src/domain/postgres-location-service').createLocation(db,{workspaceId,actorId:owner.userId},{name:'Main',kind:'warehouse'})).id;
 // Synthetic positions and their queued changes, written the way the stock trigger would, 50,000 per transaction.
 for(let from=1;from<=count;from+=50000)await db.transaction(async c=>{const to=Math.min(count,from+49999);await c.query('SET LOCAL session_replication_role=replica');
  await c.query("INSERT INTO balances(workspace_id,sku_id,location_id,on_hand,updated_at) SELECT $1,'sku-'||lpad(g::text,8,'0'),$2,1+g%17,now()::text FROM generate_series($3::int,$4::int) g",[workspaceId,locationId,from,to]);
  await c.query("INSERT INTO stockchief_runtime.sku_stock_pending(workspace_id,sku_id,quantity_delta) SELECT $1,'sku-'||lpad(g::text,8,'0'),1+g%17 FROM generate_series($2::int,$3::int) g",[workspaceId,from,to]);},{isolation:'READ COMMITTED'});
 await db.query('ANALYZE balances');await db.query('ANALYZE stockchief_runtime.sku_stock_pending');
 const expected=(await db.query('SELECT count(DISTINCT sku_id)::int skus,sum(on_hand)::text quantity FROM balances WHERE workspace_id=$1',[workspaceId])).rows[0];
 const times=[];const timed=new Proxy(db,{get(target,prop){if(prop!=='transaction')return Reflect.get(target,prop);
  return (fn,options)=>target.transaction(c=>fn(new Proxy(c,{get(client,p){if(p!=='query')return Reflect.get(client,p);
   return async(sql,params)=>{const began=performance.now();try{return await client.query(sql,params);}finally{times.push(performance.now()-began);}};}})),options);}});
 const began=performance.now(),result=await require('../../src/projections/postgres-sku-stock').refreshBatch(timed,workspaceId),totalMs=performance.now()-began;
 assert.deepEqual(result,{initialized:true,done:true});
 const totals=(await db.query('SELECT count(*)::int skus,sum(on_hand)::text quantity FROM stockchief_runtime.sku_stock_totals WHERE workspace_id=$1',[workspaceId])).rows[0];
 assert.equal(totals.skus,expected.skus);assert.equal(Number(totals.quantity),Number(expected.quantity));
 assert.equal((await db.query('SELECT count(*)::int n FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1',[workspaceId])).rows[0].n,0);
 const read=(await db.query('SELECT count(*)::int skus,sum(quantity)::text quantity FROM ('+require('../../src/projections/postgres-sku-stock').source()+') s',[workspaceId])).rows[0];
 assert.equal(read.skus,expected.skus);assert.equal(Number(read.quantity),Number(expected.quantity));
 t.diagnostic(JSON.stringify({positions:count,statements:times.length,slowestStatementMs:Math.round(Math.max(...times)),totalMs:Math.round(totalMs),exact:true}));
});
