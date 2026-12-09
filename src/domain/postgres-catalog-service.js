'use strict';

const { ValidationError, NotFoundError } = require('./errors');
const { TRACKING_MODE_IDS } = require('./constants');
const { newId, nowIso, trimOrNull, requireText, requireOneOf } = require('../lib/util');
const { newAppendId } = require('../lib/append-id');
const { parseOptions, codeSlug } = require('./item-service');
const identity=require('./catalog-identity');

function normaliseBoolean(value) {
  return value === true || value === '1' || value === 'on';
}

function combinations(options) {
  return options.reduce((rows, option) => rows.flatMap((row) => option.values.map((value) => [
    ...row,
    { optionId: option.id, value },
  ])), [[]]);
}

async function uniqueCode(client, workspaceId, candidate, taken) {
  const base = candidate || 'SKU';
  let code = base;
  let suffix = 1;
  while (taken.has(code.toLowerCase()) || (await client.query(
    'SELECT 1 FROM skus WHERE workspace_id=$1 AND lower(btrim(code))=lower(btrim($2)) LIMIT 1',
    [workspaceId, code]
  )).rows.length) {
    suffix += 1;
    code = `${base}-${suffix}`;
  }
  taken.add(code.toLowerCase());
  return code;
}

async function createItemInTransaction(client, ctx, input) {
  const name = requireText(input.name, 'Item name', { max: 240 });
  const trackingMode = requireOneOf(input.trackingMode, TRACKING_MODE_IDS, 'Tracking type');
  if(['lot','serial'].includes(trackingMode))await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.lot_serial');
  const hasVariants = normaliseBoolean(input.hasVariants);
  const baseCode = trimOrNull(input.baseCode);
  const description = trimOrNull(input.description);
  const unitLabel = identity.unitLabel(input.unitLabel);
  const options = hasVariants ? parseOptions(input.options) : [];
  if(!(await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [`catalog:${ctx.workspaceId}`])).rows[0].acquired)
    throw new ValidationError('Another product update is running in this inventory. Wait for it to finish, then add this product. Nothing from this form was saved.',{reason:'catalog_busy'});
    if (baseCode) {
      const clash = await client.query('SELECT 1 FROM items WHERE workspace_id=$1 AND (lower(btrim(base_code))=lower(btrim($2)) OR id IN (SELECT item_id FROM skus WHERE workspace_id=$1 AND lower(btrim(code))=lower(btrim($2)))) LIMIT 1',
        [ctx.workspaceId, baseCode]);
      if (clash.rows.length) throw new ValidationError(`Another item already uses the code ${baseCode}.`, { field: 'baseCode' });
    }
    const commercialScope=await require('../commercial/entitlements').ownerScopeForWorkspace(client,ctx.workspaceId);
    await require('../commercial/entitlements').assertMeterCapacity(client,commercialScope,'products',1);
    const at = nowIso();
    const itemId = newId('item');
    await client.query(`INSERT INTO items(id,workspace_id,name,base_code,description,unit_label,tracking_mode,
      has_variants,allow_negative,is_active,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,1,$9,$9)`,
    [itemId, ctx.workspaceId, name, baseCode, description, unitLabel, trackingMode, hasVariants ? 1 : 0, at]);
    await require('./stock-quantity').save(client,ctx,itemId,input);
    const optionRows = [];
    for (const [position, option] of options.entries()) {
      const row = { ...option, id: newId('opt') };
      await client.query(`INSERT INTO item_options(id,workspace_id,item_id,name,position)
        VALUES($1,$2,$3,$4,$5)`, [row.id, ctx.workspaceId, itemId, row.name, position]);
      optionRows.push(row);
    }
    const variants = hasVariants ? combinations(optionRows) : [[]];
    const taken = new Set();
    const skuIds = [];
    for (const [position, variant] of variants.entries()) {
      const label = variant.length ? variant.map((part) => part.value).join(' / ') : null;
      const codeBase = [baseCode || codeSlug(name), ...variant.map((part) => codeSlug(part.value))]
        .filter(Boolean).join('-');
      const code = await uniqueCode(client, ctx.workspaceId, codeBase, taken);
      const skuId = newId('sku');
      await client.query(`INSERT INTO skus(id,workspace_id,item_id,code,variant_label,is_default,position,is_active,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,1,$8)`,
      [skuId, ctx.workspaceId, itemId, code, label, variant.length ? 0 : 1, position, at]);
      for (const part of variant) {
        await client.query('INSERT INTO sku_option_values(sku_id,option_id,value) VALUES($1,$2,$3)',
          [skuId, part.optionId, part.value]);
      }
      skuIds.push(skuId);
    }
  const pricing=require('../pricing/postgres-service'),money=require('./currency'),currency=money.code(input.currency||'USD');
  if(input.sellingPrice!=null&&String(input.sellingPrice).trim()!=='')await pricing.setPricesInTransaction(client,ctx,skuIds.map(skuId=>({skuId,amount:input.sellingPrice,currency})),{initialize:true});
  if(input.purchaseCost!=null&&String(input.purchaseCost).trim()!=='')for(const skuId of skuIds)await pricing.setPurchaseCostInTransaction(client,ctx,{skuId,amount:input.purchaseCost,currency});
  const physical={};
  for(const [key,column,label] of [['weightGrams','weight_grams','Weight in grams'],['lengthMm','length_mm','Length in millimetres'],
    ['widthMm','width_mm','Width in millimetres'],['heightMm','height_mm','Height in millimetres']]){
    const measurement=require('./physical-measure').optional(input[key],label);
    if(measurement!==null)physical[column]=measurement;
  }
  if(Object.keys(physical).length)await client.query('UPDATE skus SET '+Object.keys(physical).map((k,i)=>k+'=$'+(i+3)).join(',')+' WHERE workspace_id=$1 AND id=ANY($2::text[])',[ctx.workspaceId,skuIds,...Object.values(physical)]);
  if(input.startingQuantity!=null&&String(input.startingQuantity).trim()!==''&&Number(input.startingQuantity)!==0){
    if(skuIds.length!==1)throw new ValidationError('Add starting stock for each variant after creating this item.');
    await require('./postgres-opening-stock').receiveInTransaction(client,ctx,{skuId:skuIds[0],locationId:input.startingLocationId,quantity:input.startingQuantity,secondaryQuantity:input.startingSecondaryQuantity,unitCost:input.startingCost,lotCode:input.startingLotCode,serials:String(input.startingSerials||'').split(/[\r\n,]+/).map(v=>v.trim()).filter(Boolean),idempotencyKey:'item-opening:'+itemId});
  }
  return { itemId, skuIds };
}

async function createItem(database, ctx, input) {
  return database.transaction((client) => createItemInTransaction(client, ctx, input),
    { isolation: 'SERIALIZABLE' });
}

async function createImportedItemInTransaction(client,ctx,input){
  return (await createImportedItemsInTransaction(client,ctx,[input]))[0];
}

