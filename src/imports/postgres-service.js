'use strict';
function visualSource(plan){return plan.sourceKind==='image'||plan.transformations?.visualSource===true;}

const crypto = require('node:crypto');
const parser = require('./parser');
const mappingService = require('./mapping-service');
const fields = require('./fields');
const supplierDataset=require('./supplier-dataset');
const packSize=require('./pack-size');
const commerce=require('../operations/postgres-commerce');
const rowValues = require('./row-validator');
const catalog = require('../domain/postgres-catalog-service');
const inventory = require('../domain/postgres-inventory-engine');
const ledger = require('../accounting/postgres-ledger');
const costing = require('../accounting/postgres-costing');
const prices = require('../pricing/price-service');
const postgresPrices = require('../pricing/postgres-service');
const plannedLocations = require('./planned-locations');
const rowStore = require('./postgres-row-store');
const permissions = require('../actions/permissions');
const { ValidationError, NotFoundError } = require('../domain/errors');
const { newId, nowIso, trimOrNull } = require('../lib/util');
const {newAppendId}=require('../lib/append-id');
const exactQuantity=require('../domain/exact-quantity');
const catalogIdentity=require('../domain/catalog-identity'),stockQuantity=require('../domain/stock-quantity'),physicalInput=require('../domain/physical-stock-input');
const sourceIdentity=require('./source-identity'),sourceMoney=require('./source-money'),documentRowsService=require('./document-rows');
const addExact=(a,b)=>exactQuantity.safeNumber(exactQuantity.add(a,b),{signed:true});

const productGrouping=require('./product-grouping');
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const BLOCKING_IMPORT_PROBLEMS=new Set(['archived_existing_code','conflicting_product_name','bad_quantity','negative_quantity','fractional_quantity','invalid_stock_date','duplicate_position','set_tracking_unsupported','uncertain_count_cost','tracking_mismatch','duplicate_serial','serial_exists','conflicting_price','invalid_identity','image_quantity_uncertain','bad_unit_cost','bad_selling_price',
 'accounting_not_ready','cost_currency_mismatch','cost_overflow','no_product','missing_product_name','stock_elsewhere','invalid_unit_label','unknown_location','no_location','document_role_uncertain','image_identity_uncertain','image_money_uncertain',
 'missing_serial','serial_quantity','missing_lot','missing_tracking_identifier','invalid_tracking_flag','ambiguous_existing_code','workbook_unmatched_key','workbook_stock_mismatch','invalid_reorder_setting','oversize_source_fact','invalid_supplier','invalid_pack_size','conflicting_product_group']);

// Fresh import data is not represented in committed per-workspace statistics.
// Keep repeated key batches on parameterized plans, without caching results or
// changing transaction isolation, authority checks or the rollback boundary.
async function bulkPlanning(client){await client.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");}

function json(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function digest(value) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(value) ? value : stable(value)).digest('hex');
}

function hydratePlan(row) {
  if (!row) return null;
  return {
    id:row.id, workspaceId:row.workspace_id, createdByUserId:row.created_by_user_id,
    approvedByUserId:row.approved_by_user_id, sourceName:row.source_name, sourceKind:row.source_kind,
    sourceHash:row.source_hash, sourceBytes:Number(row.source_bytes), detectedType:row.detected_type,
    sheetName:row.sheet_name, sheetIndex:Number(row.sheet_index), sourceColumns:json(row.source_columns,[]),
    fieldMappings:json(row.field_mappings,{}), transformations:json(row.transformations,{}),
    trackingModel:json(row.tracking_model,{}), locationMappings:json(row.location_mappings,{}),
    defaultLocationId:row.default_location_id, recordsDetected:Number(row.records_detected),
    recordsValid:Number(row.records_valid), recordsInvalid:Number(row.records_invalid),
    warnings:json(row.warnings,[]), conflicts:json(row.conflicts,[]), assumptions:json(row.assumptions,[]),
    approvalStatus:row.approval_status, status:row.status, planVersion:Number(row.plan_version),
    integrityHash:row.integrity_hash, createdAt:row.created_at, approvedAt:row.approved_at,
    completedAt:row.completed_at, isExpired:Date.parse(row.created_at) + PLAN_TTL_MS < Date.now(),
  };
}

function hydrateRow(row) {
  const parsed=json(row.parsed,{});
  // Historical receipt columns are whole-unit values. The approved parsed
  // source preserves exact measured quantities, including an explicit null.
  const quantity=Object.hasOwn(parsed,'quantity')?parsed.quantity:row.quantity;
  return {
    id:row.id, importId:row.import_id, rowNumber:Number(row.row_number), raw:json(row.raw,[]),
    parsed, status:row.status, problems:json(row.problems,[]),
    itemId:row.item_id, skuId:row.sku_id, locationId:row.location_id,
    movementIds:json(row.movement_ids,[]), quantity:quantity === null ? null : Number(quantity),
    importedAt:row.imported_at,
  };
}

function textCell(row, index) {
  return index === undefined ? '' : String(row.cells[index] ?? '').trim();
}

function problem(code, message) {
  return { code, message };
}

async function workspaceContext(database, workspaceId,{sourceHash=null,codes=null,rowNumbers=null,supplierNames=null,includePositions=true,includePrices=true,includeReorders=true,includeSerials=true,includeSuppliers=true,shared=null}={}) {
  const keys=codes===null?null:[...new Set(codes.filter(Boolean).map(c=>catalogIdentity.codeKey(c)))];
  // Scoped pages need an index lookup even under force_generic_plan; a nullable
  // OR forces every catalogue row through a large ANY array for every page.
  const skuFilter=alias=>keys===null?'$2::text[] IS NULL':`lower(btrim(${alias}code))=ANY($2::text[])`;
  const scopedSkus=`SELECT id FROM skus WHERE workspace_id=$1 AND ${skuFilter('')}`;
  const [locations, skus, accounting,serials,positions,suppliers,reorders,currentPrices] = await Promise.all([
    shared?{rows:shared.locations}:database.query(`SELECT id,name FROM locations WHERE workspace_id=$1 AND is_active=1 ORDER BY name,id`,[workspaceId]),
    database.query(`SELECT s.id,s.code,s.barcode,s.item_id,i.name,i.tracking_mode,i.unit_label,i.quantity_precision,i.quantity_increment,s.is_active AS sku_active,i.is_active AS item_active FROM skus s
      JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1 AND ${skuFilter('s.')}`,[workspaceId,keys]),
    shared?{rows:[{enabled:shared.accountingReady?1:0,base_currency:shared.accountingCurrency}]}:database.query(`SELECT enabled,base_currency FROM accounting_settings WHERE workspace_id=$1`,[workspaceId]),
    includeSerials?database.query(`SELECT s.code,u.serial FROM serial_units u JOIN skus s ON s.workspace_id=u.workspace_id AND s.id=u.sku_id WHERE u.workspace_id=$1 AND u.status='in_stock' AND ${skuFilter('s.')}`,[workspaceId,keys]):{rows:[]},
    includePositions?database.query(`SELECT b.sku_id,b.location_id,b.on_hand,EXISTS(SELECT 1 FROM movements m WHERE m.workspace_id=b.workspace_id AND m.sku_id=b.sku_id AND m.location_id=b.location_id) AS has_history,COALESCE(c.quantity_units,0) AS costed,COALESCE(c.total_cost_minor,0) AS value
      FROM balances b LEFT JOIN accounting_inventory_cost_balances c ON c.workspace_id=b.workspace_id AND c.sku_id=b.sku_id AND c.location_id=b.location_id WHERE b.workspace_id=$1 AND b.sku_id IN (${scopedSkus})`,[workspaceId,keys]):{rows:[]},
    includeSuppliers?database.query('SELECT name,status FROM suppliers WHERE workspace_id=$1 AND ($2::text[] IS NULL OR lower(name)=ANY($2::text[]))',[workspaceId,supplierNames]):{rows:[]},
    includeReorders?database.query(`SELECT sku_id,location_id,reorder_point,target_stock FROM reorder_policies WHERE workspace_id=$1 AND sku_id IN (${scopedSkus})`,[workspaceId,keys]):{rows:[]},
    includePrices?database.query(`SELECT DISTINCT ON(sku_id,currency) id,sku_id,currency FROM sku_prices WHERE workspace_id=$1 AND sku_id IN (${scopedSkus}) ORDER BY sku_id,currency,created_at DESC,id DESC`,[workspaceId,keys]):{rows:[]},
  ]);
  const locationByName = new Map();
  for (const row of locations.rows) {
    const key=row.name.toLowerCase();
    const matches=locationByName.get(key) || [];
    matches.push(row);locationByName.set(key,matches);
  }
  const skuByCode = new Map();
  for (const row of skus.rows) {
    const key=catalogIdentity.codeKey(row.code);
    const matches=skuByCode.get(key) || [];
    matches.push(row);skuByCode.set(key,matches);
  }
  const importedSourceRows=await require('./postgres-source-history').read(database,workspaceId,sourceHash,rowNumbers);
  return { locations:locations.rows,locationByName,skuByCode,currentPrices:new Map(currentPrices.rows.map(r=>[JSON.stringify([r.sku_id,r.currency]),r.id])),
    importedSourceRows:new Set(importedSourceRows.map(r=>stable([Number(r.row_number),json(r.raw,[])]))),
    positions:new Map(positions.rows.map(r=>[JSON.stringify([r.sku_id,r.location_id]),{physical:Number(r.on_hand),costed:Number(r.costed),value:Number(r.value),hasHistory:r.has_history}])),
    suppliers:suppliers.rows,
    reorderPolicies:new Map(reorders.rows.map(r=>[JSON.stringify([r.sku_id,r.location_id]),r])),
    serials:new Set(serials.rows.map(r=>JSON.stringify([r.code.toLowerCase(),r.serial]))),
    validationState:{serials:new Set(),prices:new Map(),positions:new Set(),reorders:new Map(),quantityTotal:0},
    accountingReady:Number(accounting.rows[0]?.enabled)===1,
    accountingCurrency:accounting.rows[0]?.base_currency||null };
}

