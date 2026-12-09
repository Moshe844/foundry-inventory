'use strict';

const express = require('express');
const transfers = require('../../transfers/postgres-transfer-service');
const permissions = require('../../actions/permissions');
const arrivals = require('../../transfers/agent-transfer-arrivals');
const agentPlan = require('../../commercial/agent-plan');
const { requireAuth, asyncRoute } = require('../middleware');
const { newId, trimOrNull } = require('../../lib/util');

function access(user, { source = true, destination = true } = {}) {
  return {
    canRequest: permissions.can(user, permissions.REQUEST_TRANSFER),
    canApprove: source && permissions.can(user, permissions.APPROVE_TRANSFER),
    canPick: source && permissions.can(user, permissions.PICK_TRANSFER),
    canDispatch: source && permissions.can(user, permissions.DISPATCH_TRANSFER),
    canReceive: destination && permissions.can(user, permissions.RECEIVE_TRANSFER),
    canAdjust: permissions.can(user, permissions.ADJUST),
  };
}

function values(raw) {
  return raw === undefined ? [] : (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
}

function createPostgresTransfersRouter(database) {
  const router = express.Router();
  router.use('/transfers', requireAuth);
  router.get('/transfers', asyncRoute(async (req, res) => {
    permissions.assertCan(req.user, permissions.VIEW_TRANSFERS, 'view inventory transfers');
    return res.page('transfers/index', { title: 'Transfers', nav: 'transfers', room: true,
      transfers: await transfers.list(database, req.ctx.workspaceId,{locations:await transfers.actorLocations(database,req.ctx)}),
      pageOf: (rows) => require('../presentation/pagination').slice(req, rows), ...access(req.user) });
  }));
  router.get('/transfers/arrival-follow-up', asyncRoute(async(req,res) => {
    permissions.assertCan(req.user, permissions.VIEW_TRANSFERS, 'view inventory transfers');
    permissions.assertCan(req.user, permissions.RECEIVE_TRANSFER, 'review receiving follow-ups');
    const state = await agentPlan.accountState(database, req.ctx.workspaceId);
    const included = agentPlan.permits(state.plan, 124, 'suggest');
    if (!included || !agentPlan.usesAgentTerms(state)) {
      return res.page('autopilot/agent-plan-locked', {
        title: 'Receiving transfer follow-up', nav: 'transfers', tier: 'Growth',
        reviewTerms: included, showPlanOptions: req.user.role === 'owner',
        backTo: { href: '/transfers', label: 'Transfers' },
      });
    }
    const result=await arrivals.page(database,req.ctx,{locationId:String(req.query.location||''),page:req.query.page||1});
    return res.page('transfers/arrival-follow-up',{title:'Receiving transfer follow-up',nav:'transfers',room:true,...result});
  }));
  router.post('/transfers/arrival-follow-up/:id/check', asyncRoute(async(req,res) => {
    const result=await arrivals.check(database,req.ctx,req.params.id,req.body.reminderDay);
    req.flash('success',result.replayed?'The receiving check was already recorded.':'Receiving check recorded. The outstanding stock remains open.');
    return res.redirect(303,'/transfers/arrival-follow-up');
  }));
  router.get('/transfers/availability',asyncRoute(async(req,res)=>{
    permissions.assertCan(req.user,permissions.REQUEST_TRANSFER,'check transfer availability');
    const valid=(await database.query(`SELECT 1 FROM skus s JOIN locations l ON l.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1 AND s.id=$2 AND l.id=$3 AND s.is_active=1 AND l.is_active=1`,
    [req.ctx.workspaceId,req.query.skuId,req.query.locationId])).rows.length;
    if(!valid)return res.status(404).json({error:'Choose a product and source from this inventory.'});
    await require('../../operations/postgres-warehouse-access').assertLocations(database,req.ctx,[req.query.locationId]);
    const result=await transfers.sourceAvailable(database,req.ctx.workspaceId,req.query.skuId,req.query.locationId);
    // None here: name the place holding the most, so the form can start from there.
    if(!(Number(result.available)>0)){
      const best=(await database.query(`SELECT b.location_id FROM balances b JOIN locations l ON l.workspace_id=b.workspace_id AND l.id=b.location_id
        WHERE b.workspace_id=$1 AND b.sku_id=$2 AND b.location_id<>$3 AND b.on_hand>0 AND l.is_active=1 AND l.custody_agreement_id IS NULL
        ORDER BY b.on_hand DESC,l.id LIMIT 1`,[req.ctx.workspaceId,req.query.skuId,req.query.locationId])).rows[0];
      if(best)return res.json({...result,betterLocationId:best.location_id});
    }
    return res.json(result);
  }));
  router.get('/transfers/new', asyncRoute(async (req, res) => {
    permissions.assertCan(req.user, permissions.REQUEST_TRANSFER, 'request an inventory transfer');
    const [locations, skus] = await Promise.all([
      // Places holding stock come first, so "Move from" does not default to an empty one.
      database.query(`SELECT l.*,EXISTS(SELECT 1 FROM balances b WHERE b.workspace_id=l.workspace_id AND b.location_id=l.id AND b.on_hand>0) AS has_stock
        FROM locations l WHERE l.workspace_id=$1 AND l.is_active=1 AND l.custody_agreement_id IS NULL ORDER BY has_stock DESC,lower(l.name),l.id`,
        [req.ctx.workspaceId]),
      req.query.itemIds?database.query(`SELECT s.*,i.name AS item_name,i.tracking_mode FROM skus s JOIN items i ON i.id=s.item_id
        WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1
          AND ($2::text[] IS NULL OR s.item_id=ANY($2::text[])) ORDER BY lower(i.name),s.position,s.code`,
      [req.ctx.workspaceId,values(req.query.itemIds)]):require('../../operations/postgres-commerce').catalogue(database,req.ctx.workspaceId,
        {limit:50,trackingMode:'quantity'}).then(rows=>({rows})),
    ]);
    if(req.query.itemIds){await require('../../domain/postgres-catalog-bulk').selected(database,req.ctx,values(req.query.itemIds));
      return res.page('transfers/bulk-new',{title:'Request selected stock to move',nav:'transfers',locations:locations.rows,skus:skus.rows,operationKey:newId('transfer-request')});}
    return res.page('transfers/new', { title: 'Request transfer', nav: 'transfers', room: true,
      locations: locations.rows, skus: skus.rows });
  }));
  router.get('/transfers/products',asyncRoute(async(req,res)=>{
    permissions.assertCan(req.user,permissions.REQUEST_TRANSFER,'find products to transfer');
    const rows=await require('../../operations/postgres-commerce').catalogue(database,req.ctx.workspaceId,
      {limit:50,search:String(req.query.q||''),trackingMode:'quantity'});
    res.json({products:rows.map(row=>({id:row.id,label:row.display_name+' · '+row.code})),limit:50});
  }));
  router.post('/transfers', asyncRoute(async (req, res) => {
    let lines=null;if(req.body.lines){const entries=Array.isArray(req.body.lines)?req.body.lines:Object.values(req.body.lines);lines=[];
      for(const entry of entries){const raw=String(entry.quantity||'').trim();if(!raw)continue;const quantity=require('../../domain/exact-quantity').safeNumber(raw,{label:'Transfer quantity'});if(quantity===0)continue;if(quantity>1000000000)throw new (require('../../domain/errors').ValidationError)('Transfer quantities must be at most 1,000,000,000 units.');lines.push({skuId:entry.skuId,quantity,secondaryQuantity:entry.secondaryQuantity});}
      if(!lines.length)throw new (require('../../domain/errors').ValidationError)('Enter a quantity for at least one selected product.');}
    const transfer = await transfers.request(database, req.ctx, {
      idempotencyKey: trimOrNull(req.body.idempotencyKey) || newId('transfer-request'),
      fromLocationId: req.body.fromLocationId, toLocationId: req.body.toLocationId,
      expectedArrivalDate: trimOrNull(req.body.expectedArrivalDate), reason: req.body.reason,
      notes: req.body.notes, reference: req.body.reference,
      lines: lines||[{ skuId: req.body.skuId, quantity: req.body.quantity,secondaryQuantity:req.body.secondaryQuantity,
        lotId: trimOrNull(req.body.lotId), serialUnitIds: values(req.body.serialUnitIds) }],
    });
    req.flash('success', `${transfer.transfer_number} was requested. No stock moved yet.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.get('/transfers/:id', asyncRoute(async (req, res) => {
    permissions.assertCan(req.user, permissions.VIEW_TRANSFERS, 'view inventory transfers');
    const {transfer,source,destination} = await transfers.getForActor(database, req.ctx, req.params.id);
    const binCorrection=(await database.query("SELECT id,status FROM stockchief_runtime.agent_bin_corrections WHERE workspace_id=$1 AND transfer_id=$2 AND status IN ('OPEN','SCANNED')",[req.ctx.workspaceId,transfer.id])).rows[0]||null;
    return res.page('transfers/detail', { title: transfer.transfer_number, nav: 'transfers', room: true,
      transfer,binCorrection, receiptToken: newId('receipt'), dispatchToken: newId('dispatch'), ...access(req.user,{source,destination}) });
  }));
  router.post('/transfers/:id/approve', asyncRoute(async (req, res) => {
    const transfer = await transfers.approve(database, req.ctx, req.params.id, req.body);
    req.flash('success', `${transfer.transfer_number} is approved. Stock is reserved but still at ${transfer.source_name}.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/pick', asyncRoute(async (req, res) => {
    const transfer = await transfers.pick(database, req.ctx, req.params.id, req.body);
    req.flash('success', `${transfer.transfer_number} is picked. Stock has not left yet.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/dispatch', asyncRoute(async (req, res) => {
    const transfer = await transfers.dispatch(database, req.ctx, req.params.id, req.body);
    req.flash('success', `${transfer.transfer_number} left ${transfer.source_name}; ${transfer.totals.inTransit} ${Number(transfer.totals.inTransit)===1?'unit is':'units are'} now on the way.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/in-transit', asyncRoute(async (req, res) => {
    const transfer = await transfers.markInTransit(database, req.ctx, req.params.id, req.body);
    req.flash('success', `${transfer.transfer_number} is in transit to ${transfer.destination_name}.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/pick-and-dispatch', asyncRoute(async (req, res) => {
    const baseKey = trimOrNull(req.body.idempotencyKey) || newId('transfer-run');
    let {transfer} = await transfers.getForActor(database, req.ctx, req.params.id);
    if (transfer.status === 'APPROVED') transfer = await transfers.pick(database, req.ctx, req.params.id,
      { idempotencyKey: `${baseKey}:pick` });
    if (transfer.status === 'PICKED') transfer = await transfers.dispatch(database, req.ctx, req.params.id,
      { idempotencyKey: `${baseKey}:dispatch` });
    if (transfer.status === 'SHIPPED') transfer = await transfers.markInTransit(database, req.ctx, req.params.id,
      { idempotencyKey: `${baseKey}:in-transit` });
    req.flash('success', `${transfer.transfer_number} left ${transfer.source_name}; ${transfer.totals.inTransit} ${Number(transfer.totals.inTransit)===1?'unit is':'units are'} now on the way.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/receive', asyncRoute(async (req, res) => {
    const {transfer:current} = await transfers.getForActor(database, req.ctx, req.params.id);
    const line = current.lines.find((candidate) => candidate.id === req.body.lineId);
    const serialOutcomes = { RECEIVED: [], LOST: [], DAMAGED: [] };
    if (line?.tracking_mode === 'serial') {
      for (const serial of line.serials.filter((row) => row.state === 'IN_TRANSIT')) {
        const outcome = String(req.body[`serialOutcome_${serial.serial_unit_id}`] || '').toUpperCase();
        if (serialOutcomes[outcome]) serialOutcomes[outcome].push(serial.serial_unit_id);
      }
    }
    const transfer = await transfers.receive(database, req.ctx, req.params.id, {
      idempotencyKey: req.body.idempotencyKey,
      lines: [{ lineId: req.body.lineId,
        received: line?.tracking_mode === 'serial' ? serialOutcomes.RECEIVED.length : req.body.received,
        lost: line?.tracking_mode === 'serial' ? serialOutcomes.LOST.length : req.body.lost,
        damaged: line?.tracking_mode === 'serial' ? serialOutcomes.DAMAGED.length : req.body.damaged,
        receivedSecondaryQuantity:req.body.receivedSecondaryQuantity,lostSecondaryQuantity:req.body.lostSecondaryQuantity,damagedSecondaryQuantity:req.body.damagedSecondaryQuantity,receivedSerialUnitIds: serialOutcomes.RECEIVED, lostSerialUnitIds: serialOutcomes.LOST,
        damagedSerialUnitIds: serialOutcomes.DAMAGED }],
    });
    req.flash('success', transfer.status === 'RECEIVED'
      ? `${transfer.transfer_number} is fully settled and received.`
      : `${transfer.transfer_number} was partially received; ${transfer.totals.inTransit} units remain in transit.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  router.post('/transfers/:id/cancel', asyncRoute(async (req, res) => {
    const transfer = await transfers.cancel(database, req.ctx, req.params.id, req.body);
    req.flash('success', `${transfer.transfer_number} was cancelled. No in-transit stock was erased.`);
    return res.redirect(303, `/transfers/${transfer.id}`);
  }));
  return router;
}

module.exports = { createPostgresTransfersRouter };
