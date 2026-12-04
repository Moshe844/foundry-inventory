'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
// Product keys follow the source file: a product is keyed by the first row that names it.
// The preview checks a large file in batches, so a product whose rows cross a batch, or
// return much later in the file, must still keep one key and import as one product.
test('preview identity keys follow the source across batches, survive revision and import one product per key',{timeout:240000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,imports=require('../../src/imports/postgres-service');
 const sizes=['S','M','L'],lines=['Product,SKU,Option1 Name,Option1 Value,Quantity,Unit cost'];
 for(let p=0;p<400;p++)for(const s of sizes)lines.push(`Key product ${p},KEY-${p}-${s},Size,${s},2,3`);
 // Row 1,202: the first product returns at the end of the file with a new size.
 lines.push('Key product 0,KEY-0-XL,Size,XL,1,3');
 let plan=await imports.analyse(db,ctx,{text:lines.join('\n'),filename:'identity-source-keys.csv',allowModel:false,importMode:'add',defaultLocationId:f.location.id});
 assert.equal(plan.recordsValid,1201);assert.equal(plan.recordsInvalid,0);
 const identities=()=>db.query(`SELECT e.row_number,e.product_key,e.variant_key,e.xmin::text AS version,r.parsed::jsonb->>'name' AS name FROM import_execution_identities e
  JOIN import_rows r ON r.id=e.row_id WHERE e.workspace_id=$1 AND e.import_id=$2 ORDER BY e.row_number`,[ctx.workspaceId,plan.id]).then(r=>r.rows);
 const before=await identities();assert.equal(before.length,1201);
 const byName=new Map();for(const row of before){const keys=byName.get(row.name)||new Set();keys.add(row.product_key);byName.set(row.name,keys);}
 assert.equal(byName.size,400);
 assert(before.every(row=>/^r\d{12}-[0-9a-f]{16}$/.test(row.product_key)),'keys start with the first source row');
 assert([...byName.values()].every(keys=>keys.size===1),'every product keeps one key, including the one that crosses the 500-row batch');
 // Source rows 500 and 501 are checked in the first batch, row 502 in the second.
 const crossing=before.filter(row=>row.name==='Key product 166');
 assert.deepEqual(crossing.map(row=>row.row_number),['500','501','502']);
 assert(crossing.every(row=>row.product_key===crossing[0].product_key)&&crossing[0].product_key.startsWith('r000000000500-'));
 const first=before.filter(row=>row.name==='Key product 0');assert.equal(first.length,4);assert(first.every(row=>row.product_key===first[0].product_key));
 const order=before.map(row=>row.product_key).filter((key,i,all)=>i===0||key!==all[i-1]);
 assert.deepEqual(order.slice(0,400),[...order.slice(0,400)].sort(),'keys rise with the file, so the identity indexes fill in order');
 plan=await imports.revise(db,ctx,plan.id,{expectedHash:plan.integrityHash,importMode:'add'});
 assert.deepEqual(await identities(),before,'a revision computes the same keys and rewrites nothing');
 // A missing execution cache must restage the entire import with one keyer.
 await db.query('UPDATE import_plans SET execution_identity_hash=NULL WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,plan.id]);
 await imports.approve(db,ctx,plan.id,plan.integrityHash);const result=await imports.execute(db,ctx,plan.id);assert(result.verified);
 assert.equal(result.itemsCreated,400);assert.equal(result.skusCreated,1201);
 const firstProduct=(await db.query(`SELECT count(*)::int skus,count(DISTINCT s.item_id)::int products FROM skus s WHERE s.workspace_id=$1 AND s.code LIKE 'KEY-0-%'`,[ctx.workspaceId])).rows[0];
 assert.deepEqual(firstProduct,{skus:4,products:1},'the size added at the end of the file joins its product');
 const crossingProducts=(await db.query(`SELECT count(DISTINCT s.item_id)::int products FROM skus s WHERE s.workspace_id=$1 AND s.code LIKE 'KEY-166-%'`,[ctx.workspaceId])).rows[0];
 assert.equal(crossingProducts.products,1);
});

test('legacy full-hash previews execute with frozen keys after deployment and replay without another stock effect',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,imports=require('../../src/imports/postgres-service'),{hash}=require('../../src/imports/postgres-execution-identities');
 const text='Product,SKU,Option1 Name,Option1 Value,Quantity,Unit cost\nLegacy cap,LEG-CAP-S,Size,S,1,2\nLegacy cap,LEG-CAP-M,Size,M,1,2\nLegacy hat,LEG-HAT-S,Size,S,1,2\nLegacy hat,LEG-HAT-M,Size,M,1,2';
 const plan=await imports.analyse(db,ctx,{text,filename:'legacy-preview.csv',allowModel:false,importMode:'add',defaultLocationId:f.location.id});
 const rows=(await db.query('SELECT id,parsed FROM import_rows WHERE workspace_id=$1 AND import_id=$2 ORDER BY row_number',[ctx.workspaceId,plan.id])).rows;
 for(const row of rows){const p=typeof row.parsed==='string'?JSON.parse(row.parsed):row.parsed;assert(p.variants.length>0);const legacy=hash(`variants:${p.name.toLowerCase()}:${p.trackingMode}`);await db.query('UPDATE import_execution_identities SET product_key=$3 WHERE workspace_id=$1 AND row_id=$2',[ctx.workspaceId,row.id,legacy]);}
 const before=(await db.query('SELECT product_key FROM import_execution_identities WHERE workspace_id=$1 AND import_id=$2',[ctx.workspaceId,plan.id])).rows;
 assert(before.every(row=>/^[0-9a-f]{64}$/.test(row.product_key)));assert.equal(new Set(before.map(row=>row.product_key)).size,2);
 await imports.approve(db,ctx,plan.id,plan.integrityHash);const result=await imports.execute(db,ctx,plan.id);
 assert.equal(result.verified,true);assert.equal(result.itemsCreated,2);assert.equal(result.skusCreated,4);assert.equal(result.units,4);
 const totals=async()=>(await db.query("SELECT sum(b.on_hand)::int units,sum(c.total_cost_minor)::int cost FROM balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id JOIN accounting_inventory_cost_balances c ON c.workspace_id=b.workspace_id AND c.sku_id=b.sku_id AND c.location_id=b.location_id WHERE b.workspace_id=$1 AND s.code LIKE 'LEG-%'",[ctx.workspaceId])).rows[0];
 assert.deepEqual(await totals(),{units:4,cost:800});assert.equal((await imports.execute(db,ctx,plan.id)).duplicate,true);assert.deepEqual(await totals(),{units:4,cost:800});
});

