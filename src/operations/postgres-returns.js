'use strict';

const { newId, nowIso, trimOrNull } = require('../lib/util');
const { ValidationError, NotFoundError, InvariantError } = require('../domain/errors');
const permissions = require('../actions/permissions');
const inventory = require('../domain/postgres-inventory-engine');
const costing = require('../accounting/postgres-costing');
const ledger = require('../accounting/postgres-ledger');
const workflows = require('./postgres-business-workflows');
const exactQuantity=require('../domain/exact-quantity');
const stockQuantity=require('../domain/stock-quantity');
const { goodsLeft } = require('../sales/returnable-order');

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new ValidationError(`${label} must be a whole number above zero.`);
  return number;
}

function nonNegativeInteger(value, label) {
  const number = Number(value || 0);
  if (!Number.isSafeInteger(number) || number < 0) throw new ValidationError(`${label} must be a whole number of zero or more.`);
  return number;
}

function parseJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || JSON.stringify(fallback)); } catch { return fallback; }
}

const refundSummary=require('./return-money').summary;

function requireContext(ctx) {
  if (!ctx?.workspaceId || !ctx?.actorId) throw new ValidationError('A workspace and acting user are required.');
  return ctx;
}

async function requirePermission(client, ctx, permission, action) {
  const result = await client.query('SELECT role,permissions FROM users WHERE id=$1 AND workspace_id=$2',
    [ctx.actorId, ctx.workspaceId]);
  if (!result.rows.length) throw new ValidationError('The acting user does not belong to this inventory.');
  permissions.assertCan(result.rows[0], permission, action);
}

async function beginOperation(client, ctx, kind, rawKey) {
  await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'returns.core');
  const key = String(rawKey || '').trim();
  if (!key) throw new ValidationError('A durable idempotency key is required.');
  const id = newId('pgop');
  const inserted = await client.query(`INSERT INTO stockchief_runtime.business_operations
      (id,workspace_id,kind,idempotency_key) VALUES($1,$2,$3,$4)
      ON CONFLICT(workspace_id,kind,idempotency_key) DO NOTHING RETURNING id`,
  [id, ctx.workspaceId, kind, key]);
  if (inserted.rows.length) return { id, key, kind, ctx, replayed: false };
  const prior = await client.query(`SELECT id,status,result FROM stockchief_runtime.business_operations
    WHERE workspace_id=$1 AND kind=$2 AND idempotency_key=$3 FOR UPDATE`, [ctx.workspaceId, kind, key]);
  if (prior.rows[0]?.status === 'COMPLETED') return { id: prior.rows[0].id, key, replayed: true, result: prior.rows[0].result };
  throw new InvariantError('That return operation is already running.', 'operation_in_progress');
}

async function completeOperation(client, operation, result) {
  await client.query(`UPDATE stockchief_runtime.business_operations
    SET status='COMPLETED',result=$2::jsonb,completed_at=now() WHERE id=$1`,
  [operation.id, JSON.stringify(result)]);
  await require('./postgres-workflow-ownership').captureResult(client,operation,result);
}

function transaction(database, callback) {
  return database.transaction(callback, { isolation: 'SERIALIZABLE', retrySafe: true });
}

async function addSalesEvent(client, ctx, salesOrderId, type, detail, key) {
  await client.query(`INSERT INTO sales_order_events
    (id,workspace_id,sales_order_id,event_type,detail,actor_user_id,idempotency_key,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(workspace_id,idempotency_key) DO NOTHING`,
  [newId('soevt'), ctx.workspaceId, salesOrderId, type, JSON.stringify(detail || {}), ctx.actorId, key, nowIso()]);
}

async function nextReturnNumber(client, workspaceId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`number:${workspaceId}:customer_returns`]);
  const count = await client.query('SELECT COUNT(*) AS count FROM customer_returns WHERE workspace_id=$1', [workspaceId]);
  return `RMA-${String(Number(count.rows[0].count) + 1001).padStart(5, '0')}`;
}

async function readReturn(queryable, workspaceId, id, lock = false) {
  const header = await queryable.query(`SELECT r.*,so.order_number,so.customer_id,so.currency,
      c.name AS customer_name,q.name AS quarantine_name
    FROM customer_returns r JOIN sales_orders so ON so.id=r.sales_order_id AND so.workspace_id=r.workspace_id
    JOIN customers c ON c.id=so.customer_id AND c.workspace_id=r.workspace_id
    JOIN locations q ON q.id=r.quarantine_location_id AND q.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND r.id=$2${lock ? ' FOR UPDATE OF r' : ''}`, [workspaceId, id]);
  if (!header.rows.length) throw new NotFoundError('That customer return could not be found.');
  const lines = await queryable.query(`SELECT rl.*,sol.quantity_fulfilled,sol.unit_price_minor,s.item_id,s.code,
      s.variant_label,i.name AS item_name,i.tracking_mode,i.unit_label,i.quantity_increment,i.secondary_unit_label
    FROM customer_return_lines rl JOIN sales_order_lines sol ON sol.id=rl.sales_order_line_id
    JOIN skus s ON s.id=rl.sku_id JOIN items i ON i.id=s.item_id
    WHERE rl.workspace_id=$1 AND rl.customer_return_id=$2 ORDER BY rl.created_at,rl.id`, [workspaceId, id]);
  const deferredReceiptIds=(await queryable.query("SELECT h.source_entry_id FROM accounting_history_corrections h JOIN accounting_journal_entries e ON e.workspace_id=h.workspace_id AND e.id=h.source_entry_id WHERE h.workspace_id=$1 AND h.kind='pending_return_cost' AND e.source_record_type='customer_return' AND e.source_record_id=$2",[workspaceId,id])).rows.map(r=>r.source_entry_id);
  const postedRefunds=(await queryable.query("SELECT r.* FROM accounting_sale_refunds r JOIN accounting_journal_entries e ON e.workspace_id=r.workspace_id AND e.id=r.journal_entry_id WHERE r.workspace_id=$1 AND e.source_record_type='customer_return' AND e.source_record_id=$2 AND e.status='POSTED' ORDER BY r.id",[workspaceId,id])).rows;const receiptCredits=await require('./postgres-return-credits').read(queryable,workspaceId,id);return { ...header.rows[0],postedRefunds,receiptCredits,deferredReceiptIds, lines: lines.rows.map((line) => ({ ...line,
    receiveMovementIds: parseJson(line.receive_movement_ids, []),
    dispositionMovementIds: parseJson(line.disposition_movement_ids, []),
    trackingEvidence: parseJson(line.tracking_evidence, {}),
  })) };
}

async function getCustomerReturn(database, workspaceId, id) {
  return readReturn(database, workspaceId, id, false);
}

function pageBounds(page){
  if(!page)return null;
  const limit=Number(page.limit),offset=Number(page.offset||0);
  if(!Number.isSafeInteger(limit)||limit<1||limit>201||!Number.isSafeInteger(offset)||offset<0||offset>1000000)
    throw new ValidationError('Choose a valid return-list page.');
  return {limit,offset};
}

async function listCustomerReturns(database, workspaceId, salesOrderId = null, page = null) {
  const bounds=pageBounds(page);
  const result = await database.query(`SELECT r.*,so.order_number,c.name AS customer_name
    FROM customer_returns r JOIN sales_orders so ON so.id=r.sales_order_id AND so.workspace_id=r.workspace_id
    JOIN customers c ON c.id=so.customer_id AND c.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND ($2::text IS NULL OR r.sales_order_id=$2)
    ORDER BY r.created_at DESC,r.id DESC${bounds?' LIMIT $3 OFFSET $4':''}`, [workspaceId, salesOrderId,...(bounds?[bounds.limit,bounds.offset]:[])]);
  return result.rows;
}