function readingCells(row,overrides){const values=overrides?.[row.sourceRow];return values?{...row,originalCells:row.originalCells||row.cells,cells:row.cells.map((value,index)=>Object.hasOwn(values,index)?values[index]:value)}:row;}
function validateRows(sheet, mappings, proposal, context, input = {}) {
  const rows=[];
  const unknownLocations=new Map();
  const defaultLocation=context.locations.find((row)=>row.id===input.defaultLocationId) ||
    (context.locations.length===1 ? context.locations[0] : null);
  const documentRows=documentRowsService.classify(sheet,mappings,{precedingProducts:context.validationState.documentProducts||0,
    precedingStrongProducts:context.validationState.strongDocumentProducts||0,inDocumentTail:context.validationState.inDocumentTail||false,rowRoles:input.documentRowRoles||{}});
  context.validationState.documentProducts=documentRows.productCount;
  context.validationState.strongDocumentProducts=documentRows.strongProductCount;
  context.validationState.inDocumentTail=documentRows.inDocumentTail;
  const headerCurrencies=['unitCost','sellingPrice'].flatMap(field=>sourceMoney.codes(sheet.columns?.find(c=>c.index===mappings[field])?.name||''));
  const packHeader=sheet.columns?.find(c=>c.index===mappings.unitsPerCase)?.name||'';
  // These describe the page/schema, not an individual source row. Building
  // the same sets 150,000 times adds allocation/GC work without new evidence.
  const variantBases=new Set(proposal.variantBases||[]),locationsById=new Map(context.locations.map(location=>[location.id,location]));
  const claimedColumns=new Set([...Object.values(mappings),proposal.provenanceIndex,proposal.problemsIndex]);
  const detailColumns=(sheet.columns||[]).filter(column=>!claimedColumns.has(column.index));
  for (const [position,sourceRow] of sheet.rows.entries()) {
    const row=readingCells(sourceRow,input.imageCellOverrides);
    const problems=proposal.problemsIndex===undefined?[...(row.problems||[])]:json(textCell(row,proposal.problemsIndex),[]);
    const imageRowConfirmed=input.imageReadingConfirmed===true||Boolean(input.imageReviewedRows?.has(Number(row.sourceRow)));
    if(imageRowConfirmed)for(let i=problems.length-1;i>=0;i--)if(['image_identity_uncertain','image_money_uncertain'].includes(problems[i].code))problems.splice(i,1);
    const sourceCode=trimOrNull(Object.hasOwn(input.codeOverrides||{},row.sourceRow)?input.codeOverrides[row.sourceRow]:textCell(row,mappings.code));
    const variants=sourceIdentity.options(row,mappings,proposal);
    const code=sourceCode&&variantBases.has(sourceCode.toLowerCase())&&!context.skuByCode.has(sourceCode.toLowerCase())?sourceIdentity.derived(sourceCode,variants):sourceCode;
    const rawName=trimOrNull(textCell(row,mappings.name));
    const name=rawName || code;
    if(mappings.name!==undefined&&!rawName)problems.push(problem('missing_product_name','Product name is missing. Enter a name or explicitly map the code as its name before approval.'));
    const role=documentRows.get(row.sourceRow),aggregate=Boolean(role&&role.kind!=='uncertain');
    const state=aggregate?{serials:new Set(),prices:new Map(),positions:new Set(),reorders:new Map(),quantityTotal:0}:context.validationState;
    const quantitySource=Object.hasOwn(input.quantityOverrides||{},row.sourceRow)
      ?input.quantityOverrides[row.sourceRow]:textCell(row,mappings.quantity);
    const existingMatches=code ? (context.skuByCode.get(code.toLowerCase()) || []) : [];
    if(input.imageSource&&!input.handwritingDelivery&&existingMatches.length===1){const sourceUnit=trimOrNull(textCell(row,mappings.unitLabel)),stockUnit=existingMatches[0].unit_label,normalize=v=>String(v||'').trim().toLowerCase(),each=new Set(['unit','units','each','ea','piece','pieces','pc','pcs']);if(sourceUnit&&normalize(sourceUnit)!==normalize(stockUnit)&&!(each.has(normalize(sourceUnit))&&each.has(normalize(stockUnit))))problems.push(problem('invalid_unit_label','The source uses '+sourceUnit+' but this product is counted in '+stockUnit+'. Confirm the physical quantity in the product unit, or receive the supplier pack against its purchase order. StockChief will not guess a conversion.'));}
    let quantityRead=rowValues.readQuantity(quantitySource);
    // A source cannot invent a fractional stocking unit. A saved item's
    // precision and increment are the authority for its imported counts.
    if(existingMatches.length===1&&(quantityRead.ok&&quantityRead.value!==null||quantityRead.problem==='fractional_quantity')){
      try{const cleaned=String(quantitySource).trim().replace(/[\s,](?=\d{3}\b)/g,'').replace(/^\+/,'');quantityRead={ok:true,value:stockQuantity.validate(input.handwritingDelivery?{...existingMatches[0],quantity_precision:6,quantity_increment:'0.000001'}:existingMatches[0],cleaned,{positive:false})};}
      catch(error){quantityRead={ok:false,problem:'bad_quantity',message:error.message};}
    }
    let quantity=quantityRead.ok ? quantityRead.value : null;
    if(input.imageSource&&quantityRead.ok&&quantity===null&&!input.confirmCatalogOnly)
      problems.push(problem('image_quantity_uncertain','Read and confirm the physical quantity from the image; a blank cell is not zero.'));
    if(!quantityRead.ok)problems.push(problem(quantityRead.problem,quantityRead.message||({negative_quantity:'Quantity cannot be negative.',fractional_quantity:'This inventory records whole stock units. Convert fractional measures to an appropriate base unit before importing.'}[quantityRead.problem]||'Quantity must be a valid whole number of zero or more.')));
    // A labeled aggregate without a SKU is document evidence, not another
    // product, when its quantity reconciles to the preceding source rows.
    if(role?.kind==='uncertain')problems.push(problem('document_role_uncertain','This row lacks the product identity used by the preceding table. Confirm whether it is a product or document information before importing.'));
    if(input.imageSource&&!imageRowConfirmed&&sourceCode&&!problems.some(p=>p.code==='image_identity_uncertain'))
      problems.push(problem('image_identity_uncertain','Confirm this extracted product code against the original image or scan before approval.'));
    const moneyOverrides=input.moneyOverrides?.[row.sourceRow]||{};
    const costText=trimOrNull(Object.hasOwn(moneyOverrides,'unitCost')?moneyOverrides.unitCost:textCell(row,mappings.unitCost));
    const sellingText=trimOrNull(Object.hasOwn(moneyOverrides,'sellingPrice')?moneyOverrides.sellingPrice:textCell(row,mappings.sellingPrice));
    const symbolCurrency=[costText,sellingText].filter(Boolean).join(' ').match(/[€£¥]/g)||[];
    const statedCurrency=trimOrNull(textCell(row,mappings.currency));
    const yenCurrency=[statedCurrency,context.accountingCurrency].find(c=>['JPY','CNY'].includes(String(c).toUpperCase()));
    const inferredCurrencies=[...new Set(symbolCurrency.map(s=>({'€':'EUR','£':'GBP','¥':yenCurrency?.toUpperCase()})[s]).filter(Boolean))];
    const explicitCurrencies=[...new Set([...sourceMoney.codes(costText),...sourceMoney.codes(sellingText),...headerCurrencies])];
    const currency=(statedCurrency||explicitCurrencies[0]||inferredCurrencies[0]||context.accountingCurrency||'USD').toUpperCase();
    if(explicitCurrencies.some(code=>code!==currency))problems.push(problem('cost_currency_mismatch','The source prices contain conflicting currencies. Confirm each amount before approval.'));
    if((costText||sellingText)&&context.accountingCurrency&&currency!==context.accountingCurrency)problems.push(problem('cost_currency_mismatch',currency+' is not the inventory currency ('+context.accountingCurrency+'). Confirm a supported conversion before importing these prices.'));
    if(symbolCurrency.includes('¥')&&!yenCurrency)problems.push(problem('cost_currency_mismatch','The ¥ symbol can mean yen or yuan. Confirm JPY or CNY in the currency column before approving these amounts.'));
    if(inferredCurrencies.length>1||inferredCurrencies.some(c=>c!==currency))
      problems.push(problem('cost_currency_mismatch','The currency symbols and currency code disagree. Confirm the source currency.'));
    let sellingPriceMinor=null;
    if(sellingText){try{sellingPriceMinor=postgresPrices.toMinor(sourceMoney.clean(sellingText),'Selling price',currency);}
      catch(error){problems.push(problem('bad_selling_price',error.message));}}
    let unitCostMinor=null;
    if(costText){try{unitCostMinor=postgresPrices.toMinor(sourceMoney.clean(costText),'Unit cost',currency);}
      catch(error){problems.push(problem('bad_unit_cost',error.message));}}
    // A missing quantity supplies catalogue pricing, never a stock movement.
    // Keep null distinct from zero so count imports cannot erase existing stock.
    if(unitCostMinor!==null&&quantity>0&&!context.accountingReady)
      problems.push(problem('accounting_not_ready','Configure accounting before importing valued opening stock.'));
    if(unitCostMinor!==null&&quantity>0){try{exactQuantity.costMinor(quantity,unitCostMinor);}catch(error){problems.push(problem('cost_overflow',error.message));}}
    const locationText=trimOrNull(textCell(row,mappings.location));
    let location=defaultLocation;
    if(locationText){
      const mapped=locationsById.get(input.locationMappings?.[locationText]);
      const matches=context.locationByName.get(locationText.toLowerCase()) || [];
      if(mapped)location=mapped;
      else if(matches.length===1)location=matches[0];
      else {
        location=null;
        if(!aggregate)unknownLocations.set(locationText,(unknownLocations.get(locationText) || 0)+1);
        problems.push(problem('unknown_location',matches.length?'More than one location has this name.':'This location does not exist in this inventory.'));
      }
    }
    if(!name)problems.push(problem('no_product','A product name or SKU is required.'));
    if(name?.length>240||code?.length>240)problems.push(problem('invalid_identity','Product names and SKU codes must be 240 characters or fewer.'));
    if(quantity !== null && quantity > 0 && !location)problems.push(problem('no_location','Choose where this opening stock is held.'));
    const serial=trimOrNull(textCell(row,mappings.serial));
    const lotCode=trimOrNull(textCell(row,mappings.lotCode));
    const flag=field=>{const value=textCell(row,mappings[field]);if(!value)return false;if(/^(?:yes|true|1)$/i.test(value))return true;if(/^(?:no|false|0)$/i.test(value))return false;problems.push(problem('invalid_tracking_flag','A tracking requirement must be an explicit yes/no value.'));return false;};
    const serialFlag=flag('serialTracked'),lotFlag=flag('lotTracked');
    // Identifier columns can coexist in mixed catalogues. Their presence is
    // not a requirement on every product: use this row's identifiers/flags.
    // A lot column can be blank for ordinary products in the same file.
    // Saved tracking requirements and explicit flags still require identifiers.
    const hasFlags=mappings.serialTracked!==undefined||mappings.lotTracked!==undefined;
    const serialRequired=Boolean(serial)||existingMatches.some(s=>s.tracking_mode==='serial')||(serialFlag&&proposal.trackingReview?.serial!=='quantity')||
      (!hasFlags&&mappings.lotCode===undefined&&(mappings.serial!==undefined||proposal.detectedType==='serials'));
    const lotRequired=Boolean(lotCode)||(lotFlag&&proposal.trackingReview?.lot!=='quantity')||
      existingMatches.some(s=>s.tracking_mode==='lot');
    if(!hasFlags&&mappings.serial!==undefined&&mappings.lotCode!==undefined&&quantity>0&&!serial&&!lotCode)
      problems.push(problem('missing_tracking_identifier','This stock needs a serial number, a lot number, or an explicit tracking requirement for this product.'));
    if(serialRequired&&lotRequired)problems.push(problem('invalid_tracking_flag','A product cannot use both serial and lot tracking in the same import row.'));
    if(serialRequired){
      // A tracking flag describes the catalogue. Only an actual serial number
      // implies one physical unit when the file has no stock column.
      if(serial&&quantity===null)quantity=1;
      if(!serial&&quantity!==null&&quantity!==0)problems.push(problem('missing_serial','A serial number is required for this row.'));
      if(quantity!==null&&quantity!==1&&quantity!==0)problems.push(problem('serial_quantity','Each serial-number row must represent exactly one unit.'));
    }
    if(lotRequired && quantity > 0 && !lotCode)problems.push(problem('missing_lot','A lot or batch number is required.'));
    if(existingMatches.length>1)problems.push(problem('ambiguous_existing_code','This SKU code matches more than one active record.'));
    if(existingMatches.some(s=>Number(s.sku_active)===0||Number(s.item_active)===0))problems.push(problem('archived_existing_code','This SKU belongs to an archived product or variant. Restore it before updating its stock; a duplicate product will not be created.'));
    if(existingMatches.length===1&&rawName){state.catalogueNames??=new Map();const key=existingMatches[0].item_id,previous=state.catalogueNames.get(key);if(previous&&previous!==rawName)problems.push(problem('conflicting_product_name','The source gives different names for variants of one saved product. Choose one product name before importing.'));state.catalogueNames.set(key,rawName);}
    const trackingMode=serialRequired?'serial':lotRequired?'lot':'quantity';
    if(existingMatches.length===1&&existingMatches[0].tracking_mode!==trackingMode&&quantity>0)problems.push(problem('tracking_mismatch','This SKU uses a different tracking method. Preserve its serial or lot information before importing stock.'));
    if(serial&&quantity>0){const serialKey=JSON.stringify([(code||name||'').toLowerCase(),serial]);
      if(state.serials.has(serialKey))problems.push(problem('duplicate_serial','This serial appears more than once in the source.'));
      if(context.serials.has(serialKey))problems.push(problem('serial_exists','This serial is already in stock. A receipt cannot receive it again at another location.'));
      state.serials.add(serialKey);
    }
    try{physicalInput.validate({lotReceivedAt:trimOrNull(textCell(row,mappings.receivedAt))||(lotRequired?nowIso():null),expiresAt:trimOrNull(textCell(row,mappings.expiresAt))});}
    catch(error){problems.push(problem('invalid_stock_date',error.message));}
    if(quantity>0&&!aggregate)state.quantityTotal=addExact(state.quantityTotal,quantity);
    const priceKey=code?.toLowerCase()||JSON.stringify([name,variants]);
    if(sellingPriceMinor!==null){const p=currency+':'+sellingPriceMinor;if(state.prices.has(priceKey)&&state.prices.get(priceKey)!==p)problems.push(problem('conflicting_price','The same SKU has conflicting source prices. Resolve the price before importing.'));state.prices.set(priceKey,p);}
    try{catalogIdentity.unitLabel(textCell(row,mappings.unitLabel));}catch(error){problems.push(problem('invalid_unit_label',error.message));}
    const parsed={name,code,...(code!==sourceCode?{sourceCode,identityNote:'This code identifies a product with several option combinations. Each SKU includes its option values; review these derived codes before approval.'}:{}),description:trimOrNull(textCell(row,mappings.description)),
      ...(existingMatches.length===1&&rawName&&rawName!==existingMatches[0].name?{catalogueUpdate:{itemId:existingMatches[0].item_id,expectedName:existingMatches[0].name,name:rawName}}:{}),
      unitLabel:trimOrNull(textCell(row,mappings.unitLabel)) || 'unit',barcode:trimOrNull(textCell(row,mappings.barcode)),
      unitCostMinor,sellingPriceMinor,currency,
      quantity,variants,locationId:location?.id || null,locationName:location?.name || null,locationText,
      ...(location?.proposed?{proposedLocationName:location.name}:{}),
      serial,lotCode,expiresAt:trimOrNull(textCell(row,mappings.expiresAt)),
      receivedAt:trimOrNull(textCell(row,mappings.receivedAt)),notes:trimOrNull(textCell(row,mappings.notes)),
      trackingMode,
      ...(proposal.provenanceIndex!==undefined?{sourceRows:json(textCell(row,proposal.provenanceIndex),{})}:{}),
      existingSkuId:existingMatches.length===1?existingMatches[0].id:null,
      ...(existingMatches.length===1?{existingBarcode:existingMatches[0].barcode||null}:{}),
      existingItemId:existingMatches.length===1?existingMatches[0].item_id:null,
      ...(existingMatches.length===1?{currentPriceId:context.currentPrices.get(JSON.stringify([existingMatches[0].id,currency]))||null}:{})};
    if(parsed.barcode&&(parsed.barcode.length>240||/[\x00-\x1f\x7f]/.test(parsed.barcode)))problems.push(problem('invalid_identity','Use a barcode of at most 240 printable characters.'));
    const sourceFacts=Object.create(null);
    for(const field of ['category','subcategory','supplierName','unitsPerCase']){const value=trimOrNull(textCell(row,mappings[field]));if(value)sourceFacts[fields.FIELD_LABEL[field]]=value;}
    for(const column of detailColumns){const value=trimOrNull(textCell(row,column.index));if(value)sourceFacts[column.name]=value;}
    parsed.sourceFacts=sourceFacts;
    if(input.productGrouping==='name')productGrouping.apply(parsed,state,problems);
    parsed.supplierName=trimOrNull(textCell(row,mappings.supplierName));
    if(parsed.supplierName){const matching=context.suppliers.filter(s=>s.name.toLowerCase()===parsed.supplierName.toLowerCase());
      if(matching.length>1||matching[0]&&matching[0].status!=='active')problems.push(problem('invalid_supplier','This supplier name is ambiguous or archived. Review its existing record before importing.'));}
    // Units per case lives on the supplier link. Without a supplier on the row it
    // stays a product detail (sourceFacts above) and the preview says so.
    const pack=packSize.readPackSize(textCell(row,mappings.unitsPerCase),packHeader);
    if(pack?.invalid)problems.push(problem('invalid_pack_size','Write units per case as one number of units, such as 24 or "case of 24".'));
    else if(pack&&parsed.supplierName)parsed.supplierPack={purchaseUnit:pack.unit,unitsPerPurchaseUnit:pack.units};
    parsed.reorder={};
    for(const [field,max]of [['reorderPoint',1000000000],['targetStock',1000000000],['safetyStock',1000000000],['leadTimeDays',365]]){
      const text=trimOrNull(textCell(row,mappings[field]));if(!text)continue;
      const n=Number(text);if(!/^\d+$/.test(text)||!Number.isSafeInteger(n)||n>max)problems.push(problem('invalid_reorder_setting','Reorder levels and lead times must be supported nonnegative whole numbers.'));
      else parsed.reorder[field]=n;
    }
    if(parsed.reorder.targetStock!==undefined&&parsed.reorder.reorderPoint!==undefined&&parsed.reorder.targetStock<parsed.reorder.reorderPoint)problems.push(problem('invalid_reorder_setting','Target stock must be at least the reorder point.'));
    // A workbook record whose stock is split from per-location columns states
    // its reorder settings once for the whole SKU, against its total stock.
    // Copying them to every location made each warehouse "low" on its own.
    if(proposal.locationComponents&&Object.keys(parsed.reorder).length)parsed.reorderEverywhere=true;
    const reorderLocation=parsed.reorderEverywhere?null:parsed.locationId;
    if(parsed.existingSkuId&&Object.keys(parsed.reorder).length){
      const saved=context.reorderPolicies?.get(JSON.stringify([parsed.existingSkuId,reorderLocation]));
      const point=parsed.reorder.reorderPoint??saved?.reorder_point,target=parsed.reorder.targetStock??saved?.target_stock;
      if(point!==undefined&&point!==null&&target!==undefined&&target!==null&&Number(target)<Number(point))problems.push(problem('invalid_reorder_setting','This source setting conflicts with the saved reorder point or target stock. Review both values before importing.'));
    }
    if(parsed.supplierName?.length>160)problems.push(problem('invalid_identity','Supplier names must be 160 characters or fewer.'));
    if(Object.entries(sourceFacts).some(([k,v])=>k.length>240||v.length>10000))problems.push(problem('oversize_source_fact','A product detail exceeds the supported field size. Its original value is preserved in this preview.'));
    const policyKey=JSON.stringify([code?.toLowerCase()||JSON.stringify([name,variants]),parsed.reorderEverywhere?null:parsed.locationId||locationText||null]),priorPolicy=state.reorders.get(policyKey)||{};
    for(const [key,value]of Object.entries(parsed.reorder)){if(key==='leadTimeDays'&&parsed.supplierName)continue;if(priorPolicy[key]!==undefined&&priorPolicy[key]!==value)problems.push(problem('invalid_reorder_setting','The source gives conflicting reorder settings for the same product and location.'));priorPolicy[key]=value;}if(Object.keys(priorPolicy).length)state.reorders.set(policyKey,priorPolicy);
    if(input.importMode!=='add'&&parsed.existingSkuId&&quantity!==null){parsed.inventoryBefore=context.positions.get(JSON.stringify([parsed.existingSkuId,parsed.locationId]))||{physical:0,costed:0,value:0,hasHistory:false};}
    if(quantity!==null&&!aggregate&&trackingMode==='quantity'){
      const key=JSON.stringify([code?.toLowerCase()||JSON.stringify([name?.toLowerCase(),variants]),location?.id||locationText||location?.name||null]);
      if(state.positions.has(key))problems.push(problem('duplicate_position','The source repeats this product and location. Combine the quantities or clarify the duplicate before importing.'));state.positions.add(key);
    }
    if(parsed.existingSkuId&&quantity!==null&&!location)problems.push(problem('no_location','Choose the location whose count this file describes, including zero quantities.'));
    if(input.importMode==='set'&&parsed.existingSkuId&&quantity!==null){
      if(mappings.location===undefined){const elsewhere=[...context.positions].filter(([key,p])=>{const [sku,loc]=JSON.parse(key);return sku===parsed.existingSkuId&&loc!==parsed.locationId&&p.physical!==0;});
        if(elsewhere.length)problems.push(problem('stock_elsewhere','This SKU also has stock at another location. This file has no location column, so setting this location would not set its total stock. Include the actual location counts before approval.'));}
      if(trackingMode!=='quantity')problems.push(problem('set_tracking_unsupported','Setting a tracked count requires the exact serial or lot movements. Use an evidenced receipt/return instead of overwriting tracked stock.'));
      const before=parsed.inventoryBefore,delta=exactQuantity.safeNumber(exactQuantity.subtract(quantity,before.physical),{signed:true});
      if(delta<0&&before.costed>0&&before.costed!==before.physical)problems.push(problem('uncertain_count_cost','This position mixes costed and uncosted stock. Establish its cost before reducing the count from a file.'));
      parsed.countQuantityDelta=delta;
      parsed.countCostDeltaMinor=delta<0&&before.costed>0?-exactQuantity.ratioMinor(before.value,Math.abs(delta),before.costed):delta>0&&unitCostMinor!==null?exactQuantity.costMinor(delta,unitCostMinor):0;
    }
    const blocked=problems.some((entry)=>BLOCKING_IMPORT_PROBLEMS.has(entry.code));
    // A first upload of a file has no imported rows to match; skip writing every row's cells out as text for an empty set.
    const alreadyImported=context.importedSourceRows.size>0&&context.importedSourceRows.has(stable([Number(row.sourceRow),row.cells]));
    if(alreadyImported)problems.push(problem('already_imported','This source row was imported before and will not be added again.'));
    if(role)parsed.documentEvidence=role;
    if(aggregate)problems.push(problem('document_trailer','This is a document total, charge or note without a separate product identity; it is retained as document evidence and excluded from stock.'));
    for(let i=problems.length-1;i>=0;i--)if(problems.findIndex(p=>p.code===problems[i].code)<i)problems.splice(i,1);
    rows.push({id:newAppendId('improw'),rowNumber:row.sourceRow,position,raw:row.originalCells||row.cells,parsed,problems,
      status:alreadyImported?'SKIPPED':aggregate?'EXCLUDED':blocked?'INVALID':'VALID'});
  }
  return { rows,summary:{total:rows.length,valid:rows.filter((row)=>row.status==='VALID').length,
    invalid:rows.filter((row)=>row.status==='INVALID').length,
    units:rows.filter((row)=>row.status==='VALID').reduce((sum,row)=>addExact(sum,row.parsed.quantity || 0),0),
    unvaluedUnits:rows.filter((row)=>row.status==='VALID'&&row.parsed.unitCostMinor===null)
      .reduce((sum,row)=>addExact(sum,row.parsed.quantity||0),0),
    valuedMinor:rows.filter((row)=>row.status==='VALID'&&row.parsed.unitCostMinor!==null)
      .reduce((sum,row)=>addExact(sum,exactQuantity.costMinor(row.parsed.quantity||0,row.parsed.unitCostMinor)),0),
    existingStockRows:rows.filter(row=>row.status==='VALID'&&row.parsed.existingSkuId&&row.parsed.quantity!==null).length,
    sourceCostWithoutStock:rows.filter(row=>row.status==='VALID'&&(row.parsed.quantity===null||row.parsed.quantity===0)&&row.parsed.unitCostMinor!==null).length},
    conflicts:[...unknownLocations].map(([text,count])=>({kind:'unknown_location',text,count})),
    defaultLocationId:defaultLocation?.id || null };
}

