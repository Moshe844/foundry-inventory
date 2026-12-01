'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest'),{randomUUID}=require('node:crypto');
// On live, a 1,000,000-product business took 5-6 s on every Stock overview load:
// the page grouped every position, valued every unit and added up cost
// coverage, then showed only "too big to summarise" with three counts. This
// loads that page for a business of that size and checks it shows the same
// counts without reading stock, cost or orders.
const count=Number(process.env.STOCKCHIEF_OVERVIEW_PRODUCTS||1000000);
test('a 1,000,000-product Stock overview is counted, not grouped, with exact counts',
 {skip:process.env.STOCKCHIEF_RUN_LARGE_OVERVIEW!=='1',timeout:60*60*1000},async t=>{
 assert(Number.isSafeInteger(count)&&count>250000&&count<=2000000);
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});await require('../../src/db/migrate-postgres').migratePostgres(db);
 const email=randomUUID()+'@example.test',password='Overview!'+randomUUID();
 const owner=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Scale owner',businessName:'Overview certification',email,password});
 const workspaceId=owner.workspaceId,locationId=(await require('../../src/domain/postgres-location-service').createLocation(db,{workspaceId,actorId:owner.userId},{name:'Main',kind:'warehouse'})).id;
 // Synthetic catalogue and stock with the rollups their triggers would write, 50,000 per transaction.
 // Every 97th product is archived and every 89th SKU is archived, so the counting rule matters.
 const now=new Date().toISOString();
 for(let from=1;from<=count;from+=50000)await db.transaction(async c=>{const to=Math.min(count,from+49999);await c.query('SET LOCAL session_replication_role=replica');
  await c.query(`INSERT INTO items(id,workspace_id,name,tracking_mode,unit_label,is_active,created_at,updated_at)
   SELECT 'ov-item-'||lpad(g::text,8,'0'),$1,'Product '||lpad(g::text,8,'0'),'quantity','unit',CASE WHEN g%97=0 THEN 0 ELSE 1 END,$2,$2 FROM generate_series($3::int,$4::int) g`,[workspaceId,now,from,to]);
  await c.query(`INSERT INTO skus(id,workspace_id,item_id,code,position,is_active,created_at)
   SELECT 'ov-sku-'||lpad(g::text,8,'0'),$1,'ov-item-'||lpad(g::text,8,'0'),'OV-'||lpad(g::text,8,'0'),0,CASE WHEN g%89=0 THEN 0 ELSE 1 END,$2 FROM generate_series($3::int,$4::int) g`,[workspaceId,now,from,to]);
  await c.query(`INSERT INTO balances(workspace_id,sku_id,location_id,on_hand,updated_at)
   SELECT $1,'ov-sku-'||lpad(g::text,8,'0'),$2,g%17,$3 FROM generate_series($4::int,$5::int) g`,[workspaceId,locationId,now,from,to]);
  await c.query(`INSERT INTO item_location_balances(workspace_id,item_id,location_id,on_hand,updated_at)
   SELECT $1,'ov-item-'||lpad(g::text,8,'0'),$2,g%17,$3 FROM generate_series($4::int,$5::int) g`,[workspaceId,locationId,now,from,to]);
  await c.query(`INSERT INTO stockchief_runtime.sku_stock_totals(workspace_id,sku_id,on_hand)
   SELECT $1,'ov-sku-'||lpad(g::text,8,'0'),g%17 FROM generate_series($2::int,$3::int) g`,[workspaceId,from,to]);},{isolation:'READ COMMITTED',statementTimeoutMs:600000});
 await db.query('INSERT INTO stockchief_runtime.sku_stock_state(workspace_id,initialized) VALUES($1,true) ON CONFLICT(workspace_id) DO UPDATE SET initialized=true',[workspaceId]);
 for(const table of ['items','skus','balances','item_location_balances','stockchief_runtime.sku_stock_totals'])await db.query('VACUUM ANALYZE '+table);
 // The full overview's own rule: an active SKU of an active product.
 const expected=(await db.query(`SELECT count(DISTINCT s.item_id)::int products,count(*)::int skus FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
  WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1`,[workspaceId])).rows[0];
 const statements=[],spy={...db,query:(sql,values)=>{statements.push(String(sql));return db.query(sql,values);}},presenters=require('../../src/web/postgres-presenters');
 let began=performance.now();const first=await presenters.inventoryPosition(spy,workspaceId);const firstMs=performance.now()-began;
 assert.equal(first.position.tooLarge,true);assert.deepEqual(first.position.groups,[]);assert.equal(first.stockValue,null);
 assert.deepEqual(first.position.totals,{locations:1,products:expected.products,skus:expected.skus});
 assert.deepEqual(first.position.productNames,Array.from({length:12},(_,n)=>'Product '+String(n+1).padStart(8,'0')));
 for(const sql of statements)assert.doesNotMatch(sql,/balances|sku_stock|sku_cost|sales_stock_commitments|purchase_order|cost_coverage|stock_by_sku/);
 // The old page took 6.6-7.4 s for this business on the same machine.
 assert(firstMs<3000,`The first overview load took ${Math.round(firstMs)} ms`);
 const counted=statements.length;began=performance.now();const again=await presenters.inventoryPosition(spy,workspaceId);const againMs=performance.now()-began;
 assert.deepEqual(again,first);assert.equal(statements.length,counted+1);assert(againMs<500,`A repeat overview load took ${Math.round(againMs)} ms`);
 // The real page, signed in.
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:'overview-million'});t.after(()=>app.locals.sessionStore.close());
 const agent=request.agent(app),csrf=html=>/name="_csrf" value="([^"]+)"/.exec(html)?.[1];let page=await agent.get('/login');
 await agent.post('/login').type('form').send({_csrf:csrf(page.text),email,password});
 began=performance.now();page=await agent.get('/inventory/overview').expect(200);const pageMs=performance.now()-began;
 assert.match(page.text,/too big to summarise/);
 assert.match(page.text,new RegExp(expected.products.toLocaleString('en-US')+' products are past that line'));
 assert.match(page.text,new RegExp(expected.skus.toLocaleString('en-US')+' SKUs tracked'));
 t.diagnostic(JSON.stringify({products:expected.products,skus:expected.skus,firstMs:Math.round(firstMs),firstStatements:counted,repeatMs:Math.round(againMs),pageMs:Math.round(pageMs)}));
});