async function requestCustomerReturn(database, rawContext, input) {
  const ctx = requireContext(rawContext);
  if (!Array.isArray(input.lines) || !input.lines.length) throw new ValidationError('Choose at least one fulfilled order line to return.');
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.AUTHORIZE_CUSTOMER_RETURN, 'authorize customer returns');
    const operation = await beginOperation(client, ctx, 'customer_return.request', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const orderResult = await client.query(`SELECT * FROM sales_orders WHERE id=$1 AND workspace_id=$2 FOR UPDATE`,
      [input.salesOrderId, ctx.workspaceId]);
    const order = orderResult.rows[0];
    if (!order) throw new NotFoundError('That customer order could not be found.');
    const shippedLines = (await client.query(`SELECT quantity_fulfilled FROM sales_order_lines
      WHERE workspace_id=$1 AND sales_order_id=$2`, [ctx.workspaceId, order.id])).rows;
    if (!goodsLeft(order.status, shippedLines)) {
      throw new ValidationError('Only goods that actually left can be returned.');
    }
    const location = await client.query(`SELECT id FROM locations WHERE id=$1 AND workspace_id=$2 AND is_active=1`,
      [input.quarantineLocationId, ctx.workspaceId]);
    if (!location.rows.length) throw new ValidationError('Choose an active quarantine location.');
    const resolution = String(input.resolution || 'REFUND').toUpperCase();
    if (!['REFUND', 'EXCHANGE', 'NO_REFUND'].includes(resolution)) throw new ValidationError('Choose refund, exchange, or no refund.');
    const id = newId('rma'); const at = nowIso(); const returnNumber = await nextReturnNumber(client, ctx.workspaceId);
    await client.query(`INSERT INTO customer_returns
      (id,workspace_id,return_number,sales_order_id,status,resolution,reason,quarantine_location_id,created_by_user_id,created_at,receipt_credit_policy)
      VALUES($1,$2,$3,$4,'REQUESTED',$5,$6,$7,$8,$9,CASE WHEN $5='REFUND' THEN 'RECEIPT_CREDIT_V1' ELSE NULL END)`,
    [id, ctx.workspaceId, returnNumber, order.id, resolution, trimOrNull(input.reason), input.quarantineLocationId, ctx.actorId, at]);
    for (const [index, requested] of input.lines.entries()) {
      const lineResult = await client.query(`SELECT sol.*,s.item_id FROM sales_order_lines sol JOIN skus s ON s.id=sol.sku_id
        WHERE sol.workspace_id=$1 AND sol.sales_order_id=$2 AND sol.id=$3 FOR UPDATE`,
      [ctx.workspaceId, order.id, requested.salesOrderLineId]);
      const line = lineResult.rows[0];
      if (!line) throw new ValidationError(`Return line ${index + 1} is not on that order.`);
      const quantity = stockQuantity.validate(await stockQuantity.forSku(client,ctx,line.sku_id),requested.quantity,{label:`Return line ${index + 1} quantity`});
      const prior = await client.query(`SELECT COALESCE(SUM(rl.quantity_authorized),0)::numeric AS quantity
        FROM customer_return_lines rl JOIN customer_returns r ON r.id=rl.customer_return_id
        WHERE rl.workspace_id=$1 AND rl.sales_order_line_id=$2 AND r.status<>'CANCELLED'`, [ctx.workspaceId, line.id]);
      if (exactQuantity.safeNumber(exactQuantity.add(prior.rows[0].quantity,quantity)) > Number(line.quantity_fulfilled)) {
        throw new ValidationError(`Return line ${index + 1} exceeds the quantity that actually left.`);
      }
      await client.query(`INSERT INTO customer_return_lines
        (id,workspace_id,customer_return_id,sales_order_line_id,sku_id,quantity_authorized,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
      [newId('rmal'), ctx.workspaceId, id, line.id, line.sku_id, quantity, at]);
    }
    await addSalesEvent(client, ctx, order.id, 'customer_return_requested', { customerReturnId: id, returnNumber, resolution },
      `${operation.key}:event`);
    const result = { customerReturnId: id, returnNumber, status: 'REQUESTED' };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function authorizeCustomerReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.AUTHORIZE_CUSTOMER_RETURN, 'authorize customer returns');
    const operation = await beginOperation(client, ctx, 'customer_return.authorize', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readReturn(client, ctx.workspaceId, id, true);
    if (row.status !== 'REQUESTED') throw new ValidationError('Only a requested return can be authorized.');
    const at = nowIso();
    await client.query(`UPDATE customer_returns SET status='AUTHORIZED',authorized_by_user_id=$3,authorized_at=$4
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, ctx.actorId, at]);
    await addSalesEvent(client, ctx, row.sales_order_id, 'customer_return_authorized',
      { customerReturnId: id, returnNumber: row.return_number }, `${operation.key}:event`);
    const result = { customerReturnId: id, status: 'AUTHORIZED' };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function fulfillmentEvidence(client, ctx, salesOrderLineId) {
  const result = await client.query(`WITH evidence AS(SELECT icm.inventory_movement_id,icm.journal_entry_id,
      ABS(icm.quantity_delta)::numeric AS quantity,ABS(icm.secondary_quantity_delta)::numeric AS secondary_quantity,
      ABS(icm.cost_delta_minor)::bigint AS cost_minor,m.lot_id,je.posted_at,je.metadata,icm.created_at AS source_at,icm.id AS source_id
    FROM accounting_inventory_cost_movements icm
    JOIN accounting_journal_entries je ON je.id=icm.journal_entry_id AND je.workspace_id=icm.workspace_id
    JOIN movements m ON m.id=icm.inventory_movement_id AND m.workspace_id=icm.workspace_id
    WHERE icm.workspace_id=$1 AND je.source_type='sale_fulfillment'
      AND je.status='POSTED' AND je.metadata::jsonb->>'salesOrderLineId'=$2
      AND icm.quantity_delta<0 AND NOT(je.metadata::jsonb?'kitComponents')
    UNION ALL SELECT je.metadata::jsonb->>'movementId',je.id,(je.metadata::jsonb->>'quantity')::numeric,NULL::numeric,(je.metadata::jsonb->>'cogsMinor')::bigint,NULL::text,je.posted_at,je.metadata,je.created_at,je.id
    FROM accounting_journal_entries je WHERE je.workspace_id=$1 AND je.source_type='sale_fulfillment' AND je.status='POSTED' AND je.metadata::jsonb->>'salesOrderLineId'=$2 AND je.metadata::jsonb?'kitComponents') SELECT * FROM evidence ORDER BY posted_at,source_at,source_id`, [ctx.workspaceId, salesOrderLineId]);
  const physical=result.rows.map((row) => ({ inventoryMovementId: row.inventory_movement_id,
    originalJournalEntryId: row.journal_entry_id, quantity: Number(row.quantity),secondaryQuantity:row.secondary_quantity==null?null:Number(row.secondary_quantity),costMinor: Number(row.cost_minor),
    lotId: row.lot_id || null,pricing:parseJson(row.metadata,{}) }));
  return physical.concat(await require('../purchasing/direct-shipment-return-evidence').read(client,ctx,salesOrderLineId));
}

async function existingAllocations(client, ctx, salesOrderLineId) {
  const rows = await client.query(`SELECT rl.tracking_evidence FROM customer_return_lines rl
    JOIN customer_returns r ON r.id=rl.customer_return_id AND r.workspace_id=rl.workspace_id
    WHERE rl.workspace_id=$1 AND rl.sales_order_line_id=$2 AND r.status<>'CANCELLED'`,
  [ctx.workspaceId, salesOrderLineId]);
  return rows.rows.flatMap((row) => parseJson(row.tracking_evidence, {}).costAllocations || []);
}

function allocateCost(evidence, used, quantity, preferredMovementIds = [],secondaryQuantity=null) {
  const usedByMovement = new Map();
  for (const allocation of used) {
    const key = allocation.evidenceId||allocation.inventoryMovementId;
    const current = usedByMovement.get(key) || { quantity: 0, costMinor: 0,secondaryQuantity:0,missingWeight:false };
    current.quantity=exactQuantity.safeNumber(exactQuantity.add(current.quantity,allocation.quantity||0));
    current.costMinor += Number(allocation.costMinor || 0);
    current.secondaryQuantity=exactQuantity.safeNumber(exactQuantity.add(current.secondaryQuantity,allocation.secondaryQuantity||0));
    current.missingWeight=current.missingWeight||allocation.secondaryQuantity==null;
    usedByMovement.set(key, current);
  }
  const preferred = new Set(preferredMovementIds);
  const ordered = preferred.size ? evidence.filter((row) => preferred.has(row.evidenceId||row.inventoryMovementId)) : evidence;
  const allocations = []; let remaining = quantity,remainingWeight=secondaryQuantity;
  for (const source of ordered) {
    if (!remaining) break;
    const prior = usedByMovement.get(source.evidenceId||source.inventoryMovementId) || { quantity: 0, costMinor: 0,secondaryQuantity:0,missingWeight:false };
    const availableQuantity = exactQuantity.safeNumber(exactQuantity.subtract(source.quantity,prior.quantity),{signed:true});
    const availableCost = source.costMinor - prior.costMinor;
    if (availableQuantity <= 0) continue;
    const take = Math.min(remaining, availableQuantity);
    let takenWeight=null,pricingBefore=prior.quantity,pricingQuantity=take,sourceMeasure=source.quantity;
    if(source.secondaryQuantity!==null&&source.secondaryQuantity!==undefined){
      if(prior.quantity>0&&prior.missingWeight)throw new ValidationError('The original returned weight needs reconciliation before receiving more of these goods.');
      const availableWeight=exactQuantity.safeNumber(exactQuantity.subtract(source.secondaryQuantity,prior.secondaryQuantity));
      if(remainingWeight===null&&take!==availableQuantity)
        throw new ValidationError('Enter the actual returned weight before crediting a partial measured shipment.');
      takenWeight=take===availableQuantity?availableWeight:remainingWeight;
      if(takenWeight<=0||takenWeight>availableWeight||(take===availableQuantity)!==(takenWeight===availableWeight))
        throw new ValidationError('Returned pieces and actual weight must match their original shipment evidence.');
      if(remainingWeight!==null&&takenWeight>remainingWeight)
        throw new ValidationError('Choose the original measured shipment that matches these returned goods.');
      pricingBefore=prior.secondaryQuantity;pricingQuantity=takenWeight;sourceMeasure=source.secondaryQuantity;
    }else if(remainingWeight!==null)throw new ValidationError('The original shipment has no confirmed weight evidence.');
    const costMeasure=takenWeight??take,availableMeasure=takenWeight===null?availableQuantity:
      exactQuantity.safeNumber(exactQuantity.subtract(source.secondaryQuantity,prior.secondaryQuantity));
    const costMinor = take === availableQuantity ? availableCost : exactQuantity.ratioMinor(availableCost,costMeasure,availableMeasure);
    const calculator=require('../pricing/calculator'),pricing=source.pricing||{};
    const amounts=Number.isSafeInteger(pricing.grossMinor??pricing.revenueMinor)?calculator.monetaryPortion(pricing,sourceMeasure,pricingBefore,pricingQuantity):{};
    // Product returns do not implicitly refund delivery/service charges or
    // their tax. Any such financial credit needs its own authorized scope.
    if(amounts.chargeTaxMinor)amounts.taxMinor-=amounts.chargeTaxMinor;
    if(amounts.grossMinor!==undefined&&amounts.discountMinor!==undefined){amounts.chargesMinor=Math.min(0,amounts.chargesMinor||0);amounts.revenueMinor=amounts.grossMinor-amounts.discountMinor+amounts.chargesMinor;}
    allocations.push({ inventoryMovementId: source.inventoryMovementId,...(source.evidenceId?{evidenceId:source.evidenceId}:{}),
      originalJournalEntryId: source.originalJournalEntryId, quantity: take,...(takenWeight===null?{}:{secondaryQuantity:takenWeight}),costMinor,...amounts,...(source.pricing?.kitComponents?{kitComponents:source.pricing.kitComponents}:{}) });
    remaining=exactQuantity.safeNumber(exactQuantity.subtract(remaining,take));
    if(remainingWeight!==null&&takenWeight!==null)remainingWeight=exactQuantity.safeNumber(exactQuantity.subtract(remainingWeight,takenWeight));
  }
  if (remaining) throw new ValidationError('The return quantity exceeds the fulfilled inventory-cost evidence.');
  if(remainingWeight!==null&&remainingWeight!==0)throw new ValidationError('The returned weight differs from the selected original shipment evidence.');
  return allocations;
}

async function resolveReturnIdentity(client, ctx, line, raw, evidence, quantity) {
  if (line.tracking_mode === 'quantity') return { preferredMovementIds: [], tracking: {} };
  if (line.tracking_mode === 'lot') {
    let lotId = trimOrNull(raw.lotId);
    if (!lotId && trimOrNull(raw.lotCode)) {
      const lot = await client.query(`SELECT id FROM lots WHERE workspace_id=$1 AND sku_id=$2 AND lower(code)=lower($3)`,
        [ctx.workspaceId, line.sku_id, raw.lotCode]);
      lotId = lot.rows[0]?.id || null;
    }
    if (!lotId) throw new ValidationError(`${line.item_name}: enter the returned lot or batch number.`);
    const proven = evidence.filter((row) => row.lotId === lotId);
    if (!proven.length) throw new ValidationError(`${line.item_name}: that lot is not proven to have left on this order.`);
    return { preferredMovementIds: proven.map((row) => row.evidenceId||row.inventoryMovementId), tracking: { lotId } };
  }
  const serials = [...new Set((raw.serials || []).map((value) => String(value).trim()).filter(Boolean))];
  if (serials.length !== quantity) throw new ValidationError(`${line.item_name}: scan every returned serial number.`);
  const movementIds = evidence.map((row) => row.inventoryMovementId);
  const units = await client.query(`SELECT su.id,su.serial,su.secondary_quantity,ims.movement_id FROM serial_units su
    JOIN stockchief_runtime.inventory_movement_serial_units ims ON ims.serial_unit_id=su.id AND ims.workspace_id=su.workspace_id
    WHERE su.workspace_id=$1 AND su.sku_id=$2 AND su.status='issued'
      AND ims.movement_id=ANY($3::text[]) AND lower(su.serial)=ANY($4::text[])`,
  [ctx.workspaceId, line.sku_id, movementIds, serials.map((serial) => serial.toLowerCase())]);
  const direct=evidence.filter(source=>source.directSerialUnitId&&serials.some(serial=>serial.toLowerCase()===source.directSerial.toLowerCase()));
  const externalUnits=direct.length?(await client.query(`SELECT id,serial,secondary_quantity FROM serial_units WHERE workspace_id=$1 AND sku_id=$2
    AND status='issued' AND location_id IS NULL AND id=ANY($3::text[]) FOR UPDATE`,[ctx.workspaceId,line.sku_id,direct.map(source=>source.directSerialUnitId)])).rows:[];
  for(const unit of externalUnits)units.rows.push({...unit,movement_id:direct.find(source=>source.directSerialUnitId===unit.id).evidenceId});
  if (units.rows.length !== quantity) {
    throw new ValidationError(`${line.item_name}: one or more serial numbers are not proven to have left on this order.`);
  }
  const measured=units.rows.some(unit=>unit.secondary_quantity!==null);
  if(measured&&units.rows.some(unit=>unit.secondary_quantity===null))throw new ValidationError('Confirm the actual weight of every original serial before receiving these returned pieces.');
  return { preferredMovementIds: units.rows.map((unit) => unit.movement_id),
    tracking: { serialUnitIds: units.rows.map((unit) => unit.id), serials: units.rows.map((unit) => unit.serial),
      secondaryQuantity:measured?exactQuantity.safeNumber(units.rows.reduce((sum,unit)=>exactQuantity.add(sum,unit.secondary_quantity),'0')):null,
      serialWeights:measured?Object.fromEntries(units.rows.map(unit=>[unit.id,Number(unit.secondary_quantity)])):null} };
}

async function previewReceiptCredit(database,ctx,id,inputLines=null){
 const row=await readReturn(database,ctx.workspaceId,id),lines=inputLines||row.lines.map(l=>({lineId:l.id,quantity:Number(l.quantity_authorized)-Number(l.quantity_received)})).filter(l=>l.quantity>0);
 if(row.receipt_credit_policy!=='RECEIPT_CREDIT_V1')return null;
 const allocations=[];
 for(const raw of lines){
  const line=row.lines.find(l=>l.id===raw.lineId);
  if(!line)throw new ValidationError('The receipt line is not on this return.');
  const profile=await stockQuantity.forSku(database,ctx,line.sku_id),quantity=stockQuantity.validate(profile,raw.quantity,{label:'Received quantity'});
  const evidence=await fulfillmentEvidence(database,ctx,line.sales_order_line_id),used=await existingAllocations(database,ctx,line.sales_order_line_id);
  const identity=inputLines?await resolveReturnIdentity(database,ctx,line,raw,evidence,quantity):{preferredMovementIds:[],tracking:{}};
  const weight=raw.secondaryQuantity??identity.tracking.secondaryQuantity??null;
  allocations.push({...line,trackingEvidence:{costAllocations:allocateCost(evidence,used,quantity,identity.preferredMovementIds,weight)}});
 }
 const groups=require('./return-money').groups({lines:allocations}),sum=key=>groups.reduce((n,g)=>n+Number(g[key]||0),0),review={policy:row.receipt_credit_policy,returnId:row.id,lines,revenueMinor:sum('revenueMinor'),taxMinor:sum('taxMinor'),priceMinor:sum('grossMinor'),chargesMinor:sum('chargesMinor'),discountMinor:sum('discountMinor'),costMinor:sum('costMinor'),currency:row.currency};review.totalMinor=review.revenueMinor+review.taxMinor;review.hash=require('../pricing/postgres-promotions').hash(review);return review;
}
async function receiveCustomerReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  if (!Array.isArray(input.lines) || !input.lines.length) throw new ValidationError('Record what physically arrived.');
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.INSPECT_CUSTOMER_RETURN, 'receive customer returns');
    const operation = await beginOperation(client, ctx, 'customer_return.receive', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readReturn(client, ctx.workspaceId, id, true);
    if (!['AUTHORIZED', 'PARTIALLY_RECEIVED'].includes(row.status)) {
      throw new ValidationError('Authorize this return before receiving it.');
    }
    if(row.receipt_credit_policy==='RECEIPT_CREDIT_V1'){await requirePermission(client,ctx,permissions.REFUND_CUSTOMER_RETURN,'credit returned goods on receipt');if(input.receiptCreditReview){const current=await previewReceiptCredit(client,ctx,id,input.lines);if(current.hash!==input.receiptCreditReview.hash)throw new ValidationError('The receipt credit changed. Review the current quantities and exact credit before proceeding.');}}
    const received = [];
    for (const [index, raw] of input.lines.entries()) {
      const line = row.lines.find((candidate) => candidate.id === raw.lineId);
      if (!line) throw new ValidationError(`Received line ${index + 1} is not authorized on this return.`);
      const stockProfile=await stockQuantity.forSku(client,ctx,line.sku_id);
      const quantity = stockQuantity.validate(stockProfile,raw.quantity,{label:`${line.item_name} received quantity`});
      if (exactQuantity.safeNumber(exactQuantity.add(line.quantity_received,quantity)) > Number(line.quantity_authorized)) {
        throw new ValidationError(`${line.item_name}: received quantity exceeds the authorization.`);
      }
      const evidence = await fulfillmentEvidence(client, ctx, line.sales_order_line_id);
      if (!evidence.length) throw new ValidationError(`${line.item_name}: the original fulfillment has no inventory-cost evidence.`);
      const identity = await resolveReturnIdentity(client, ctx, line, raw, evidence, quantity);
      const actualWeight=stockQuantity.secondary(stockProfile,raw.secondaryQuantity??identity.tracking.secondaryQuantity);
      const used = await existingAllocations(client, ctx, line.sales_order_line_id);
      const allocations = allocateCost(evidence, used, quantity, identity.preferredMovementIds,actualWeight);
      const costMinor = allocations.reduce((sum, allocation) => sum + allocation.costMinor, 0);
      const physical = await inventory.receiveInTransaction(client, ctx, {
        skuId: line.sku_id, locationId: row.quarantine_location_id, quantity,secondaryQuantity:actualWeight,
        lotId: identity.tracking.lotId, returnSerialUnitIds: identity.tracking.serialUnitIds,
        returnCondition: 'unknown', reasonCode: 'customer_return', reference: row.return_number,
        notes: 'Received into quarantine; condition not yet decided.',
        idempotencyKey: `${operation.key}:inventory:${line.id}`,
      });
      const deferred=row.resolution==='REFUND'&&row.receipt_credit_policy!=='RECEIPT_CREDIT_V1';if(deferred&&costMinor)await ledger.ensureSystemAccountInTransaction(client,ctx,'CUSTOMER_RETURN_COST_PENDING');let inventoryJournalEntryId = null;
      if (costMinor) {
        const posted = await ledger.postInTransaction(client, ctx, {
          postingDate:null, sourceKey: `customer-return-receipt:${operation.key}:${line.id}`,
          description: `Receive ${quantity} returned units on ${row.return_number}`,
          sourceType: 'customer_return_receipt', sourceRecordType: 'customer_return', sourceRecordId: id,
          currency: row.currency, metadata: { customerReturnId: id, customerReturnLineId: line.id,
            movementId: physical.movementId, costMinor },
          lines: [
            { accountKey: 'INVENTORY_ASSET', debitMinor: costMinor, customerId: row.customer_id,
              itemId: line.item_id, skuId: line.sku_id, locationId: row.quarantine_location_id },
            { accountKey: deferred?'CUSTOMER_RETURN_COST_PENDING':'COST_OF_GOODS_SOLD', creditMinor: costMinor, customerId: row.customer_id,
              itemId: line.item_id, skuId: line.sku_id, locationId: row.quarantine_location_id },
          ],
        });
        inventoryJournalEntryId = posted.entry.id;
      }
      await costing.receiveInTransaction(client, ctx, { movementId: physical.movementId, totalCostMinor: costMinor,
        journalEntryId: inventoryJournalEntryId, sourceType: 'customer_return_receipt', sourceRecordId: id });
      const trackingEvidence = line.trackingEvidence || {};
      const batch = { quantity,secondaryQuantity:actualWeight,serialWeights:identity.tracking.serialWeights||null,costMinor, returnMovementId: physical.movementId, inventoryJournalEntryId,
        lotId: identity.tracking.lotId || null, serialUnitIds: identity.tracking.serialUnitIds || [],
        serials: identity.tracking.serials || [], allocations: allocations.map((allocation) => ({ ...allocation,
          inventoryJournalEntryId,costRecognition:deferred?'ON_REFUND':'ON_RECEIPT', returnMovementId: physical.movementId })) };
      trackingEvidence.receivedBatches = [...(trackingEvidence.receivedBatches || []), batch];
      trackingEvidence.costAllocations = [...(trackingEvidence.costAllocations || []), ...batch.allocations];
      const movementIds = [...line.receiveMovementIds, physical.movementId];
      await client.query(`UPDATE customer_return_lines SET quantity_received=quantity_received+$2,
        receive_movement_ids=$3,tracking_evidence=$4,updated_at=$5 WHERE id=$1`,
      [line.id, quantity, JSON.stringify(movementIds), JSON.stringify(trackingEvidence), nowIso()]);
      const credit=row.receipt_credit_policy==='RECEIPT_CREDIT_V1'?await require('./postgres-return-credits').receive(client,ctx,row,line,batch,operation.key+':'+line.id):null;
      received.push({ lineId: line.id, quantity, movementId: physical.movementId, costMinor, inventoryJournalEntryId,credit });
    }
    const incomplete = await client.query(`SELECT COUNT(*) AS count FROM customer_return_lines
      WHERE customer_return_id=$1 AND quantity_received<quantity_authorized`, [id]);
    const status = Number(incomplete.rows[0].count) ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
    await client.query(`UPDATE customer_returns SET status=$3,
      received_at=CASE WHEN $3='RECEIVED' THEN COALESCE(received_at,$4) ELSE received_at END
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, status, nowIso()]);
    await addSalesEvent(client, ctx, row.sales_order_id, 'customer_return_received',
      { customerReturnId: id, returnNumber: row.return_number, status, lines: received }, `${operation.key}:event`);
    const result = { customerReturnId: id, status, lines: received };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

function dispositionChunks(batches, quantities) {
  const available = batches.map((batch) => ({ ...batch, remaining: Number(batch.quantity),
    remainingWeight:batch.secondaryQuantity==null?null:Number(batch.secondaryQuantity),serialOffset: 0 }));
  const chunks = [];
  for (const choice of quantities) {
    let remaining = choice.quantity,remainingWeight=choice.secondaryQuantity??null;
    for (const batch of available) {
      if (!remaining || !batch.remaining) continue;
      const quantity = Math.min(remaining, batch.remaining);
      const serialUnitIds=(batch.serialUnitIds || []).slice(batch.serialOffset,batch.serialOffset+quantity);
      let secondaryQuantity=null;
      if(batch.remainingWeight!==null){
        if(serialUnitIds.length&&batch.serialWeights){
          secondaryQuantity=exactQuantity.safeNumber(serialUnitIds.reduce((sum,id)=>exactQuantity.add(sum,batch.serialWeights[id]),'0'));
        }else if(quantity===batch.remaining)secondaryQuantity=batch.remainingWeight;
        else if(remainingWeight!==null)secondaryQuantity=remainingWeight;
        else throw new ValidationError('Enter the actual restock, repair or scrap weight when splitting measured returned goods.');
        if(secondaryQuantity<=0||secondaryQuantity>batch.remainingWeight||
          (quantity===batch.remaining)!==(secondaryQuantity===batch.remainingWeight)||
          remainingWeight!==null&&secondaryQuantity>remainingWeight)
          throw new ValidationError('Disposition pieces and weights must match the exact received batches and serials.');
      }
      chunks.push({ kind: choice.kind, destinationLocationId: choice.destinationLocationId, quantity,
        secondaryQuantity,lotId: batch.lotId || null,serialUnitIds });
      batch.serialOffset += quantity;
      batch.remaining=exactQuantity.safeNumber(exactQuantity.subtract(batch.remaining,quantity));
      remaining=exactQuantity.safeNumber(exactQuantity.subtract(remaining,quantity));
      if(secondaryQuantity!==null){
        batch.remainingWeight=exactQuantity.safeNumber(exactQuantity.subtract(batch.remainingWeight,secondaryQuantity));
        if(remainingWeight!==null)remainingWeight=exactQuantity.safeNumber(exactQuantity.subtract(remainingWeight,secondaryQuantity));
      }
    }
    if (remaining) throw new InvariantError('Return disposition exceeds the received identity evidence.', 'return_identity_mismatch');
    if(remainingWeight!==null&&remainingWeight!==0)throw new ValidationError('The disposition weight differs from its received identity evidence.');
  }
  return chunks;
}

async function inspectCustomerReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  if (!Array.isArray(input.lines) || !input.lines.length) {
    throw new ValidationError('Record the physical condition and disposition of every returned unit.');
  }
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.INSPECT_CUSTOMER_RETURN, 'inspect customer returns');
    const operation = await beginOperation(client, ctx, 'customer_return.inspect', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readReturn(client, ctx.workspaceId, id, true);
    if (row.status !== 'RECEIVED') throw new ValidationError('Receive all returned goods into quarantine before inspecting them.');
    const outcomes = [];
    // With partial, only the listed lines are decided now; the rest stay in
    // quarantine for their own decision. A decided line is never decided again.
    const partial = input.partial === true;
    for (const line of row.lines) {
      const decision = input.lines.find((candidate) => candidate.lineId === line.id);
      if (Number(line.quantity_restocked) + Number(line.quantity_scrapped) + Number(line.quantity_repair) > 0) {
        if (decision && [decision.restock, decision.scrap, decision.repair].some((value) => Number(value || 0) > 0))
          throw new ValidationError(`${line.item_name} was already restocked, repaired or scrapped.`);
        continue;
      }
      if (!decision && partial) continue;
      if (!decision) throw new ValidationError(`${line.item_name}: choose restock, scrap, or repair.`);
      const profile=await stockQuantity.forSku(client,ctx,line.sku_id);
      const restock = stockQuantity.validate(profile,decision.restock||0,{positive:false,label:`${line.item_name} restock quantity`});
      const scrap = stockQuantity.validate(profile,decision.scrap||0,{positive:false,label:`${line.item_name} scrap quantity`});
      const repair = stockQuantity.validate(profile,decision.repair||0,{positive:false,label:`${line.item_name} repair quantity`});
      if (exactQuantity.canonical(exactQuantity.add(exactQuantity.add(restock,scrap),repair)) !== exactQuantity.canonical(line.quantity_received)) {
        throw new ValidationError(`${line.item_name}: dispositions must total the ${line.quantity_received} units received.`);
      }
      if (restock && !trimOrNull(decision.restockLocationId)) throw new ValidationError(`${line.item_name}: choose a restock location.`);
      if (repair && !trimOrNull(decision.repairLocationId)) throw new ValidationError(`${line.item_name}: choose a repair location.`);
      const batches = line.trackingEvidence.receivedBatches || [];
      const dispositionWeight=(value,quantity)=>!quantity||value==null||value===''?null:stockQuantity.secondary(profile,value);
      const chunks = dispositionChunks(batches, [
        { kind: 'restock', quantity: restock, destinationLocationId: decision.restockLocationId,
          secondaryQuantity:dispositionWeight(decision.restockSecondaryQuantity,restock) },
        { kind: 'repair', quantity: repair, destinationLocationId: decision.repairLocationId,
          secondaryQuantity:dispositionWeight(decision.repairSecondaryQuantity,repair) },
        { kind: 'scrap', quantity: scrap, destinationLocationId: null,
          secondaryQuantity:dispositionWeight(decision.scrapSecondaryQuantity,scrap) },
      ]);
      const movementIds = [];
      for (const [chunkIndex, chunk] of chunks.entries()) {
        const exact = chunk.lotId ? { lotId: chunk.lotId } : chunk.serialUnitIds.length ? { serialUnitIds: chunk.serialUnitIds } : {};
        if (chunk.kind === 'scrap') {
          const physical = await inventory.issueInTransaction(client, require('./postgres-return-holds').inspectionContext(ctx,id), { skuId: line.sku_id,
            locationId: row.quarantine_location_id, quantity: chunk.quantity,secondaryQuantity:chunk.secondaryQuantity,reasonCode: 'damaged',
            reference: row.return_number, idempotencyKey: `${operation.key}:${line.id}:scrap:${chunkIndex}`, ...exact });
          const prepared = await costing.prepareIssueInTransaction(client, ctx, { movementId: physical.movementId });
          let journalEntryId = null;
          if (prepared.totalCostMinor) {
            const posted = await ledger.postInTransaction(client, ctx, {
              postingDate:null, sourceKey: `customer-return-scrap:${operation.key}:${line.id}:${chunkIndex}`,
              description: `Scrap returned stock on ${row.return_number}`,
              sourceType: 'customer_return_scrap', sourceRecordType: 'customer_return', sourceRecordId: id,
              currency: row.currency, metadata: { customerReturnId: id, movementId: physical.movementId },
              lines: [
                { accountKey: 'INVENTORY_ADJUSTMENTS', debitMinor: prepared.totalCostMinor,
                  itemId: line.item_id, skuId: line.sku_id, locationId: row.quarantine_location_id },
                { accountKey: 'INVENTORY_ASSET', creditMinor: prepared.totalCostMinor,
                  itemId: line.item_id, skuId: line.sku_id, locationId: row.quarantine_location_id },
              ],
            });
            journalEntryId = posted.entry.id;
          }
          await costing.commitIssueInTransaction(client, ctx, prepared, { journalEntryId,
            sourceType: 'customer_return_scrap', sourceRecordId: id });
          movementIds.push(physical.movementId);
        } else if(chunk.destinationLocationId===row.quarantine_location_id) {
          // Physical receipt already restored these exact units and their cost.
          // Inspection can release them in place; moving them again would duplicate stock.
          const active=(await client.query('SELECT id FROM locations WHERE workspace_id=$1 AND id=$2 AND is_active=1',
            [ctx.workspaceId,chunk.destinationLocationId])).rows[0];
          if(!active)throw new ValidationError('Choose an active disposition location.');
        } else {
          const physical = await inventory.transferInTransaction(client, require('./postgres-return-holds').inspectionContext(ctx,id), { skuId: line.sku_id,
            sourceLocationId: row.quarantine_location_id, destinationLocationId: chunk.destinationLocationId,
            quantity: chunk.quantity,secondaryQuantity:chunk.secondaryQuantity,reference: row.return_number,
            idempotencyKey: `${operation.key}:${line.id}:${chunk.kind}:${chunkIndex}`, ...exact });
          await costing.transferInTransaction(client, ctx, { outMovementId: physical.outMovementId,
            inMovementId: physical.inMovementId, sourceType: `customer_return_${chunk.kind}`, sourceRecordId: id });
          movementIds.push(physical.outMovementId, physical.inMovementId);
        }
      }
      await client.query(`UPDATE customer_return_lines SET quantity_restocked=$2,quantity_scrapped=$3,
        quantity_repair=$4,condition_note=$5,disposition_movement_ids=$6,updated_at=$7 WHERE id=$1`,
      [line.id, restock, scrap, repair, trimOrNull(decision.conditionNote),
        JSON.stringify([...line.dispositionMovementIds, ...movementIds]), nowIso()]);
      outcomes.push({ lineId: line.id, restock, scrap, repair, movementIds });
    }
    if (!outcomes.length) throw new ValidationError('Choose restock, scrap, or repair for at least one returned product.');
    const undecided = Number((await client.query(`SELECT count(*) AS n FROM customer_return_lines WHERE workspace_id=$1 AND customer_return_id=$2
      AND quantity_restocked+quantity_scrapped+quantity_repair<quantity_received`, [ctx.workspaceId, id])).rows[0].n);
    if (undecided) {
      const result = { customerReturnId: id, status: 'RECEIVED', lines: outcomes, undecided };
      await completeOperation(client, operation, result);
      return { ...result, replayed: false };
    }
    const status = row.resolution === 'REFUND' ? 'AWAITING_REFUND' : row.resolution === 'EXCHANGE' ? 'INSPECTED' : 'COMPLETED';
    // A return finished by hand leaves no open agent assessment behind.
    if (await require('../db/schema-installed').has(client, 'stockchief_runtime.agent_return_assessments'))
      await client.query("UPDATE stockchief_runtime.agent_return_assessments SET status='STOPPED',problem='Finished on the return itself.',revision=revision+1 WHERE workspace_id=$1 AND return_id=$2 AND status IN ('OBSERVED','READY')", [ctx.workspaceId, id]);
    const at = nowIso();
    await client.query(`UPDATE customer_returns SET status=$3,inspected_by_user_id=$4,inspected_at=$5,
      completed_at=CASE WHEN $3='COMPLETED' THEN $5 ELSE completed_at END WHERE id=$1 AND workspace_id=$2`,
    [id, ctx.workspaceId, status, ctx.actorId, at]);
    await addSalesEvent(client, ctx, row.sales_order_id, 'customer_return_inspected',
      { customerReturnId: id, returnNumber: row.return_number, status, lines: outcomes }, `${operation.key}:event`);
    const result = { customerReturnId: id, status, lines: outcomes };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function refundCustomerReturnInTransaction(client, rawContext, id, input) {
  const providerSystem = rawContext?.systemSource === 'payment_provider_refund';
  const ctx = providerSystem ? { workspaceId: rawContext.workspaceId, actorId: null } : requireContext(rawContext);
  if (!ctx.workspaceId) throw new ValidationError('A workspace is required.');
  const destination = String(input.destination || 'CASH').toUpperCase();
  if (!['AR', 'CASH'].includes(destination)) throw new ValidationError('Choose receivable or cash as the refund destination.');
    if (providerSystem) {
      if (!rawContext.providerEffectId) throw new ValidationError('A confirmed provider refund is required.');
      const authorized = await client.query(`SELECT id FROM stockchief_runtime.provider_effects
        WHERE id=$1 AND workspace_id=$2 AND kind='payment.refund.create' AND aggregate_id=$3
          AND status='RUNNING' FOR UPDATE`, [rawContext.providerEffectId, ctx.workspaceId, id]);
      if (!authorized.rows.length) throw new ValidationError('That provider refund is not available for accounting.');
    } else await requirePermission(client, ctx, permissions.REFUND_CUSTOMER_RETURN, 'approve customer refunds');
    const operation = await beginOperation(client, ctx, 'customer_return.refund', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readReturn(client, ctx.workspaceId, id, true);
    if (row.resolution !== 'REFUND' || row.status !== 'AWAITING_REFUND') {
      throw new ValidationError('This return is not waiting for a refund.');
    }
    if((await client.query('SELECT 1 FROM stockchief_runtime.agent_return_refund_plans WHERE workspace_id=$1 AND customer_return_id=$2',
      [ctx.workspaceId,id])).rows.length)throw new ValidationError('Use the already approved refund and its original payment breakdown.');
    if(row.receipt_credit_policy==='RECEIPT_CREDIT_V1'){const result=await require('./postgres-return-credits').settle(client,ctx,row,{...input,destination},operation);await addSalesEvent(client,ctx,row.sales_order_id,'customer_return_refunded',{customerReturnId:id,returnNumber:row.return_number,...result},operation.key+':event');await require('../connections/postgres-return-review').reconcileInTransaction(client,ctx.workspaceId,{salesOrderId:row.sales_order_id});await completeOperation(client,operation,result);return {...result,replayed:false};}
    const refundGroups=require('./return-money').groups(row),amountMinor=refundSummary(row).totalMinor,refundDate=String(input.refundDate||await require('../lib/business-time').today(client,ctx.workspaceId));
    const invoiceResult = await client.query(`SELECT * FROM accounting_customer_invoices
      WHERE workspace_id=$1 AND sales_order_id=$2 FOR UPDATE`, [ctx.workspaceId, row.sales_order_id]);
    const invoice = invoiceResult.rows[0];
    if (amountMinor && !invoice) throw new ValidationError('The fulfilled order has no customer invoice to refund.');
    if (amountMinor > Number(invoice?.total_minor || 0)) throw new ValidationError('The refund exceeds the customer invoice total.');
    if (destination === 'AR' && amountMinor > Number(invoice?.balance_minor || 0)) {
      throw new ValidationError('The unpaid invoice balance is smaller than this refund. Refund the paid amount to cash instead.');
    }
    if (destination === 'CASH' && amountMinor) {
      const paid = await client.query(`SELECT COALESCE(SUM(a.amount_minor),0)::bigint AS amount
        FROM accounting_payment_allocations a WHERE a.workspace_id=$1 AND a.customer_invoice_id=$2`,
      [ctx.workspaceId, invoice.id]);
      const priorCash = await client.query(`SELECT COALESCE(SUM(coalesce(r.settled_amount_minor,r.revenue_minor+r.tax_minor)),0)::bigint AS amount
        FROM accounting_sale_refunds r JOIN accounting_journal_entries je ON je.id=r.original_journal_entry_id
        JOIN sales_order_lines sol ON sol.id=je.metadata::jsonb->>'salesOrderLineId'
        WHERE r.workspace_id=$1 AND sol.sales_order_id=$2 AND r.destination='CASH'`, [ctx.workspaceId, row.sales_order_id]);
      if (amountMinor + Number(priorCash.rows[0].amount) > Number(paid.rows[0].amount)) {
        throw new ValidationError('Cash refunds cannot exceed the amount the customer has actually paid.');
      }
    }
    const refundIds = [];
    for (const [index, group] of refundGroups.entries()) {
      if (!group.revenueMinor&&!group.taxMinor&&!group.pendingCostMinor) continue;
      const original = await client.query(`SELECT je.id,
          COALESCE(SUM(CASE WHEN a.system_key='SALES_REVENUE' THEN jl.credit_minor ELSE 0 END),0)::bigint AS revenue_minor,
          COALESCE(SUM(CASE WHEN a.system_key='COST_OF_GOODS_SOLD' THEN jl.debit_minor ELSE 0 END),0)::bigint AS cogs_minor,
          COALESCE(SUM(CASE WHEN a.system_key='SALES_TAX_PAYABLE' THEN jl.credit_minor ELSE 0 END),0)::bigint AS tax_minor
        FROM accounting_journal_entries je JOIN accounting_journal_lines jl ON jl.entry_id=je.id
        JOIN accounting_accounts a ON a.id=jl.account_id WHERE je.workspace_id=$1 AND je.id=$2
          AND je.source_type='sale_fulfillment' AND je.status='POSTED' GROUP BY je.id`,
      [ctx.workspaceId, group.originalJournalEntryId]);
      if (!original.rows.length) throw new ValidationError('The original fulfilled sale accounting entry could not be verified.');
      const prior = await client.query(`SELECT COALESCE(SUM(revenue_minor),0)::bigint AS revenue,COALESCE(SUM(tax_minor),0)::bigint AS tax,
          COALESCE(SUM(cogs_minor),0)::bigint AS cogs FROM accounting_sale_refunds
        WHERE workspace_id=$1 AND original_journal_entry_id=$2`, [ctx.workspaceId, group.originalJournalEntryId]);
      if (Number(prior.rows[0].revenue) + group.revenueMinor > Number(original.rows[0].revenue_minor)
        ||Number(prior.rows[0].tax)+group.taxMinor>Number(original.rows[0].tax_minor)
        || Number(prior.rows[0].cogs) + group.costMinor > Number(original.rows[0].cogs_minor)) {
        throw new ValidationError('This refund exceeds the unrefunded amount on the original fulfilled sale.');
      }
      let journalEntryId = null;
      if (group.revenueMinor||group.taxMinor||group.pendingCostMinor) {
        const posted = await ledger.postInTransaction(client, ctx, {
          postingDate: refundDate,
          sourceKey: `customer-return-refund:${id}:${index}`,
          description: `Refund ${row.return_number}`, sourceType: 'sales_refund',
          sourceRecordType: 'customer_return', sourceRecordId: id, currency: row.currency,
          metadata: { customerReturnId: id, originalJournalEntryId: group.originalJournalEntryId,
            revenueMinor: group.revenueMinor,taxMinor:group.taxMinor,cogsMinor: group.costMinor, destination },
          lines: [
            { accountKey: 'SALES_RETURNS', debitMinor: group.revenueMinor, customerId: row.customer_id,
              itemId: group.itemId, skuId: group.skuId },
            {accountKey:'SALES_TAX_PAYABLE',debitMinor:group.taxMinor,customerId:row.customer_id},
            {accountKey:'CUSTOMER_RETURN_COST_PENDING',debitMinor:group.pendingCostMinor},
            {accountKey:'COST_OF_GOODS_SOLD',creditMinor:group.pendingCostMinor},
            { accountKey: destination === 'CASH' ? 'CASH' : 'ACCOUNTS_RECEIVABLE',
              creditMinor: group.revenueMinor+group.taxMinor, customerId: row.customer_id,
              itemId: group.itemId, skuId: group.skuId },
          ].filter(line=>Number(line.debitMinor||0)!==0||Number(line.creditMinor||0)!==0),
        });
        journalEntryId = posted.entry.id;
      }
      const refundId = newId('refund');
      await client.query(`INSERT INTO accounting_sale_refunds
        (id,workspace_id,original_journal_entry_id,refund_reference,refund_date,revenue_minor,tax_minor,
         cogs_minor,physical_return,destination,journal_entry_id,inventory_journal_entry_id,source_key,
         created_by_user_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$14,$7,1,$8,$9,$10,$11,$12,$13)`,
      [refundId, ctx.workspaceId, group.originalJournalEntryId, row.return_number,
        refundDate, group.revenueMinor, group.costMinor, destination,
        journalEntryId, group.inventoryJournalEntryId, `customer-return:${id}:${index}`, ctx.actorId, nowIso(),group.taxMinor]);
      refundIds.push(refundId);
    }
    if (amountMinor) {
      const balanceMinor = destination === 'AR' ? Number(invoice.balance_minor) - amountMinor : Number(invoice.balance_minor);
      const totalMinor = Number(invoice.total_minor) - amountMinor;
      const subtotalMinor = Math.max(0, Number(invoice.subtotal_minor) - refundGroups.reduce((n,g)=>n+g.grossMinor,0));
      const status = balanceMinor === 0 ? 'PAID' : balanceMinor < totalMinor ? 'PARTIALLY_PAID' : 'OPEN';
      await client.query(`UPDATE accounting_customer_invoices SET subtotal_minor=$2,discount_minor=discount_minor-$7,tax_minor=tax_minor-$8,charges_minor=charges_minor-$9,total_minor=$3,
        balance_minor=$4,status=$5,updated_at=$6 WHERE id=$1`,
      [invoice.id, subtotalMinor, totalMinor, balanceMinor, status, nowIso(),refundGroups.reduce((n,g)=>n+g.discountMinor,0),refundGroups.reduce((n,g)=>n+g.taxMinor,0),refundGroups.reduce((n,g)=>n+g.chargesMinor,0)]);
    }
    await client.query(`UPDATE customer_returns SET status='COMPLETED',refund_id=$3,completed_at=$4
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, refundIds[0] || null, nowIso()]);
    await addSalesEvent(client, ctx, row.sales_order_id, 'customer_return_refunded',
      { customerReturnId: id, returnNumber: row.return_number, destination, amountMinor, refundIds }, `${operation.key}:event`);
    await require('../connections/postgres-return-review').reconcileInTransaction(client,ctx.workspaceId,{salesOrderId:row.sales_order_id});
    const result = { customerReturnId: id, status: 'COMPLETED', destination, amountMinor, refundIds };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
}

