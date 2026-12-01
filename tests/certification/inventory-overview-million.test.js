'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest'),{randomUUID}=require('node:crypto');
// Stock overview at a million SKUs, both ways a business gets there:
// - 1,000,000 single-SKU products: past the 250,000-product line the page shows
//   only three counts, but it used to group every position first (6.6-7.4 s).
// - 200,000 products with 5 SKUs each, the shape of the live 1M test business:
//   the full overview took 5.1 s on live, joining every SKU's stock to its product.
const skip=process.env.STOCKCHIEF_RUN_LARGE_OVERVIEW!=='1',count=Number(process.env.STOCKCHIEF_OVERVIEW_PRODUCTS||1000000);

async function business(t){
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});await require('../../src/db/migrate-postgres').migratePostgres(db);
 const email=randomUUID()+'@example.test',password='Overview!'+randomUUID();
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Scale owner',businessName:'Overview certification',email,password});
 const workspaceId=owner.workspaceId,locationId=(await require('../../src/domain/postgres-location-service').createLocation(db,{workspaceId,actorId:owner.userId},{name:'Main',kind:'warehouse'})).id;
 return {db,email,password,workspaceId,locationId};
}
// Synthetic catalogue and stock with the rollups their triggers would write, about 50,000 SKUs per transaction.
async function seed(db,workspaceId,locationId,{products,skusPerProduct,archivedProductEvery=0,archivedSkuEvery=0}){
 const now=new Date().toISOString(),step=Math.floor(50000/skusPerProduct);
 for(let from=1;from<=products;from+=step)await db.transaction(async c=>{const to=Math.min(products,from+step-1);await c.query('SET LOCAL session_replication_role=replica');
  await c.query(`INSERT INTO items(id,workspace_id,name,tracking_mode,unit_label,is_active,created_at,updated_at)
   SELECT 'ov-item-'||lpad(g::text,8,'0'),$1,'Product '||lpad(g::text,8,'0'),'quantity','unit',CASE WHEN $5>0 THEN CASE WHEN g%$5=0 THEN 0 ELSE 1 END ELSE 1 END,$2,$2 FROM generate_series($3::int,$4::int) g`,[workspaceId,now,from,to,archivedProductEvery]);
  await c.query(`INSERT INTO skus(id,workspace_id,item_id,code,position,is_active,created_at)
   SELECT 'ov-sku-'||lpad(g::text,8,'0')||'-'||k,$1,'ov-item-'||lpad(g::text,8,'0'),'OV-'||lpad(g::text,8,'0')||'-'||k,k,CASE WHEN $6>0 THEN CASE WHEN g%$6=0 THEN 0 ELSE 1 END ELSE 1 END,$2
   FROM generate_series($3::int,$4::int) g CROSS JOIN generate_series(1,$5::int) k`,[workspaceId,now,from,to,skusPerProduct,archivedSkuEvery]);
  await c.query(`INSERT INTO balances(workspace_id,sku_id,location_id,on_hand,updated_at)
   SELECT $1,'ov-sku-'||lpad(g::text,8,'0')||'-'||k,$2,(g+k)%9,$3 FROM generate_series($4::int,$5::int) g CROSS JOIN generate_series(1,$6::int) k`,[workspaceId,locationId,now,from,to,skusPerProduct]);
  await c.query(`INSERT INTO stockchief_runtime.sku_stock_totals(workspace_id,sku_id,on_hand)
   SELECT $1,'ov-sku-'||lpad(g::text,8,'0')||'-'||k,(g+k)%9 FROM generate_series($2::int,$3::int) g CROSS JOIN generate_series(1,$4::int) k`,[workspaceId,from,to,skusPerProduct]);
  await c.query(`INSERT INTO item_location_balances(workspace_id,item_id,location_id,on_hand,updated_at)
   SELECT $1,'ov-item-'||lpad(g::text,8,'0'),$2,(SELECT sum((g+k)%9) FROM generate_series(1,$6::int) k),$3 FROM generate_series($4::int,$5::int) g`,[workspaceId,locationId,now,from,to,skusPerProduct]);
 },{isolation:'READ COMMITTED',statementTimeoutMs:600000});
 await db.query('INSERT INTO stockchief_runtime.sku_stock_state(workspace_id,initialized) VALUES($1,true) ON CONFLICT(workspace_id) DO UPDATE SET initialized=true',[workspaceId]);
 for(const table of ['items','skus','balances','item_location_balances','stockchief_runtime.sku_stock_totals'])await db.query('VACUUM ANALYZE '+table);
}
async function signedIn(t,db,email,password){
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:'overview-million'});t.after(()=>app.locals.sessionStore.close());
 const agent=request.agent(app),csrf=html=>/name="_csrf" value="([^"]+)"/.exec(html)?.[1];const page=await agent.get('/login');
 await agent.post('/login').type('form').send({_csrf:csrf(page.text),email,password});return agent;
}
const spyOn=db=>{const statements=[];return {statements,db:{...db,query:(sql,values)=>{statements.push(String(sql));return db.query(sql,values);}}};};

