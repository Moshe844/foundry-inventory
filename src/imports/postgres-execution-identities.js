'use strict';
const {createHash}=require('node:crypto'),rows=require('./postgres-row-store'),{ValidationError}=require('../domain/errors'),exactQuantity=require('../domain/exact-quantity');
const hash=value=>createHash('sha256').update(value).digest('hex');
// A row may join a parallel stock lane when its batch writes only that SKU's
// stock, cost and journal lines. A SKU this import creates qualifies the same
// way: its selling price and barcode were saved while preparing the catalogue,
// so stock batches never write them (applyChunk and barcodes.apply skip it).
// Its reorder settings and category write only rows keyed by that SKU or its
// product, and every product stays in one lane. Suppliers stay serial: two
// lanes could otherwise create the same supplier by name. Lots are scoped to
// a SKU and every SKU stays in its product's lane, including all locations and
// source rows. Their ordinary receipt/expiry checks therefore remain local.
// Measured stock (2.25 m) uses the same exact batch receipt as whole units,
// and lane receipts add quantities exactly to six decimal places. A decimal
// row must not send a whole million-row file back to one serial session.
// Called once per row: a require() here cost about 6 s per 150,000 rows.
function lanePositive(value){try{return exactQuantity.safeNumber(value,{precision:6,positive:true})>0;}catch{return false;}}
function ordinaryStock(row){const p=row.parsed,created=!p.existingSkuId&&!p.existingItemId;
 const tracking=p.trackingMode==='quantity'?!p.lotCode&&!p.expiresAt:p.trackingMode==='lot'&&typeof p.lotCode==='string'&&p.lotCode.length>0;
 return Boolean((p.existingSkuId&&p.existingItemId||created)&&tracking
 &&lanePositive(p.quantity)&&Number.isSafeInteger(p.unitCostMinor)&&p.unitCostMinor>0
 &&(p.sellingPriceMinor===null||created)&&(!p.barcode||created)&&!p.supplierName&&!p.serial&&!p.catalogueUpdate
 &&(created||Object.keys(p.reorder||{}).length===0&&!p.sourceFacts?.Category));}