async function unmappedNumericColumns(sheet,mappings){
  if(mappings.quantity!==undefined)return [];
  const claimed=new Set(Object.values(mappings)),open=sheet.columns.filter((column)=>!claimed.has(column.index));
  // One pass over the rows for every open column, not one pass per column,
  // in slices so a large file does not hold the worker.
  const profiles=await fields.profileColumnsInSlices(sheet.rows,open.map((column)=>column.index));
  return open.filter((column,n)=>profiles[n].filled>0&&profiles[n].numericRate>=0.8).map((column)=>column.name);
}

function previewWarnings(summary,{hasQuantity=true,hasIdentity=true,unmappedNumeric=[],packWithoutSupplier=false}={}) {
  const warnings=[];
  if(!hasIdentity)warnings.push('StockChief could not safely identify which column names each product. Map a product name or SKU below, then recalculate the preview. Nothing can be imported until you do.');
  if(summary.invalid)warnings.push(`${summary.invalid} row(s) need correction before they can be imported.`);
  if(summary.unvaluedUnits)warnings.push(`${summary.unvaluedUnits} opening unit(s) have no source unit cost. StockChief will retain their quantity but cannot certify their inventory value until cost evidence is supplied.`);
  if(summary.sourceCostWithoutStock)warnings.push(`${summary.sourceCostWithoutStock} catalogue row(s) include a purchase cost without new stock. The cost is saved for future purchasing; existing stock and inventory value stay unchanged.`);
  if(!hasQuantity)warnings.push('No quantity column is mapped. This preview would create or match products without establishing opening stock.');
  if(unmappedNumeric.length)warnings.push(`Unmapped numeric column${unmappedNumeric.length===1?'':'s'}: ${unmappedNumeric.join(', ')}. Map any stock quantity before approval, or explicitly confirm this is catalog-only data.`);
  if(packWithoutSupplier)warnings.push('Units per case is saved on each product’s supplier link, and no supplier column is mapped. The pack size is kept as a product detail. Map a supplier name column to set it on the supplier link.');
  return warnings;
}

function integrityStream(plan) {
  const metadata={sourceHash:plan.sourceHash,detectedType:plan.detectedType,fieldMappings:plan.fieldMappings,
    ...(plan.transformations?.allowPartialImport?{allowPartialImport:true}:{}),
    ...(plan.transformations?.importMode?{importMode:plan.transformations.importMode}:{}),
    ...(plan.transformations?.productGrouping!==undefined?{productGrouping:plan.transformations.productGrouping}:{}),
    ...(plan.transformations?.workbook?{workbook:plan.transformations.workbook}:{}),
    ...(plan.transformations?.worksheetScope?{worksheetScope:plan.transformations.worksheetScope}:{}),
    ...(plan.transformations?.trackingReview?{trackingReview:plan.transformations.trackingReview}:{}),
    ...(plan.transformations?.proposedLocations?.length?{proposedLocations:plan.transformations.proposedLocations}:{}),
    defaultLocationId:plan.defaultLocationId};
  // Identical canonical bytes to stable({...metadata,rows:[...]}), without
  // constructing a second complete row array and giant JSON string. The
  // original approvals remain compatible; large workbooks have bounded hash
  // working memory instead of duplicating the full preview.
  const hash=crypto.createHash('sha256'),keys=[...Object.keys(metadata),'rows'].sort(),at=keys.indexOf('rows');hash.update('{');
  for(let i=0;i<at;i++)hash.update((i?',':'')+JSON.stringify(keys[i])+':'+stable(metadata[keys[i]]));
  hash.update((at?',':'')+'"rows":[');let count=0,finished=false;
  return {append(row){if(finished)throw new Error('IMPORT_HASH_ALREADY_FINISHED');if(count++)hash.update(',');hash.update(stable({rowNumber:row.rowNumber,parsed:row.parsed,status:row.status}));},
    finish(){if(finished)throw new Error('IMPORT_HASH_ALREADY_FINISHED');finished=true;hash.update(']');for(let i=at+1;i<keys.length;i++)hash.update(','+JSON.stringify(keys[i])+':'+stable(metadata[keys[i]]));hash.update('}');return hash.digest('hex');}};
}
function integrityFor(plan,rows){const stream=integrityStream(plan);for(const row of rows)stream.append(row);return stream.finish();}

async function assertOperator(database, ctx) {
  await require('../operations/postgres-warehouse-access').assertInventoryWide(database,ctx);
  const result=await database.query('SELECT role,permissions FROM users WHERE id=$1 AND workspace_id=$2',[ctx.actorId,ctx.workspaceId]);
  if(!result.rows.length)throw new ValidationError('The acting user does not belong to this inventory.');
  permissions.assertCan(result.rows[0],permissions.OPERATE,'import inventory data');
}

async function supplierRows(database,ctx,sheet,mappings){
  const actor=(await database.query('SELECT role,permissions FROM users WHERE id=$1 AND workspace_id=$2',
    [ctx.actorId,ctx.workspaceId])).rows[0];
  permissions.assertCan(actor,permissions.MANAGE_SUPPLIERS,'import suppliers');
  const existing=(await database.query('SELECT name FROM suppliers WHERE workspace_id=$1',[ctx.workspaceId])).rows;
  return supplierDataset.validate(sheet,mappings,existing.map((row)=>row.name));
}

function worksheetCoverage(sheets,sheetIndex){
  return sheets.length>1?{sheetCount:sheets.length,worksheetScope:{confirmed:false,coverage:sheets.map((source,index)=>({sheet:index,name:source.name,rows:source.rows.length,included:index===sheetIndex}))}}:{};
}
function confirmWorksheetScope(plan,ctx,input){
  const scope=plan.transformations.worksheetScope;
  if(input.confirmWorksheetScope===undefined)return scope;
  if(input.confirmWorksheetScope!==true||!Array.isArray(scope?.coverage)||scope.coverage.length<2||scope.coverage.filter(part=>part.included).length!==1)
    throw new ValidationError('Read the complete workbook again before choosing which worksheets to import.');
  return {...scope,confirmed:true,confirmedBy:ctx.actorId,confirmedAt:nowIso()};
}
async function saveSupplierPreview(database,ctx,{bytes,sourceHash,filename,sheet,sheetIndex=0,format,mappings,sheets=[sheet],lifecycle={}}){
  const rows=await supplierRows(database,ctx,sheet,mappings);
  const at=nowIso();const valid=rows.filter((row)=>row.status==='VALID').length;
  const plan={id:newId('imp'),workspaceId:ctx.workspaceId,createdByUserId:ctx.actorId,
    sourceName:filename||'Pasted supplier data',sourceKind:format==='xlsx'?'xlsx':format==='pdf'?'pdf':
      format==='image'?'image':filename?'csv':'paste',sourceHash,sourceBytes:bytes.length,
    detectedType:'unknown',sheetName:sheet.name,sheetIndex,
    sourceColumns:sheet.columns.map((column)=>({index:column.index,name:column.name})),
    fieldMappings:mappings,transformations:{dataset:'suppliers',...worksheetCoverage(sheets,sheetIndex)},trackingModel:{mode:'per-row'},
    locationMappings:{},defaultLocationId:null,recordsDetected:rows.length,recordsValid:valid,
    recordsInvalid:rows.length-valid,warnings:valid<rows.length
      ?[`${rows.length-valid} supplier row(s) need correction or already exist and will not be created.`]:[],
    conflicts:[],assumptions:[],approvalStatus:'AWAITING_APPROVAL',status:'READY',planVersion:1,createdAt:at};
  plan.integrityHash=integrityFor(plan,rows);
  await database.transaction(async(client)=>{
    await client.query(`INSERT INTO import_plans(id,workspace_id,created_by_user_id,source_name,source_kind,source_hash,
      source_bytes,detected_type,sheet_name,sheet_index,source_columns,field_mappings,transformations,tracking_model,
      location_mappings,default_location_id,records_detected,records_valid,records_invalid,warnings,conflicts,assumptions,
      approval_status,status,plan_version,integrity_hash,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`,
    [plan.id,ctx.workspaceId,ctx.actorId,plan.sourceName,plan.sourceKind,plan.sourceHash,plan.sourceBytes,
      plan.detectedType,plan.sheetName,plan.sheetIndex,JSON.stringify(plan.sourceColumns),JSON.stringify(mappings),
      JSON.stringify(plan.transformations),JSON.stringify(plan.trackingModel),'{}',null,plan.recordsDetected,
      valid,plan.recordsInvalid,JSON.stringify(plan.warnings),'[]','[]',plan.approvalStatus,plan.status,1,plan.integrityHash,at]);
    await client.query(`INSERT INTO import_source_snapshots(import_id,workspace_id,source_hash,source_content)
      VALUES($1,$2,$3,$4)`,[plan.id,ctx.workspaceId,sourceHash,bytes]);
    for(let start=0;start<rows.length;start+=500){await rowStore.insert(client,ctx.workspaceId,plan.id,rows.slice(start,start+500),at);await lifecycle.onProgress?.({stage:'saving',processedRows:Math.min(start+500,rows.length),totalRows:rows.length});}
    const storage=require('../commercial/storage-capacity');await storage.reserve(client,ctx.workspaceId,'preview:'+plan.id,storage.previewBytes(bytes.length,rows.length),{finished:true});
    await lifecycle.beforeCommit?.(client,plan);
  },{isolation:lifecycle.sourceJobId?'READ COMMITTED':'SERIALIZABLE'});
  return get(database,ctx.workspaceId,plan.id);
}

async function assertImportRowCapacity(database,workspaceId,rowCount){
  const entitlements=require('../commercial/entitlements');
  const capacityScope=await entitlements.ownerScopeForWorkspace(database,workspaceId);
  const rowCapacity=await entitlements.meterState(database,capacityScope,'import_rows');
  if(rowCapacity.hardLimit!==null&&rowCount>rowCapacity.hardLimit)
    throw new entitlements.EntitlementError(`This import has ${rowCount.toLocaleString()} rows. Your plan allows ${rowCapacity.hardLimit.toLocaleString()} rows per import. Upload a smaller file or upgrade your plan. No products or stock were imported.`,{meter:'import_rows',...rowCapacity,requiredRows:rowCount});
}