async function refundCustomerReturn(database, rawContext, id, input) {
  return transaction(database, (client) => refundCustomerReturnInTransaction(client, rawContext, id, input));
}

async function exchangeCustomerReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  if (!Array.isArray(input.lines) || !input.lines.length) throw new ValidationError('Choose at least one replacement line.');
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.REFUND_CUSTOMER_RETURN, 'approve return exchanges');
    const operation = await beginOperation(client, ctx, 'customer_return.exchange', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readReturn(client, ctx.workspaceId, id, true);
    if (row.resolution !== 'EXCHANGE' || row.status !== 'INSPECTED') {
      throw new ValidationError('This return is not waiting for a replacement order.');
    }
    const original = (await client.query(`SELECT * FROM sales_orders WHERE id=$1 AND workspace_id=$2`,
      [row.sales_order_id, ctx.workspaceId])).rows[0];
    const exchange = await workflows.createSalesOrderInTransaction(client, ctx, {
      customerId: row.customer_id, orderDate: input.orderDate || await require('../lib/business-time').today(client,ctx.workspaceId),
      neededBy: input.neededBy || null, fulfillmentLocationId: input.fulfillmentLocationId || original.fulfillment_location_id,
      deliveryMethod: original.delivery_method, shipToAddress: original.ship_to_address, currency: original.currency,
      reference: `Exchange for ${row.return_number}`, notes: trimOrNull(input.notes),
      idempotencyKey: `${operation.key}:replacement-order`, lines: input.lines,
    });
    await client.query(`UPDATE customer_returns SET status='COMPLETED',exchange_order_id=$3,completed_at=$4
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, exchange.salesOrderId, nowIso()]);
    await addSalesEvent(client, ctx, row.sales_order_id, 'customer_return_exchange_prepared',
      { customerReturnId: id, returnNumber: row.return_number, exchangeOrderId: exchange.salesOrderId }, `${operation.key}:event`);
    const result = { customerReturnId: id, status: 'COMPLETED', exchangeOrderId: exchange.salesOrderId,
      exchangeOrderNumber: exchange.orderNumber };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function nextSupplierReturnNumber(client, workspaceId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`number:${workspaceId}:supplier_returns`]);
  const count = await client.query('SELECT COUNT(*) AS count FROM supplier_returns WHERE workspace_id=$1', [workspaceId]);
  return `RTV-${String(Number(count.rows[0].count) + 1001).padStart(5, '0')}`;
}

async function readSupplierReturn(queryable, workspaceId, id, lock = false) {
  const header = await queryable.query(`SELECT r.*,s.name AS supplier_name,b.bill_number,b.supplier_invoice_number,
      b.currency,b.balance_minor,b.tax_minor,b.total_minor,po.id AS purchase_order_id,po.po_number
    FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id AND s.workspace_id=r.workspace_id
    LEFT JOIN accounting_supplier_bills b ON b.id=r.supplier_bill_id AND b.workspace_id=r.workspace_id
    LEFT JOIN purchase_orders po ON po.id=b.purchase_order_id AND po.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND r.id=$2${lock ? ' FOR UPDATE OF r' : ''}`, [workspaceId, id]);
  if (!header.rows.length) throw new NotFoundError('That supplier return could not be found.');
  const lines = await queryable.query(`SELECT l.*,s.item_id,s.code,s.variant_label,i.name AS item_name,
      i.tracking_mode,i.unit_label,i.secondary_unit_label,loc.name AS location_name FROM supplier_return_lines l
    JOIN skus s ON s.id=l.sku_id JOIN items i ON i.id=s.item_id JOIN locations loc ON loc.id=l.location_id
    WHERE l.workspace_id=$1 AND l.supplier_return_id=$2 ORDER BY l.created_at,l.id`, [workspaceId, id]);
  const postedRefunds=(await queryable.query("SELECT r.* FROM accounting_sale_refunds r JOIN accounting_journal_entries e ON e.workspace_id=r.workspace_id AND e.id=r.journal_entry_id WHERE r.workspace_id=$1 AND e.source_record_type='customer_return' AND e.source_record_id=$2 AND e.status='POSTED' ORDER BY r.id",[workspaceId,id])).rows;return { ...header.rows[0],postedRefunds, lines: lines.rows.map((line) => ({ ...line,
    serialUnitIds: parseJson(line.serial_unit_ids, []), movementIds: parseJson(line.movement_ids, []) })) };
}

async function getSupplierReturn(database, workspaceId, id) {
  const row = await readSupplierReturn(database, workspaceId, id, false);
  const tracked = (await database.query(`SELECT a.intake_id,a.source_number
    FROM stockchief_runtime.agent_supplier_credit_applications a
    WHERE a.workspace_id=$1 AND a.supplier_return_id=$2 ORDER BY a.approved_at DESC LIMIT 1`,[workspaceId,id])).rows[0];
  const managed=await require('../purchasing/supplier-return-evidence').lookup(database,workspaceId,id);
  return { ...row, trackedCredit: tracked || null,managedCaseId:managed?.id||null };
}

async function listSupplierReturns(database, workspaceId, purchaseOrderId = null, page = null) {
  const bounds=pageBounds(page);
  const result = await database.query(`SELECT r.*,s.name AS supplier_name,b.purchase_order_id
    FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id AND s.workspace_id=r.workspace_id
    LEFT JOIN accounting_supplier_bills b ON b.id=r.supplier_bill_id AND b.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND ($2::text IS NULL OR b.purchase_order_id=$2)
    ORDER BY r.created_at DESC,r.id DESC${bounds?' LIMIT $3 OFFSET $4':''}`, [workspaceId, purchaseOrderId,...(bounds?[bounds.limit,bounds.offset]:[])]);
  return result.rows;
}

async function requestSupplierReturn(database, rawContext, input) {
  const ctx = requireContext(rawContext);
  if (!Array.isArray(input.lines) || !input.lines.length) throw new ValidationError('Choose stock to return to the supplier.');
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.AUTHORIZE_SUPPLIER_RETURN, 'authorize supplier returns');
    const operation = await beginOperation(client, ctx, 'supplier_return.request', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const supplier = (await client.query(`SELECT * FROM suppliers WHERE id=$1 AND workspace_id=$2 AND status='active'`,
      [input.supplierId, ctx.workspaceId])).rows[0];
    if (!supplier) throw new ValidationError('Choose an active supplier from this inventory.');
    let bill = null;
    if (trimOrNull(input.supplierBillId)) {
      bill = (await client.query(`SELECT * FROM accounting_supplier_bills WHERE id=$1 AND workspace_id=$2
        AND supplier_id=$3 AND (status IN('OPEN','PARTIALLY_PAID') OR ($4 AND status='PAID')) FOR UPDATE`,
      [input.supplierBillId, ctx.workspaceId, supplier.id, input.receiptCase===true])).rows[0];
      if (!bill) throw new ValidationError('Choose an open supplier bill for the credit reconciliation.');
    }
    const expectedCreditMinor = input.expectedCreditMinor === '' || input.expectedCreditMinor == null
      ? null : positiveInteger(input.expectedCreditMinor, 'Expected supplier credit');
    const id = newId('rtv'); const at = nowIso(); const returnNumber = await nextSupplierReturnNumber(client, ctx.workspaceId);
    await client.query(`INSERT INTO supplier_returns
      (id,workspace_id,return_number,supplier_id,supplier_bill_id,status,expected_credit_minor,reason,created_by_user_id,created_at)
      VALUES($1,$2,$3,$4,$5,'REQUESTED',$6,$7,$8,$9)`,
    [id, ctx.workspaceId, returnNumber, supplier.id, bill?.id || null, expectedCreditMinor,
      trimOrNull(input.reason), ctx.actorId, at]);
    for (const [index, raw] of input.lines.entries()) {
      const stock = (await client.query(`SELECT i.*,s.id,s.item_id,l.id AS location_id,
          COALESCE(b.on_hand,0)::numeric AS on_hand FROM skus s JOIN items i ON i.id=s.item_id
        JOIN locations l ON l.id=$3 AND l.workspace_id=s.workspace_id
        LEFT JOIN balances b ON b.workspace_id=s.workspace_id AND b.sku_id=s.id AND b.location_id=l.id
        WHERE s.id=$1 AND s.workspace_id=$2 AND s.is_active=1 AND i.is_active=1 AND l.is_active=1`,
      [raw.skuId, ctx.workspaceId, raw.locationId])).rows[0];
      if (!stock) throw new ValidationError(`Supplier-return line ${index + 1} has an unavailable SKU or location.`);
      const stockUnits=require('../domain/stock-quantity');
      const secondaryQuantity=stockUnits.secondary(stock,raw.secondaryQuantity);
      const quantity = stockUnits.validate(stock,raw.quantity,{label:`Supplier-return line ${index + 1} quantity`});
      if (quantity > Number(stock.on_hand)) throw new ValidationError(`${stock.name}: return quantity exceeds stock on hand.`);
      let lotId = null; let serialUnitIds = [];
      if (stock.tracking_mode === 'lot') {
        lotId = trimOrNull(raw.lotId);
        if (!lotId && trimOrNull(raw.lotCode)) {
          lotId = (await client.query(`SELECT id FROM lots WHERE workspace_id=$1 AND sku_id=$2 AND lower(code)=lower($3)`,
            [ctx.workspaceId, stock.id, raw.lotCode])).rows[0]?.id || null;
        }
        if (!lotId) throw new ValidationError(`${stock.name}: name the exact lot being returned.`);
      }
      if (stock.tracking_mode === 'serial') {
        const named = [...new Set((raw.serials || []).map((value) => String(value).trim()).filter(Boolean))];
        const ids = [...new Set((raw.serialUnitIds || []).map(String))];
        const units = ids.length ? await client.query(`SELECT id FROM serial_units WHERE workspace_id=$1 AND sku_id=$2
          AND location_id=$3 AND status='in_stock' AND id=ANY($4::text[])`, [ctx.workspaceId, stock.id, stock.location_id, ids])
          : await client.query(`SELECT id FROM serial_units WHERE workspace_id=$1 AND sku_id=$2
            AND location_id=$3 AND status='in_stock' AND lower(serial)=ANY($4::text[])`,
          [ctx.workspaceId, stock.id, stock.location_id, named.map((serial) => serial.toLowerCase())]);
        serialUnitIds = units.rows.map((unit) => unit.id);
        if (serialUnitIds.length !== quantity) throw new ValidationError(`${stock.name}: name every serial unit being returned.`);
      }
      await client.query(`INSERT INTO supplier_return_lines
        (id,workspace_id,supplier_return_id,sku_id,location_id,lot_id,serial_unit_ids,quantity,reason,created_at,secondary_quantity)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [newId('rtvl'), ctx.workspaceId, id, stock.id, stock.location_id, lotId,
        JSON.stringify(serialUnitIds), quantity, trimOrNull(raw.reason), at,secondaryQuantity]);
    }
    const result = { supplierReturnId: id, returnNumber, status: 'REQUESTED' };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function authorizeSupplierReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.AUTHORIZE_SUPPLIER_RETURN, 'authorize supplier returns');
    const operation = await beginOperation(client, ctx, 'supplier_return.authorize', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readSupplierReturn(client, ctx.workspaceId, id, true);
    if (row.status !== 'REQUESTED') throw new ValidationError('Only a requested supplier return can be authorized.');
    await client.query(`UPDATE supplier_returns SET status='AUTHORIZED',authorized_by_user_id=$3,authorized_at=$4
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, ctx.actorId, nowIso()]);
    const result = { supplierReturnId: id, status: 'AUTHORIZED' };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function shipSupplierReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.SHIP_SUPPLIER_RETURN, 'ship supplier returns');
    const operation = await beginOperation(client, ctx, 'supplier_return.ship', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    const row = await readSupplierReturn(client, ctx.workspaceId, id, true);
    if (row.status !== 'AUTHORIZED') throw new ValidationError('Authorize this supplier return before shipping it.');
    const managed=await require('../purchasing/supplier-return-evidence').lookup(client,ctx.workspaceId,id);
    if(managed&&managed.id!==input.dispatchCaseId)throw new ValidationError('Confirm the physical handoff in the tracked supplier return.');
    const shipped = [];
    for (const [index, line] of row.lines.entries()) {
      const physical = await inventory.issueInTransaction(client, ctx, { skuId: line.sku_id,
        locationId: line.location_id, quantity: Number(line.quantity),secondaryQuantity:line.secondary_quantity, lotId: line.lot_id,
        serialUnitIds: line.serialUnitIds, reasonCode: managed?'damaged':'returned', reference: row.return_number,
        idempotencyKey: `${operation.key}:inventory:${line.id}` });
      const prepared = await costing.prepareIssueInTransaction(client, ctx, { movementId: physical.movementId });
      let journalEntryId = null;
      if (prepared.totalCostMinor) {
        const posted = await ledger.postInTransaction(client, ctx, {
          ...(managed?{postingDate:input.shippedAt}:{postingInstant:input.shippedAt||nowIso()}),
          sourceKey: `supplier-return-shipment:${operation.key}:${index}`,
          description: `Ship ${row.return_number} to ${row.supplier_name}`,
          sourceType: 'supplier_return_shipment', sourceRecordType: 'supplier_return', sourceRecordId: id,
          currency: row.currency || 'USD', metadata: { supplierReturnId: id, movementId: physical.movementId,
            costMinor: prepared.totalCostMinor },
          lines: [
            { accountKey: 'SUPPLIER_CREDITS_RECEIVABLE', debitMinor: prepared.totalCostMinor,
              supplierId: row.supplier_id, itemId: line.item_id, skuId: line.sku_id, locationId: line.location_id },
            { accountKey: 'INVENTORY_ASSET', creditMinor: prepared.totalCostMinor,
              supplierId: row.supplier_id, itemId: line.item_id, skuId: line.sku_id, locationId: line.location_id },
          ],
        });
        journalEntryId = posted.entry.id;
      }
      await costing.commitIssueInTransaction(client, ctx, prepared, { journalEntryId,
        sourceType: 'supplier_return_shipment', sourceRecordId: id });
      await client.query('UPDATE supplier_return_lines SET movement_ids=$2 WHERE id=$1',
        [line.id, JSON.stringify([physical.movementId])]);
      shipped.push({ lineId: line.id, movementId: physical.movementId,
        quantity: Number(line.quantity), costMinor: prepared.totalCostMinor, journalEntryId });
    }
    await client.query(`UPDATE supplier_returns SET status='AWAITING_CREDIT',shipped_at=$3
      WHERE id=$1 AND workspace_id=$2`, [id, ctx.workspaceId, input.shippedAt || nowIso()]);
    const result = { supplierReturnId: id, status: 'AWAITING_CREDIT', lines: shipped };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

async function reconcileSupplierReturn(database, rawContext, id, input) {
  const ctx = requireContext(rawContext);
  const amountMinor = positiveInteger(input.amountMinor, 'Supplier credit');
  return transaction(database, async (client) => {
    await requirePermission(client, ctx, permissions.RECONCILE_SUPPLIER_RETURN, 'reconcile supplier credits');
    const operation = await beginOperation(client, ctx, 'supplier_return.reconcile', input.idempotencyKey);
    if (operation.replayed) return { ...operation.result, replayed: true };
    if(await require('../purchasing/supplier-return-evidence').lookup(client,ctx.workspaceId,id)){
      throw new ValidationError('Use the original supplier credit note in the tracked supplier return.');
    }
    const creditLedger = require('../accounting/postgres-supplier-credits');
    const identity = (await client.query('SELECT supplier_id,supplier_bill_id FROM supplier_returns WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id])).rows[0];
    if (!identity) throw new NotFoundError('That supplier return could not be found.');
    if ((await creditLedger.lockIdentity(client, ctx.workspaceId, identity.supplier_id, input.creditNumber, { native:true })).length) {
      throw new ValidationError('This supplier credit memo number is already recorded. Review the existing application.');
    }
    const bill = identity.supplier_bill_id && (await client.query(`SELECT * FROM accounting_supplier_bills WHERE id=$1 AND workspace_id=$2
      AND supplier_id=$3 FOR UPDATE`, [identity.supplier_bill_id, ctx.workspaceId, identity.supplier_id])).rows[0];
    const row = await readSupplierReturn(client, ctx.workspaceId, id, true);
    if (row.status !== 'AWAITING_CREDIT') throw new ValidationError('This supplier return is not waiting for a credit.');
    if ((await client.query(`SELECT 1 FROM stockchief_runtime.agent_supplier_credit_applications
      WHERE workspace_id=$1 AND supplier_return_id=$2 LIMIT 1`,[ctx.workspaceId,id])).rowCount) {
      throw new ValidationError('Part of this return credit is already recorded. Review the remaining amount in Supplier credit notes.');
    }
    if (!row.supplier_bill_id) throw new ValidationError('Match the supplier return to an open bill before reconciling its credit.');
    if (!bill || row.supplier_bill_id !== bill.id || !['OPEN','PARTIALLY_PAID'].includes(bill.status)) {
      throw new ValidationError('The matched supplier bill is no longer open.');
    }
    if (amountMinor > Number(bill.balance_minor)) throw new ValidationError('Supplier credit cannot exceed the amount still owed on the bill.');
    const movementIds = row.lines.flatMap((line) => line.movementIds);
    const costResult = await client.query(`SELECT COALESCE(SUM(ABS(cost_delta_minor)),0)::bigint AS amount
      FROM accounting_inventory_cost_movements WHERE workspace_id=$1 AND inventory_movement_id=ANY($2::text[])`,
    [ctx.workspaceId, movementIds]);
    const returnCostMinor = Number(costResult.rows[0].amount);
    if (!returnCostMinor) throw new ValidationError('The shipped supplier return has no inventory-cost evidence.');
    const taxCreditMinor = Number(bill.total_minor) > 0
      ? Math.min(Number(bill.tax_minor), Math.round(amountMinor * Number(bill.tax_minor) / Number(bill.total_minor))) : 0;
    const baseCreditMinor = amountMinor - taxCreditMinor;
    const lines = [{ accountKey: 'ACCOUNTS_PAYABLE', debitMinor: amountMinor, supplierId: row.supplier_id }];
    if (taxCreditMinor) lines.push({ accountKey: 'SALES_TAX_RECOVERABLE', creditMinor: taxCreditMinor,
      supplierId: row.supplier_id });
    lines.push({ accountKey: 'SUPPLIER_CREDITS_RECEIVABLE', creditMinor: returnCostMinor, supplierId: row.supplier_id });
    if (baseCreditMinor > returnCostMinor) lines.push({ accountKey: 'PURCHASE_PRICE_VARIANCE',
      creditMinor: baseCreditMinor - returnCostMinor, supplierId: row.supplier_id });
    if (baseCreditMinor < returnCostMinor) lines.push({ accountKey: 'PURCHASE_PRICE_VARIANCE',
      debitMinor: returnCostMinor - baseCreditMinor, supplierId: row.supplier_id });
    const creditId = newId('apcredit'); const at = nowIso(),creditDate=input.creditDate||await require('../lib/business-time').today(client,ctx.workspaceId,new Date(at));
    const posted = await ledger.postInTransaction(client, ctx, {
      postingDate: creditDate, sourceKey: `supplier-return-credit:${id}`,
      description: `Supplier credit ${input.creditNumber || row.return_number}`,
      sourceType: 'supplier_credit', sourceRecordType: 'supplier_return', sourceRecordId: id,
      currency: bill.currency, metadata: { supplierReturnId: id, supplierBillId: bill.id,
        amountMinor, returnCostMinor, taxCreditMinor }, lines,
    });
    const { balanceMinor } = await creditLedger.insert(client, ctx, bill, { id: creditId,
      creditNumber: input.creditNumber, creditDate, amountMinor, reason: `Supplier return ${row.return_number}`,
      journalEntryId: posted.entry.id, sourceKey: `supplier-return:${id}` });
    const matches = row.expected_credit_minor == null || Number(row.expected_credit_minor) === amountMinor;
    await client.query(`UPDATE supplier_returns SET actual_credit_minor=$3,supplier_credit_id=$4,status=$5,
      reconciled_at=CASE WHEN $5='RECONCILED' THEN $6 ELSE NULL END WHERE id=$1 AND workspace_id=$2`,
    [id, ctx.workspaceId, amountMinor, creditId, matches ? 'RECONCILED' : 'CREDIT_MISMATCH', at]);
    const result = { supplierReturnId: id, status: matches ? 'RECONCILED' : 'CREDIT_MISMATCH',
      supplierCreditId: creditId, amountMinor, returnCostMinor, balanceMinor, journalEntryId: posted.entry.id };
    await completeOperation(client, operation, result);
    return { ...result, replayed: false };
  });
}

module.exports = { readReturn,addSalesEvent,previewReceiptCredit,refundSummary,getCustomerReturn, listCustomerReturns, requestCustomerReturn, authorizeCustomerReturn,
  receiveCustomerReturn, inspectCustomerReturn, refundCustomerReturn, refundCustomerReturnInTransaction,
  exchangeCustomerReturn,
  getSupplierReturn, listSupplierReturns, requestSupplierReturn, authorizeSupplierReturn,
  shipSupplierReturn, reconcileSupplierReturn };