// One canonical imported-catalog implementation for single and bulk callers.
// All records are validated before writes; the enclosing caller owns atomicity.
async function createImportedItemsInTransaction(client,ctx,inputs,{variantImportId=null}={}){
  if(!Array.isArray(inputs))throw new ValidationError('Imported products must be a list.');
  if(!inputs.length)return [];
  const exact=variantImportId&&await require('../imports/agent-exact-variant-import').admitCatalogue(client,ctx,variantImportId,inputs);
  const normalized=inputs.map(input=>({...input,name:requireText(input.name,'Item name',{max:240}),
    unitLabel:identity.unitLabel(input.unitLabel),trackingMode:requireOneOf(input.trackingMode,TRACKING_MODE_IDS,'Tracking type'),
    variants:Array.isArray(input.variants)&&input.variants.length?input.variants:[{}]}));
  if(normalized.some(i=>['lot','serial'].includes(i.trackingMode)))
    await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.lot_serial');
  if(!(await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',['catalog:'+ctx.workspaceId])).rows[0].acquired)
    throw new ValidationError('Another import or product update is already running in this inventory. Its saved records remain safe; try again after it finishes.');
  const commercialScope=await require('../commercial/entitlements').ownerScopeForWorkspace(client,ctx.workspaceId);
  await require('../commercial/entitlements').assertMeterCapacity(client,commercialScope,'products',normalized.filter(i=>!i.appendToItemId).length);
  const candidates=normalized.flatMap(input=>input.variants.map(v=>trimOrNull(v.code)||[codeSlug(input.name),...(v.options||[]).map(p=>codeSlug(p.value))].filter(Boolean).join('-')||'SKU'));
  const existing=new Set((await client.query('SELECT lower(btrim(code)) AS code FROM skus WHERE workspace_id=$1 AND lower(btrim(code))=ANY($2::text[])',[ctx.workspaceId,[...new Set(candidates.map(identity.codeKey))]])).rows.map(r=>r.code));
  const taken=new Set(),itemRows=[],optionRows=[],skuRows=[],valueRows=[],created=[],at=nowIso();let ci=0;
  for(const input of normalized){
    // Bulk-created records take time-ordered IDs so each batch lands at the end of the
    // product, SKU and price indexes; random IDs made every new SKU read a random index
    // page from disk once a catalogue outgrew memory (preparing slowed 5x at a million).
    const itemId=input.appendToItemId||newAppendId('item'),options=new Map(),result={itemId,skus:[]};
    let measurement=require('./stock-quantity').profile(input);
    let optionPosition=0,skuPosition=0;
    if(input.appendToItemId){
      const parent=(await client.query('SELECT name,tracking_mode,unit_label,quantity_precision,quantity_increment,secondary_unit_label,secondary_precision,secondary_increment,has_variants,is_active,xmin::text=pg_current_xact_id()::text AS created_here FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,itemId])).rows[0];
      const resumed=!parent?.created_here&&input.importPlanId&&(await client.query(`SELECT 1 FROM import_catalogue_bindings b JOIN import_plans p ON p.id=b.import_id AND p.workspace_id=b.workspace_id
        WHERE b.workspace_id=$1 AND b.import_id=$2 AND b.product_key=$3 AND b.item_id=$4 AND p.integrity_hash=$5 AND p.approval_status='APPROVED' LIMIT 1`,[ctx.workspaceId,input.importPlanId,input.importProductKey,itemId,input.importIntegrityHash])).rows.length;
      const cutover=!parent?.created_here&&input.cutoverPackageId&&(await client.query("SELECT 1 FROM migration_packages p JOIN external_identity_maps e ON e.workspace_id=p.workspace_id AND e.source_namespace=p.source_namespace AND e.first_package_id=p.id WHERE p.id=$1 AND p.workspace_id=$2 AND p.status='APPLYING' AND p.postgres_state IS NOT NULL AND p.approved_by_user_id=$3 AND e.entity_type='product' AND e.external_key=$4 AND e.local_type='item' AND e.local_id=$5 AND current_setting('stockchief.cutover_package_id',true)=p.id",[input.cutoverPackageId,ctx.workspaceId,ctx.actorId,input.cutoverProductKey,itemId])).rows.length;
      if(!(parent?.created_here||resumed||cutover||exact)||!Number(parent.is_active)||parent.tracking_mode!==input.trackingMode||parent.name!==input.name)
        throw new ValidationError('Import variants may only extend the matching product created by this approved import.');
      measurement=require('./stock-quantity').profile(input,parent);
      if(measurement.unitLabel!==parent.unit_label||measurement.quantityPrecision!==Number(parent.quantity_precision)||measurement.quantityIncrement!==require('./exact-quantity').canonical(parent.quantity_increment)||measurement.secondaryUnitLabel!==(parent.secondary_unit_label||null)||measurement.secondaryPrecision!==Number(parent.secondary_precision)||measurement.secondaryIncrement!==require('./exact-quantity').canonical(parent.secondary_increment))throw new ValidationError('Imported variants must retain their product unit definitions.');
      if(!Number(parent.has_variants))await client.query('UPDATE items SET has_variants=1 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,itemId]);
      for(const row of (await client.query('SELECT id,name,position FROM item_options WHERE workspace_id=$1 AND item_id=$2 ORDER BY position,id',[ctx.workspaceId,itemId])).rows){options.set(row.name,row.id);optionPosition=Math.max(optionPosition,Number(row.position)+1);}
      skuPosition=Number((await client.query('SELECT position+1 AS next FROM skus WHERE workspace_id=$1 AND item_id=$2 ORDER BY position DESC,id DESC LIMIT 1',[ctx.workspaceId,itemId])).rows[0]?.next||0);
    }
    const optionNames=[...new Set(input.variants.flatMap(v=>(v.options||[]).map(p=>requireText(p.name,'Option name',{max:120}))))];
    for(const name of optionNames){if(options.has(name))continue;const id=newAppendId('opt');options.set(name,id);optionRows.push({id,item_id:itemId,name,position:optionPosition++});}
    for(const [position,v]of input.variants.entries()){
      const parts=(v.options||[]).map(p=>({name:p.name,value:requireText(p.value,'Option value',{max:120})}));
      let candidate=requireText(candidates[ci++],'SKU code',{max:240});
      if(exact&&!trimOrNull(v.code))throw new ValidationError('Every imported variant needs its exact source SKU.');
      if(trimOrNull(v.code)&&(taken.has(identity.codeKey(candidate))||existing.has(identity.codeKey(candidate))))throw new ValidationError('The SKU code '+candidate+' already exists or repeats in this source. Recheck the preview; an explicit code will not be silently renamed.');
      const code=taken.has(candidate.toLowerCase())||existing.has(candidate.toLowerCase())?await uniqueCode(client,ctx.workspaceId,candidate,taken):candidate;
      taken.add(code.toLowerCase());const skuId=newAppendId('sku'),label=parts.length?parts.map(p=>p.value).join(' / '):trimOrNull(v.label);
      skuRows.push({id:skuId,item_id:itemId,code,barcode:trimOrNull(v.barcode),variant_label:label,is_default:parts.length||input.appendToItemId||position>0?0:1,position:skuPosition+position});
      for(const p of parts)valueRows.push({sku_id:skuId,option_id:options.get(p.name),value:p.value});
      result.skus.push({key:v.key,skuId,code});
    }
    if(!input.appendToItemId)itemRows.push({id:itemId,name:input.name,base_code:exact&&input.baseCode?requireText(input.baseCode,'Product code',{max:240}):optionNames.length?'PRODUCT-'+itemId.toUpperCase():result.skus[0].code,
      description:trimOrNull(input.description),unit_label:measurement.unitLabel,tracking_mode:input.trackingMode,has_variants:optionNames.length||input.variants.length>1?1:0,quantity_precision:measurement.quantityPrecision,quantity_increment:measurement.quantityIncrement,secondary_unit_label:measurement.secondaryUnitLabel,secondary_precision:measurement.secondaryPrecision,secondary_increment:measurement.secondaryIncrement});
    created.push(result);
  }
  if(itemRows.some(i=>i.quantity_precision||i.secondary_unit_label)){const actor=(await client.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];require('../actions/permissions').assertCan(actor,require('../actions/permissions').ADMIN,'configure measured stock units');}
  for(let start=0;start<itemRows.length;start+=500)await client.query(`INSERT INTO items(id,workspace_id,name,base_code,description,unit_label,tracking_mode,has_variants,quantity_precision,quantity_increment,secondary_unit_label,secondary_precision,secondary_increment,allow_negative,is_active,created_at,updated_at)
    SELECT x.id,$1,x.name,x.base_code,x.description,x.unit_label,x.tracking_mode,x.has_variants,x.quantity_precision,x.quantity_increment,x.secondary_unit_label,x.secondary_precision,x.secondary_increment,0,1,$2,$2
    FROM jsonb_to_recordset($3::jsonb) AS x(id text,name text,base_code text,description text,unit_label text,tracking_mode text,has_variants bigint,quantity_precision smallint,quantity_increment numeric,secondary_unit_label text,secondary_precision smallint,secondary_increment numeric)`,[ctx.workspaceId,at,JSON.stringify(itemRows.slice(start,start+500))]);
  for(let start=0;start<optionRows.length;start+=500)await client.query(`INSERT INTO item_options(id,workspace_id,item_id,name,position)
    SELECT x.id,$1,x.item_id,x.name,x.position FROM jsonb_to_recordset($2::jsonb) AS x(id text,item_id text,name text,position bigint)`,[ctx.workspaceId,JSON.stringify(optionRows.slice(start,start+500))]);
  for(let start=0;start<skuRows.length;start+=500)await client.query(`INSERT INTO skus(id,workspace_id,item_id,code,barcode,variant_label,is_default,position,is_active,created_at)
    SELECT x.id,$1,x.item_id,x.code,x.barcode,x.variant_label,x.is_default,x.position,1,$2
    FROM jsonb_to_recordset($3::jsonb) AS x(id text,item_id text,code text,barcode text,variant_label text,is_default bigint,position bigint)`,[ctx.workspaceId,at,JSON.stringify(skuRows.slice(start,start+500))]);
  for(let start=0;start<valueRows.length;start+=500)await client.query(`INSERT INTO sku_option_values(sku_id,option_id,value)
    SELECT x.sku_id,x.option_id,x.value FROM jsonb_to_recordset($1::jsonb) AS x(sku_id text,option_id text,value text)`,[JSON.stringify(valueRows.slice(start,start+500))]);
  return created;
}

function listOrder(sort) {
  const name = 'i.name COLLATE stockchief_natural,i.id';
  if (sort === 'stock_desc') return 'on_hand DESC,'+name;
  if (sort === 'stock_asc') return 'on_hand ASC,'+name;
  if (sort === 'newest') return 'i.created_at DESC,i.id';
  return name;
}

async function updateImportedNamesInTransaction(client,ctx,changes){
  if(!changes.length)return;
  const ids=changes.map(c=>c.itemId),rows=(await client.query('SELECT id,name FROM items WHERE workspace_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE',[ctx.workspaceId,ids])).rows;
  const existing=new Map(rows.map(r=>[r.id,r]));
  for(const change of changes){requireText(change.name,'Item name',{max:240});if(!existing.has(change.itemId)||existing.get(change.itemId).name!==change.expectedName)throw new ValidationError('A product name changed after the import preview. Recheck the file before approval.');}
  await client.query('UPDATE items i SET name=x.name,updated_at=$3 FROM jsonb_to_recordset($2::jsonb) AS x("itemId" text,name text) WHERE i.workspace_id=$1 AND i.id=x."itemId" AND i.name IS DISTINCT FROM x.name',[ctx.workspaceId,JSON.stringify(changes),nowIso()]);
}

function listItems(database,workspaceId,input={}){return require('../lib/versioned-read-model').read(database,workspaceId,['catalogue-items',input],()=>listItemsUncached(database,workspaceId,input),{domain:'business'});}
async function listItemsUncached(database, workspaceId, input = {}) {
  const page = Math.max(1, Number.parseInt(input.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(input.pageSize, 10) || 25));
  const q = String(input.q || '').trim().slice(0, 160);
  const trackingMode = TRACKING_MODE_IDS.includes(input.trackingMode) ? input.trackingMode : null;
  const locationId = trimOrNull(input.locationId);
  const archivedOnly = input.archivedOnly === true;
  const includeArchived = archivedOnly || input.includeArchived === true;
  const group = ['shortage','empty','incoming','healthy'].includes(input.group) ? input.group : null;
  const pageFirst = !group && !['stock_desc','stock_asc'].includes(input.sort);
  const optionFilters=Object.entries(input.optionFilters||{}).filter(([,value])=>String(value).trim()).map(([name,value])=>[requireText(name,'Option name',{max:120}),requireText(value,'Option value',{max:120})]);
  if(input.optionName&&input.optionValue)optionFilters.push([requireText(input.optionName,'Option name',{max:120}),requireText(input.optionValue,'Option value',{max:120})]);
  if(optionFilters.length>3)throw new ValidationError('Filter by up to three option values.');
  let anchor=null;
  if(pageFirst && input.afterItemId){
    anchor=(await database.query('SELECT id,name,created_at FROM items WHERE workspace_id=$1 AND id=$2',[workspaceId,String(input.afterItemId).slice(0,160)])).rows[0];
    if(!anchor)throw new ValidationError('That catalogue page has changed. Return to the first page.');
  }
  const values = [workspaceId, q || null, trackingMode, locationId, includeArchived, archivedOnly, pageSize + 1,
    anchor?0:(page - 1) * pageSize,group,anchor?.id||null,anchor?.name||null,anchor?.created_at||null,trimOrNull(input.category),trimOrNull(input.supplier),trimOrNull(input.size),trimOrNull(input.color),input.lowStock===true,JSON.stringify(Object.fromEntries(optionFilters))];
  // Fetch low-SKU metadata through one indexed key batch, then look up only
  // the matching parent IDs. Keep both boundaries valid before statistics catch up.
  const lowSource=input.lowStock===true?`low_skus AS MATERIALIZED(${require('../reports/postgres-low-stock-badges').filterSource()}), low_sku_metadata AS MATERIALIZED(SELECT s.item_id,s.workspace_id,s.is_active FROM skus s WHERE s.id=ANY(ARRAY(SELECT sku_id FROM low_skus))), low_items AS MATERIALIZED(SELECT DISTINCT item_id FROM low_sku_metadata WHERE workspace_id=$1 AND is_active=1),`:'';
  const itemFilters=`i.workspace_id=$1 AND ($5 OR i.is_active=1) AND (NOT $6 OR i.is_active=0)
        AND ($3::text IS NULL OR i.tracking_mode=$3)
        AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM item_location_balances b WHERE b.workspace_id=$1 AND b.item_id=i.id AND b.location_id=$4 AND b.on_hand<>0))
        AND ($13::text IS NULL OR EXISTS(SELECT 1 FROM catalogue_item_facts f WHERE f.workspace_id=$1 AND f.item_id=i.id AND f.category ILIKE '%'||$13||'%'))
        AND ($14::text IS NULL OR EXISTS(SELECT 1 FROM skus s JOIN supplier_items si ON si.workspace_id=s.workspace_id AND si.sku_id=s.id JOIN suppliers supplier ON supplier.workspace_id=si.workspace_id AND supplier.id=si.supplier_id WHERE s.workspace_id=$1 AND s.item_id=i.id AND si.is_active=1 AND supplier.name ILIKE '%'||$14||'%'))
        AND (($15::text IS NULL AND $16::text IS NULL) OR EXISTS(SELECT 1 FROM skus s WHERE s.workspace_id=$1 AND s.item_id=i.id AND s.is_active=1
          AND ($15::text IS NULL OR EXISTS(SELECT 1 FROM sku_option_values v JOIN item_options o ON o.id=v.option_id AND o.workspace_id=s.workspace_id WHERE v.sku_id=s.id AND lower(o.name)='size' AND lower(v.value)=lower($15)))
          AND ($16::text IS NULL OR EXISTS(SELECT 1 FROM sku_option_values v JOIN item_options o ON o.id=v.option_id AND o.workspace_id=s.workspace_id WHERE v.sku_id=s.id AND lower(o.name) IN ('color','colour') AND lower(v.value)=lower($16)))))
        AND (NOT $17::boolean ${input.lowStock===true?'OR i.is_active=1':''})
        AND ($18::jsonb='{}'::jsonb OR EXISTS(SELECT 1 FROM skus candidate WHERE candidate.workspace_id=$1 AND candidate.item_id=i.id AND candidate.is_active=1
          AND NOT EXISTS(SELECT 1 FROM jsonb_each_text($18::jsonb) wanted WHERE NOT EXISTS(
            SELECT 1 FROM sku_option_values value JOIN item_options axis ON axis.id=value.option_id AND axis.workspace_id=candidate.workspace_id WHERE value.sku_id=candidate.id AND lower(axis.name)=lower(wanted.key) AND lower(value.value)=lower(wanted.value)))))`;
  // Search: one condition joined by OR across products, variants, serials and lots
  // cannot use any trigram index, and checked every product's variants (seconds per
  // search at a million SKUs). Products whose name or code matches are read straight
  // from the products table (by index, or in one pass when most match); products that
  // match only through a SKU code, barcode, variant, serial or lot are collected by
  // index first and read one by one. Trigrams need three characters, so a shorter
  // term keeps the single condition.
  const nameMatch="(i.name ILIKE '%'||$2||'%' OR COALESCE(i.base_code,'') ILIKE '%'||$2||'%')";
  const indexedSearch=q.length>=3;
  const searchSource=indexedSearch?`search_sku_hits AS MATERIALIZED(
      SELECT s.item_id FROM skus s WHERE s.workspace_id=$1 AND ($5 OR s.is_active=1) AND s.code ILIKE '%'||$2||'%'
      UNION SELECT s.item_id FROM skus s WHERE s.workspace_id=$1 AND ($5 OR s.is_active=1) AND lower(s.barcode)=lower($2)
      UNION SELECT s.item_id FROM skus s WHERE s.workspace_id=$1 AND ($5 OR s.is_active=1) AND s.variant_label ILIKE '%'||$2||'%'
      UNION SELECT s.item_id FROM serial_units unit JOIN skus s ON s.id=unit.sku_id AND s.workspace_id=unit.workspace_id WHERE unit.workspace_id=$1 AND unit.serial ILIKE '%'||$2||'%'
      UNION SELECT s.item_id FROM lots lot JOIN skus s ON s.id=lot.sku_id AND s.workspace_id=lot.workspace_id WHERE lot.workspace_id=$1 AND lot.code ILIKE '%'||$2||'%'),`:'';
  const singleCondition=`(i.name ILIKE '%'||$2||'%' OR COALESCE(i.base_code,'') ILIKE '%'||$2||'%'
          OR EXISTS(SELECT 1 FROM skus search_sku WHERE search_sku.workspace_id=$1 AND search_sku.item_id=i.id AND ($5 OR search_sku.is_active=1) AND (search_sku.code ILIKE '%'||$2||'%' OR lower(search_sku.barcode)=lower($2) OR search_sku.variant_label ILIKE '%'||$2||'%'))
          OR EXISTS(SELECT 1 FROM serial_units unit JOIN skus s ON s.id=unit.sku_id AND s.workspace_id=unit.workspace_id WHERE unit.workspace_id=$1 AND s.item_id=i.id AND unit.serial ILIKE '%'||$2||'%')
          OR EXISTS(SELECT 1 FROM lots lot JOIN skus s ON s.id=lot.sku_id AND s.workspace_id=lot.workspace_id WHERE lot.workspace_id=$1 AND s.item_id=i.id AND lot.code ILIKE '%'||$2||'%'))`;
  const lowItems='low_items low CROSS JOIN LATERAL(SELECT i.* FROM items i WHERE i.id=low.item_id LIMIT 1)i';
  const nameBranch=`SELECT i.* FROM items i WHERE ${itemFilters} AND (i.name ILIKE '%'||$2||'%' OR i.base_code ILIKE '%'||$2||'%')`;
  const skuBranch=`SELECT i.* FROM search_sku_hits hit CROSS JOIN LATERAL(SELECT i.* FROM items i WHERE i.id=hit.item_id LIMIT 1)i
      WHERE ${itemFilters} AND NOT ${nameMatch}`;
  const splitSearch=indexedSearch&&input.lowStock!==true;
  const matchingItems=!q?`SELECT i.* FROM ${input.lowStock===true?lowItems:'items i'} WHERE ${itemFilters} AND $2::text IS NULL`
    :!indexedSearch?`SELECT i.* FROM ${input.lowStock===true?lowItems:'items i'} WHERE ${itemFilters} AND ${singleCondition}`
    :input.lowStock===true?`SELECT i.* FROM ${lowItems} WHERE ${itemFilters} AND (${nameMatch} OR i.id IN (SELECT item_id FROM search_sku_hits))`
    :`${nameBranch}
      UNION ALL ${skuBranch}`;
  // A page of a search is the first rows of each branch merged, so a word that matches
  // most product names still reads them in name order and stops after one page.
  const pageCondition=`($10::text IS NULL OR ${input.sort==='newest'?'(i.created_at<$12::text OR (i.created_at=$12::text AND i.id>$10))':'(i.name COLLATE stockchief_natural,i.id)>($11::text COLLATE stockchief_natural,$10::text)'})
        AND ($11::text IS NULL OR TRUE) AND ($12::text IS NULL OR TRUE)`;
  const result = await database.query(`WITH ${lowSource}${searchSource}matching_items AS NOT MATERIALIZED (
      ${matchingItems}
    ), selected_items AS MATERIALIZED (
      ${pageFirst&&splitSearch?`SELECT i.* FROM (
        (SELECT i.* FROM (${nameBranch}) i WHERE ${pageCondition} ORDER BY ${listOrder(input.sort)} LIMIT $7::bigint+$8::bigint)
        UNION ALL (SELECT i.* FROM (${skuBranch}) i WHERE ${pageCondition} ORDER BY ${listOrder(input.sort)} LIMIT $7::bigint+$8::bigint)) i
      ORDER BY ${listOrder(input.sort)} LIMIT $7::bigint OFFSET $8::bigint`
      :`SELECT i.* FROM matching_items i WHERE ${pageCondition}
      ${pageFirst?`ORDER BY ${listOrder(input.sort)} LIMIT $7::bigint OFFSET $8::bigint`:''}`}
    )
    SELECT i.*,${pageFirst?'(SELECT count(*) FROM matching_items)':'count(*) OVER()'} AS matching_total,COALESCE(r.sku_count,0) AS sku_count,r.first_sku_code,
      COALESCE(stock.on_hand,0) AS on_hand,COALESCE(committed_item.quantity,0) AS committed,
      COALESCE(purchase_incoming.quantity,0) AS on_order,
      EXISTS(SELECT 1 FROM movements m WHERE m.workspace_id=$1 AND m.item_id=i.id LIMIT 1)::int AS has_history
    FROM selected_items i LEFT JOIN item_catalog_rollups r ON r.item_id=i.id
    LEFT JOIN LATERAL (SELECT SUM(b.on_hand) AS on_hand FROM item_location_balances b
      WHERE b.workspace_id=$1 AND b.item_id=i.id AND ($4::text IS NULL OR b.location_id=$4)) stock ON TRUE
    LEFT JOIN LATERAL (SELECT SUM(a.quantity) AS quantity FROM skus s
      JOIN sales_stock_commitments a ON a.sku_id=s.id AND a.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1 AND s.item_id=i.id AND ($4::text IS NULL OR a.location_id=$4)) committed_item ON TRUE
    LEFT JOIN LATERAL (SELECT SUM(pol.quantity_units-pol.quantity_received_units) AS quantity FROM skus s
      JOIN purchase_order_lines pol ON pol.sku_id=s.id AND pol.workspace_id=s.workspace_id
      JOIN purchase_orders po ON po.id=pol.purchase_order_id AND po.workspace_id=pol.workspace_id
      WHERE s.workspace_id=$1 AND s.item_id=i.id AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
      AND coalesce(to_jsonb(po)->>'delivery_kind','WAREHOUSE')='WAREHOUSE'
      AND to_jsonb(pol)->>'supplier_supply_hold_id' IS NULL) purchase_incoming ON TRUE
    WHERE ($9::text IS NULL OR ($9='shortage' AND COALESCE(committed_item.quantity,0)>COALESCE(stock.on_hand,0))
        OR ($9='empty' AND COALESCE(stock.on_hand,0)<=0)
        OR ($9='incoming' AND COALESCE(purchase_incoming.quantity,0)>0)
        OR ($9='healthy' AND COALESCE(stock.on_hand,0)>0
          AND COALESCE(committed_item.quantity,0)<=COALESCE(stock.on_hand,0)))
    ORDER BY ${listOrder(input.sort)} LIMIT $7::bigint OFFSET ${pageFirst?'0':'$8::bigint'}`, values);
  const hasMore = result.rows.length > pageSize;
  const items = result.rows.slice(0, pageSize).map((row) => {
    const onHand = Number(row.on_hand || 0);
    const committed = Number(row.committed || 0);
    return { ...row, sku_count: Number(row.sku_count || 0), on_hand: onHand, committed,
      available: Math.max(0, onHand - committed), onOrder: Number(row.on_order || 0),
      hasHistory: Boolean(Number(row.has_history)), is_active: Number(row.is_active) };
  });
  return { items, page, pageSize, hasMore,totalCount:Number(result.rows[0]?.matching_total||0), nextAfterItemId:pageFirst&&hasMore?items.at(-1)?.id:null };
}

async function getItem(database, workspaceId, itemId, input = {}) {
  const trackingQuery=String(input.trackingQuery||'').trim().slice(0,240),trackingLimit=100;
  const itemResult = await database.query('SELECT * FROM items WHERE workspace_id=$1 AND id=$2', [workspaceId, itemId]);
  if (!itemResult.rows.length) throw new NotFoundError('That product could not be found.');
  const item = { ...itemResult.rows[0], is_active: Number(itemResult.rows[0].is_active),
    has_variants: Number(itemResult.rows[0].has_variants),allow_negative:Number(itemResult.rows[0].allow_negative) };
  const totalResult = await database.query(`SELECT COALESCE((SELECT sku_count FROM item_catalog_rollups WHERE workspace_id=$1 AND item_id=$2),0) AS sku_count,
    COALESCE((SELECT SUM(on_hand) FROM item_location_balances WHERE workspace_id=$1 AND item_id=$2),0) AS on_hand,COALESCE((SELECT SUM(secondary_on_hand) FROM item_location_balances WHERE workspace_id=$1 AND item_id=$2),0) AS secondary_on_hand`, [workspaceId, itemId]);
  const skuCount = Number(totalResult.rows[0].sku_count || 0);
  const pageSize = 25;
  // Variant search and filters: any text in the code, name or barcode, any
  // option value, and "low only". Every product with variants gets the same.
  const variantQuery=String(input.variantQuery||'').trim().slice(0,120);
  const optionFilter=input.variantOptions&&typeof input.variantOptions==='object'&&!Array.isArray(input.variantOptions)
    ?Object.fromEntries(Object.entries(input.variantOptions).filter(([,value])=>typeof value==='string'&&value.trim()).slice(0,12).map(([name,value])=>[String(name).slice(0,120),value.trim().slice(0,120)])):{};
  const lowIds=input.variantLow===true?(await database.query(`SELECT DISTINCT sku_id FROM (${require('../reports/low-stock-source').source({scopeItems:true,skuIdsOnly:true})}) low`,[workspaceId,[itemId]])).rows.map((row)=>row.sku_id):null;
  const variantFiltered=Boolean(variantQuery||Object.keys(optionFilter).length||lowIds);
  // Only the filters in use reach SQL; an unfiltered page reads its 25 variants by key.
  const filterParts=[],filterValues=[];
  const filterSql=(n)=>filterParts.map((part)=>part.replace(/\$(\d+)\$/g,(m,i)=>'$'+(n+Number(i)))).join(' ');
  if(variantQuery){filterParts.push(`AND (code ILIKE $${filterValues.length}$ OR coalesce(variant_label,'') ILIKE $${filterValues.length}$ OR coalesce(barcode,'') ILIKE $${filterValues.length}$)`);filterValues.push('%'+variantQuery.replace(/[\\%_]/g,'\\$&')+'%');}
  if(Object.keys(optionFilter).length){filterParts.push(`AND NOT EXISTS(SELECT 1 FROM jsonb_each_text($${filterValues.length}$::jsonb) f WHERE NOT EXISTS(SELECT 1 FROM sku_option_values v JOIN item_options o ON o.id=v.option_id
        AND o.workspace_id=$1 AND o.item_id=$2 WHERE v.sku_id=skus.id AND o.name=f.key AND v.value=f.value))`);filterValues.push(JSON.stringify(optionFilter));}
  if(lowIds){filterParts.push(`AND id=ANY($${filterValues.length}$::text[])`);filterValues.push(lowIds);}
  const variantMatchCount=variantFiltered?Number((await database.query(`SELECT count(*) AS n FROM skus WHERE workspace_id=$1 AND item_id=$2 ${filterSql(3)}`,[workspaceId,itemId,...filterValues])).rows[0].n):skuCount;
  const pageCount = Math.max(1, Math.ceil(variantMatchCount / pageSize));
  const page = Math.min(pageCount, Math.max(1, Number.parseInt(input.page, 10) || 1));
  const skuResult = await database.query(`WITH selected_skus AS MATERIALIZED (
      SELECT * FROM skus WHERE workspace_id=$1 AND item_id=$2 ${filterSql(5)} ORDER BY position,id LIMIT $3 OFFSET $4
    ), committed AS (
      SELECT a.sku_id,COALESCE(SUM(a.quantity),0) AS quantity FROM sales_stock_commitments a
      WHERE a.workspace_id=$1 AND a.sku_id IN (SELECT id FROM selected_skus) GROUP BY a.sku_id
    ), purchase_incoming AS (
      SELECT pol.sku_id,COALESCE(SUM(pol.quantity_units-pol.quantity_received_units),0) AS quantity
      FROM purchase_order_lines pol JOIN purchase_orders po ON po.id=pol.purchase_order_id
      WHERE pol.workspace_id=$1 AND pol.sku_id IN (SELECT id FROM selected_skus) AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
      AND coalesce(to_jsonb(po)->>'delivery_kind','WAREHOUSE')='WAREHOUSE'
      AND to_jsonb(pol)->>'supplier_supply_hold_id' IS NULL GROUP BY pol.sku_id
    ), stock AS (
      SELECT sku_id,COALESCE(SUM(on_hand),0) AS on_hand FROM balances WHERE workspace_id=$1 AND sku_id IN (SELECT id FROM selected_skus) GROUP BY sku_id
    )
    SELECT s.*,COALESCE(stock.on_hand,0) AS on_hand,COALESCE(committed.quantity,0) AS committed,
      COALESCE(purchase_incoming.quantity,0) AS on_order
    FROM selected_skus s LEFT JOIN stock ON stock.sku_id=s.id LEFT JOIN committed ON committed.sku_id=s.id
    LEFT JOIN purchase_incoming ON purchase_incoming.sku_id=s.id
    ORDER BY s.position,s.id`,
  [workspaceId, itemId, pageSize, (page - 1) * pageSize, ...filterValues]);
  const skuIds = skuResult.rows.map((row) => row.id);
  const variantValues=skuIds.length?(await database.query('SELECT v.sku_id,o.name,v.value FROM sku_option_values v JOIN item_options o ON o.id=v.option_id WHERE o.workspace_id=$1 AND o.item_id=$2 AND v.sku_id=ANY($3::text[])',[workspaceId,itemId,skuIds])).rows:[];
  let positions = [];
  if (skuIds.length) {
    positions = (await database.query(`WITH committed AS (
      SELECT a.sku_id,a.location_id,COALESCE(SUM(a.quantity),0) AS quantity
      FROM sales_stock_commitments a
      WHERE a.workspace_id=$1 AND a.sku_id=ANY($2::text[]) GROUP BY a.sku_id,a.location_id
    ) SELECT b.sku_id,b.location_id,l.name AS location_name,b.on_hand,b.secondary_on_hand,COALESCE(committed.quantity,0) AS committed
      FROM balances b JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      LEFT JOIN committed ON committed.sku_id=b.sku_id AND committed.location_id=b.location_id
      WHERE b.workspace_id=$1 AND b.sku_id=ANY($2::text[]) AND b.on_hand<>0 ORDER BY l.name`,
    [workspaceId, skuIds])).rows;
  }
  const stockAvailability=require('./postgres-stock-availability'),availablePositions=await stockAvailability.readMany(database,workspaceId,positions.map(p=>({skuId:p.sku_id,locationId:p.location_id}))),availableTotal=await stockAvailability.total(database,workspaceId,{itemId});
  const skus = skuResult.rows.map((row) => {
    const total = Number(row.on_hand || 0);
    const committed = Number(row.committed || 0);
    return { ...row,optionValues:Object.fromEntries(variantValues.filter(v=>v.sku_id===row.id).map(v=>[v.name,v.value])), total, committed, available:positions.filter(p=>p.sku_id===row.id).reduce((n,p)=>n+(availablePositions.get(stockAvailability.key(p.sku_id,p.location_id))?.available||0),0),returnHeld:positions.filter(p=>p.sku_id===row.id).reduce((n,p)=>n+(availablePositions.get(stockAvailability.key(p.sku_id,p.location_id))?.returnHeld||0),0),
      onOrder: Number(row.on_order || 0), is_active: Number(row.is_active),
      perLocation: positions.filter((position) => position.sku_id === row.id).map((position) => ({
        locationId: position.location_id, locationName: position.location_name, onHand: Number(position.on_hand),secondaryOnHand:position.secondary_on_hand==null?null:Number(position.secondary_on_hand),
        committed:Number(position.committed||0),available:availablePositions.get(stockAvailability.key(position.sku_id,position.location_id))?.available||0,
      })) };
  });
  const locations = (await database.query(`SELECT * FROM locations WHERE workspace_id=$1 AND is_active=1
    ORDER BY name,id`, [workspaceId])).rows.map((row) => ({ ...row, is_active: Number(row.is_active) }));
  const recentRows = (await database.query(`SELECT m.id,m.item_id,m.operation,m.quantity_delta,m.reason_code,m.reference,m.notes,
      m.occurred_at,s.code,s.variant_label,l.name AS location_name,u.name AS actor_name
    FROM movements m JOIN skus s ON s.id=m.sku_id JOIN locations l ON l.id=m.location_id
    LEFT JOIN users u ON u.id=m.actor_user_id
    WHERE m.workspace_id=$1 AND m.item_id=$2 ORDER BY m.occurred_at DESC,m.seq DESC LIMIT 20`,
  [workspaceId, itemId])).rows;
  const positionTotal = (await database.query(`SELECT
      COALESCE((SELECT SUM(a.quantity) FROM sales_stock_commitments a
        JOIN skus s ON s.id=a.sku_id AND s.workspace_id=a.workspace_id WHERE a.workspace_id=$1 AND s.item_id=$2),0) AS committed,
      COALESCE((SELECT SUM(pol.quantity_units-pol.quantity_received_units) FROM purchase_order_lines pol
        JOIN purchase_orders po ON po.id=pol.purchase_order_id JOIN skus s ON s.id=pol.sku_id
        WHERE pol.workspace_id=$1 AND s.item_id=$2 AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
        AND coalesce(to_jsonb(po)->>'delivery_kind','WAREHOUSE')='WAREHOUSE'
        AND to_jsonb(pol)->>'supplier_supply_hold_id' IS NULL),0)
      AS on_order`,
  [workspaceId,itemId])).rows[0];
  const committedTotal = Number(positionTotal.committed || 0);
  const onOrderTotal = Number(positionTotal.on_order || 0);
  const total = Number(totalResult.rows[0].on_hand || 0);
  // Stock that left one location for another is at neither while it travels: count it, so the totals still add up.
  const inTransit=Number((await database.query(`SELECT COALESCE(SUM(line.shipped_quantity-line.received_quantity-line.lost_quantity-line.damaged_quantity),0) AS units
    FROM inventory_transfer_lines line JOIN inventory_transfers transfer ON transfer.id=line.transfer_id AND transfer.workspace_id=line.workspace_id
    JOIN skus sku ON sku.id=line.sku_id AND sku.workspace_id=line.workspace_id
    WHERE line.workspace_id=$1 AND sku.item_id=$2 AND transfer.status IN ('SHIPPED','IN_TRANSIT','PARTIALLY_RECEIVED')`,[workspaceId,itemId])).rows[0].units||0);
  const [optionResult,lotResult,unitResult,locationTotalResult]=await Promise.all([
    database.query(`SELECT option_row.*,COALESCE(json_agg(DISTINCT value_row.value)
      FILTER (WHERE value_row.value IS NOT NULL),'[]') AS values
      FROM item_options option_row LEFT JOIN sku_option_values value_row ON value_row.option_id=option_row.id
      WHERE option_row.workspace_id=$1 AND option_row.item_id=$2 GROUP BY option_row.id
      ORDER BY option_row.position,option_row.id`,[workspaceId,itemId]),
    database.query(`WITH selected_lots AS MATERIALIZED (
      SELECT lot.* FROM lots lot JOIN skus sku ON sku.id=lot.sku_id AND sku.workspace_id=lot.workspace_id
      WHERE lot.workspace_id=$1 AND sku.item_id=$2
        AND ($3='' OR lower(lot.code)=lower($3))
        AND ($4::text IS NULL OR (COALESCE(lot.expires_at,'9999-12-31'),lot.code,lot.id)>(
          SELECT COALESCE(anchor.expires_at,'9999-12-31'),anchor.code,anchor.id FROM lots anchor
          JOIN skus anchor_sku ON anchor_sku.id=anchor.sku_id AND anchor_sku.workspace_id=anchor.workspace_id
          WHERE anchor.workspace_id=$1 AND anchor_sku.item_id=$2 AND anchor.id=$4))
        AND EXISTS(SELECT 1 FROM lot_balances balance WHERE balance.workspace_id=lot.workspace_id AND balance.lot_id=lot.id AND balance.quantity>0)
      ORDER BY lot.expires_at NULLS LAST,lot.code,lot.id LIMIT $5)
      SELECT lot.id,lot.sku_id,lot.code,lot.received_at,lot.expires_at,sku.variant_label,
      balance.location_id,location.name AS location_name,balance.quantity
      FROM selected_lots lot JOIN skus sku ON sku.id=lot.sku_id
      JOIN lot_balances balance ON balance.lot_id=lot.id AND balance.workspace_id=lot.workspace_id
      JOIN locations location ON location.id=balance.location_id
      WHERE lot.workspace_id=$1 AND sku.item_id=$2 AND balance.quantity>0
      ORDER BY lot.expires_at NULLS LAST,lot.code,lot.id,location.name`,[workspaceId,itemId,trackingQuery,input.afterLotId||null,trackingLimit+1]),
    database.query(`SELECT unit.id,unit.sku_id,unit.serial,unit.condition,unit.status,unit.location_id,
      location.name AS location_name,sku.variant_label
      FROM serial_units unit JOIN skus sku ON sku.id=unit.sku_id
      JOIN locations location ON location.id=unit.location_id
      WHERE unit.workspace_id=$1 AND sku.item_id=$2
        AND ($3='' OR lower(unit.serial)=lower($3)) AND ($4::text IS NULL OR unit.id>$4)
      ORDER BY unit.id LIMIT $5`,[workspaceId,itemId,trackingQuery,input.afterSerialId||null,trackingLimit+1]),
    // The per-product location rollup already holds these sums; adding up every
    // variant's balance read all of a large product's stock positions.
    database.query(`SELECT location.id,location.name,rollup.on_hand AS total
      FROM item_location_balances rollup JOIN locations location ON location.id=rollup.location_id AND location.workspace_id=rollup.workspace_id
      WHERE rollup.workspace_id=$1 AND rollup.item_id=$2 AND rollup.on_hand<>0 ORDER BY location.name`,[workspaceId,itemId]),
  ]);
  const lotsById=new Map();for(const row of lotResult.rows){let lot=lotsById.get(row.id);if(!lot){lot={id:row.id,
      sku_id:row.sku_id,code:row.code,received_at:row.received_at,expires_at:row.expires_at,
      variant_label:row.variant_label,total:0,perLocation:[]};lotsById.set(row.id,lot);}
    const quantity=Number(row.quantity);lot.total+=quantity;lot.perLocation.push({location_id:row.location_id,
      location_name:row.location_name,quantity});}
  const movementSentence=(row)=>{const quantity=Math.abs(Number(row.quantity_delta));const product=row.variant_label||item.name;
    if(row.operation==='receive')return `Received ${quantity} × ${product} into ${row.location_name}.`;
    if(row.operation==='issue')return `Issued ${quantity} × ${product} from ${row.location_name}.`;
    if(row.operation==='adjust')return `Corrected ${product} by ${Number(row.quantity_delta)>0?'+':''}${row.quantity_delta} at ${row.location_name}.`;
    if(row.operation==='transfer_out')return `Sent ${quantity} × ${product} from ${row.location_name}.`;
    if(row.operation==='transfer_in')return `Received ${quantity} × ${product} at ${row.location_name} from another location.`;
    return `${String(row.operation).replaceAll('_',' ')} ${quantity} × ${product} at ${row.location_name}.`;};
  const recent=recentRows.map((row)=>({...row,itemId:row.item_id,displayName:row.variant_label||item.name,
    sentence:movementSentence(row),actorName:row.actor_name||'StockChief',occurredAt:row.occurred_at,reasonLabel:null}));
  return { item, skus, locations, recent, total,secondaryTotal:Number(totalResult.rows[0].secondary_on_hand||0),committed: committedTotal,
    available: availableTotal, onOrder: onOrderTotal,
    options:optionResult.rows,lots:[...lotsById.values()].slice(0,trackingLimit),units:unitResult.rows.slice(0,trackingLimit),
    trackingCoverage:{query:trackingQuery,limit:trackingLimit,
      nextLotId:lotsById.size>trackingLimit?[...lotsById.keys()][trackingLimit-1]:null,
      nextSerialId:unitResult.rows.length>trackingLimit?unitResult.rows[trackingLimit-1].id:null},
    locationTotals:locationTotalResult.rows.map((row)=>({...row,total:Number(row.total)})),
    inTransit,
    variantTotal: skuCount, variantPage: page, variantPageSize: pageSize,variantPageCount: pageCount,
    variantFiltered, variantMatchCount, variantFilters:{query:variantQuery,options:optionFilter,low:Boolean(lowIds)} };
}

async function updateItem(database,ctx,itemId,input){
  const name=requireText(input.name,'Item name',{max:240});
  const baseCode=trimOrNull(input.baseCode);const unitLabel=identity.unitLabel(input.unitLabel);
  return database.transaction(async(client)=>{
    const current=(await client.query('SELECT * FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',
      [ctx.workspaceId,itemId])).rows[0];
    if(!current)throw new NotFoundError('That product could not be found.');
    if(input.expectedDetailsVersion!==undefined&&input.expectedDetailsVersion!==identity.detailsVersion(current))
      throw new ValidationError('This product changed after you opened it. Reload its latest details before saving; your change has not overwritten them.',{reason:'stale_product_details'});
    if(baseCode){const clash=await client.query('SELECT 1 FROM items WHERE workspace_id=$1 AND id<>$3 AND (lower(btrim(base_code))=lower(btrim($2)) OR id IN (SELECT item_id FROM skus WHERE workspace_id=$1 AND lower(btrim(code))=lower(btrim($2))))',
      [ctx.workspaceId,baseCode,itemId]);if(clash.rows.length)throw new ValidationError(`Another item already uses the code ${baseCode}.`);}
    const updated=(await client.query(`UPDATE items SET name=$3,base_code=$4,description=$5,unit_label=$6,
      allow_negative=$7,updated_at=$8 WHERE workspace_id=$1 AND id=$2 RETURNING *`,
    [ctx.workspaceId,itemId,name,baseCode,trimOrNull(input.description),unitLabel,normaliseBoolean(input.allowNegative)?1:0,nowIso()])).rows[0];
    return require('./stock-quantity').save(client,ctx,itemId,input,{current:updated});
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function addVariant(database,ctx,itemId,input){
  return database.transaction(async(client)=>{
    if(!(await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',[`catalog:${ctx.workspaceId}`])).rows[0].acquired)
      throw new ValidationError('Another product update is running in this inventory. Wait for it to finish before adding a variant.',{reason:'catalog_busy'});
    const item=(await client.query('SELECT * FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',
      [ctx.workspaceId,itemId])).rows[0];
    if(!item)throw new NotFoundError('That product could not be found.');
    if(!Number(item.has_variants))throw new ValidationError('This product was not created with variants.');
    const optionRows=(await client.query(`SELECT * FROM item_options WHERE workspace_id=$1 AND item_id=$2
      ORDER BY position,id`,[ctx.workspaceId,itemId])).rows;
    if(!optionRows.length)throw new ValidationError('This product has no variant options.');
    const values=[];
    for(const option of optionRows){
      const value=requireText(input.optionValues?.[option.id],option.name,{max:120});
      values.push({optionId:option.id,value});
    }
    const label=values.map((part)=>part.value).join(' / ');
    const duplicate=await client.query('SELECT 1 FROM skus WHERE workspace_id=$1 AND item_id=$2 AND lower(variant_label)=lower($3)',
      [ctx.workspaceId,itemId,label]);
    if(duplicate.rows.length)throw new ValidationError('That variant already exists.');
    const code=await uniqueCode(client,ctx.workspaceId,[item.base_code||codeSlug(item.name),
      ...values.map((part)=>codeSlug(part.value))].filter(Boolean).join('-'),new Set());
    const position=Number((await client.query('SELECT COALESCE(MAX(position),-1)+1 AS position FROM skus WHERE item_id=$1',
      [itemId])).rows[0].position);
    const skuId=newId('sku');const at=nowIso();
    await client.query(`INSERT INTO skus(id,workspace_id,item_id,code,variant_label,is_default,position,is_active,created_at)
      VALUES($1,$2,$3,$4,$5,0,$6,1,$7)`,[skuId,ctx.workspaceId,itemId,code,label,position,at]);
    for(const part of values)await client.query('INSERT INTO sku_option_values(sku_id,option_id,value) VALUES($1,$2,$3)',
      [skuId,part.optionId,part.value]);
    const source=(await client.query('SELECT id FROM skus WHERE workspace_id=$1 AND item_id=$2 AND id<>$3 AND is_active=1 AND ($4::text IS NULL OR id=$4) ORDER BY position,id LIMIT 1',[ctx.workspaceId,itemId,skuId,input.inheritFromSkuId||null])).rows[0];
    if(input.inheritFromSkuId&&!source)throw new ValidationError('Choose an active variant from this product to copy price and cost.');
    if(source){const prices=require('../pricing/postgres-service'),price=await prices.currentPrice(client,ctx.workspaceId,source.id),cost=await prices.purchaseCost(client,ctx.workspaceId,source.id);
      if(price.isSet)await prices.setPricesInTransaction(client,ctx,[{skuId,amountMinor:price.amount_minor,currency:price.currency,source:'variant_copy',sourceDetail:{sourceSkuId:source.id}}],{initialize:true});
      if(cost)await prices.setPurchaseCostsInTransaction(client,ctx,[{skuId,amountMinor:cost.amount_minor,currency:cost.currency,source:'variant_copy',sourceDetail:{sourceSkuId:source.id}}]);
      // Defaults belong to this product's existing configuration. Copy them
      // to the new variant without changing its source or creating stock.
      const supplierLinks=(await client.query('SELECT p.* FROM supplier_items p JOIN suppliers s ON s.workspace_id=p.workspace_id AND s.id=p.supplier_id WHERE p.workspace_id=$1 AND p.sku_id=$2 AND p.is_active=1 AND s.status=\'active\'',[ctx.workspaceId,source.id])).rows;
      for(const link of supplierLinks)await client.query(`INSERT INTO supplier_items(id,workspace_id,supplier_id,sku_id,supplier_sku,purchase_unit,units_per_purchase_unit,last_unit_cost,last_cost_at,is_preferred,is_active,lead_time_days,minimum_order_quantity,order_multiple,notes,created_at,updated_at)
        VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,1,$10,$11,$12,$13,$14,$14)`,[newId('supitem'),ctx.workspaceId,link.supplier_id,skuId,link.purchase_unit,link.units_per_purchase_unit,link.last_unit_cost,link.last_cost_at,link.is_preferred,link.lead_time_days,link.minimum_order_quantity,link.order_multiple,link.notes,at]);
      const reorder=(await client.query('SELECT * FROM reorder_policies WHERE workspace_id=$1 AND sku_id=$2',[ctx.workspaceId,source.id])).rows;
      for(const policy of reorder)await client.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,target_stock,safety_stock,lead_time_days,preferred_supplier_id,source,notes,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,[newId('rpol'),ctx.workspaceId,skuId,policy.location_id,policy.reorder_point,policy.target_stock,policy.safety_stock,policy.lead_time_days,policy.preferred_supplier_id,policy.source,policy.notes,at]);
    }
    await require('./postgres-sku-maintenance').history(client,ctx,{id:skuId,item_id:itemId},'add_variant',{}, {code,label,sourceSkuId:source?.id||null});
    return {skuId,code,label};
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function setItemActive(database, ctx, itemId, active) {
  return database.transaction(async(client)=>{
    if(active){
      const prior=(await client.query('SELECT is_active FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,itemId])).rows[0];
      if(prior&&!Number(prior.is_active)){const entitlements=require('../commercial/entitlements'),scope=await entitlements.ownerScopeForWorkspace(client,ctx.workspaceId);await entitlements.assertMeterCapacity(client,scope,'products',1);}
    }
    if(!active){
      const stock=await client.query(`SELECT COALESCE(SUM(balance.on_hand),0) AS total FROM balances balance
        JOIN skus sku ON sku.id=balance.sku_id WHERE balance.workspace_id=$1 AND sku.item_id=$2`,
      [ctx.workspaceId,itemId]);
      if(Number(stock.rows[0].total)!==0)throw new ValidationError('Move or issue all stock before archiving this product.');
    }
    const result = await client.query(`UPDATE items SET is_active=$3,updated_at=$4
      WHERE workspace_id=$1 AND id=$2 RETURNING *`, [ctx.workspaceId, itemId, active ? 1 : 0, nowIso()]);
    if (!result.rows.length) throw new NotFoundError('That product could not be found.');
    await client.query('UPDATE skus SET is_active=$3 WHERE workspace_id=$1 AND item_id=$2',
      [ctx.workspaceId, itemId, active ? 1 : 0]);
    return result.rows[0];
  },{isolation:'SERIALIZABLE'});
}

// A bounded catalog-only retirement. Callers review open operational work and
// replacement choices separately. No movement, write-off or deletion is made.
async function archiveZeroStockItemsInTransaction(client,ctx,itemIds){
  if(!Array.isArray(itemIds)||!itemIds.length||itemIds.length>100||new Set(itemIds).size!==itemIds.length)
    throw new ValidationError('Choose one to 100 distinct zero-stock products.');
  const items=(await client.query('SELECT id FROM items WHERE workspace_id=$1 AND id=ANY($2::text[]) AND is_active=1 ORDER BY id FOR UPDATE',[ctx.workspaceId,itemIds])).rows;
  if(items.length!==itemIds.length)throw new ValidationError('Every product must still be active in this inventory.');
  await client.query('SELECT id FROM skus WHERE workspace_id=$1 AND item_id=ANY($2::text[]) ORDER BY id FOR UPDATE',[ctx.workspaceId,itemIds]);
  if((await client.query('SELECT 1 FROM balances b JOIN skus s ON s.workspace_id=b.workspace_id AND s.id=b.sku_id WHERE b.workspace_id=$1 AND s.item_id=ANY($2::text[]) AND (b.on_hand<>0 OR coalesce(b.secondary_on_hand,0)<>0) LIMIT 1',[ctx.workspaceId,itemIds])).rowCount)
    throw new ValidationError('A product still has stock. Resolve the physical stock separately before retirement.');
  if((await client.query('SELECT 1 FROM accounting_inventory_cost_balances c JOIN skus s ON s.workspace_id=c.workspace_id AND s.id=c.sku_id WHERE c.workspace_id=$1 AND s.item_id=ANY($2::text[]) AND (c.quantity_units<>0 OR coalesce(c.secondary_quantity_units,0)<>0 OR c.total_cost_minor<>0) LIMIT 1',[ctx.workspaceId,itemIds])).rowCount)throw new ValidationError('Resolve the recorded stock cost before retiring this product.');
  await client.query('UPDATE items SET is_active=0,updated_at=$3 WHERE workspace_id=$1 AND id=ANY($2::text[])',[ctx.workspaceId,itemIds,nowIso()]);
  await client.query('UPDATE skus SET is_active=0 WHERE workspace_id=$1 AND item_id=ANY($2::text[])',[ctx.workspaceId,itemIds]);
  return {archived:itemIds.length};
}

module.exports = { archiveZeroStockItemsInTransaction,createItem, createItemInTransaction, createImportedItemInTransaction, createImportedItemsInTransaction,
  updateImportedNamesInTransaction,listItems, getItem, updateItem, addVariant, setItemActive };
require('../commercial/enforcement').guardExports(module.exports,0,1,{createItem:'inventory.core',createItemInTransaction:'inventory.core',
 createImportedItemInTransaction:'inventory.core',createImportedItemsInTransaction:'inventory.core',updateItem:'inventory.core',addVariant:'inventory.core',setItemActive:'inventory.core',archiveZeroStockItemsInTransaction:'inventory.core'});