async function analyse(database, ctx, input) {
  const handwritten=['handwritten-count','handwritten-delivery'].includes(input.readingMode),bytes=input.buffer;
  try{return await analyseInner(database,ctx,input);}catch(error){
    if(handwritten&&Buffer.isBuffer(bytes))await require('./handwritten-table').refund(database,ctx,require('./handwritten-table').creditPrefix(input,digest(bytes)));
    throw error;
  }
}
async function analyseInner(database, ctx, input) {
  if(input.importMode!==undefined&&!['set','add'].includes(input.importMode))throw new ValidationError('Choose whether the file sets on-hand quantities or receives additional stock.');
  await assertOperator(database,ctx);
  const buffer=input.buffer || null;
  const text=input.text === undefined ? null : String(input.text);
  if(!buffer && !String(text || '').trim())throw new ValidationError('Choose a file, or paste your data.');
  const bytes=buffer || Buffer.from(text,'utf8');
  await require('../commercial/storage-capacity').check(database,ctx.workspaceId,bytes.length);
  const sourceHash=digest(bytes);
  const handwriting=input.readingMode==='handwritten-count'?'count':input.readingMode==='handwritten-delivery'?'delivery':null;
  const authorizeHandwriting=()=>require('./handwritten-table').authorize(database,ctx);
  if(handwriting){await authorizeHandwriting();await require('./handwritten-table').reserveDocument(database,ctx,require('./handwritten-table').creditPrefix(input,sourceHash));input={...input,imageSource:true,handwritingDelivery:handwriting==='delivery',importMode:handwriting==='count'?'set':'add'};}
  const isPdf=Boolean(buffer)&&buffer.subarray(0,5).toString('ascii')==='%PDF-';
  const isImage=Boolean(buffer)&&require('./image-table').isImage(buffer);
  await input.onProgress?.({stage:'reading'});
  const parsedWorkbook=handwriting?await require('./handwritten-table').parse(buffer,{purpose:handwriting,authorize:authorizeHandwriting,onProgress:input.onProgress,providerForPage:async page=>{
    const config=require('../config');if(!input.provider&&!config.ai.configured)throw new ValidationError('Handwriting reading is not connected yet. Your original file is retained. Contact support or use a typed table.');
    const provider=input.provider||require('../ai/provider').createProviderUnobserved(config.ai.provider,config.ai.tier('fast'));
    const key=require('./handwritten-table').creditPrefix(input,sourceHash);
    return require('../commercial/model').wrap(database,ctx,provider,'import_mapping',page===1?key:key+':page:'+page,page===1?{deferCustomerCommit:true}:{chargeCustomer:false,fundingKey:key,deferCustomerCommit:true});
  }}):isPdf?await require('./pdf-table').parse(buffer):
    isImage?await require('./image-table').parse(buffer):
      parser.parse(buffer?{buffer,filename:input.filename,indexed:true}:{text,filename:input.filename,indexed:true});
  // Reject an oversized selected source before relationship inference or AI.
  // Expanded/combined output is checked again after interpretation below.
  const selectedSource=parsedWorkbook.sheets[Number.isInteger(input.sheetIndex)?input.sheetIndex:parsedWorkbook.primarySheet];
  if(selectedSource)await assertImportRowCapacity(database,ctx.workspaceId,selectedSource.rows.length);
  await input.onProgress?.({stage:'matching',worksheets:parsedWorkbook.sheets.length});
  if(parsedWorkbook.format==='image'||parsedWorkbook.visualSource)input={...input,imageSource:true};
  if(handwriting)input={...input,mappings:parsedWorkbook.mappings,allowModel:false};
  if(handwriting){const reader=require('./handwritten-table'),creditKey=reader.creditPrefix(input,sourceHash),prefix=ctx.workspaceId+':'+creditKey;
    parsedWorkbook.handwriting.creditsUsed=Number((await database.query("SELECT coalesce(sum(units),0)::text n FROM commercial_usage_events WHERE workspace_id=$1 AND meter='ai_work_credits' AND status IN('RESERVED','COMMITTED') AND (idempotency_key=$2 OR left(idempotency_key,length($2)+1)=$2||':')",[ctx.workspaceId,prefix])).rows[0].n);
    const originalBeforeCommit=input.beforeCommit;
    input={...input,beforeCommit:async(client,plan)=>{await originalBeforeCommit?.(client,plan);await reader.commitCredits(client,ctx,creditKey);}};
  }
  const sheetIndex=Number.isInteger(input.sheetIndex)?input.sheetIndex:parsedWorkbook.primarySheet;
  let sheet=parsedWorkbook.sheets[sheetIndex];
  if(!sheet?.rows.length)throw new ValidationError('That source has no inventory rows.');
  await assertImportRowCapacity(database,ctx.workspaceId,sheet.rows.length);
  const supplierMapping=supplierDataset.classify(sheet.columns);
  if(supplierMapping)return saveSupplierPreview(database,ctx,{bytes,sourceHash,filename:input.filename,
    sheet,sheets:parsedWorkbook.sheets,sheetIndex,format:parsedWorkbook.format,mappings:supplierMapping,lifecycle:input});
  const prior=(await database.query(`SELECT field_mappings,detected_type FROM import_plans
    WHERE workspace_id=$1 AND source_hash=$2 AND approval_status='APPROVED' AND status<>'CANCELLED'
    ORDER BY created_at DESC,id DESC LIMIT 1`,
  [ctx.workspaceId,sourceHash])).rows[0];
  // Relational source interpretation requires reasoning about joins, coverage
  // and reconciliation. Use the existing standard tier for that task; fast
  // extraction remains appropriate for an ordinary single source table.
  const relationalWorkbook=['xlsx','image'].includes(parsedWorkbook.format)&&parsedWorkbook.sheets.length>1&&!Number.isInteger(input.sheetIndex);
  const modelProvider=input.allowModel===false?null:input.provider||(require('../config').ai.configured?
    require('../ai/provider').createProviderUnobserved(require('../config').ai.provider,require('../config').ai.tier(relationalWorkbook?'standard':'fast')):null);
  const wrappedProvider=modelProvider?require('../commercial/model').wrap(database,ctx,modelProvider,'import_mapping',input.usageKey||require('./usage-key').analysisUsageKey(sourceHash)):null;
  const combined=relationalWorkbook&&!input.workbookContract&&!Number.isInteger(input.sheetIndex)&&!input.mappings
    ?await require('./workbook-tables').combine(parsedWorkbook):null;
  let analysisNotice=null,workbook=combined||(!input.workbookContract&&relationalWorkbook?require('./workbook-evidence').infer(parsedWorkbook):null);
  if(!workbook&&relationalWorkbook){
    try{workbook=await require('./workbook-relations').interpret(parsedWorkbook,{provider:wrappedProvider,
      contract:input.workbookContract,onBeforeAi:input.onBeforeAi,onUsage:input.onUsage});}
    catch(error){
      // A denied model admission is not an unreadable file. Preserve a
      // conservative, unapproved worksheet preview with explicit scope review.
      // Never catch a started/unknown paid attempt or a bad source contract.
      if(!require('./analysis-notice').admissionPause(error))throw error;
      analysisNotice=require('./analysis-notice').fromError(error);
    }
  }
  if(workbook)sheet=workbook.sheet;
  const columnMapping=require('./agent-column-mapping');
  const tabularKind=parsedWorkbook.format==='xlsx'?'xlsx':parsedWorkbook.format==='delimited'&&/\.(csv|tsv)$/i.test(input.filename||'')?'csv':null;
  const layout=buffer&&!workbook&&!input.mappings&&!prior&&parsedWorkbook.sheets.length===1&&tabularKind
    ?{filename:input.filename,kind:tabularKind,columns:sheet.columns,sheetIndex,sheetName:sheet.name,sourceHash}:null;
  let template=layout?await columnMapping.match(database,ctx.workspaceId,layout):null;
  if(template){
    const policies=require('../commercial/agent-plan'),state=await policies.accountState(database,ctx.workspaceId);
    if(!policies.usesAgentTerms(state)||!policies.permits(state.plan,133,'draft'))template=null;
  }
  const reuse=Boolean(template&&await columnMapping.automatic(database,ctx.workspaceId));
  const proposal=workbook?{mappings:workbook.mappings,detectedType:workbook.variantColumns.length?'variant_inventory':fields.detectType(workbook.mappings),
    axisNames:workbook.axisNames,variantColumns:workbook.variantColumns,provenanceIndex:workbook.provenanceIndex,problemsIndex:workbook.problemsIndex,locationComponents:Boolean(workbook.contract?.stock?.locations?.length),
    aiUsed:workbook.aiUsed??!input.workbookContract,ignoredColumns:[],assumptions:workbook.reconciliations||[]}:await mappingService.proposeMappings({...sheet,sourceName:input.filename || 'pasted data'},
    {provider:wrappedProvider,allowModel:analysisNotice?false:input.allowModel,
      mappings:input.mappings || (reuse?template.mappings:json(prior?.field_mappings,null)),allowAdditionalMappings:!input.mappings&&Boolean(prior),detectedType:input.detectedType || (reuse?template.detectedType:prior?.detected_type),
      onBeforeAi:input.onBeforeAi,onUsage:input.onUsage});
  if(!analysisNotice&&proposal.aiError)analysisNotice={code:'interpretation_unavailable',message:proposal.aiError};
  productGrouping.validate(input.productGrouping,proposal.mappings);
  // A model reading a whole workbook can leave out a column whose heading
  // already says what it is ("On Hand"). A confident heading match fills a
  // field it left empty, never one it chose or a person mapped.
  if(workbook&&!input.mappings&&!input.workbookContract){
    const heading=fields.guessMappings(sheet.columns,sheet.rows),taken=new Set([...Object.values(proposal.mappings),...(proposal.variantColumns||[]).map(column=>column.index),
      proposal.provenanceIndex,proposal.problemsIndex]);
    for(const field of heading.confident||[]){const index=heading.mappings[field];
      if(proposal.mappings[field]===undefined&&Number.isInteger(index)&&!taken.has(index)){proposal.mappings={...proposal.mappings,[field]:index};taken.add(index);}}
  }
  // An uncertain interpretation is a review task, not an upload failure. Keep
  // the source columns and rows in an unapproved preview so the operator can
  // identify the product column without editing and re-uploading the file.
  await input.onProgress?.({stage:'checking',totalRows:sheet.rows.length,worksheets:parsedWorkbook.sheets.length});
  const streaming=sheet.rows.length>500;
  const sourceIdentity=require('./source-identity');
  proposal.variantBases=await sourceIdentity.basesInSlices(sheet,proposal.mappings,proposal,input);
  // Additive receipts do not overwrite an earlier stock count. Their price,
  // cost and receipt checks stay live at execution; only count imports need
  // a frozen before-position and a scan of the SKU's other warehouses.
  const includePrices=proposal.mappings.sellingPrice!==undefined||Object.values(input.moneyOverrides||{}).some(row=>row?.sellingPrice!==undefined);
  const hasQuantity=proposal.mappings.quantity!==undefined||Object.keys(input.quantityOverrides||{}).length>0;
  const scopeRows=rows=>({sourceHash,includePositions:hasQuantity&&input.importMode!=='add',includePrices,
    includeSerials:proposal.mappings.serial!==undefined,includeReorders:['reorderPoint','targetStock','leadTimeDays'].some(key=>proposal.mappings[key]!==undefined),includeSuppliers:proposal.mappings.supplierName!==undefined,
    rowNumbers:rows.map(r=>r.sourceRow),supplierNames:rows.map(r=>textCell(r,proposal.mappings.supplierName).toLowerCase()).filter(Boolean),
    codes:rows.flatMap(r=>{const code=Object.hasOwn(input.codeOverrides||{},r.sourceRow)?input.codeOverrides[r.sourceRow]:textCell(r,proposal.mappings.code);
      return code?[code,sourceIdentity.derived(code,sourceIdentity.options(r,proposal.mappings,proposal))]:[];})});
  const context=await workspaceContext(database,ctx.workspaceId,scopeRows(streaming?[]:sheet.rows));
  if(input.defaultLocationId && !context.locations.some((row)=>row.id===input.defaultLocationId))
    throw new ValidationError('That destination location is not in this inventory.');
  const proposedLocations=await plannedLocations.proposalsInSlices(sheet,proposal.mappings,context,input);
  const scratch=sheet.rows.length>5000?require('./validation-scratch').create():null;
  if(scratch)context.validationState=scratch.state;
  try{
  const validationContext=plannedLocations.withProposals(context,proposedLocations);
  const validated=validateRows(streaming?{...sheet,rows:[]}:sheet,proposal.mappings,proposal,validationContext,input);
  const unmappedNumeric=await unmappedNumericColumns(sheet,proposal.mappings);
  // Job 133: a mapping StockChief proposed is checked column by column. Only
  // agent plans get the review; an explicit caller mapping is already settled.
  const columnReview=(!input.mappings||input.reviewColumns===true)&&!workbook&&!handwriting&&!input.imageSource
    ?await columnMapping.review(database,ctx.workspaceId,{columns:sheet.columns,rows:sheet.rows,mappings:proposal.mappings,
      profiles:proposal.columnProfiles||[],confident:proposal.confident||[],aiApplied:proposal.aiApplied||[],
      saved:reuse?template.mappings:prior?json(prior.field_mappings,null):null}):null;
  const at=nowIso();
  const plan={id:newId('imp'),workspaceId:ctx.workspaceId,createdByUserId:ctx.actorId,
    sourceName:input.filename || 'Pasted inventory data',sourceKind:buffer?parsedWorkbook.format==='pdf'
      ?'pdf':parsedWorkbook.format==='image'?'image':parsedWorkbook.format==='xlsx'?'xlsx':'csv':'paste',
    sourceHash,sourceBytes:bytes.length,detectedType:proposal.detectedType,sheetName:sheet.name,
    sheetIndex,sourceColumns:sheet.columns.map((column)=>({index:column.index,name:column.name})),
    fieldMappings:proposal.mappings,transformations:{...(analysisNotice?{analysisNotice}:{}),...(input.sourceContext?{sourceContext:String(input.sourceContext).slice(0,4000)}:{}),axisNames:proposal.axisNames,variantBases:proposal.variantBases,aiUsed:proposal.aiUsed,
      ...(template?{columnTemplate:{source:template.source,mappings:template.mappings,automatic:reuse}}:{}),
      ...(columnReview?{columnReview}:{}),...(input.productGrouping!==undefined?{productGrouping:input.productGrouping}:{}),
      ...(input.imageSource?{visualSource:true,imageReadingConfirmed:false,codeOverrides:{}}:{}),
      ...(handwriting?{handwriting:parsedWorkbook.handwriting}:{}),
      ...(workbook?{workbook:{version:1,contract:workbook.contract,coverage:workbook.coverage,sourceRows:workbook.sourceRows,
        outputRows:workbook.outputRows,physicalUnits:workbook.physicalUnits,issues:workbook.issues,issueCount:workbook.issueCount},
        variantColumns:workbook.variantColumns,provenanceIndex:workbook.provenanceIndex,problemsIndex:workbook.problemsIndex}:{}),
      ...(!workbook?worksheetCoverage(parsedWorkbook.sheets,sheetIndex):{}),
      ignoredColumns:proposal.ignoredColumns,sheetCount:parsedWorkbook.sheets.length,existingStockRows:validated.summary.existingStockRows,
      unmappedNumericColumns:unmappedNumeric,confirmCatalogOnly:false,proposedLocations,...(input.importMode?{importMode:input.importMode}:{})},trackingModel:{mode:'per-row'},
    locationMappings:{},defaultLocationId:validated.defaultLocationId,recordsDetected:streaming?sheet.rows.length:validated.summary.total,
    recordsValid:validated.summary.valid,recordsInvalid:validated.summary.invalid,
    warnings:[...(parsedWorkbook.encodingNote?[parsedWorkbook.encodingNote]:[]),...(parsedWorkbook.sheets.length>1&&!workbook?[`Only “${sheet.name}” was interpreted. The other ${parsedWorkbook.sheets.length-1} sheets have not been linked or imported; review the complete workbook before approval.`]:[]),
      ...previewWarnings(validated.summary,{hasQuantity:proposal.mappings.quantity!==undefined,
      hasIdentity:proposal.mappings.name!==undefined||proposal.mappings.code!==undefined,unmappedNumeric,packWithoutSupplier:proposal.mappings.unitsPerCase!==undefined&&proposal.mappings.supplierName===undefined})],
    conflicts:validated.conflicts,assumptions:proposal.assumptions || [],approvalStatus:'AWAITING_APPROVAL',
    status:'READY',planVersion:1,createdAt:at};
  const trackingSummary=require('./tracking-review').tracker(plan.fieldMappings);
  if(trackingSummary&&!streaming){trackingSummary.add(validated.rows);plan.transformations.trackingSummary=trackingSummary.finish(plan);}
  plan.integrityHash=integrityFor(plan,validated.rows);
  await database.transaction(async(client)=>{
    if(handwriting)await require('./handwritten-table').authorize(client,ctx);
    if(reuse){
      const current=await columnMapping.match(client,ctx.workspaceId,layout);
      if(!await columnMapping.automatic(client,ctx.workspaceId)||current?.source!==template.source)
        throw new ValidationError('The approved mapping or the authority to apply it changed while reading this file. Read the original file again.');
    }
    if(columnReview?.state==='automatic'){
      const now=await columnMapping.authority(client,ctx.workspaceId);
      if(!now?.automatic)throw new ValidationError('The authority to map these columns changed while reading this file. Read the original file again.');
      await require('../operations/postgres-security-audit').record(client,ctx,{action:'Import columns mapped by StockChief',reference:plan.id,
        after:{mappings:plan.fieldMappings,columns:columnReview.columns.map(c=>({name:c.name,field:c.field,how:c.how}))}});
    }
    // Keep paged validation on bounded index plans even before fresh catalogue statistics settle.
    await bulkPlanning(client);
    await client.query(`INSERT INTO import_plans(id,workspace_id,created_by_user_id,source_name,source_kind,source_hash,
      source_bytes,detected_type,sheet_name,sheet_index,source_columns,field_mappings,transformations,tracking_model,
      location_mappings,default_location_id,records_detected,records_valid,records_invalid,warnings,conflicts,assumptions,
      approval_status,status,plan_version,integrity_hash,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`,
    [plan.id,ctx.workspaceId,ctx.actorId,plan.sourceName,plan.sourceKind,plan.sourceHash,plan.sourceBytes,
      plan.detectedType,plan.sheetName,plan.sheetIndex,JSON.stringify(plan.sourceColumns),JSON.stringify(plan.fieldMappings),
      JSON.stringify(plan.transformations),JSON.stringify(plan.trackingModel),'{}',plan.defaultLocationId,
      plan.recordsDetected,plan.recordsValid,plan.recordsInvalid,JSON.stringify(plan.warnings),JSON.stringify(plan.conflicts),
      JSON.stringify(plan.assumptions),plan.approvalStatus,plan.status,1,plan.integrityHash,at]);
    await client.query(`INSERT INTO import_source_snapshots(import_id,workspace_id,source_hash,source_content)
      VALUES($1,$2,$3,$4)`,[plan.id,ctx.workspaceId,sourceHash,bytes]);
    const executionIdentities=require('./postgres-execution-identities');
    const identityKeys=executionIdentities.keyer(scratch?scratch.map('execution-product-keys'):new Map());
    if(!streaming){await rowStore.insert(client,ctx.workspaceId,plan.id,validated.rows,at);await executionIdentities.insertPage(client,ctx,plan,validated.rows,{productKey,variantKey,keys:identityKeys});await executionIdentities.mark(client,ctx,plan);await input.onProgress?.({stage:'saving',processedRows:validated.rows.length,totalRows:validated.rows.length});await input.beforeCommit?.(client,plan);return;}
    const hash=integrityStream(plan),summary={...validated.summary},conflicts=new Map(),analysisBatchSize=sheet.rows.length>=5000?2000:500;
    // The database saves one batch while this process checks the next. Taking turns
    // left each idle half the time: checking is about a third of a live preview.
    // Queries still run one at a time and in their original order on this one
    // connection (`serial`), and checking yields between slices so the next queued
    // query is sent the moment the previous one finishes.
    let tail=Promise.resolve(),saving=null;
    const serial=work=>{const next=tail.then(work);tail=next.catch(()=>{});return next;};
    const yieldTurn=()=>new Promise(resolve=>setImmediate(resolve));
    // Location answers and the default accounting currency belong to this
    // one preview. Execution rechecks live stock, authority, prices and books.
    // Other source facts are read only when a mapped column needs them.
    const contextFor=rows=>serial(()=>workspaceContext(client,ctx.workspaceId,{...scopeRows(rows),shared:validationContext}));
    let nextContext=contextFor(sheet.rows.slice(0,analysisBatchSize));
    for(let start=0;start<sheet.rows.length;start+=analysisBatchSize){
      const sourceRows=sheet.rows.slice(start,start+analysisBatchSize),batchContext=await nextContext,batchRows=[];
      for(let part=0;part<sourceRows.length;part+=500){
        const batch=validateRows({...sheet,rows:sourceRows.slice(part,part+500)},proposal.mappings,proposal,
          {...batchContext,locations:validationContext.locations,locationByName:validationContext.locationByName,validationState:validationContext.validationState},input);
        trackingSummary?.add(batch.rows);
        for(const row of batch.rows){hash.append(row);batchRows.push(row);}
        for(const key of Object.keys(summary))summary[key]=addExact(summary[key],batch.summary[key]);
        for(const c of batch.conflicts)conflicts.set(c.text,{...c,count:(conflicts.get(c.text)?.count||0)+c.count});
        await yieldTurn();
      }
      if(saving)await saving;
      const following=sheet.rows.slice(start+analysisBatchSize,start+2*analysisBatchSize),processedRows=Math.min(start+analysisBatchSize,sheet.rows.length);
      if(following.length)nextContext=contextFor(following);
      saving=serial(async()=>{
        await rowStore.insert(client,ctx.workspaceId,plan.id,batchRows,at);
        await executionIdentities.insertPage(client,ctx,plan,batchRows,{productKey,variantKey,keys:identityKeys});
        await input.onProgress?.({stage:'saving',processedRows,totalRows:sheet.rows.length});
      });
      // Its failure is reported where it is awaited, never as an unhandled rejection.
      saving.catch(()=>{});
    }
    if(saving)await saving;
    plan.integrityHash=hash.finish();plan.recordsValid=summary.valid;plan.recordsInvalid=summary.invalid;plan.conflicts=[...conflicts.values()];
    plan.transformations.existingStockRows=summary.existingStockRows;
    if(trackingSummary)plan.transformations.trackingSummary=trackingSummary.finish(plan);
    plan.warnings=previewWarnings(summary,{hasQuantity:proposal.mappings.quantity!==undefined,
      hasIdentity:proposal.mappings.name!==undefined||proposal.mappings.code!==undefined,unmappedNumeric,packWithoutSupplier:proposal.mappings.unitsPerCase!==undefined&&proposal.mappings.supplierName===undefined});
    await client.query(`UPDATE import_plans SET records_valid=$3,records_invalid=$4,warnings=$5,conflicts=$6,integrity_hash=$7,transformations=$8::jsonb WHERE workspace_id=$1 AND id=$2`,
      [ctx.workspaceId,plan.id,plan.recordsValid,plan.recordsInvalid,JSON.stringify(plan.warnings),JSON.stringify(plan.conflicts),plan.integrityHash,JSON.stringify(plan.transformations)]);
    await executionIdentities.mark(client,ctx,plan);
    const storage=require('../commercial/storage-capacity');await storage.reserve(client,ctx.workspaceId,'preview:'+plan.id,storage.previewBytes(bytes.length,plan.recordsDetected),{finished:true});
    await input.beforeCommit?.(client,plan);
  },{isolation:input.sourceJobId?'READ COMMITTED':'SERIALIZABLE'});
  return get(database,ctx.workspaceId,plan.id);
  }finally{scratch?.close();}
}

