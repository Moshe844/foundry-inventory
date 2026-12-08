'use strict';

const { newId, nowIso } = require('../lib/util');
const {newAppendId}=require('../lib/append-id');
const {createHash}=require('node:crypto');
const { ValidationError, InsufficientStockError, InvariantError } = require('./errors');
const permissions = require('../actions/permissions');
const physicalInput=require('./physical-stock-input');
const exact=require('./exact-quantity'),stockQuantity=require('./stock-quantity');
const custodyAuthority=require('../custody/authority');
const batchReceiptToken=Symbol('atomic inventory receipt batch');

function positiveInteger(value, label = 'Quantity') {
  const number=exact.safeNumber(value,{positive:true,label});
  if(number>physicalInput.MAX_QUANTITY)throw new ValidationError(label+' exceeds the supported per-movement maximum.');
  return number;
}

function context(input) {
  if (!input?.workspaceId || !input?.actorId) throw new ValidationError('A workspace and an acting user are required.');
  return input;
}

async function requireActor(client, ctx) {
  const result = await client.query(`SELECT id,role,permissions FROM users WHERE id = $1 AND workspace_id = $2`,
    [ctx.actorId, ctx.workspaceId]);
  if (!result.rows.length) throw new ValidationError('The acting user does not belong to this inventory.');
  return result.rows[0];
}

async function requirePermission(client, ctx, permission, what) {
  await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.core');
  const actor = await requireActor(client, ctx);
  permissions.assertCan(actor, permission, what);
  return actor;
}

function assertActiveTarget(row){
  if (!Number(row.sku_active) || !Number(row.item_active)) throw new ValidationError('That item variant is archived.');
  if (!Number(row.location_active)) throw new ValidationError(`${row.location_name} is archived and cannot be used.`);
}

async function target(client, ctx, skuId, locationId) {
  await require('../operations/postgres-warehouse-access').assertLocations(client,ctx,[locationId]);
  const result = await client.query(`SELECT s.id, s.item_id, s.is_active AS sku_active,
      i.name, i.tracking_mode,i.unit_label,i.quantity_precision,i.quantity_increment,i.secondary_unit_label,i.secondary_precision,i.secondary_increment, i.allow_negative AS allow_negative_stock, i.is_active AS item_active,
      l.id AS location_id, l.name AS location_name, l.is_active AS location_active,l.custody_agreement_id
    FROM skus s JOIN items i ON i.id = s.item_id AND i.workspace_id = s.workspace_id
    JOIN locations l ON l.id = $3 AND l.workspace_id = s.workspace_id
    WHERE s.id = $1 AND s.workspace_id = $2 FOR SHARE OF i`, [skuId, ctx.workspaceId, locationId]);
  const row = result.rows[0];
  if (!row) throw new ValidationError('That item variant or location is not in this inventory.');
  if(['lot','serial'].includes(row.tracking_mode))await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.lot_serial');
  assertActiveTarget(row);
  if(!require('../custody/authority').allows(ctx,row.custody_agreement_id))throw new ValidationError('Use the rental or consignment agreement to move stock in this protected custody location.');
  return row;
}

async function beginOperation(client, ctx, kind, idempotencyKey) {
  if(kind.includes('transfer'))await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.transfers');
  if(kind.includes('adjust'))await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'inventory.counts');
  const key = String(idempotencyKey || newId('operation'));
  const id = newId('pgop');
  const inserted = await client.query(`INSERT INTO stockchief_runtime.business_operations
      (id, workspace_id, kind, idempotency_key) VALUES ($1, $2, $3, $4)
    ON CONFLICT (workspace_id, kind, idempotency_key) DO NOTHING RETURNING id`,
  [id, ctx.workspaceId, kind, key]);
  if (inserted.rows.length) return { id, replayed: false };
  const existing = await client.query(`SELECT id, status, result FROM stockchief_runtime.business_operations
    WHERE workspace_id = $1 AND kind = $2 AND idempotency_key = $3 FOR UPDATE`, [ctx.workspaceId, kind, key]);
  if (existing.rows[0]?.status === 'COMPLETED') return { id: existing.rows[0].id, replayed: true, result: existing.rows[0].result };
  throw new InvariantError('That inventory operation is already running.', 'operation_in_progress');
}

async function completeOperation(client, operation, result) {
  await client.query(`UPDATE stockchief_runtime.business_operations
    SET status = 'COMPLETED', result = $2::jsonb, completed_at = now() WHERE id = $1`,
  [operation.id, JSON.stringify(result)]);
}

async function balanceDelta(client, ctx, row, delta, at) {
  await client.query(`INSERT INTO balances(workspace_id, sku_id, location_id, on_hand, updated_at)
    VALUES ($1, $2, $3, 0, $4) ON CONFLICT (sku_id, location_id) DO NOTHING`,
  [ctx.workspaceId, row.id, row.location_id, at]);
  const changed = await client.query(`UPDATE balances SET on_hand = on_hand + $4, updated_at = $5
    WHERE workspace_id = $1 AND sku_id = $2 AND location_id = $3
      AND ($6 OR on_hand + $4 >= 0) RETURNING on_hand`,
  [ctx.workspaceId, row.id, row.location_id, delta, at, Boolean(Number(row.allow_negative_stock))]);
  if (!changed.rows.length) {
    const current = await client.query(`SELECT on_hand FROM balances
      WHERE workspace_id = $1 AND sku_id = $2 AND location_id = $3`, [ctx.workspaceId, row.id, row.location_id]);
    const onHand = Number(current.rows[0]?.on_hand || 0);
    throw new InsufficientStockError(`Not enough stock at ${row.location_name}. On hand: ${onHand}, requested: ${Math.abs(delta)}.`,
      { onHand, requested: Math.abs(delta) });
  }
  const after=stockQuantity.validate(row,changed.rows[0].on_hand,{positive:false,signed:Boolean(Number(row.allow_negative_stock)),total:true});
  return after;
}

async function lotDelta(client, ctx, lotId, locationId, delta, at) {
  await client.query(`INSERT INTO lot_balances(workspace_id, lot_id, location_id, quantity, updated_at)
    VALUES ($1, $2, $3, 0, $4) ON CONFLICT (lot_id, location_id) DO NOTHING`,
  [ctx.workspaceId, lotId, locationId, at]);
  const changed = await client.query(`UPDATE lot_balances SET quantity = quantity + $4, updated_at = $5
    WHERE workspace_id = $1 AND lot_id = $2 AND location_id = $3 AND quantity + $4 >= 0 RETURNING quantity`,
  [ctx.workspaceId, lotId, locationId, delta, at]);
  if (!changed.rows.length) throw new InsufficientStockError('That lot does not have enough stock at this location.');
  return exact.safeNumber(changed.rows[0].quantity);
}