test('a 1,000,000-product Stock overview is counted, not grouped, with exact counts',{skip,timeout:60*60*1000},async t=>{
 assert(Number.isSafeInteger(count)&&count>250000&&count<=2000000);
 const {db,email,password,workspaceId,locationId}=await business(t);
 // Every 97th product and every 89th SKU is archived, so the counting rule matters.
 await seed(db,workspaceId,locationId,{products:count,skusPerProduct:1,archivedProductEvery:97,archivedSkuEvery:89});
 // The full overview's own rule: an active SKU of an active product.
 const expected=(await db.query(`SELECT count(DISTINCT s.item_id)::int products,count(*)::int skus FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
  WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1`,[workspaceId])).rows[0];
 const {statements,db:spy}=spyOn(db),presenters=require('../../src/web/postgres-presenters');
 let began=performance.now();const first=await presenters.inventoryPosition(spy,workspaceId);const firstMs=performance.now()-began;
 assert.equal(first.position.tooLarge,true);assert.deepEqual(first.position.groups,[]);assert.equal(first.stockValue,null);
 assert.deepEqual(first.position.totals,{locations:1,products:expected.products,skus:expected.skus});
 assert.deepEqual(first.position.productNames,Array.from({length:12},(_,n)=>'Product '+String(n+1).padStart(8,'0')));
 for(const sql of statements)assert.doesNotMatch(sql,/balances|sku_stock|sku_cost|sales_stock_commitments|purchase_order|cost_coverage|product_skus|product_stock/);
 // The old page took 6.6-7.4 s for this business on the same machine.
 assert(firstMs<3000,`The first overview load took ${Math.round(firstMs)} ms`);
 const counted=statements.length;began=performance.now();const again=await presenters.inventoryPosition(spy,workspaceId);const againMs=performance.now()-began;
 assert.deepEqual(again,first);assert.equal(statements.length,counted,'A repeat load re-read the business');assert(againMs<500,`A repeat overview load took ${Math.round(againMs)} ms`);
 const agent=await signedIn(t,db,email,password);
 began=performance.now();const page=await agent.get('/inventory/overview').expect(200);const pageMs=performance.now()-began;
 assert.match(page.text,/too big to summarise/);
 assert.match(page.text,new RegExp(expected.products.toLocaleString('en-US')+' products are past that line'));
 assert.match(page.text,new RegExp(expected.skus.toLocaleString('en-US')+' SKUs tracked'));
 t.diagnostic(JSON.stringify({products:expected.products,skus:expected.skus,firstMs:Math.round(firstMs),firstStatements:counted,repeatMs:Math.round(againMs),pageMs:Math.round(pageMs)}));
});

test('a 200,000-product, 1,000,000-SKU Stock overview is added up per product, exactly',{skip,timeout:60*60*1000},async t=>{
 const {db,email,password,workspaceId,locationId}=await business(t);
 await seed(db,workspaceId,locationId,{products:200000,skusPerProduct:5});
 // Reference: every active SKU's own stock position, added into its product.
 const expected=(await db.query(`WITH per_product AS (
   SELECT s.item_id,count(*) skus,sum(coalesce(b.on_hand,0)) on_hand FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
   LEFT JOIN balances b ON b.workspace_id=s.workspace_id AND b.sku_id=s.id WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1 GROUP BY s.item_id)
  SELECT count(*)::int products,sum(skus)::int skus,count(*) FILTER(WHERE on_hand<=0)::int empty,count(*) FILTER(WHERE on_hand>0)::int healthy,sum(on_hand)::int units FROM per_product`,[workspaceId])).rows[0];
 const {statements,db:spy}=spyOn(db),presenters=require('../../src/web/postgres-presenters');
 let began=performance.now();const first=await presenters.inventoryPosition(spy,workspaceId);const firstMs=performance.now()-began;
 assert.equal(first.position.tooLarge,false);
 const groups=Object.fromEntries(first.position.groups.map(g=>[g.key,g.count]));
 assert.deepEqual({products:first.position.totals.products,skus:first.position.totals.skus,onHand:first.position.totals.onHand,empty:groups.empty||0,healthy:groups.healthy||0},
  {products:expected.products,skus:expected.skus,onHand:expected.units,empty:expected.empty,healthy:expected.healthy});
 // Stock is read per product from the rollup, not as 1,000,000 SKU rows.
 const main=statements.find(sql=>sql.includes('WITH product_skus AS MATERIALIZED'));assert(main);assert.doesNotMatch(main,/sku_stock_totals|FROM balances/);
 // The old overview took 4.3-9.1 s for this business on the same machine, and 5.1 s on live.
 assert(firstMs<4000,`The first overview load took ${Math.round(firstMs)} ms`);
 const counted=statements.length;began=performance.now();const again=await presenters.inventoryPosition(spy,workspaceId);const againMs=performance.now()-began;
 assert.deepEqual(again,first);assert.equal(statements.length,counted,'A repeat load re-read the business');assert(againMs<500,`A repeat overview load took ${Math.round(againMs)} ms`);
 const agent=await signedIn(t,db,email,password);
 began=performance.now();const page=await agent.get('/inventory/overview').expect(200);const pageMs=performance.now()-began;
 assert.match(page.text,/Available now/);assert.match(page.text,new RegExp(expected.skus.toLocaleString('en-US')+' SKUs tracked'));
 t.diagnostic(JSON.stringify({products:expected.products,skus:expected.skus,units:expected.units,firstMs:Math.round(firstMs),statements:counted,repeatMs:Math.round(againMs),pageMs:Math.round(pageMs)}));
});