async function repairSupplierPreview(database,workspaceId,id,plan,mappings){
  await database.transaction(async(client)=>{
    const saved=(await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',
      [workspaceId,id])).rows[0];
    if(!saved||saved.status!=='READY'||json(saved.transformations,{}).dataset==='suppliers')return;
    const raw=(await client.query(`SELECT * FROM import_rows WHERE workspace_id=$1 AND import_id=$2
      ORDER BY row_number,id FOR UPDATE`,[workspaceId,id])).rows.map(hydrateRow);
    const sheet={rows:raw.map((row)=>({sourceRow:row.rowNumber,cells:row.raw}))};
    const existing=(await client.query('SELECT name FROM suppliers WHERE workspace_id=$1',[workspaceId])).rows;
    const converted=supplierDataset.validate(sheet,mappings,existing.map((row)=>row.name));
    const valid=converted.filter((row)=>row.status==='VALID').length;
    const revised={...plan,fieldMappings:mappings,detectedType:'unknown',defaultLocationId:null,
      recordsValid:valid,recordsInvalid:converted.length-valid,transformations:{dataset:'suppliers'},
      planVersion:plan.planVersion+1};
    revised.integrityHash=integrityFor(revised,converted);
    await client.query(`UPDATE import_plans SET field_mappings=$3::jsonb,transformations=$4::jsonb,
      detected_type='unknown',default_location_id=NULL,records_valid=$5,records_invalid=$6,
      warnings=$7::jsonb,approval_status='AWAITING_APPROVAL',approved_by_user_id=NULL,approved_at=NULL,
      plan_version=$8,integrity_hash=$9 WHERE workspace_id=$1 AND id=$2`,
    [workspaceId,id,JSON.stringify(mappings),JSON.stringify(revised.transformations),valid,revised.recordsInvalid,
      JSON.stringify(valid===converted.length?[]:[`${revised.recordsInvalid} supplier row(s) need correction or already exist.`]),
      revised.planVersion,revised.integrityHash]);
    for(let i=0;i<raw.length;i++)await client.query(`UPDATE import_rows SET parsed=$3::jsonb,status=$4,
      problems=$5::jsonb,location_id=NULL,quantity=NULL WHERE workspace_id=$1 AND id=$2`,
    [workspaceId,raw[i].id,JSON.stringify(converted[i].parsed),converted[i].status,
      JSON.stringify(converted[i].problems)]);
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function get(database, workspaceId, id) {
  const result=await database.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2',[workspaceId,id]);
  if(!result.rows.length)throw new NotFoundError('That import could not be found.');
  return hydratePlan(result.rows[0]);
}

// Legacy preview conversion invalidates approval and requires row locks.
// It belongs to an authorized mutation, never viewing an import or agent read.
async function getForMutation(database,workspaceId,id){
  const plan=await get(database,workspaceId,id);
  const supplierMapping=plan.status==='READY'&&!plan.transformations.dataset
    &&!plan.isExpired?supplierDataset.classify(plan.sourceColumns):null;
  if(supplierMapping){await repairSupplierPreview(database,workspaceId,id,plan,supplierMapping);
    return hydratePlan((await database.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2',
      [workspaceId,id])).rows[0]);}
  return plan;
}

async function list(database, workspaceId, limit=10) {
  const result=await database.query(`SELECT * FROM import_plans WHERE workspace_id=$1
    ORDER BY created_at DESC,id DESC LIMIT $2`,[workspaceId,Math.min(100,Math.max(1,limit))]);
  return result.rows.map(hydratePlan);
}

async function rowsFor(database, workspaceId, importId, input={}) {
  const values=[workspaceId,importId];
  let status='';
  if(input.status){values.push(input.status);status=` AND status=$${values.length}`;}
  values.push(Math.min(500,Math.max(1,Number(input.limit)||50)),Math.max(0,Number(input.offset)||0));
  const result=await database.query(`SELECT * FROM import_rows WHERE workspace_id=$1 AND import_id=$2${status}
    ORDER BY row_number,id LIMIT $${values.length-1} OFFSET $${values.length}`,values);
  return result.rows.map(hydrateRow);
}

async function counts(database, workspaceId, importId) {
  const result=await database.query(`SELECT status,COUNT(*) AS count FROM import_rows
    WHERE workspace_id=$1 AND import_id=$2 GROUP BY status`,[workspaceId,importId]);
  return Object.fromEntries(result.rows.map((row)=>[row.status,Number(row.count)]));
}

async function duplicates(database, workspaceId, plan) {
  const result=await database.query(`SELECT p.id,p.source_name,p.completed_at,p.created_at FROM import_plans p
    WHERE p.workspace_id=$1 AND p.source_hash=$2 AND p.id<>$3 AND p.status='SUCCEEDED' AND p.records_invalid=0
    ORDER BY COALESCE(p.completed_at,p.created_at) DESC`,[workspaceId,plan.sourceHash,plan.id]);
  return result.rows;
}

async function revise(database,ctx,id,input={},options={}){
  await assertOperator(database,ctx);
  await getForMutation(database,ctx.workspaceId,id);
  if((await database.query(`SELECT 1 FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.revise-preview' AND payload->>'planId'=$2 AND status IN ('PENDING','RUNNING','RETRY') AND id<>$3 LIMIT 1`,[ctx.workspaceId,id,options.jobId||''])).rows.length)
    throw new ValidationError('A saved preview update is still running. Wait for its result before changing this preview again.');
  return database.transaction(async(client)=>{
    await bulkPlanning(client);
    const saved=(await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',
      [ctx.workspaceId,id])).rows[0];
    if(!saved)throw new NotFoundError('That import could not be found.');
    if((saved.apply_checkpoint?.cataloguePrepared||saved.apply_checkpoint?.catalogueStarted))throw new ValidationError('This approved import has started. Continue its saved progress; its recorded batches cannot be rewritten by changing the preview.');
    const plan=hydratePlan(saved);
    await require('./agent-catalog-intake').assertNotReceiving(client,ctx,plan,{reviewOnly:true});
    if(input.columnSource){
      const verified=await require('./agent-column-mapping').verify(client,ctx,plan,{source:input.columnSource,integrityHash:input.expectedHash});
      if(stable(input.fieldMappings)!==stable(verified.mappings))throw new ValidationError('The proposed fields differ from the approved source.');
    }
    if(input.importMode!==undefined&&!['set','add'].includes(input.importMode))throw new ValidationError('Choose whether the file sets on-hand quantities or receives additional stock.');
    if(plan.status!=='READY'||plan.approvalStatus!=='AWAITING_APPROVAL')
      throw new ValidationError('Only an unapproved preview can be corrected.');
    if(plan.integrityHash!==input.expectedHash)throw new ValidationError('The preview changed. Review it before correcting rows.');
    if((await client.query(`SELECT 1 FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.revise-preview' AND payload->>'planId'=$2 AND status IN ('PENDING','RUNNING','RETRY') AND id<>$3 LIMIT 1`,[ctx.workspaceId,id,options.jobId||''])).rows.length)
      throw new ValidationError('A saved preview update is still running. Wait for its result before changing this preview again.');
    if(plan.transformations.dataset==='suppliers'){
      if(input.confirmWorksheetScope!==true)throw new ValidationError('This is a supplier directory, not an inventory catalog. Review supplier rows on the preview.');
      const revised={...plan,transformations:{...plan.transformations,worksheetScope:confirmWorksheetScope(plan,ctx,input)},planVersion:plan.planVersion+1},hash=integrityStream(revised);
      let lastRow=0,lastId='';
      let processedRows=0;
      for(;;){const rows=(await client.query('SELECT * FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND (row_number,id)>($3::bigint,$4::text) ORDER BY row_number,id LIMIT 500',[ctx.workspaceId,id,lastRow,lastId])).rows.map(hydrateRow);if(!rows.length)break;for(const row of rows)hash.append(row);lastRow=rows.at(-1).rowNumber;lastId=rows.at(-1).id;processedRows+=rows.length;await options.onProgress?.({processedRows,totalRows:plan.recordsDetected,stage:'checking'});}
      revised.integrityHash=hash.finish();
      await client.query('UPDATE import_plans SET transformations=$3::jsonb,plan_version=$4,integrity_hash=$5 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id,JSON.stringify(revised.transformations),revised.planVersion,revised.integrityHash]);await options.beforeCommit?.(client,revised);return revised;
    }
    let fieldMappings=plan.fieldMappings;
    if(input.fieldMappings!==undefined){
      const sourceIndexes=new Set(plan.sourceColumns.map((column)=>column.index));
      const entries=Object.entries(input.fieldMappings);
      if(entries.some(([field,index])=>!fields.FIELD_IDS.includes(field)||!sourceIndexes.has(index))||
        new Set(entries.map(([,index])=>index)).size!==entries.length)
        throw new ValidationError('Each registered import field must map to one source column, and each column may have only one meaning.');
      fieldMappings=Object.fromEntries(entries);
      if(fieldMappings.name===undefined&&fieldMappings.code===undefined)
        throw new ValidationError('Map a product name or SKU before recalculating this preview.');
    }
    const independentImagePages=visualSource(plan)&&plan.transformations.workbook?.contract?.kind==='independent_tables';
    if(plan.transformations.workbook&&(fieldMappings.quantity!==plan.fieldMappings.quantity||fieldMappings.location!==plan.fieldMappings.location||!independentImagePages&&Object.keys(input.quantityOverrides||{}).length))
      throw new ValidationError('Correct quantities or location columns in the source workbook and prepare a new preview so the physical totals can be checked again.');
    const detectedType=fields.detectType(fieldMappings);
    const grouping=input.productGrouping===undefined?plan.transformations.productGrouping:input.productGrouping;
    productGrouping.validate(grouping,fieldMappings);
    if(detectedType==='unknown')throw new ValidationError('The selected columns do not identify products.');
    const allowedLocations=new Set([...plan.conflicts.map((entry)=>entry.text),...(plan.transformations.proposedLocations||[]).map(row=>row.source)]);
    const locationMappings={...plan.locationMappings};
    for(const [source,value] of Object.entries(input.locationMappings||{})){
      if(!allowedLocations.has(source))throw new ValidationError('That source location is not in this preview.');
      if(value)locationMappings[source]=String(value);
    }
    const mappingChanged=stable(fieldMappings)!==stable(plan.fieldMappings);
    const codeOverrides=mappingChanged?{}:{...(plan.transformations.codeOverrides||{})};
    if(input.codeOverrides!==undefined&&!visualSource(plan))throw new ValidationError('Image identifier corrections belong to an image preview.');
    for(const [number,value] of Object.entries(input.codeOverrides||{})){
      if(!/^\d+$/.test(number)||typeof value!=='string'||value.length>240||!(await client.query('SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=$3',[ctx.workspaceId,id,number])).rows.length)throw new ValidationError('Choose an actual image row and a valid SKU correction.');
      codeOverrides[number]=value.trim();
    }
    const moneyOverrides=mappingChanged?{}:{...(plan.transformations.moneyOverrides||{})};
    if(input.moneyOverrides!==undefined&&!visualSource(plan))throw new ValidationError('Image money corrections belong to an image preview.');
    for(const [number,values] of Object.entries(input.moneyOverrides||{})){
      if(!/^\d+$/.test(number)||!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).some(k=>!['unitCost','sellingPrice'].includes(k)||fieldMappings[k]===undefined)||Object.values(values).some(v=>typeof v!=='string'||v.length>80)||!(await client.query('SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=$3',[ctx.workspaceId,id,number])).rows.length)throw new ValidationError('Choose an actual image row and a valid money correction.');
      moneyOverrides[number]={...(moneyOverrides[number]||{}),...values};
    }
    const imageCellOverrides={...(plan.transformations.imageCellOverrides||{})},changedReadingRows=[];
    if(input.imageCellOverrides!==undefined&&!visualSource(plan))throw new ValidationError('Image cell corrections belong to a saved image reading.');
    const updates=Object.entries(input.imageCellOverrides||{});if(updates.length>500)throw new ValidationError('Review up to 500 source rows in one saved correction.');
    if(updates.length){const actual=new Set((await client.query("SELECT row_number::text n FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=ANY($3::bigint[]) AND status<>'EXCLUDED'",[ctx.workspaceId,id,updates.map(([number])=>{if(!/^\d+$/.test(number))throw new ValidationError('Choose an actual source row.');return number;})])).rows.map(r=>r.n));
      for(const [number,values] of updates){if(!actual.has(number)||!values||typeof values!=='object'||Array.isArray(values)||Object.entries(values).some(([index,value])=>!/^\d+$/.test(index)||!plan.sourceColumns.some(c=>c.index===Number(index))||typeof value!=='string'||value.length>2000))throw new ValidationError('Choose existing source cells and corrections up to 2,000 characters.');
        const next={...(imageCellOverrides[number]||{}),...values};if(stable(next)!==stable(imageCellOverrides[number]||{}))changedReadingRows.push(Number(number));imageCellOverrides[number]=next;}
    }
    const imageReviewedRows=new Set(mappingChanged?[]:plan.transformations.imageReviewedRows||[]);for(const number of changedReadingRows)imageReviewedRows.delete(number);
    if(input.confirmImageReading===true&&input.reviewedRowNumbers!==undefined){
      if(!Array.isArray(input.reviewedRowNumbers)||!input.reviewedRowNumbers.length||input.reviewedRowNumbers.some(n=>!/^\d+$/.test(String(n))))
        throw new ValidationError('Review the image rows shown on this page before confirming.');
      const actual=(await client.query(`SELECT row_number FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=ANY($3::bigint[])`,[ctx.workspaceId,id,input.reviewedRowNumbers])).rows;
      if(actual.length!==new Set(input.reviewedRowNumbers.map(Number)).size)throw new ValidationError('The reviewed rows must belong to this image preview.');
      for(const row of actual)imageReviewedRows.add(Number(row.row_number));
    }
    const unreviewed=visualSource(plan)&&imageReviewedRows.size?(await client.query(`SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND status<>'EXCLUDED' AND NOT(row_number=ANY($3::bigint[])) LIMIT 1`,[ctx.workspaceId,id,[...imageReviewedRows]])).rows.length>0:true;
    const imageReadingConfirmed=visualSource(plan)&&(!mappingChanged&&!changedReadingRows.length&&plan.transformations.imageReadingConfirmed===true||input.confirmImageReading===true&&input.reviewedRowNumbers===undefined||!unreviewed);
    const documentRowRoles=mappingChanged?{}:{...(plan.transformations.documentRowRoles||{})};
    for(const [number,value] of Object.entries(input.documentRowRoles||{})){if(!/^\d+$/.test(number)||!['product','document'].includes(value)||!(await client.query('SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=$3',[ctx.workspaceId,id,number])).rows.length)throw new ValidationError('Choose a source row and whether it is a product or document information.');documentRowRoles[number]=value;}
    const quantityOverrides=mappingChanged?{}:{...(plan.transformations.quantityOverrides||{})};
    for(const [number,value] of Object.entries(input.quantityOverrides||{})){
      if(!/^\d+$/.test(number)||!(await client.query('SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND row_number=$3',[ctx.workspaceId,id,number])).rows.length)
        throw new ValidationError('That row is not in this preview.');
      if(String(value).trim())quantityOverrides[number]=String(value).trim();
    }
    let trackingReview=mappingChanged?null:plan.transformations.trackingReview;
    if(input.trackingReview!==undefined){
      const choices=input.trackingReview;
      if(!choices||typeof choices!=='object'||Array.isArray(choices)||Object.keys(choices).some(k=>!['serial','lot'].includes(k))||
        Object.values(choices).some(v=>!['source','quantity'].includes(v)))throw new ValidationError('Choose how to handle each tracking requirement in this preview.');
      for(const [mode,flagField,identifier] of [['serial','serialTracked','serial'],['lot','lotTracked','lotCode']]){
        if(choices[mode]==='quantity'&&(fieldMappings[flagField]===undefined||fieldMappings[identifier]!==undefined))
          throw new ValidationError('Actual serial or lot identifiers cannot be discarded through a tracking-flag confirmation.');
      }
      if(input.confirmTrackingChange!==true&&Object.values(choices).includes('quantity'))
        throw new ValidationError('Confirm that the selected tracking flags do not apply before preparing quantity-only stock.');
      if(require('./preview-revision-input').unchangedTracking(plan,input))return {...plan,revisionUnchanged:true};
      trackingReview={serial:choices.serial||'source',lot:choices.lot||'source',confirmedBy:ctx.actorId,confirmedAt:nowIso()};
    }
    await options.onProgress?.({processedRows:0,totalRows:plan.recordsDetected,stage:'checking'});
    const context=await workspaceContext(client,ctx.workspaceId,{sourceHash:plan.sourceHash,includePositions:false,codes:[],rowNumbers:[],supplierNames:[]});
    const scratch=plan.recordsDetected>5000?require('./validation-scratch').create():null;
    if(scratch)context.validationState=scratch.state;
    try{
    if(Object.values(locationMappings).some((value)=>!context.locations.some((row)=>row.id===value)))
      throw new ValidationError('Choose a location in this inventory for each correction.');
    const defaultLocationId=input.defaultLocationId===undefined
      ?plan.defaultLocationId:String(input.defaultLocationId||'');
    if(defaultLocationId&&!context.locations.some((row)=>row.id===defaultLocationId))
      throw new ValidationError('Choose a location in this inventory for this stock.');
    const axisNames=Object.fromEntries(fields.VARIANT_FIELDS.filter((field)=>fieldMappings[field]!==undefined)
      .map((field)=>[field,plan.sourceColumns.find((column)=>column.index===fieldMappings[field])?.name||field]));
    // Location labels are distinct source facts, not the entire (potentially
    // very large) row set. Row validation and updates below use bounded pages.
    const locationFacts=fieldMappings.location===undefined?[]:(await client.query(`SELECT DISTINCT raw::jsonb ->> $3::int AS value FROM import_rows WHERE workspace_id=$1 AND import_id=$2`,[ctx.workspaceId,id,fieldMappings.location])).rows;
    const locationSheet={columns:plan.sourceColumns,rows:locationFacts.map(row=>({cells:{[fieldMappings.location]:row.value}}))};
    const proposedLocations=plannedLocations.proposals(locationSheet,fieldMappings,context,{locationMappings,
      proposedLocations:{...Object.fromEntries((plan.transformations.proposedLocations||[]).map(row=>[row.source,row])),...(input.proposedLocations||{})}});
    let unmappedNumeric=[];
    if(fieldMappings.quantity===undefined){
      const candidates=plan.sourceColumns.filter(column=>!Object.values(fieldMappings).includes(column.index)).map(column=>({...column,filled:0,numeric:0}));let lastRow=0,lastId='';
      for(;;){const page=(await client.query('SELECT id,row_number,raw FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND (row_number,id)>($3::bigint,$4::text) ORDER BY row_number,id LIMIT 500',[ctx.workspaceId,id,lastRow,lastId])).rows;if(!page.length)break;
        const rows=page.map(row=>({cells:json(row.raw,[])}));for(const column of candidates){const p=fields.profileColumn(rows,column.index);column.filled+=p.filled;column.numeric+=Math.round(p.filled*p.numericRate);}lastRow=Number(page.at(-1).row_number);lastId=page.at(-1).id;}
      unmappedNumeric=candidates.filter(c=>c.filled>0&&c.numeric/c.filled>=0.8).map(c=>c.name);
    }
    const confirmCatalogOnly=fieldMappings.quantity===undefined&&(input.confirmCatalogOnly===true||input.confirmCatalogOnly===undefined&&!mappingChanged&&plan.transformations.confirmCatalogOnly===true);
    const columnReview=require('./agent-column-mapping').afterChange(plan.transformations.columnReview,fieldMappings,{confirmed:input.confirmColumns===true,actorId:ctx.actorId});
    const worksheetScope=confirmWorksheetScope(plan,ctx,input);
    const revised={...plan,fieldMappings,detectedType,locationMappings,defaultLocationId,
      transformations:{...plan.transformations,axisNames,quantityOverrides,documentRowRoles,...(grouping!==undefined?{productGrouping:grouping}:{}),
        ...(worksheetScope?{worksheetScope}:{}),
        ...(visualSource(plan)?{codeOverrides,moneyOverrides,imageCellOverrides,imageReviewedRows:[...imageReviewedRows],imageReadingConfirmed,imageReadingConfirmedBy:imageReadingConfirmed?ctx.actorId:null}:{}),
        ...(trackingReview?{trackingReview}:{}),
        unmappedNumericColumns:unmappedNumeric,confirmCatalogOnly,proposedLocations,...(columnReview?{columnReview}:{}),
        allowPartialImport:input.allowPartialImport===undefined?Boolean(plan.transformations.allowPartialImport):input.allowPartialImport===true},
      planVersion:plan.planVersion+1};
    if(input.importMode!==undefined)revised.transformations.importMode=input.importMode;
    if(!trackingReview)delete revised.transformations.trackingReview;
    let variantBases=mappingChanged?[]:plan.transformations.variantBases||[];
    if((mappingChanged||stable(codeOverrides)!==stable(plan.transformations.codeOverrides||{})||!Object.hasOwn(plan.transformations,'variantBases'))&&(plan.transformations.variantColumns?.length||fields.VARIANT_FIELDS.some(f=>fieldMappings[f]!==undefined))){
      const identities=require('./source-identity').accumulator(fieldMappings,{axisNames,variantColumns:plan.transformations.variantColumns},{codeOverrides,boundedIdentity:plan.recordsDetected>5000});
      try{
      let lastRow=0,lastId='';
      for(;;){const page=(await client.query('SELECT id,row_number,raw FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND (row_number,id)>($3::bigint,$4::text) ORDER BY row_number,id LIMIT 500',[ctx.workspaceId,id,lastRow,lastId])).rows;if(!page.length)break;
        identities.add(page.map(r=>({sourceRow:Number(r.row_number),cells:json(r.raw,[])})));lastRow=Number(page.at(-1).row_number);lastId=page.at(-1).id;}
      variantBases=identities.finish();
      }finally{identities.close?.();}
    }
    revised.transformations.variantBases=variantBases;
    const executionIdentities=require('./postgres-execution-identities'),sourceIdentity=require('./source-identity');
    const identityKeys=executionIdentities.keyer(scratch?scratch.map('execution-product-keys'):new Map());
    const hash=integrityStream(revised),summary={total:0,valid:0,invalid:0,units:0,unvaluedUnits:0,valuedMinor:0,sourceCostWithoutStock:0,existingStockRows:0},conflicts=new Map(),trackingSummary=require('./tracking-review').tracker(fieldMappings);
    let lastRow=0,lastId='';
    for(;;){
      const current=(await client.query(`SELECT * FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND (row_number,id)>($3::bigint,$4::text) ORDER BY row_number,id LIMIT 500 FOR UPDATE`,[ctx.workspaceId,id,lastRow,lastId])).rows.map(hydrateRow);
      if(!current.length)break;
      const sourceRows=current.map(row=>readingCells({cells:row.raw,sourceRow:row.rowNumber,problems:visualSource(plan)&&!imageReadingConfirmed?row.problems.filter(p=>['image_identity_uncertain','image_money_uncertain'].includes(p.code)):[]},imageCellOverrides));
      const rowProposal={detectedType,axisNames,variantBases,variantColumns:plan.transformations.variantColumns,provenanceIndex:plan.transformations.provenanceIndex,problemsIndex:plan.transformations.problemsIndex,locationComponents:Boolean(plan.transformations.workbook?.contract?.stock?.locations?.length),trackingReview};
      const batchContext=await workspaceContext(client,ctx.workspaceId,{sourceHash:plan.sourceHash,includePositions:revised.transformations.importMode!=='add',rowNumbers:sourceRows.map(r=>r.sourceRow),
        supplierNames:sourceRows.map(r=>textCell(r,fieldMappings.supplierName).toLowerCase()).filter(Boolean),
        codes:sourceRows.flatMap(r=>{const code=Object.hasOwn(codeOverrides,r.sourceRow)?codeOverrides[r.sourceRow]:textCell(r,fieldMappings.code);return code?[code,sourceIdentity.derived(code,sourceIdentity.options(r,fieldMappings,rowProposal))]:[];})});
      batchContext.validationState=context.validationState;
      const validated=validateRows({columns:plan.sourceColumns,rows:sourceRows},fieldMappings,
        rowProposal,plannedLocations.withProposals(batchContext,proposedLocations),
          {defaultLocationId,locationMappings,quantityOverrides,codeOverrides,moneyOverrides,imageCellOverrides,documentRowRoles,productGrouping:grouping,handwritingDelivery:plan.transformations.handwriting?.purpose==='delivery',imageSource:visualSource(plan),imageReadingConfirmed,imageReviewedRows,confirmCatalogOnly,importMode:revised.transformations.importMode});
      for(const row of validated.rows)hash.append(row);
      trackingSummary?.add(validated.rows);
      for(const key of Object.keys(summary))summary[key]=addExact(summary[key],validated.summary[key]);
      for(const conflict of validated.conflicts)conflicts.set(conflict.text,(conflicts.get(conflict.text)||0)+conflict.count);
      await rowStore.revise(client,ctx.workspaceId,id,current,validated.rows);
      const savedIds=new Map(current.map(r=>[r.rowNumber,r.id]));
      await executionIdentities.insertPage(client,ctx,revised,validated.rows.map(r=>({...r,id:savedIds.get(r.rowNumber)})),{productKey,variantKey,keys:identityKeys},{replace:true});
      lastRow=current.at(-1).rowNumber;lastId=current.at(-1).id;
      await options.onProgress?.({processedRows:summary.total,totalRows:plan.recordsDetected,stage:'checking'});
    }
    revised.integrityHash=hash.finish();revised.recordsValid=summary.valid;revised.recordsInvalid=summary.invalid;
    revised.transformations.existingStockRows=summary.existingStockRows;
    if(trackingSummary)revised.transformations.trackingSummary=trackingSummary.finish(revised);else delete revised.transformations.trackingSummary;
    revised.warnings=previewWarnings(summary,{hasQuantity:fieldMappings.quantity!==undefined,hasIdentity:fieldMappings.name!==undefined||fieldMappings.code!==undefined,unmappedNumeric,packWithoutSupplier:fieldMappings.unitsPerCase!==undefined&&fieldMappings.supplierName===undefined});
    revised.conflicts=[...conflicts].map(([text,count])=>({kind:'unknown_location',text,count}));
    await client.query(`UPDATE import_plans SET location_mappings=$3::jsonb,transformations=$4::jsonb,
      records_valid=$5,records_invalid=$6,warnings=$7::jsonb,conflicts=$8::jsonb,
      plan_version=$9,integrity_hash=$10,field_mappings=$11::jsonb,detected_type=$12,
      default_location_id=$13
      WHERE workspace_id=$1 AND id=$2`,
    [ctx.workspaceId,id,JSON.stringify(locationMappings),JSON.stringify(revised.transformations),
      revised.recordsValid,revised.recordsInvalid,JSON.stringify(revised.warnings),JSON.stringify(revised.conflicts),
      revised.planVersion,revised.integrityHash,JSON.stringify(fieldMappings),detectedType,defaultLocationId||null]);
    await executionIdentities.mark(client,ctx,revised);
    if(input.confirmColumns===true&&plan.transformations.columnReview)await require('../operations/postgres-security-audit').record(client,ctx,{action:'Import columns confirmed',reference:id,
      before:{state:plan.transformations.columnReview.state,mappings:plan.fieldMappings},after:{state:'confirmed',mappings:fieldMappings}});
    await options.beforeCommit?.(client,revised);
    return revised;
    }finally{scratch?.close();}
  // The plan lock freezes this preview until commit. A queued revision also
  // fences its job receipt in that transaction; READ COMMITTED lets it check
  // the current renewed lease rather than an obsolete transaction snapshot.
  // Stock and financial effects still use their separate approved execution.
  },{isolation:options.jobId?'READ COMMITTED':'SERIALIZABLE',retrySafe:true,...(options.jobId?{retries:0}:{})});
}