// A product's key starts with the source row that first names it ('r' and the
// zero-padded row number), followed by 16 hex characters of the product text's
// SHA-256. Five of this table's indexes start with the product key. A whole
// SHA-256 sent every new row to a random page of all five, and with a large
// file each insert read and rewrote pages that had already left memory: a
// 300,000-row preview spent about 100 s here, slower with every batch. Keys
// that follow the file fill those indexes in order and are half as long.
// Equal product text still gets one key, so grouping is unchanged; a row that
// starts naming another product (an existing SKU, say) gets another key. The
// hash also tells apart two products first named by one source row.
// Every writer passes the same identity rows in source-row order (the preview,
// a revision and stage all do), so all of them compute the same keys. One
// keyer must therefore cover a whole import: a key from a later page alone
// would split a product that spans pages. `store` is a Map, or a scratch map
// for large sources.
function keyer(store=new Map()){
 let lastText=null,lastKey=null;
 return {product(text,rowNumber){
  if(text===lastText)return lastKey;
  let key=store.get(text);
  if(key===undefined){key='r'+String(Number(rowNumber)).padStart(12,'0')+'-'+hash(text).slice(0,16);store.set(text,key);}
  lastText=text;lastKey=key;return key;
 }};
}
async function stage(client,ctx,plan,deps,onProgress){
 const existing=(await client.query('SELECT execution_identity_hash FROM import_plans WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,plan.id])).rows[0];
 if(existing?.execution_identity_hash===plan.integrityHash)return;
 await client.query('DELETE FROM import_execution_identities WHERE workspace_id=$1 AND import_id=$2',[ctx.workspaceId,plan.id]);
 let count=0;const keys=deps.keys||keyer();
 for await(const page of rows.executionPages(client,ctx.workspaceId,plan.id,{includeImported:true})){
  await insertPage(client,ctx,plan,page,{...deps,keys});
  count+=page.length;await onProgress?.(count);
 }
 if(count!==plan.recordsValid)throw new ValidationError('The frozen approved row count changed.');
 await mark(client,ctx,plan);
}
async function insertPage(client,ctx,plan,page,deps,{replace=false}={}){
 if(!deps.keys)throw new TypeError('Execution identities need the import-wide product keyer.');
 const values=page.filter(r=>!r.status||['VALID','NEEDS_REVIEW','IMPORTED'].includes(r.status)).map(r=>({row_id:r.id,row_number:r.rowNumber,product_key:deps.keys.product(deps.productKey(r.parsed),r.rowNumber),variant_key:hash(deps.variantKey(r.parsed)),existing_sku_id:r.parsed.existingSkuId||null,existing_item_id:r.parsed.existingItemId||null,selling_price_minor:r.parsed.sellingPriceMinor??null,currency:r.parsed.currency||null,catalogue_update:r.parsed.catalogueUpdate||null,source_category:r.parsed.sourceFacts?.Category||'',parallel_stock:ordinaryStock(r)}));
 if(replace){const valid=new Set(values.map(v=>v.row_id)),removed=page.filter(r=>!valid.has(r.id)).map(r=>r.id);
  if(removed.length)await client.query('DELETE FROM import_execution_identities WHERE workspace_id=$1 AND import_id=$2 AND row_id=ANY($3::text[])',[ctx.workspaceId,plan.id,removed]);}
 if(!values.length)return;
 await client.query(`INSERT INTO import_execution_identities AS saved(workspace_id,import_id,row_id,row_number,product_key,variant_key,existing_sku_id,existing_item_id,selling_price_minor,currency,catalogue_update,source_category,execution_lane,parallel_stock)
 SELECT $1,$2,x.row_id,x.row_number,x.product_key,x.variant_key,x.existing_sku_id,x.existing_item_id,x.selling_price_minor,x.currency,x.catalogue_update,x.source_category,
  (hashtextextended(coalesce(x.existing_item_id,x.product_key),0)&3)::smallint,x.parallel_stock
 FROM jsonb_to_recordset($3::jsonb) x(row_id text,row_number bigint,product_key text,variant_key text,existing_sku_id text,existing_item_id text,selling_price_minor bigint,currency text,catalogue_update jsonb,source_category text,parallel_stock boolean)
 ${replace?`ON CONFLICT(row_id) DO UPDATE SET row_number=EXCLUDED.row_number,product_key=EXCLUDED.product_key,variant_key=EXCLUDED.variant_key,
  existing_sku_id=EXCLUDED.existing_sku_id,existing_item_id=EXCLUDED.existing_item_id,selling_price_minor=EXCLUDED.selling_price_minor,currency=EXCLUDED.currency,catalogue_update=EXCLUDED.catalogue_update,source_category=EXCLUDED.source_category,execution_lane=EXCLUDED.execution_lane,parallel_stock=EXCLUDED.parallel_stock
  WHERE saved.workspace_id=EXCLUDED.workspace_id AND saved.import_id=EXCLUDED.import_id AND
   (saved.row_number,saved.product_key,saved.variant_key,saved.existing_sku_id,saved.existing_item_id,saved.selling_price_minor,saved.currency,saved.catalogue_update,saved.source_category,saved.execution_lane,saved.parallel_stock) IS DISTINCT FROM
   (EXCLUDED.row_number,EXCLUDED.product_key,EXCLUDED.variant_key,EXCLUDED.existing_sku_id,EXCLUDED.existing_item_id,EXCLUDED.selling_price_minor,EXCLUDED.currency,EXCLUDED.catalogue_update,EXCLUDED.source_category,EXCLUDED.execution_lane,EXCLUDED.parallel_stock)`:''}`,[ctx.workspaceId,plan.id,JSON.stringify(values)]);
}
async function mark(client,ctx,plan){await client.query('UPDATE import_plans SET execution_identity_hash=$3 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,plan.id,plan.integrityHash]);}
async function counts(client,ctx,plan){return (await client.query(`SELECT count(DISTINCT product_key) FILTER(WHERE existing_sku_id IS NULL)::int products,
 count(DISTINCT (product_key,variant_key)) FILTER(WHERE existing_sku_id IS NULL)::int skus,
 count(DISTINCT existing_item_id)::int updated FROM import_execution_identities WHERE workspace_id=$1 AND import_id=$2`,[ctx.workspaceId,plan.id])).rows[0];}
async function hydrate(client,ctx,plan,page,checkpoint){
 const missing=page.filter(row=>!row.parsed.existingSkuId);
 // Primary-key probes for this page only. Both tables were just filled by this
 // import, so a join planned from older statistics can scan them in full. The
 // fence holds only the key: scope columns inside it let the planner pick a
 // scope index and walk the whole import once per probe.
 const bindings=missing.length?(await client.query(`SELECT e.row_id,b.item_id,b.sku_id FROM unnest($3::text[]) wanted(row_id)
 JOIN LATERAL(SELECT row_id,workspace_id,import_id,product_key,variant_key FROM import_execution_identities WHERE row_id=wanted.row_id OFFSET 0) e ON e.workspace_id=$1 AND e.import_id=$2
 LEFT JOIN LATERAL(SELECT item_id,sku_id FROM import_catalogue_bindings WHERE workspace_id=$1 AND import_id=$2 AND product_key=e.product_key AND variant_key=e.variant_key OFFSET 0) b ON true`,[ctx.workspaceId,plan.id,missing.map(r=>r.id)])).rows:[];
 const byId=new Map(bindings.map(r=>[r.row_id,r]));
 for(const row of page){const p=row.parsed;if(!p.existingSkuId){const b=byId.get(row.id);if(!b?.sku_id)throw new ValidationError('A prepared imported product is missing. Saved stock remains recorded.');p.createdSkuId=b.sku_id;p.createdItemId=b.item_id;}
  if(p.proposedLocationName){p.locationId=checkpoint.locations?.[p.proposedLocationName];if(!p.locationId)throw new ValidationError('A prepared source location is missing.');}}
 return page;
}
module.exports={stage,counts,hydrate,hash,insertPage,mark,keyer};
