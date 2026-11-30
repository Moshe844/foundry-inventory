'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
// The parallel-saving check ran as one statement over every staged SKU. For a
// 1,000,000-SKU import it took 79 s on the live database, past the 30-second
// statement limit; the retry failed the same way and the import died without
// saving stock. It now reads the staged rows one bounded page at a time.
test('the parallel-saving check reads staged SKUs in bounded pages and still finds an unsafe SKU on the last page',{timeout:120000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
 t.after(async()=>{await db.close();await cluster.stop();});
 const lanes=require('../../src/imports/postgres-stock-lanes');
 await db.transaction(async c=>{
  await c.query('CREATE TEMP TABLE items(id text PRIMARY KEY,workspace_id text,is_active integer,tracking_mode text,secondary_unit_label text) ON COMMIT DROP');
  await c.query('CREATE TEMP TABLE skus(id text PRIMARY KEY,workspace_id text,is_active integer,item_id text) ON COMMIT DROP');
  await c.query('CREATE TEMP TABLE import_execution_identities(workspace_id text,import_id text,row_number bigint,row_id text,existing_sku_id text,product_key text,variant_key text) ON COMMIT DROP');
  await c.query('CREATE TEMP TABLE import_catalogue_bindings(workspace_id text,import_id text,product_key text,variant_key text,sku_id text) ON COMMIT DROP');
  await c.query("INSERT INTO items VALUES('product','target',1,'quantity',NULL)");
  // Seven staged rows; two share a row number, so the page cursor must also order by row id.
  // Rows 1-4 name existing SKUs, rows 5-7 are new SKUs found through this import's bindings.
  await c.query(`INSERT INTO skus SELECT 'sku-'||n,'target',1,'product' FROM generate_series(1,7) n`);
  await c.query(`INSERT INTO import_execution_identities SELECT 'target','import',CASE WHEN n=4 THEN 3 ELSE n END,'row-'||n,CASE WHEN n<=4 THEN 'sku-'||n END,'p-'||n,'v' FROM generate_series(1,7) n`);
  await c.query(`INSERT INTO import_catalogue_bindings SELECT 'target','import','p-'||n,'v','sku-'||n FROM generate_series(5,7) n`);
  // Another import of the same business must never be read.
  await c.query("INSERT INTO import_execution_identities VALUES('target','other',1,'other-row','absent-sku','x','v')");
  let statements=0,read=0;const counting={query:async(sql,values)=>{statements++;const result=await c.query(sql,values);read+=result.rows[0].rows;return result;}};
  const check=page=>{statements=0;read=0;return lanes.unsafeCatalogue(counting,'target','import',{page});};
  assert.equal(await check(3),false);assert.equal(statements,3,'Pages of 3, 3 and 1 rows');assert.equal(read,7,'Every staged row is read exactly once');
  assert.equal(await check(7),false);assert.equal(statements,2,'A full last page is followed by one empty page');assert.equal(read,7);
  assert.equal(await check(),false);assert.equal(statements,1,'The default page holds a small import in one statement');
  // The last staged row's SKU belongs to another business: the final page finds it.
  await c.query("UPDATE skus SET workspace_id='other' WHERE id='sku-7'");
  assert.equal(await check(3),true);assert.equal(statements,3);
  await c.query("UPDATE skus SET workspace_id='target' WHERE id='sku-7'");
  // The row sharing row number 3 is still checked once the cursor moves past row 3.
  await c.query("UPDATE skus SET is_active=0 WHERE id='sku-4'");
  assert.equal(await check(3),true);assert.equal(statements,2,'Found on the second page');
  assert.equal(await check(1),true);assert.equal(statements,4,'One row per page still reaches the shared row number');
  await c.query("UPDATE skus SET is_active=1 WHERE id='sku-4'");
  // Row numbers 8 to 12 cross from one digit to two. The page cursor compares
  // numbers, not their text, so no page starts again from an earlier row
  // (text order put "9" after "10", and the live 1M check re-read 50,002 rows).
  await c.query("DELETE FROM import_execution_identities WHERE import_id='import'");
  await c.query(`INSERT INTO import_execution_identities SELECT 'target','import',n+7,'row-'||n,'sku-'||n,'p-'||n,'v' FROM generate_series(1,5) n`);
  assert.equal(await check(3),false);assert.equal(statements,2,'Pages of 3 and 2 rows');assert.equal(read,5,'Rows 8 to 12 are each read once');
  assert.equal(await check(2),false);assert.equal(statements,3);assert.equal(read,5);
 },{isolation:'READ COMMITTED'});
});