async function approve(database, ctx, id, expectedHash) {
  await assertOperator(database,ctx);
  await getForMutation(database,ctx.workspaceId,id);
  if((await database.query(`SELECT 1 FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.revise-preview' AND payload->>'planId'=$2 AND status IN ('PENDING','RUNNING','RETRY') LIMIT 1`,[ctx.workspaceId,id])).rows.length)
    throw new ValidationError('The preview is being updated. Review the finished result before approving it.');
  return database.transaction(async(client)=>{
    const result=await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,id]);
    if(!result.rows.length)throw new NotFoundError('That import could not be found.');
    const plan=hydratePlan(result.rows[0]);
    if(plan.transformations.handwriting)await require('../commercial/agent-plan').requireWorkspaceJob(client,ctx.workspaceId,139,'draft');
    await require('./agent-catalog-intake').assertNotReceiving(client,ctx,plan);
    if(plan.transformations.importMode==='set')await require('./physical-count-sources').sourceFence(client,ctx,plan.sourceHash,{legacy:true});
    if((await client.query(`SELECT 1 FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.revise-preview' AND payload->>'planId'=$2 AND status IN ('PENDING','RUNNING','RETRY') LIMIT 1`,[ctx.workspaceId,id])).rows.length)
      throw new ValidationError('The preview is being updated. Review the finished result before approving it.');
    if(!plan.transformations.dataset&&supplierDataset.classify(plan.sourceColumns))
      throw new ValidationError('This is a supplier directory. Reopen its preview so StockChief can safely classify it before approval.');
    if(plan.isExpired)throw new ValidationError('This preview is more than 24 hours old. Read the source again before importing.');
    if(plan.integrityHash!==expectedHash)throw new ValidationError('The preview changed. Review the current rows before approving.');
    const requirements=require('./approval-review').planRequirements(plan);
    const unanswered=requirements.find(step=>!['rows','empty'].includes(step.code));
    if(unanswered)throw new ValidationError(unanswered.error);
    if(!plan.recordsValid)throw new ValidationError('There are no valid rows to import.');
    if((await client.query(`SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND status='INVALID' AND problems::jsonb @> '[{"code":"accounting_not_ready"}]'::jsonb LIMIT 1`,[ctx.workspaceId,id])).rows.length)
      throw new ValidationError('Finish Money setup and recheck this file before approving its inventory values. No stock or value was imported.');
    // A required location answer is a plan-level question, even when zero-stock
    // rows happen to be valid. It must never authorize a tiny accidental subset.
    if((await client.query(`SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2
      AND status='INVALID' AND (problems::jsonb @> '[{"code":"no_location"}]'::jsonb OR problems::jsonb @> '[{"code":"unknown_location"}]'::jsonb) LIMIT 1`,[ctx.workspaceId,id])).rows.length)
      throw new ValidationError('Answer where this stock is held and recalculate the preview before approving.');
    const unresolved=requirements.find(step=>['rows','empty'].includes(step.code));
    if(unresolved)throw new ValidationError(unresolved.error);
    if(plan.transformations.dataset!=='suppliers'&&!(result.rows[0].apply_checkpoint?.cataloguePrepared||result.rows[0].apply_checkpoint?.catalogueStarted)){
      const identities=require('./postgres-execution-identities');
      await identities.stage(client,ctx,plan,{productKey,variantKey});
      const counts=await identities.counts(client,ctx,plan);
      const entitlements=require('../commercial/entitlements'),scope=await entitlements.ownerScopeForWorkspace(client,ctx.workspaceId);
      await entitlements.assertMeterCapacity(client,scope,'products',counts.products);
      await entitlements.assertMeterCapacity(client,scope,'active_skus',counts.skus);
    }
    await plannedLocations.assertOwner(client,ctx,plan.transformations.proposedLocations||[]);
    if(plan.transformations.proposedLocations?.length)await require('../entitlements/postgres-service').assertMeterCapacity(client,
      await require('../entitlements/postgres-service').ownerScopeForWorkspace(client,ctx.workspaceId),'locations',plan.transformations.proposedLocations.length);
    if(plan.transformations.dataset!=='suppliers'&&plan.fieldMappings.quantity===undefined&&!plan.transformations.confirmCatalogOnly){
      const sourceRows=(await client.query(`SELECT raw FROM import_rows WHERE workspace_id=$1 AND import_id=$2`,
        [ctx.workspaceId,id])).rows.map((row)=>({cells:json(row.raw,[])}));
      if((await unmappedNumericColumns({columns:plan.sourceColumns,rows:sourceRows},plan.fieldMappings)).length)
        throw new ValidationError('A numeric source column was not mapped. Map the stock quantity or explicitly confirm a catalog-only import first.');
    }
    if((await client.query(`SELECT 1 FROM import_plans WHERE workspace_id=$1 AND source_hash=$2 AND id<>$3
      AND status='SUCCEEDED' AND records_invalid=0 LIMIT 1`,[ctx.workspaceId,plan.sourceHash,id])).rows.length)
      throw new ValidationError('This exact source has already been imported. StockChief will not apply it twice.');
    const storage=require('../commercial/storage-capacity');await storage.reserve(client,ctx.workspaceId,'import:'+id,storage.importBytes(plan));
    const at=nowIso();
    await client.query(`UPDATE import_plans SET approval_status='APPROVED',approved_by_user_id=$3,approved_at=$4
      WHERE workspace_id=$1 AND id=$2`,[ctx.workspaceId,id,ctx.actorId,at]);
    // Job 133: approving a preview whose columns StockChief only proposed is
    // the person's confirmation of those columns.
    if(plan.transformations.columnReview?.state==='confirm'){
      const confirmed=require('./agent-column-mapping').afterChange(plan.transformations.columnReview,plan.fieldMappings,{confirmed:true,actorId:ctx.actorId});
      await client.query("UPDATE import_plans SET transformations=(transformations::jsonb||jsonb_build_object('columnReview',$3::jsonb))::text WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,id,JSON.stringify(confirmed)]);
      await require('../operations/postgres-security-audit').record(client,ctx,{action:'Import columns confirmed',reference:id,before:{state:'confirm'},after:{state:'confirmed',mappings:plan.fieldMappings,withApproval:true}});
      plan.transformations.columnReview=confirmed;
    }
    return {...plan,approvalStatus:'APPROVED',approvedByUserId:ctx.actorId,approvedAt:at};
  },{isolation:'READ COMMITTED'});
}

