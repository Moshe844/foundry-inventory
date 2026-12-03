'use strict';process.env.NODE_ENV='test';
// The pages behind the Reports Stock value and Low stock cards read every SKU of a business:
// 7-8 s, and 9-10 s with a 10 s statement timeout (an error page), for a million-SKU import.
// Each now reads only what its page needs. The old readings are kept below as references,
// and the pages must show exactly what they showed.
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const permissions=require('../../src/actions/permissions'),{ValidationError}=require('../../src/domain/errors'),money=require('../../src/domain/currency');
// src/reports/low-stock-source.js before this change.
function oldLowStockSource({scopeItems=false,skuIdsOnly=false,probeItems=false}={}){
 if(typeof scopeItems!=='boolean'||typeof skuIdsOnly!=='boolean'||typeof probeItems!=='boolean'||probeItems&&!scopeItems)throw new TypeError('Choose fixed item and identity scopes; direct probes need an item scope.');
 const selected=scopeItems?'selected_skus AS MATERIALIZED(SELECT id FROM skus WHERE workspace_id=$1 AND item_id=ANY($2::text[])),':'';
 // A product's own SKUs probe their policies and stock by key. Right after an
 // import the planner still believes these tables are empty and joined each
 // SKU to a scan of every policy: ten seconds for one 2,100-variant product.
 // A general item scope may contain the entire catalogue. Keep its set-based
 // scan; callers rendering one product explicitly choose the direct probes.
 const policySource=probeItems?'selected_skus selected CROSS JOIN LATERAL(SELECT * FROM reorder_policies WHERE workspace_id=$1 AND sku_id=selected.id OFFSET 0) p':'reorder_policies p'+(scopeItems?' JOIN selected_skus selected ON selected.id=p.sku_id':'');
 const stockSource=probeItems?'selected_skus selected CROSS JOIN LATERAL(SELECT sku_id,location_id,on_hand,workspace_id FROM balances WHERE workspace_id=$1 AND sku_id=selected.id OFFSET 0) b':'balances b';
 const stockScope=scopeItems&&!probeItems?'AND b.sku_id IN(SELECT id FROM selected_skus)':'';
 const totals=scopeItems?'SELECT sku_id,sum(on_hand) AS on_hand FROM stock_positions GROUP BY sku_id':`SELECT total.sku_id,total.quantity-coalesce(inactive.on_hand,0) AS on_hand
 FROM (${require('../../src/projections/postgres-sku-stock').source()}) total
 LEFT JOIN(SELECT b.sku_id,sum(b.on_hand) AS on_hand FROM balances b
  WHERE b.workspace_id=$1 AND EXISTS(SELECT 1 FROM locations WHERE workspace_id=$1 AND is_active<>1)
  AND b.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active<>1)) GROUP BY b.sku_id) inactive ON inactive.sku_id=total.sku_id
 WHERE EXISTS(SELECT 1 FROM eligible_policies WHERE location_id IS NULL)`;
 return `WITH ${selected}eligible_policies AS MATERIALIZED(
 SELECT ${skuIdsOnly?'':'p.workspace_id,'}p.sku_id,p.location_id,p.reorder_point${skuIdsOnly?'':',p.target_stock'} FROM ${policySource}
 WHERE p.workspace_id=$1 AND p.reorder_point IS NOT NULL
 ${skuIdsOnly?'AND (p.location_id IS NULL OR p.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1)))':''}),
 stock_positions AS NOT MATERIALIZED(
 SELECT b.sku_id,b.location_id,b.on_hand FROM ${stockSource}
 WHERE b.workspace_id=$1 AND b.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1))
 ${stockScope}
 AND EXISTS(SELECT 1 FROM eligible_policies WHERE location_id IS NULL)
 ),stock_totals AS MATERIALIZED(${totals}),
 local_stock AS MATERIALIZED(
 SELECT stock.sku_id,stock.location_id,stock.on_hand
 FROM(SELECT location_id,array_agg(sku_id ORDER BY sku_id) AS sku_ids FROM eligible_policies
  WHERE location_id IS NOT NULL GROUP BY location_id) sites
 CROSS JOIN LATERAL(SELECT b.sku_id,b.location_id,b.on_hand FROM balances b
  WHERE b.workspace_id=$1 AND b.location_id=sites.location_id AND b.sku_id=ANY(sites.sku_ids) OFFSET 0) stock),
 low_positions AS MATERIALIZED(
 SELECT ${skuIdsOnly?'p.sku_id':`p.workspace_id,p.sku_id,p.location_id,p.reorder_point,p.target_stock,
 coalesce(CASE WHEN p.location_id IS NULL THEN total.on_hand ELSE stock.on_hand END,0)::numeric AS on_hand`}
 FROM eligible_policies p
 LEFT JOIN local_stock stock ON stock.sku_id=p.sku_id AND stock.location_id=p.location_id
 LEFT JOIN stock_totals total ON total.sku_id=p.sku_id
 WHERE coalesce(CASE WHEN p.location_id IS NULL THEN total.on_hand ELSE stock.on_hand END,0)<=p.reorder_point)
 ${skuIdsOnly?'SELECT DISTINCT sku_id FROM low_positions':`SELECT i.id AS record_id,s.code AS sku,concat_ws(' — ',i.name,nullif(s.variant_label,'')) AS product,coalesce(l.name,'Whole business') AS location,
 p.on_hand,p.reorder_point::numeric AS reorder_point,p.target_stock::numeric AS target_stock
 FROM low_positions p JOIN skus s ON s.workspace_id=p.workspace_id AND s.id=p.sku_id JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id LEFT JOIN locations l ON l.workspace_id=p.workspace_id AND l.id=p.location_id
 WHERE s.is_active=1 AND i.is_active=1 AND (p.location_id IS NULL OR l.is_active=1)`}`;
}
// src/reports/variant-hierarchy.js stockValue before this change.
async function oldStockValue(db,ctx,actor,currency,{afterItem=null}={}){
 permissions.assertCan(actor,permissions.VIEW,'view stock value');
 if(afterItem!==null&&(typeof afterItem!=='string'||afterItem.length>160))throw new ValidationError('Choose a valid report page.');
 const source=`WITH physical AS(SELECT sku_id,sum(on_hand)::numeric AS units FROM balances WHERE workspace_id=$1 GROUP BY sku_id),
 costs AS(SELECT sku_id,sum(quantity_units)::numeric AS costed,sum(total_cost_minor)::bigint AS value FROM accounting_inventory_cost_balances WHERE workspace_id=$1 GROUP BY sku_id),
 positions AS(SELECT i.id AS item_id,i.name,i.base_code,CASE WHEN coalesce(i.quantity_precision,0)>0 THEN coalesce(nullif(i.unit_label,''),'measured') END AS measured_unit,s.id AS sku_id,s.code,s.variant_label,coalesce(p.units,0) AS units,coalesce(c.costed,0) AS costed,coalesce(c.value,0) AS value,
 greatest(coalesce(p.units,0)-coalesce(c.costed,0),0) AS missing
 FROM skus s JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id LEFT JOIN physical p ON p.sku_id=s.id LEFT JOIN costs c ON c.sku_id=s.id
 WHERE s.workspace_id=$1 AND (coalesce(p.units,0)<>0 OR coalesce(c.costed,0)<>0 OR coalesce(c.value,0)<>0))`;
 const operation=async client=>{
  const all=(await client.query(source+` SELECT item_id,name,base_code,measured_unit,sum(units)::numeric AS units,sum(costed)::numeric AS costed,sum(missing)::numeric AS missing,sum(value)::bigint AS value,count(*)::int AS variant_count
   FROM positions WHERE ($2::text IS NULL OR item_id>$2) GROUP BY item_id,name,base_code,measured_unit ORDER BY item_id LIMIT 26`,[ctx.workspaceId,afterItem])).rows;
  const parents=all.slice(0,25),children=parents.length?(await client.query(source+` SELECT * FROM(SELECT *,row_number() OVER(PARTITION BY item_id ORDER BY lower(variant_label),code,sku_id) AS child_position FROM positions WHERE item_id=ANY($2::text[])) bounded WHERE child_position<=100 ORDER BY item_id,child_position`,[ctx.workspaceId,parents.map(r=>r.item_id)])).rows:[];
  const format=row=>{if(!Number.isSafeInteger(Number(row.value)))throw new ValidationError('This stock value exceeds the supported exact money range.');return {...row,valueLabel:money.format(Number(row.value),currency)};};
  return {items:parents.map(row=>({...format(row),variants:children.filter(c=>c.item_id===row.item_id).map(format)})),hasMore:all.length>25,nextAfterItem:parents.at(-1)?.item_id||null,currency};
 };
 return db.transaction(operation,{isolation:'REPEATABLE READ',readOnly:true,statementTimeoutMs:10000,lockTimeoutMs:2000});
}
test('the Low stock and Stock value report pages show exactly what they showed, reading only what each page needs',{timeout:420000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,ws=ctx.workspaceId,actor={role:'owner'};
 for(const meter of ['active_skus','products'])await db.query("INSERT INTO commercial_entitlement_overrides(id,account_id,meter,limit_units,reason) VALUES($1,$2,$3,NULL,'Report card pages fixture')",[randomUUID(),f.owner.accountId,meter]);
 const catalog=require('../../src/domain/postgres-catalog-service'),engine=require('../../src/domain/postgres-inventory-engine'),locations=require('../../src/domain/postgres-location-service');
 const receipt=require('../../src/accounting/postgres-stock-receipt'),skuStock=require('../../src/projections/postgres-sku-stock'),costSummary=require('../../src/projections/postgres-cost-summaries');
 const lowSource=require('../../src/reports/low-stock-source'),hierarchy=require('../../src/reports/variant-hierarchy'),reports=require('../../src/reports/postgres-service');
 const annex=await locations.createLocation(db,ctx,{name:'Annex',kind:'warehouse'}),closing=await locations.createLocation(db,ctx,{name:'Closing',kind:'warehouse'});
 // 40 variants holding the same value (ties for the largest values), 28 two-colour products
 // (more than one page of 25 products), a measured product, and stock in three warehouses.
 const tied=await catalog.createItem(db,ctx,{name:'Tied value',baseCode:'TIED-VALUE',trackingMode:'quantity',hasVariants:true,
  options:[{name:'Size',values:Array.from({length:40},(_,i)=>'T'+String(i).padStart(2,'0')).join(',')}],purchaseCost:'2.00'});
 const pairs=[];for(let n=0;n<28;n++)pairs.push(await catalog.createItem(db,ctx,{name:'Pair '+String(n).padStart(2,'0'),trackingMode:'quantity',hasVariants:true,options:[{name:'Colour',values:'Red,Blue'}],purchaseCost:String(1+n%5)}));
 const rope=await catalog.createItem(db,ctx,{name:'Rope',trackingMode:'quantity',purchaseCost:'0.50'});
 await db.transaction(c=>require('../../src/domain/stock-quantity').save(c,ctx,rope.itemId,{unitLabel:'m',quantityPrecision:3,quantityIncrement:'0.001'}));
 const receive=(skuId,locationId,quantity,key)=>db.transaction(c=>receipt.receiveInTransaction(c,ctx,{skuId,locationId,quantity,idempotencyKey:'card-pages-'+key}));
 for(const [n,skuId] of tied.skuIds.entries())await receive(skuId,n%4===0?annex.id:f.location.id,8,'tied-'+n);
 for(const [n,item] of pairs.entries()){if(n%7===3)continue;await receive(item.skuIds[0],f.location.id,1+n%4,'pair-red-'+n);if(n%3===0)await receive(item.skuIds[1],closing.id,2,'pair-blue-'+n);}
 await receive(rope.skuIds[0],f.location.id,'12.5','rope');
 // Rules: every tied variant at the main warehouse (most at their point), the annex (never
 // stocked there), whole-business rules for the pairs, and rules at a warehouse that closes.
 const rule=(skuId,locationId,point,key)=>db.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,target_stock,safety_stock,source,created_at,updated_at)
  VALUES($1,$2,$3,$4,$5::int,$6::int,0,'manual',now()::text,now()::text)`,['card-pages-'+key,ws,skuId,locationId,point,point*2+1]);
 for(const [n,skuId] of tied.skuIds.entries()){await rule(skuId,f.location.id,8,'tied-main-'+n);if(n%5===0)await rule(skuId,annex.id,0,'tied-annex-'+n);}
 for(const [n,item] of pairs.entries()){await rule(item.skuIds[0],null,3,'pair-whole-'+n);if(n%3===0)await rule(item.skuIds[1],closing.id,5,'pair-closing-'+n);}
 await rule(rope.skuIds[0],null,20,'rope-whole');
 // An archived variant and an archived product keep their stock and rules.
 await db.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,tied.skuIds[1]]);
 await db.query('UPDATE items SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,pairs[2].itemId]);
 const lowSame=async label=>{let rows=0;for(const opts of [{},{skuIdsOnly:true}]){const order=opts.skuIdsOnly?'1':'sku,location,record_id';
   const want=(await db.query(`SELECT * FROM (${oldLowStockSource(opts)}) x ORDER BY ${order}`,[ws])).rows,got=(await db.query(`SELECT * FROM (${lowSource.source(opts)}) x ORDER BY ${order}`,[ws])).rows;
   assert.deepEqual(got,want,label+' '+JSON.stringify(opts));rows+=want.length;}
  // The product and badge readings (scoped to products) are unchanged.
  for(const opts of [{scopeItems:true},{scopeItems:true,probeItems:true},{scopeItems:true,skuIdsOnly:true}])
   assert.equal(lowSource.source(opts).replace(/\s+/g,''),oldLowStockSource(opts).replace(/\s+/g,''),'scoped reading '+JSON.stringify(opts));
  return rows;};
 const buildSummary=async()=>{let done=false;for(let n=0;n<20&&!done;n++)done=(await skuStock.refresh(db,ws)).done;assert(done);};
 // The SKU stock summary not built, built, with changes queued, and with a warehouse closed.
 await db.query('DELETE FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[ws]);
 assert((await lowSame('summary not built'))>0,'some positions are low');
 await buildSummary();await lowSame('summary current');
 await engine.issue(db,ctx,{skuId:pairs[5].skuIds[0],locationId:f.location.id,quantity:1,idempotencyKey:'card-pages-issue'});
 await receive(pairs[9].skuIds[0],annex.id,6,'pair-restock');await lowSame('changes queued');
 await db.query('UPDATE locations SET is_active=0 WHERE workspace_id=$1 AND id=$2',[ws,closing.id]);await lowSame('a warehouse closed with stock in it');

 // Stock value by product, every page, walking products and (with a short walk) adding up the whole catalogue.
 const strip=v=>JSON.parse(JSON.stringify(v));
 const pagesSame=async label=>{let after=null,pages=0;do{const want=await oldStockValue(db,ctx,actor,'USD',{afterItem:after}),got=await hierarchy.stockValue(db,ctx,actor,'USD',{afterItem:after});
   assert.deepEqual(strip(got),strip(want),label+' page '+(pages+1));after=want.nextAfterItem;pages++;if(!want.hasMore)break;}while(pages<5);return pages;};
 assert.equal(await pagesSame('walked'),2,'more than one page of products');
 const walk=hierarchy.limits.walk;hierarchy.limits.walk=3;try{await pagesSame('whole catalogue added up');}finally{hierarchy.limits.walk=walk;}
 const measuredRow=(await hierarchy.stockValue(db,ctx,actor,'USD',{})).items.concat((await hierarchy.stockValue(db,ctx,actor,'USD',{afterItem:(await hierarchy.stockValue(db,ctx,actor,'USD',{})).nextAfterItem})).items).find(i=>i.item_id===rope.itemId);
 assert.equal(measuredRow?.measured_unit,'m','a measured product keeps its unit');

 // The largest stock values per SKU, by page, with and without the ranked reading.
 const projection=require('../../src/reports/postgres-registry').get('inventory_valuation').aggregateProjections.find(p=>p.ranked),ranked=projection.ranked;
 const currency=(await db.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1 AND enabled=1',[ws])).rows[0].base_currency;
 const spec=direction=>({dataset:'inventory_valuation',groups:['sku'],aggregate:'sum',measure:'book_cost_minor',filters:[{field:'currency',operator:'equals',value:currency}],sort:'total',direction});
 const noTime=v=>JSON.parse(JSON.stringify(v,(k,x)=>k==='asOf'?undefined:x));
 const runs=async(config,options)=>{const seen=[];const reader={...db,transaction:(fn,o)=>db.transaction(c=>fn(new Proxy(c,{get(target,key){if(key==='query')return(sql,values)=>{seen.push(String(sql));return target.query(sql,values);};return Reflect.get(target,key);}})),o)};
  const got=noTime(await reports.run(reader,ctx,actor,config,options));projection.ranked=undefined;
  let want;try{want=noTime(await reports.run({...db},ctx,actor,config,options));}finally{projection.ranked=ranked;}
  assert.deepEqual(got,want,JSON.stringify([config.direction,options]));return seen.some(sql=>sql.includes('WITH edge AS MATERIALIZED'));};
 for(const options of [{limit:13},{limit:201},{limit:6,offset:10},{limit:8,offset:36},{limit:5,offset:60}])assert.equal(await runs(spec('desc'),options),true,'the largest values read only the SKUs that reach the page');
 assert.equal(await runs(spec('asc'),{limit:13}),false,'smallest first reads every SKU');
 assert.equal(await runs(spec('desc'),{limit:13,includeOverall:true}),false,'a whole-business total reads every SKU');
 // Summarized SKU costs, with some changed since.
 assert.equal((await costSummary.refresh(db,ws)).done,true);await receive(tied.skuIds[7],f.location.id,3,'tied-more');
 for(const options of [{limit:13},{limit:6,offset:4}])await runs(spec('desc'),options);
 t.diagnostic(JSON.stringify({tiedVariants:tied.skuIds.length,products:pairs.length+2}));
});