async function secondaryDelta(client,ctx,row,input){
 const delta=stockQuantity.secondary(row,input.secondaryQuantityDelta,{positive:false,signed:true,total:true});if(delta===null)return null;
 const result=(await client.query('UPDATE balances SET secondary_on_hand=coalesce(secondary_on_hand,0)+$4 WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3 AND coalesce(secondary_on_hand,0)+$4>=0 RETURNING on_hand,secondary_on_hand',[ctx.workspaceId,row.id,row.location_id,delta])).rows[0];
 if(!result)throw new InsufficientStockError('There is not enough measured weight at this location.');
 const after=stockQuantity.secondary(row,result.secondary_on_hand,{positive:false,total:true});if((Number(result.on_hand)===0)!==(after===0))throw new ValidationError('Pieces and actual weight must run out together. Enter the weight of the pieces being moved.');
 if(input.lotId&&row.tracking_mode!=='serial'){const lot=(await client.query('UPDATE lot_balances SET secondary_quantity=coalesce(secondary_quantity,0)+$4 WHERE workspace_id=$1 AND lot_id=$2 AND location_id=$3 AND coalesce(secondary_quantity,0)+$4>=0 RETURNING quantity,secondary_quantity',[ctx.workspaceId,input.lotId,row.location_id,delta])).rows[0];if(!lot||(Number(lot.quantity)===0)!==(Number(lot.secondary_quantity)===0))throw new ValidationError('The batch pieces and actual weight do not agree.');}
 return after;
}
async function movement(client, ctx, row, input) {
  const secondaryAfter=await secondaryDelta(client,ctx,row,input);
  const id = newId('mv');
  await client.query(`INSERT INTO movements
      (id, workspace_id, group_id, operation, leg, item_id, sku_id, location_id,
       counterparty_location_id, lot_id, serial_unit_id, quantity_delta, balance_after,
       reason_code, notes, reference, actor_user_id, occurred_at,secondary_quantity_delta,secondary_balance_after)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
  [id, ctx.workspaceId, input.groupId, input.operation, input.leg || null, row.item_id, row.id,
    row.location_id, input.counterpartyLocationId || null, input.lotId || null, input.serialUnitId || null,
    input.quantityDelta, input.balanceAfter, input.reasonCode || null, input.notes || null,
    input.reference || null, ctx.actorId, input.occurredAt,input.secondaryQuantityDelta??null,secondaryAfter]);
  return id;
}

async function recordMovementSerials(client, ctx, movementId, serialUnitIds) {
  if(serialUnitIds?.length){const m=(await client.query('SELECT secondary_quantity_delta FROM movements WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,movementId])).rows[0];if(m?.secondary_quantity_delta!=null){const proof=(await client.query('SELECT sum(secondary_quantity) AS weight,count(*) FILTER(WHERE secondary_quantity IS NULL) AS missing FROM serial_units WHERE workspace_id=$1 AND id=ANY($2::text[])',[ctx.workspaceId,serialUnitIds])).rows[0];if(Number(proof.missing)||exact.canonical(proof.weight)!==exact.canonical(Math.abs(Number(m.secondary_quantity_delta))))throw new ValidationError('The actual weight must match the recorded weights of these exact serial units.');}}

  for (const serialUnitId of serialUnitIds || []) {
    await client.query(`INSERT INTO stockchief_runtime.inventory_movement_serial_units
      (workspace_id,movement_id,serial_unit_id) VALUES($1,$2,$3)
      ON CONFLICT(movement_id,serial_unit_id) DO NOTHING`, [ctx.workspaceId, movementId, serialUnitId]);
  }
}

async function resolveLot(client, ctx, row, input, at, create) {
  physicalInput.validate({...input,lotReceivedAt:input.lotReceivedAt||at});
  if (input.lotId) {
    const found = await client.query(`SELECT * FROM lots WHERE id = $1 AND workspace_id = $2 AND sku_id = $3 FOR UPDATE`,
      [input.lotId, ctx.workspaceId, row.id]);
    if (!found.rows.length) throw new ValidationError('That lot is not in this inventory item.');
    return found.rows[0];
  }
  if (!input.lotCode) throw new ValidationError('Lot or batch number is required.');
  const found = await client.query(`SELECT * FROM lots WHERE workspace_id = $1 AND sku_id = $2 AND code = $3 FOR UPDATE`,
    [ctx.workspaceId, row.id, String(input.lotCode)]);
  if (found.rows.length) return found.rows[0];
  if (!create) throw new ValidationError('That lot was not found.');
  const lot = { id: newId('lot'), code: String(input.lotCode) };
  await client.query(`INSERT INTO lots(id, workspace_id, sku_id, code, received_at, expires_at, note, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [lot.id, ctx.workspaceId, row.id, lot.code,
    input.lotReceivedAt || at, input.expiresAt || null, input.notes || null, at]);
  return lot;
}

// Job 194: recalled or expired batches leave stock only as a write-off or by
// going back to the supplier ('returned' is the supplier return shipment).
const BATCH_REMOVALS=['damaged','damage','expired','disposal','loss','lost','returned'];
function assertLotEligible(lot,input){
  if(lot?.recalled_at && !BATCH_REMOVALS.includes(input.reasonCode))
    throw new InvariantError('Batch '+lot.code+' is under recall. Choose another batch.', 'lot_recalled');
  if(!lot?.expires_at)return;
  const expiry=String(lot.expires_at).slice(0,10);
  const when=String(input.occurredAt||nowIso()).slice(0,10);
  if(expiry<when&&!BATCH_REMOVALS.includes(input.reasonCode))
    throw new InvariantError(`Batch ${lot.code} expired on ${expiry}. Expired stock may only leave through an explicit disposal or loss operation.`, 'lot_expired');
}

// Job 194: stock leaving for another location never carries a recalled or
// expired batch, whether the batch is named or carried by its serial units.
async function assertOutboundBatches(client,ctx,{lotId=null,serialUnitIds=[],at=nowIso()}={}){
  if(!lotId&&!serialUnitIds.length)return;
  const day=await require('../lib/business-time').today(client,ctx.workspaceId,new Date(at));
  const lots=(await client.query(`SELECT id,code,expires_at,recalled_at FROM lots WHERE workspace_id=$1
    AND (id=$2 OR id IN (SELECT lot_id FROM serial_units WHERE workspace_id=$1 AND id=ANY($3::text[]))) ORDER BY id`,
  [ctx.workspaceId,lotId,serialUnitIds.map(String)])).rows;
  for(const lot of lots)assertLotEligible(lot,{occurredAt:day});
}

async function serialBatchDeltas(client,ctx,ids,sourceLocationId,destinationLocationId,at,input={}){
  if(!ids.length)return;
  if(input.issue)await client.query(`SELECT id FROM lots WHERE workspace_id=$1 AND id IN
    (SELECT lot_id FROM serial_units WHERE workspace_id=$1 AND id=ANY($2::text[])) ORDER BY id FOR SHARE`,[ctx.workspaceId,ids]);
  const groups=(await client.query(`SELECT lot.id,lot.code,lot.expires_at,lot.recalled_at,COUNT(*)::integer AS units,SUM(unit.secondary_quantity) AS weight
    FROM serial_units unit JOIN lots lot ON lot.id=unit.lot_id AND lot.workspace_id=unit.workspace_id
    WHERE unit.workspace_id=$1 AND unit.id=ANY($2::text[]) GROUP BY lot.id,lot.code,lot.expires_at,lot.recalled_at ORDER BY lot.id`,
  [ctx.workspaceId,ids])).rows;
  for(const lot of groups){
    if(input.issue)assertLotEligible(lot,input);
    if(sourceLocationId){await lotDelta(client,ctx,lot.id,sourceLocationId,-lot.units,at);if(lot.weight!=null)await client.query('UPDATE lot_balances SET secondary_quantity=coalesce(secondary_quantity,0)-$4 WHERE workspace_id=$1 AND lot_id=$2 AND location_id=$3',[ctx.workspaceId,lot.id,sourceLocationId,lot.weight]);}
    if(destinationLocationId){await lotDelta(client,ctx,lot.id,destinationLocationId,lot.units,at);if(lot.weight!=null)await client.query('UPDATE lot_balances SET secondary_quantity=coalesce(secondary_quantity,0)+$4 WHERE workspace_id=$1 AND lot_id=$2 AND location_id=$3',[ctx.workspaceId,lot.id,destinationLocationId,lot.weight]);}
  }
}

async function receiveInTransaction(client, rawContext, input) {
  physicalInput.validate(input);
  const ctx = context(rawContext);
  const quantity = positiveInteger(input.quantity);
  await requirePermission(client, ctx, permissions.OPERATE, 'receive stock');
    const operation = await beginOperation(client, ctx, 'inventory.receive', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await target(client, ctx, input.skuId, input.locationId);
    stockQuantity.validate(row,quantity);
    const secondaryQuantity=stockQuantity.secondary(row,input.secondaryQuantity);
    const at = input.occurredAt || nowIso();
    const groupId = newId('grp');
    let lot = null;
    let serials = [];
    let serialUnitIds = [];
    if (row.tracking_mode === 'lot'||(row.tracking_mode==='serial'&&(input.lotId||input.lotCode)))
      lot = await resolveLot(client, ctx, row, input, at, true);
    if(row.tracking_mode==='quantity'&&(input.lotId||input.lotCode||input.serials?.length||input.expiresAt))
      throw new ValidationError('This product does not track lots or serials. Configure tracking before receiving tracked stock.');
    if(row.tracking_mode==='serial'&&input.expiresAt&&!lot)
      throw new ValidationError('An expiry date on serialized stock requires its batch identity.');
    if (row.tracking_mode === 'serial') {
      const returnedIds = [...new Set((input.returnSerialUnitIds || []).map(String))];
      if (returnedIds.length) {
        if (returnedIds.length !== quantity) throw new ValidationError('Select every returned serial unit.');
        const locked = await client.query(`SELECT id,serial,lot_id FROM serial_units WHERE workspace_id=$1 AND sku_id=$2
          AND status='issued' AND location_id IS NULL AND id=ANY($3::text[]) FOR UPDATE`,
        [ctx.workspaceId, row.id, returnedIds]);
        if (locked.rows.length !== quantity) {
          throw new InvariantError('One or more serial units were not issued or have already returned.', 'unit_not_issued');
        }
        if(lot&&locked.rows.some(unit=>unit.lot_id!==lot.id))throw new ValidationError('A returned serial must retain its original batch identity.');
        await client.query(`UPDATE serial_units SET status='in_stock',location_id=$4,condition=$5,note=$6,updated_at=$7
          WHERE workspace_id=$1 AND sku_id=$2 AND id=ANY($3::text[])`,
        [ctx.workspaceId, row.id, returnedIds, row.location_id, input.returnCondition || 'unknown', input.notes || null, at]);
        serialUnitIds = returnedIds;
        serials = locked.rows.map((unit) => unit.serial);
      } else {
        serials = [...new Set((input.serials || []).map(String))];
        if (serials.length !== quantity) throw new ValidationError('Provide one unique serial number for every received unit.');
        const duplicate=await client.query(`SELECT serial FROM serial_units WHERE workspace_id=$1 AND sku_id=$2
          AND status='in_stock' AND serial=ANY($3::text[]) LIMIT 1`,[ctx.workspaceId,row.id,serials]);
        if(duplicate.rows.length)throw new ValidationError(`Serial ${duplicate.rows[0].serial} is already in stock. Use a transfer to move it between locations.`);
        for (const serial of serials) {
          const serialUnitId = newId('serial');
          const inserted=await client.query(`INSERT INTO serial_units
            (id, workspace_id, sku_id, serial, status, location_id, received_at, note, updated_at,lot_id)
            VALUES ($1,$2,$3,$4,'in_stock',$5,$6,$7,$6,$8)
            ON CONFLICT (workspace_id,sku_id,serial) WHERE status='in_stock' DO NOTHING RETURNING id`,
          [serialUnitId, ctx.workspaceId, row.id, serial, row.location_id, at, input.notes || null,lot?.id||null]);
          if(!inserted.rows.length)throw new ValidationError(`Serial ${serial} is already in stock. Use a transfer to move it between locations.`);
          serialUnitIds.push(serialUnitId);
        }
      }
    }
    if(row.tracking_mode==='serial'&&row.secondary_unit_label){
      if(!(input.returnSerialUnitIds||[]).length){if(!input.serialWeights||typeof input.serialWeights!=='object'||Array.isArray(input.serialWeights)||Object.keys(input.serialWeights).length!==serials.length)throw new ValidationError('Record the actual weight of every serialized piece. An average weight cannot identify an individual piece.');for(const [i,serial]of serials.entries()){if(!Object.hasOwn(input.serialWeights,serial))throw new ValidationError('Record the actual weight for serial '+serial+'.');const weight=stockQuantity.secondary(row,input.serialWeights[serial]);await client.query('UPDATE serial_units SET secondary_quantity=$3 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,serialUnitIds[i],weight]);}}
    }
    const balanceAfter = await balanceDelta(client, ctx, row, quantity, at);
    if(row.tracking_mode==='serial')await serialBatchDeltas(client,ctx,serialUnitIds,null,row.location_id,at);
    else if (lot) await lotDelta(client, ctx, lot.id, row.location_id, quantity, at);
    const movementId = await movement(client, ctx, row, { groupId, operation: 'receive', quantityDelta: quantity,secondaryQuantityDelta:secondaryQuantity,
      balanceAfter, lotId: lot?.id, notes: input.notes, reference: input.reference, occurredAt: at });
    await recordMovementSerials(client, ctx, movementId, serialUnitIds);
    const result = { movementId, groupId, balanceAfter, quantity, lotId: lot?.id || null, serials, serialUnitIds };
    await completeOperation(client, operation, result);
  return { ...result, replayed: false };
}

// A durable import already commits and verifies a whole source batch together.
// Keep its idempotency results together too: one uniquely locked operation with
// every movement identity, rather than another indexed operation per source row.
// Ordinary receipts retain their existing per-row idempotency contract.
async function receiveBatchInTransaction(client,rawContext,inputs,batchKey){
  const ctx=context(rawContext);
  if(!Array.isArray(inputs)||!inputs.length||inputs.length>10000)throw new ValidationError('Receive one to 10,000 stock rows in an atomic batch.');
  if(typeof batchKey!=='string'||!batchKey.trim()||batchKey.length>240)throw new ValidationError('A bounded stock receipt batch reference is required.');
  const normalized=inputs.map(input=>({...physicalInput.validate(input),quantity:positiveInteger(input.quantity)}));
  await require('../operations/postgres-warehouse-access').assertLocations(client,ctx,[...new Set(normalized.map(i=>i.locationId))]);
  await requirePermission(client,ctx,permissions.OPERATE,'receive stock');
  const fingerprint=createHash('sha256').update(JSON.stringify(normalized,(_key,value)=>
    value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().filter(key=>value[key]!==undefined).map(key=>[key,value[key]])):value)).digest('hex');
  const operation=await beginOperation(client,ctx,'inventory.receive-batch',batchKey);
  if(operation.replayed){
    if(operation.result?.fingerprint!==fingerprint||!Array.isArray(operation.result.receipts)||operation.result.receipts.length!==inputs.length)
      throw new ValidationError('That stock receipt batch reference belongs to different rows. Use its saved result or a new reference.');
    return operation.result.receipts.map(receipt=>({...receipt,replayed:true}));
  }
  const receipts=await receiveManyInTransaction(client,ctx,normalized,batchReceiptToken);
  await completeOperation(client,operation,{fingerprint,receipts});
  return receipts;
}

async function receiveManyInTransaction(client,rawContext,inputs,receiptToken=null){
  const ctx=context(rawContext);if(!Array.isArray(inputs))throw new ValidationError('Stock receipts must be a list.');if(!inputs.length)return [];
  await require('../operations/postgres-warehouse-access').assertLocations(client,ctx,[...new Set(inputs.map(i=>i.locationId))]);
  const values=inputs.map((input,index)=>({input:physicalInput.validate(input),index,quantity:positiveInteger(input.quantity),key:String(input.idempotencyKey||newId('operation'))}));
  await requirePermission(client,ctx,permissions.OPERATE,'receive stock');
  const keys=values.map(value=>value.key),existing=(await client.query("SELECT id FROM stockchief_runtime.business_operations WHERE workspace_id=$1 AND kind='inventory.receive' AND idempotency_key=ANY($2::text[])",[ctx.workspaceId,keys])).rows;
  async function sequential(){const out=[];for(const value of values)out.push(await receiveInTransaction(client,ctx,{...value.input,idempotencyKey:value.key}));return out;}
  if(existing.length||new Set(keys).size!==keys.length)return sequential();
  const pairs=values.map(value=>({position:value.index,sku_id:value.input.skuId,location_id:value.input.locationId}));
  const targets=(await client.query(`SELECT x.position,s.id,s.item_id,s.is_active AS sku_active,i.tracking_mode,i.unit_label,i.quantity_precision,i.quantity_increment,i.secondary_unit_label,i.secondary_precision,i.secondary_increment,i.allow_negative AS allow_negative_stock,i.is_active AS item_active,l.id AS location_id,l.name AS location_name,l.is_active AS location_active,l.custody_agreement_id
   FROM jsonb_to_recordset($2::jsonb) AS x(position integer,sku_id text,location_id text) JOIN skus s ON s.id=x.sku_id AND s.workspace_id=$1 JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id JOIN locations l ON l.id=x.location_id AND l.workspace_id=s.workspace_id ORDER BY x.position FOR SHARE OF i`,[ctx.workspaceId,JSON.stringify(pairs)])).rows;
  if(targets.length!==values.length)throw new ValidationError('That item variant or location is not in this inventory.');
  for(const row of targets){assertActiveTarget(row);if(!custodyAuthority.allows(ctx,row.custody_agreement_id))throw new ValidationError('Use the agreement to receive stock into a protected custody location.');}
  const detailed=values.filter(({input,index})=>targets[index].tracking_mode==='serial'||targets[index].secondary_unit_label||input.serials?.length||targets[index].tracking_mode==='quantity'&&(input.lotId||input.lotCode||input.expiresAt));
  if(detailed.length){
    if(detailed.length===values.length)return sequential();
    // A batch can mix ordinary stock with lots, serials and measured units.
    // Keep the ordinary receipts batched; each tracked identity still follows
    // its canonical validation and recording path in this same transaction.
    const detailIndexes=new Set(detailed.map(value=>value.index)),ordinary=values.filter(value=>!detailIndexes.has(value.index)),out=new Array(values.length);
    const received=await receiveManyInTransaction(client,ctx,ordinary.map(value=>({...value.input,idempotencyKey:value.key})));
    ordinary.forEach((value,index)=>{out[value.index]=received[index];});
    for(const value of detailed)out[value.index]=await receiveInTransaction(client,ctx,{...value.input,idempotencyKey:value.key});
    return out;
  }
  const positions=[...new Map(pairs.map(row=>[JSON.stringify([row.sku_id,row.location_id]),{sku_id:row.sku_id,location_id:row.location_id}])).values()].sort((a,b)=>a.sku_id.localeCompare(b.sku_id)||a.location_id.localeCompare(b.location_id)),positionJSON=JSON.stringify(positions),at=nowIso();
  const receiptLots=await require('./postgres-receipt-lots').resolve(client,ctx,values,targets,at);
  // Atomically add the whole receipt once per position. Inserting zero and
  // updating it again doubles rollup, quota and cost-coverage trigger work.
  const totals=new Map(positions.map(p=>[JSON.stringify([p.sku_id,p.location_id]),{...p,delta:'0'}]));
  for(const value of values){const p=totals.get(JSON.stringify([value.input.skuId,value.input.locationId]));p.delta=exact.add(p.delta,value.quantity);}
  const payload=JSON.stringify([...totals.values()]);
  const balances=(await client.query(`WITH changed AS (
   INSERT INTO balances AS b(workspace_id,sku_id,location_id,on_hand,updated_at)
   SELECT $1,x.sku_id,x.location_id,x.delta,$3 FROM jsonb_to_recordset($2::jsonb) x(sku_id text,location_id text,delta numeric) ORDER BY x.sku_id,x.location_id
   ON CONFLICT(sku_id,location_id) DO UPDATE SET on_hand=b.on_hand+EXCLUDED.on_hand,updated_at=EXCLUDED.updated_at WHERE b.workspace_id=EXCLUDED.workspace_id
   RETURNING b.sku_id,b.location_id,b.on_hand)
   SELECT b.*,x.delta FROM changed b JOIN jsonb_to_recordset($2::jsonb)x(sku_id text,location_id text,delta numeric) USING(sku_id,location_id)`,[ctx.workspaceId,payload,at])).rows;
  if(balances.length!==positions.length)throw new InvariantError('A stock position could not be verified in this inventory.','stock_changed');
  const states=new Map(balances.map(row=>{const before=exact.safeNumber(exact.subtract(row.on_hand,row.delta),{signed:true});return [JSON.stringify([row.sku_id,row.location_id]),{sku_id:row.sku_id,location_id:row.location_id,before,after:before,expectedAfter:exact.safeNumber(row.on_hand,{signed:true})}];})),operations=[],movements=[],results=[];
  for(const value of values){const row=targets[value.index],state=states.get(JSON.stringify([row.id,row.location_id])),input=value.input,occurredAt=input.occurredAt||nowIso(),before=state.after;stockQuantity.validate(row,value.quantity);state.after=stockQuantity.validate(row,exact.add(state.after,value.quantity),{positive:false,signed:true,total:true});
    if(state.after<0&&!Number(row.allow_negative_stock))throw new InsufficientStockError(`Not enough stock at ${row.location_name}. On hand: ${before}, requested: ${value.quantity}.`,{onHand:before,requested:value.quantity});
    const result={movementId:newAppendId('mv'),groupId:newAppendId('grp'),balanceAfter:state.after,quantity:value.quantity,lotId:receiptLots.get(value.index)?.id||null,serials:[],serialUnitIds:[]};
    if(receiptToken!==batchReceiptToken)operations.push({id:newAppendId('pgop'),idempotency_key:value.key,result});movements.push({position:value.index,id:result.movementId,group_id:result.groupId,item_id:row.item_id,sku_id:row.id,location_id:row.location_id,lot_id:result.lotId,quantity_delta:value.quantity,balance_after:state.after,notes:input.notes||null,reference:input.reference||null,occurred_at:occurredAt});results.push({...result,replayed:false});
  }
  // Results and movement identities are already known. Save their final receipt
  // once in this same transaction; a later failure rolls it back with the stock.
  // Other connections cannot observe completion before those effects commit.
  if(operations.length){const inserted=await client.query(`INSERT INTO stockchief_runtime.business_operations(id,workspace_id,kind,idempotency_key,status,result,completed_at) SELECT x.id,$1,'inventory.receive',x.idempotency_key,'COMPLETED',x.result,now() FROM jsonb_to_recordset($2::jsonb) AS x(id text,idempotency_key text,result jsonb) ON CONFLICT(workspace_id,kind,idempotency_key) DO NOTHING`,[ctx.workspaceId,JSON.stringify(operations)]);if(inserted.rowCount!==values.length)throw new InvariantError('That inventory operation is already running.','operation_in_progress');}
  if([...states.values()].some(s=>s.after!==s.expectedAfter))throw new InvariantError('Stock changed while its receipt was being prepared.','stock_changed');
  const lotPositions=new Map();for(const m of movements){if(!m.lot_id)continue;const key=JSON.stringify([m.lot_id,m.location_id]),p=lotPositions.get(key)||{lot_id:m.lot_id,location_id:m.location_id,quantity:'0'};p.quantity=exact.add(p.quantity,m.quantity_delta);lotPositions.set(key,p);}
  if(lotPositions.size){const payload=JSON.stringify([...lotPositions.values()].sort((a,b)=>a.lot_id.localeCompare(b.lot_id)||a.location_id.localeCompare(b.location_id)));
    const changed=await client.query(`INSERT INTO lot_balances AS b(workspace_id,lot_id,location_id,quantity,updated_at)
     SELECT $1,x.lot_id,x.location_id,x.quantity,$3 FROM jsonb_to_recordset($2::jsonb) AS x(lot_id text,location_id text,quantity numeric) ORDER BY x.lot_id,x.location_id
     ON CONFLICT(lot_id,location_id) DO UPDATE SET quantity=b.quantity+EXCLUDED.quantity,updated_at=EXCLUDED.updated_at RETURNING quantity`,[ctx.workspaceId,payload,at]);
    for(const row of changed.rows)exact.safeNumber(row.quantity);
  }
  await client.query(`INSERT INTO movements(id,workspace_id,group_id,operation,item_id,sku_id,location_id,lot_id,quantity_delta,balance_after,notes,reference,actor_user_id,occurred_at)
   SELECT x.id,$1,x.group_id,'receive',x.item_id,x.sku_id,x.location_id,x.lot_id,x.quantity_delta,x.balance_after,x.notes,x.reference,$2,x.occurred_at FROM jsonb_to_recordset($3::jsonb) AS x(position integer,id text,group_id text,item_id text,sku_id text,location_id text,lot_id text,quantity_delta numeric,balance_after numeric,notes text,reference text,occurred_at text) ORDER BY x.position`,[ctx.workspaceId,ctx.actorId,JSON.stringify(movements)]);
  return results;
}

async function receive(database, rawContext, input) {
  return database.transaction((client) => receiveInTransaction(client, rawContext, input),
    { isolation: 'SERIALIZABLE', retrySafe: Boolean(input.idempotencyKey) });
}

async function issueInTransaction(client, rawContext, input) {
  physicalInput.validate(input);
  const ctx = context(rawContext);
  const quantity = positiveInteger(input.quantity);
  await requirePermission(client, ctx, permissions.OPERATE, 'issue stock');
    const operation = await beginOperation(client, ctx, 'inventory.issue', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await target(client, ctx, input.skuId, input.locationId);
    stockQuantity.validate(row,quantity);
    const secondaryQuantity=stockQuantity.secondary(row,input.secondaryQuantity);
    const at = input.occurredAt || nowIso();
    const groupId = newId('grp');
    let lot = null;
    if (row.tracking_mode === 'lot') lot = await resolveLot(client, ctx, row, input, at, false);
    assertLotEligible(lot,input);
    await require('../operations/postgres-return-holds').assertCanMove(client,ctx,{skuId:row.id,locationId:row.location_id,quantity,lotId:lot?.id,serialUnitIds:input.serialUnitIds||[]});
    let serialUnitIds = [];
    if (row.tracking_mode === 'serial') {
      const ids = [...new Set((input.serialUnitIds || []).map(String))];
      if (ids.length !== quantity) throw new ValidationError('Select the exact serial units being issued.');
      const locked = await client.query(`SELECT id FROM serial_units WHERE workspace_id = $1 AND sku_id = $2
        AND location_id = $3 AND status = 'in_stock' AND id = ANY($4::text[]) FOR UPDATE`,
      [ctx.workspaceId, row.id, row.location_id, ids]);
      if (locked.rows.length !== quantity) throw new InvariantError('One or more selected units are no longer available.', 'unit_not_in_stock');
      await client.query(`UPDATE serial_units SET status = 'issued', location_id = NULL, updated_at = $2
        WHERE id = ANY($1::text[])`, [ids, at]);
      serialUnitIds = ids;
      await serialBatchDeltas(client,ctx,ids,row.location_id,null,at,{...input,issue:true});
    }
    const balanceAfter = await balanceDelta(client, ctx, row, -quantity, at);
    if (lot) await lotDelta(client, ctx, lot.id, row.location_id, -quantity, at);
    const movementId = await movement(client, ctx, row, { groupId, operation: 'issue', quantityDelta: -quantity,secondaryQuantityDelta:secondaryQuantity===null?null:-secondaryQuantity,
      balanceAfter, lotId: lot?.id, reasonCode: input.reasonCode, notes: input.notes,
      reference: input.reference, occurredAt: at });
    await recordMovementSerials(client, ctx, movementId, serialUnitIds);
    const result = { movementId, groupId, balanceAfter, quantity, lotId: lot?.id || null, serialUnitIds };
    await completeOperation(client, operation, result);
  return { ...result, replayed: false };
}

async function issue(database, rawContext, input) {
  return database.transaction((client) => issueInTransaction(client, rawContext, input),
    { isolation: 'SERIALIZABLE', retrySafe: Boolean(input.idempotencyKey) });
}

async function transferInTransaction(client, rawContext, input) {
  const ctx = context(rawContext);
  const quantity = positiveInteger(input.quantity);
  if (input.sourceLocationId === input.destinationLocationId) throw new ValidationError('Choose two different locations.');
    await requirePermission(client, ctx, permissions.REQUEST_TRANSFER, 'transfer stock');
    const operation = await beginOperation(client, ctx, 'inventory.transfer', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const source = await target(client, ctx, input.skuId, input.sourceLocationId);
    stockQuantity.validate(source,quantity);
    const secondaryQuantity=stockQuantity.secondary(source,input.secondaryQuantity);
    const destination = await target(client, ctx, input.skuId, input.destinationLocationId);
    stockQuantity.validate(destination,quantity);
    const at = input.occurredAt || nowIso();
    const outboundCustody = !source.custody_agreement_id && destination.custody_agreement_id &&
      (source.tracking_mode === 'lot' || source.tracking_mode === 'serial');
    const handoffDate = outboundCustody ? await require('../lib/business-time').today(client,ctx.workspaceId,new Date(at)) : null;
    const groupId = newId('grp');
    let lot = null;
    if (source.tracking_mode === 'lot') lot = await resolveLot(client, ctx, source, input, at, false);
    if (outboundCustody) assertLotEligible(lot,{occurredAt:handoffDate});
    await require('../operations/postgres-return-holds').assertCanMove(client,ctx,{skuId:source.id,locationId:source.location_id,quantity,lotId:lot?.id,serialUnitIds:input.serialUnitIds||[]});
    const sourceAfter = await balanceDelta(client, ctx, source, -quantity, at);
    const destinationAfter = await balanceDelta(client, ctx, destination, quantity, at);
    if (lot) {
      await lotDelta(client, ctx, lot.id, source.location_id, -quantity, at);
      await lotDelta(client, ctx, lot.id, destination.location_id, quantity, at);
    }
    let serialUnitIds = [];
    if (source.tracking_mode === 'serial') {
      const ids = [...new Set((input.serialUnitIds || []).map(String))];
      if (ids.length !== quantity) throw new ValidationError('Select the exact serial units being transferred.');
      const moved = await client.query(`UPDATE serial_units SET location_id = $4, updated_at = $5
        WHERE workspace_id = $1 AND sku_id = $2 AND location_id = $3 AND status = 'in_stock'
          AND id = ANY($6::text[]) RETURNING id`,
      [ctx.workspaceId, source.id, source.location_id, destination.location_id, at, ids]);
      if (moved.rows.length !== quantity) throw new InvariantError('One or more selected units are no longer available.', 'unit_not_in_stock');
      serialUnitIds = ids;
      await serialBatchDeltas(client,ctx,ids,source.location_id,destination.location_id,at,
        outboundCustody ? {issue:true,occurredAt:handoffDate} : undefined);
    }
    const outMovementId = await movement(client, ctx, source, { groupId, operation: 'transfer', leg: 'out',
      counterpartyLocationId: destination.location_id, quantityDelta: -quantity,secondaryQuantityDelta:secondaryQuantity===null?null:-secondaryQuantity, balanceAfter: sourceAfter,
      lotId: lot?.id, notes: input.notes, reference: input.reference, occurredAt: at });
    const inMovementId = await movement(client, ctx, destination, { groupId, operation: 'transfer', leg: 'in',
      counterpartyLocationId: source.location_id, quantityDelta: quantity,secondaryQuantityDelta:secondaryQuantity, balanceAfter: destinationAfter,
      lotId: lot?.id, notes: input.notes, reference: input.reference, occurredAt: at });
    await recordMovementSerials(client, ctx, outMovementId, serialUnitIds);
    await recordMovementSerials(client, ctx, inMovementId, serialUnitIds);
    const result = { groupId, outMovementId, inMovementId, sourceAfter, destinationAfter, quantity,
      lotId: lot?.id || null, serialUnitIds };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
}

async function transfer(database, rawContext, input) {
  return database.transaction(async (client) => {
    return transferInTransaction(client, rawContext, input);
  }, { isolation: 'SERIALIZABLE', retrySafe: Boolean(input.idempotencyKey) });
}

async function dispatchTransferInTransaction(client, rawContext, input) {
  const ctx = context(rawContext);
  const quantity = positiveInteger(input.quantity);
  await requirePermission(client, ctx, permissions.DISPATCH_TRANSFER, 'dispatch an inventory transfer');
  const operation = await beginOperation(client, ctx, 'inventory.transfer.dispatch', input.idempotencyKey);
  if (operation.replayed) return { ...operation.result, replayed: true };
  const source = await target(client, ctx, input.skuId, input.sourceLocationId);
    stockQuantity.validate(source,quantity);
    const secondaryQuantity=stockQuantity.secondary(source,input.secondaryQuantity);
  const at = input.occurredAt || nowIso();
  const groupId = input.groupId || newId('grp');
  let lot = null;
  if (source.tracking_mode === 'lot') lot = await resolveLot(client, ctx, source, input, at, false);
  await assertOutboundBatches(client, ctx, { lotId: lot?.id || null, serialUnitIds: input.serialUnitIds || [], at });
  let serialUnitIds = [];
  if (source.tracking_mode === 'serial') {
    const ids = [...new Set((input.serialUnitIds || []).map(String))];
    if (ids.length !== quantity) throw new ValidationError('Select the exact serial units being dispatched.');
    const moved = await client.query(`UPDATE serial_units SET status='issued',location_id=NULL,updated_at=$5
      WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3 AND status='in_stock'
        AND id=ANY($4::text[]) RETURNING id`,
    [ctx.workspaceId, source.id, source.location_id, ids, at]);
    if (moved.rows.length !== quantity) {
      throw new InvariantError('One or more selected units are no longer available for dispatch.', 'unit_not_in_stock');
    }
    serialUnitIds = ids;
    await serialBatchDeltas(client,ctx,ids,source.location_id,null,at);
  }
  await require('../operations/postgres-return-holds').assertCanMove(client,ctx,{skuId:source.id,locationId:source.location_id,quantity,lotId:lot?.id,serialUnitIds});
  const sourceAfter = await balanceDelta(client, ctx, source, -quantity, at);
  if (lot) await lotDelta(client, ctx, lot.id, source.location_id, -quantity, at);
  const movementId = await movement(client, ctx, source, { groupId, operation: 'transfer', leg: 'out',
    counterpartyLocationId: input.destinationLocationId, quantityDelta: -quantity,secondaryQuantityDelta:secondaryQuantity===null?null:-secondaryQuantity, balanceAfter: sourceAfter,
    lotId: lot?.id, notes: input.notes, reference: input.reference, occurredAt: at });
  await recordMovementSerials(client, ctx, movementId, serialUnitIds);
  const result = { groupId, movementId, sourceAfter, quantity, lotId: lot?.id || null, serialUnitIds };
  await completeOperation(client, operation, result);
  return { ...result, replayed: false };
}

async function receiveTransferInTransaction(client, rawContext, input) {
  const ctx = context(rawContext);
  const quantity = positiveInteger(input.quantity);
  await requirePermission(client, ctx, permissions.RECEIVE_TRANSFER, 'receive an inventory transfer');
  const operation = await beginOperation(client, ctx, 'inventory.transfer.receive', input.idempotencyKey);
  if (operation.replayed) return { ...operation.result, replayed: true };
  const destination = await target(client, ctx, input.skuId, input.destinationLocationId);
    stockQuantity.validate(destination,quantity);
  const secondaryQuantity=stockQuantity.secondary(destination,input.secondaryQuantity);
  const at = input.occurredAt || nowIso();
  const groupId = input.groupId || newId('grp');
  let lot = null;
  if (destination.tracking_mode === 'lot') lot = await resolveLot(client, ctx, destination, input, at, false);
  let serialUnitIds = [];
  if (destination.tracking_mode === 'serial') {
    const ids = [...new Set((input.serialUnitIds || []).map(String))];
    if (ids.length !== quantity) throw new ValidationError('Select every serialized unit that arrived.');
    const moved = await client.query(`UPDATE serial_units SET status='in_stock',location_id=$4,condition='good',updated_at=$5
      WHERE workspace_id=$1 AND sku_id=$2 AND status='issued' AND location_id IS NULL
        AND id=ANY($3::text[]) RETURNING id`,
    [ctx.workspaceId, destination.id, ids, destination.location_id, at]);
    if (moved.rows.length !== quantity) {
      throw new InvariantError('One or more serialized units are no longer in transfer custody.', 'unit_not_in_transit');
    }
    serialUnitIds = ids;
    await serialBatchDeltas(client,ctx,ids,null,destination.location_id,at);
  }
  const destinationAfter = await balanceDelta(client, ctx, destination, quantity, at);
  if (lot) await lotDelta(client, ctx, lot.id, destination.location_id, quantity, at);
  const movementId = await movement(client, ctx, destination, { groupId, operation: 'transfer', leg: 'in',
    counterpartyLocationId: input.sourceLocationId, quantityDelta: quantity,secondaryQuantityDelta:secondaryQuantity, balanceAfter: destinationAfter,
    lotId: lot?.id, notes: input.notes, reference: input.reference, occurredAt: at });
  await recordMovementSerials(client, ctx, movementId, serialUnitIds);
  const result = { groupId, movementId, destinationAfter, quantity, lotId: lot?.id || null, serialUnitIds };
  await completeOperation(client, operation, result);
  return { ...result, replayed: false };
}

async function adjustInTransaction(client,rawContext,input){
  const ctx = context(rawContext);
  const counted = exact.safeNumber(input.countedQuantity,{label:'Counted quantity'});
  if(counted>physicalInput.MAX_QUANTITY)throw new ValidationError('Counted quantity exceeds the supported range.');
  if (!input.reasonCode) throw new ValidationError('A count correction requires a reason.');
    await requirePermission(client, ctx, permissions.ADJUST, 'correct counts');
    const operation = await beginOperation(client, ctx, 'inventory.adjust', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await target(client, ctx, input.skuId, input.locationId);
    stockQuantity.validate(row,counted,{positive:false});
    if (row.tracking_mode !== 'quantity') throw new ValidationError('Lot and serial counts must identify the affected stock.');
    const currentResult = await client.query(`SELECT on_hand FROM balances
      WHERE workspace_id = $1 AND sku_id = $2 AND location_id = $3 FOR UPDATE`,
    [ctx.workspaceId, row.id, row.location_id]);
    const expected = stockQuantity.validate(row,currentResult.rows[0]?.on_hand||0,{positive:false,signed:true,total:true});
    const delta=stockQuantity.validate(row,exact.subtract(counted,expected),{positive:false,signed:true,total:true});
    const weightBefore=(await client.query('SELECT secondary_on_hand FROM balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3',[ctx.workspaceId,row.id,row.location_id])).rows[0]?.secondary_on_hand||0;
    const countedWeight=stockQuantity.secondary(row,input.secondaryCountedQuantity,{positive:false,total:true}),secondaryCountDelta=countedWeight===null?null:exact.safeNumber(exact.subtract(countedWeight,weightBefore),{signed:true});
    if (!delta&&secondaryCountDelta)throw new ValidationError('A weight-only count change needs a measured stock correction with its cost review.');
    if (!delta) {
      const result = { unchanged: true, balanceAfter: counted };
      await completeOperation(client, operation, result);
      return { ...result, replayed: false };
    }
    const at = input.occurredAt || nowIso();
    const groupId = newId('grp');
    if(delta<0)await require('../operations/postgres-return-holds').assertCanMove(client,ctx,{skuId:row.id,locationId:row.location_id,quantity:-delta});
    const balanceAfter = await balanceDelta(client, ctx, row, delta, at);
    const movementId = await movement(client, ctx, row, { groupId, operation: 'adjust', quantityDelta: delta,secondaryQuantityDelta:secondaryCountDelta,
      balanceAfter, reasonCode: input.reasonCode, notes: input.notes, reference: input.reference, occurredAt: at });
    const adjustmentId = newId('adj');
    await client.query(`INSERT INTO adjustments
      (id, workspace_id, movement_id, sku_id, location_id, expected_qty, counted_qty,
       reason_code, notes, actor_user_id, created_at,secondary_expected_qty,secondary_counted_qty)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [adjustmentId, ctx.workspaceId, movementId, row.id, row.location_id, expected, counted,
      input.reasonCode, input.notes || null, ctx.actorId, at,countedWeight===null?null:weightBefore,countedWeight]);
    const result = { adjustmentId, movementId, groupId, expected, counted, balanceAfter };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
}

async function adjust(database, rawContext, input) {
  return database.transaction((client)=>adjustInTransaction(client,rawContext,input),
    { isolation: 'SERIALIZABLE', retrySafe: Boolean(input.idempotencyKey) });
}

async function reweighInTransaction(client,rawContext,input){
  const ctx=context(rawContext);
  await requirePermission(client,ctx,permissions.ADJUST,'correct a measured count');
  await require('../operations/postgres-warehouse-access').assertLocations(client,ctx,[input.locationId]);
  const operation=await beginOperation(client,ctx,'inventory.adjust_measure',input.idempotencyKey);
  if(operation.replayed)return {...operation.result,replayed:true};
  const row=await target(client,ctx,input.skuId,input.locationId);
  if(!row.secondary_unit_label)throw new ValidationError('Choose stock with an independent measure.');
  const counted=stockQuantity.secondary(row,input.countedSecondaryQuantity,{total:true});
  const balance=(await client.query(`SELECT on_hand,secondary_on_hand FROM balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3 FOR UPDATE`,
    [ctx.workspaceId,row.id,row.location_id])).rows[0];
  if(!balance||Number(balance.on_hand)<=0||Number(balance.secondary_on_hand)<=0)
    throw new ValidationError('Record the exact stock and its previous measure before correcting it.');
  const availability=await require('./postgres-stock-availability').read(client,ctx.workspaceId,row.id,row.location_id);
  if(availability.committed||availability.reserved)throw new ValidationError('Resolve the existing stock commitments before correcting its independent measure.');
  const at=nowIso(),groupId=newId('grp');
  let before=balance.secondary_on_hand,lotId=null,serialId=null;
  if(row.tracking_mode==='lot'){
    const batch=(await client.query(`SELECT l.id,b.secondary_quantity FROM lots l JOIN lot_balances b ON b.workspace_id=l.workspace_id AND b.lot_id=l.id
      WHERE l.workspace_id=$1 AND l.id=$2 AND l.sku_id=$3 AND b.location_id=$4 AND b.quantity>0 FOR UPDATE OF b`,
      [ctx.workspaceId,input.lotId,row.id,row.location_id])).rows[0];
    if(!batch?.secondary_quantity)throw new ValidationError('Choose the exact retained lot and its recorded measure.');
    before=batch.secondary_quantity;lotId=batch.id;
  }
  if(row.tracking_mode==='serial'){
    const serial=(await client.query(`SELECT id,lot_id,secondary_quantity FROM serial_units WHERE workspace_id=$1 AND id=$2
      AND sku_id=$3 AND location_id=$4 AND status='in_stock' FOR UPDATE`,[ctx.workspaceId,input.serialUnitId,row.id,row.location_id])).rows[0];
    if(!serial?.secondary_quantity)throw new ValidationError('Choose the exact retained serial and its recorded measure.');
    before=serial.secondary_quantity;lotId=serial.lot_id;serialId=serial.id;
  }
  const delta=stockQuantity.secondary(row,exact.subtract(counted,before),{positive:false,signed:true,total:true});
  if(!delta)throw new ValidationError('The measured stock no longer has the reviewed difference.');
  if(serialId){
    await client.query('UPDATE serial_units SET secondary_quantity=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,serialId,counted,at]);
    if(lotId){
      const changed=await client.query(`UPDATE lot_balances SET secondary_quantity=secondary_quantity+$4,updated_at=$5
        WHERE workspace_id=$1 AND lot_id=$2 AND location_id=$3 AND quantity>0 AND secondary_quantity+$4>0 RETURNING lot_id`,
        [ctx.workspaceId,lotId,row.location_id,delta,at]);
      if(!changed.rowCount)throw new ValidationError('The serial’s retained lot no longer matches its recorded measure.');
    }
  }
  await balanceDelta(client,ctx,row,0,at);
  const movementId=await movement(client,ctx,row,{groupId,operation:'adjust',quantityDelta:0,secondaryQuantityDelta:delta,
    balanceAfter:balance.on_hand,lotId,serialUnitId:serialId,reasonCode:'cycle_count_measure',reference:input.reference,notes:input.notes,occurredAt:at});
  if(lotId&&!serialId)await client.query('UPDATE lot_balances SET updated_at=$4 WHERE workspace_id=$1 AND lot_id=$2 AND location_id=$3',
    [ctx.workspaceId,lotId,row.location_id,at]);
  if(serialId)await client.query('INSERT INTO stockchief_runtime.inventory_movement_serial_units(workspace_id,movement_id,serial_unit_id) VALUES($1,$2,$3)',
    [ctx.workspaceId,movementId,serialId]);
  const adjustmentId=newId('adj');
  await client.query(`INSERT INTO adjustments(id,workspace_id,movement_id,sku_id,location_id,expected_qty,counted_qty,
    reason_code,notes,actor_user_id,created_at,secondary_expected_qty,secondary_counted_qty)
    VALUES($1,$2,$3,$4,$5,$6,$6,'cycle_count_measure',$7,$8,$9,$10,$11)`,[adjustmentId,ctx.workspaceId,movementId,row.id,row.location_id,
    balance.on_hand,input.notes,ctx.actorId,at,before,counted]);
  const result={adjustmentId,movementId,groupId,secondaryBefore:before,secondaryCounted:counted};
  await completeOperation(client,operation,result);
  return {...result,replayed:false};
}

module.exports = { receive, receiveInTransaction, receiveManyInTransaction, receiveBatchInTransaction, issue, issueInTransaction, transfer, transferInTransaction,reweighInTransaction,
  dispatchTransferInTransaction, receiveTransferInTransaction, adjust,adjustInTransaction,assertOutboundBatches };