function productKey(parsed) {
  if(parsed.existingSkuId)return `existing:${parsed.existingSkuId}`;
  if(parsed.productGrouping==='name'&&!parsed.variants.length)return `named:${productGrouping.key(parsed)}`;
  if(parsed.variants.length)return `variants:${parsed.name.toLowerCase()}:${parsed.trackingMode}`;
  if(parsed.code)return `code:${parsed.code.toLowerCase()}`;
  return `name:${parsed.name.toLowerCase()}`;
}

function variantKey(parsed) {
  if(parsed.code||parsed.variants.length)return stable({code:parsed.code?.toLowerCase()||null,
    options:parsed.variants.map(part=>[part.name.toLowerCase(),part.value.toLowerCase()]).sort((a,b)=>a[0].localeCompare(b[0]))});
  return 'default';
}

async function assertSourceClaim(database,ctx,plan){const other=(await database.query(`SELECT id FROM import_plans WHERE workspace_id=$1 AND source_hash=$2 AND id<>$3 AND source_kind=$4 AND sheet_index=$5 AND status='READY' AND approval_status='APPROVED' AND (apply_checkpoint->>'cataloguePrepared'='true' OR apply_checkpoint->>'catalogueStarted'='true') AND COALESCE(transformations::jsonb->>'dataset','inventory')=$6 LIMIT 1`,[ctx.workspaceId,plan.sourceHash,plan.id,plan.sourceKind,plan.sheetIndex,plan.transformations.dataset||'inventory'])).rows[0];if(other)throw new ValidationError('This source already has a saved import in progress. Continue that import instead of creating another copy.',{href:'/imports/'+other.id});}

async function execute(database,ctx,id,options={}){
 await assertOperator(database,ctx);const plan=await getForMutation(database,ctx.workspaceId,id);
 if(plan.status==='SUCCEEDED')return executeUnlocked(database,ctx,id,options);
 // Keep catalogue ownership across durable commits, on the same connection
 // used by each batch. Transaction locks inside a batch are reentrant. This
 // also serializes direct execution calls that bypass the job queue.
 const result=await database.withSessionLock('catalog:'+ctx.workspaceId,locked=>executeUnlocked(locked,ctx,id,options));
 if(result?.busy)throw new ValidationError('Another product update or approved import is already running in this inventory. Open its saved progress and retry when it finishes.',{reason:'catalog_busy'});
 return result;
}

async function executeUnlocked(database, ctx, id, options={}) {
  await assertOperator(database,ctx);
  const plan=await getForMutation(database,ctx.workspaceId,id);
  if(plan.transformations.handwriting)await require('../commercial/agent-plan').requireWorkspaceJob(database,ctx.workspaceId,139,'draft');
  if(plan.approvalStatus!=='APPROVED')throw new ValidationError('Approve the preview before importing it.');
  const previous=(await database.query(`SELECT e.* FROM import_executions e JOIN import_plans p ON p.id=e.import_id
    WHERE e.workspace_id=$1 AND p.source_hash=$2 AND e.status='SUCCEEDED' AND (p.records_invalid=0 OR p.id=$3) ORDER BY e.finished_at DESC LIMIT 1`,
  [ctx.workspaceId,plan.sourceHash,id])).rows[0];
  if(previous)return {duplicate:true,execution:previous,planId:previous.import_id};
  await require('./agent-catalog-intake').check(database,ctx,plan);
  const storage=require('../commercial/storage-capacity');await database.transaction(c=>storage.reserve(c,ctx.workspaceId,'import:'+id,storage.importBytes(plan)),{isolation:'READ COMMITTED'});
  let executionId=newId('impexec');
  if(options.retryExecutionId)await requireRolledBackExecution(database,ctx,plan,options.retryExecutionId);
  const executionKey=`import:${plan.sourceHash}:${plan.integrityHash}${options.retryExecutionId?':retry:'+options.retryExecutionId:''}`;
  const at=nowIso();
  try {
    await database.query(`INSERT INTO import_executions(id,workspace_id,import_id,idempotency_key,executed_by_user_id,
      status,stage,started_at) VALUES($1,$2,$3,$4,$5,'EXECUTING','catalog',$6)`,
    [executionId,ctx.workspaceId,id,executionKey,ctx.actorId,at]);
  } catch(error) {
    if(error.code!=='23505')throw error;
    const replay=(await database.query('SELECT * FROM import_executions WHERE workspace_id=$1 AND idempotency_key=$2',
      [ctx.workspaceId,executionKey])).rows[0];
    if(replay?.status==='EXECUTING'||replay?.status==='FAILED'&&['paused','recovered_after_interruption'].includes(replay.stage)){
      executionId=replay.id;await database.query("UPDATE import_executions SET status='EXECUTING',error_message=NULL,finished_at=NULL WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,executionId]);
    }else return {replayed:true,execution:replay,planId:replay.import_id};
  }
  let result,executionAttempt=0;
  try {
    await assertImportRowCapacity(database,ctx.workspaceId,plan.recordsDetected);
    if(plan.transformations.dataset!=='suppliers')result=await require('./postgres-apply').run(database,ctx,plan,executionId,options,{assertOperator,assertSourceClaim,bulkPlanning,productKey,variantKey});
    else result=await database.transaction(async(client)=>{
      executionAttempt++;
      const locked=(await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',
        [ctx.workspaceId,id])).rows[0];
      if(!locked || locked.approval_status!=='APPROVED' || locked.integrity_hash!==plan.integrityHash)
        throw new ValidationError('The approved import is no longer executable.');
      const publishProgress=(stage,processedRows,preparedRows)=>options.onProgress?.({stage,processedRows,totalRows:plan.recordsValid,attempt:executionAttempt,...(preparedRows===undefined?{}:{preparedRows})});
      publishProgress('preparing',0);
      await bulkPlanning(client);
      const sourceRows=await rowStore.executionRows(client,ctx.workspaceId,id,prepared=>publishProgress('preparing',0,prepared));
      if(sourceRows.length!==plan.recordsValid)throw new ValidationError('The approved row count changed before execution. Recheck the saved preview before importing.');
      if(plan.transformations.dataset==='suppliers'){
        let created=0;
        for(const row of sourceRows){
          await commerce.createSupplierInTransaction(client,ctx,row.parsed);
          await client.query(`UPDATE import_rows SET status='IMPORTED',imported_at=$3
            WHERE workspace_id=$1 AND id=$2`,[ctx.workspaceId,row.id,nowIso()]);
          created++;
          publishProgress('processing',created);
        }
        publishProgress('verifying',created);
        const finishedAt=nowIso();
        const checks=[{name:'Suppliers created',expected:sourceRows.length,observed:created,
          ok:created===sourceRows.length}];
        const verificationId=newId('impverify');
        await client.query(`INSERT INTO import_verifications(id,workspace_id,import_id,execution_id,verified,checks,
          observed,problems,created_at) VALUES($1,$2,$3,$4,1,$5,$6,'[]',$7)`,
        [verificationId,ctx.workspaceId,id,executionId,JSON.stringify(checks),JSON.stringify({suppliersCreated:created}),finishedAt]);
        await client.query(`UPDATE import_executions SET status='SUCCEEDED',stage='verified',
          rows_imported=$2,result=$3,finished_at=$4 WHERE id=$1`,
        [executionId,created,JSON.stringify({verificationId,verified:true,checks}),finishedAt]);
        await client.query(`UPDATE import_plans SET status='SUCCEEDED',completed_at=$3 WHERE workspace_id=$1 AND id=$2`,
          [ctx.workspaceId,id,finishedAt]);
        await require('../commercial/storage-capacity').finish(client,ctx.workspaceId,'import:'+id);
        await options.beforeCommit?.();
        return {executionId,verificationId,verified:true,checks,itemsCreated:0,skusCreated:0,
          rowsImported:created,suppliersCreated:created,units:0};
      }
    },{isolation:'SERIALIZABLE',retrySafe:true});
  } catch(error) {
    if(error instanceof ValidationError)error.retryable=false;
    const cp=(await database.query('SELECT apply_checkpoint FROM import_plans WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id])).rows[0]?.apply_checkpoint||{};
    await database.query(`UPDATE import_executions SET status='FAILED',stage=CASE WHEN $5 THEN 'paused' ELSE 'rolled_back' END,error_message=$2,finished_at=$3,
      result=COALESCE($4,result) WHERE id=$1`,[executionId,String(error.message).slice(0,1000),nowIso(),
      error.details?.checks?JSON.stringify({failedChecks:error.details.checks}):null,Boolean(cp.cataloguePrepared||cp.catalogueStarted)]);
    await database.query(`UPDATE import_plans SET status='READY' WHERE workspace_id=$1 AND id=$2 AND status NOT IN ('CANCELLED','READY') AND approval_status='APPROVED'`,[ctx.workspaceId,id]);
    throw error;
  }
  // Business writes have committed. Keep all advisory work outside the rollback
  // handler so maintenance failures cannot rewrite saved business truth.
  const committedAt=nowIso();let commitReceiptPersisted=true;
  try{await database.query('UPDATE import_executions SET committed_at=$3 WHERE workspace_id=$1 AND id=$2 AND status=\'SUCCEEDED\'',[ctx.workspaceId,result.executionId,committedAt]);}
  catch{commitReceiptPersisted=false;}
  let executionCache={state:'DEFERRED',removed:0};
  if(commitReceiptPersisted)try{executionCache=await require('./postgres-execution-cache').finish(database,ctx,id);}
  catch(error){executionCache={state:'DEFERRED',reason:error.code||error.name};}
  let statistics;
  try{statistics=await require('./postgres-statistics').enqueueAfterImport(database,ctx,id,result);}
  catch(error){statistics={state:'DEFERRED',reason:error.code||error.name};}
  return {...result,committedAt,commitReceiptPersisted,executionCache,statistics};
}

async function approveAndQueue(database,ctx,id,expectedHash){
 return database.transaction(async client=>{
  const scoped={query:(sql,args)=>client.query(sql,args),transaction:fn=>fn(client)};
  const plan=hydratePlan((await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,id])).rows[0]);
  if(!plan)throw new NotFoundError('That import could not be found.');
  if(plan.integrityHash!==expectedHash)throw new ValidationError('The preview changed. Review it before importing.');
  const prior=(await client.query("SELECT id,status FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='import.execute-approved' AND idempotency_key=$2",[ctx.workspaceId,'ask-import:'+id+':'+expectedHash])).rows[0];
  if(prior&&plan.approvalStatus==='APPROVED')return {created:false,job:prior};
  await approve(scoped,ctx,id,expectedHash);return queueExecution(scoped,ctx,id,expectedHash);
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
async function queueExecution(database,ctx,id,expectedHash){
  await assertOperator(database,ctx);
  return database.transaction(async client=>{
    const plan=hydratePlan((await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,id])).rows[0]);
    if(!plan)throw new NotFoundError('That import could not be found.');
    if(plan.status!=='READY'||plan.approvalStatus!=='APPROVED'||plan.integrityHash!==expectedHash)
      throw new ValidationError('Review and approve the current preview before starting this import.');
    const scoped={query:(sql,values)=>client.query(sql,values),transaction:fn=>fn(client)};
    return require('../operations/postgres-job-queue').enqueue(scoped,{workspaceId:ctx.workspaceId,
      kind:'import.execute-approved',idempotencyKey:`ask-import:${id}:${expectedHash}`,
      payload:{planId:id,actorId:ctx.actorId,integrityHash:expectedHash},priority:30,maxAttempts:3});
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function requireRolledBackExecution(database,ctx,plan,executionId){
  const failed=(await database.query(`SELECT id FROM import_executions WHERE workspace_id=$1 AND import_id=$2
    AND id=$3 AND status='FAILED' AND stage IN ('rolled_back','paused')`,[ctx.workspaceId,plan.id,executionId])).rows[0];
  if(!failed||plan.status!=='READY'||plan.approvalStatus!=='APPROVED')throw new ValidationError('Only an interrupted import with its unchanged approval can be continued.');
  const checkpoint=(await database.query('SELECT apply_checkpoint FROM import_plans WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,plan.id])).rows[0]?.apply_checkpoint||{};
  const durable=checkpoint.hash===plan.integrityHash&&(checkpoint.cataloguePrepared===true||checkpoint.catalogueStarted===true);
  const unsafe=(await database.query(`SELECT ($3::boolean=false AND EXISTS(SELECT 1 FROM import_rows WHERE workspace_id=$1 AND import_id=$2 AND status='IMPORTED')) OR
    EXISTS(SELECT 1 FROM import_executions WHERE workspace_id=$1 AND import_id=$2 AND status IN ('EXECUTING','SUCCEEDED')) AS found`,[ctx.workspaceId,plan.id,durable])).rows[0];
  if(unsafe.found)throw new ValidationError('This import has active or saved effects. Review its existing result before continuing.');
  return failed;
}

async function retryExecution(database,ctx,id,expectedHash,executionId){
  await assertOperator(database,ctx);
  return database.transaction(async client=>{
    const row=(await client.query('SELECT * FROM import_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,id])).rows[0];
    if(!row)throw new NotFoundError('That import could not be found.');
    const plan=hydratePlan(row);if(plan.integrityHash!==expectedHash||plan.isExpired&&!(row.apply_checkpoint?.cataloguePrepared||row.apply_checkpoint?.catalogueStarted))throw new ValidationError('Review the current import preview before retrying.');
    await requireRolledBackExecution(client,ctx,plan,executionId);
    const scoped={query:(sql,values)=>client.query(sql,values),transaction:fn=>fn(client)};
    const jobs=require('../operations/postgres-job-queue');
    const queued=await jobs.enqueue(scoped,{workspaceId:ctx.workspaceId,
      kind:'import.execute-approved',idempotencyKey:`retry-import:${id}:${expectedHash}:${executionId}`,
      payload:{planId:id,actorId:ctx.actorId,integrityHash:expectedHash,retryExecutionId:executionId},priority:30,maxAttempts:3});
    if(!queued.created&&queued.job.status==='DEAD'){const resumed=await jobs.retryDead(scoped,queued.job.id,ctx.workspaceId,{by:ctx.actorId});if(resumed)return {created:true,job:resumed,resumed:true};}
    return queued;
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function report(database, workspaceId, id) {
  const result=await database.query(`SELECT e.*,v.verified,v.checks,v.observed,v.problems,d.status AS defaults_status,d.result AS defaults_result FROM import_executions e
    LEFT JOIN import_verifications v ON v.execution_id=e.id
    LEFT JOIN stockchief_runtime.jobs d ON d.id=e.result::jsonb#>>'{reorderDefaults,jobId}' AND d.workspace_id=e.workspace_id AND d.kind='import.initialize-reorders'
    WHERE e.workspace_id=$1 AND e.import_id=$2 ORDER BY e.started_at DESC LIMIT 1`,[workspaceId,id]);
  if(!result.rows.length)return null;
  const row=result.rows[0];
  const defaults=json(row.result,{}).reorderDefaults;
  const reorderDefaults=!defaults?null:defaults.state==='COMPLETE'||row.defaults_status==='COMPLETED'&&json(row.defaults_result,{}).state==='COMPLETE'?{state:'COMPLETE',label:'Default reorder points are ready.'}:['DEAD','PAUSED','CANCELLED'].includes(row.defaults_status)?{state:'NEEDS_REVIEW',label:'Stock is ready. Default reorder points need review; you can set your own in What to order.'}:{state:'PREPARING',label:'Stock is ready. Default reorder points are being prepared in the background; you can set your own any time.'};
  return {id:row.id,status:row.status,stage:row.stage,itemsCreated:Number(row.items_created),
    skusCreated:Number(row.skus_created),rowsImported:Number(row.rows_imported),unitsEstablished:Number(row.units_established),
    itemsUpdated:json(row.observed,{}).itemsUpdated??null,
    verified:Number(row.verified)===1,checks:json(row.checks,[]),observed:json(row.observed,{}),
    problems:json(row.problems,[]),errorMessage:row.error_message,reorderDefaults};
}

async function cancel(database, ctx, id) {
  await assertOperator(database,ctx);
  return database.transaction(async client=>{
  const result=await client.query(`UPDATE import_plans SET status='CANCELLED',approval_status='CANCELLED'
    WHERE workspace_id=$1 AND id=$2 AND status='READY' RETURNING id`,[ctx.workspaceId,id]);
  if(!result.rows.length)throw new ValidationError('Only an import waiting to run can be cancelled.');
  await require('../commercial/storage-capacity').finish(client,ctx.workspaceId,'import:'+id);
  },{isolation:'READ COMMITTED'});
}

module.exports={analyse,get,list,rowsFor,counts,duplicates,revise,approve,approveAndQueue,execute,queueExecution,retryExecution,report,cancel,hydratePlan,hydrateRow};
require('../commercial/enforcement').guardExports(module.exports,0,1,{analyse:'imports.spreadsheet',approve:'imports.spreadsheet',
  revise:'imports.spreadsheet',approveAndQueue:'imports.spreadsheet',execute:'imports.spreadsheet',queueExecution:'imports.spreadsheet',retryExecution:'imports.spreadsheet',cancel:'imports.spreadsheet'});
