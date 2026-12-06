'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('standalone wholesale packs, partial receipts, individual sales and cancellation reconcile stock and cost',
  { timeout: 240000 }, async t => {
    const cluster = await require('../helpers/postgres-cluster').startCluster();
    const db = require('../../src/db/postgres').openPostgres(cluster.connectionString);
    t.after(async () => { await db.close(); await cluster.stop(); });
    await require('../../src/db/migrate-postgres').migratePostgres(db);
    const owner = await require('../../src/domain/postgres-auth-service').createBusiness(db, {
      name: 'Wholesale Owner', businessName: 'Standalone wholesale acceptance',
      email: randomUUID() + '@example.test', password: 'Wholesale-launch-password!',
    });
    const ctx = { workspaceId: owner.workspaceId, actorId: owner.userId };
    const location = await require('../../src/domain/postgres-location-service').createLocation(db, ctx, {
      name: 'Main warehouse', kind: 'warehouse',
    });
    await require('../../src/accounting/postgres-ledger').configure(db, ctx, { startDate: '2026-01-01', currency: 'USD' });
    const commerce = require('../../src/operations/postgres-commerce');
    const supplier = await commerce.createSupplier(db, ctx, { name: 'Wholesale supplier', currency: 'USD' });
    const at = new Date().toISOString();
    await db.query(`INSERT INTO customers(id,workspace_id,name,record_state,created_by_user_id,created_at,updated_at)
      VALUES('wholesale-customer',$1,'Wholesale buyer','ACTIVE',$2,$3,$3)`, [ctx.workspaceId, ctx.actorId, at]);
    const workflows = require('../../src/operations/postgres-business-workflows');
    for (const example of [
      { code: 'CARTON', name: 'Packaging cartons', pack: 'case', size: 24, packs: 10, received: 144, ordered: 30, fulfilled: 20, unitCost: 1.25, price: 200 },
      { code: 'FASTENER', name: 'Hardware fasteners', pack: 'box', size: 100, packs: 5, received: 300, ordered: 75, fulfilled: 50, unitCost: 0.02, price: 5 },
      { code: 'PALLET', name: 'Pallet of individual cartons', pack: 'pallet', size: 960, packs: 2, received: 960, ordered: 120, fulfilled: 24, unitCost: 0.5, price: 100 },
    ]) await t.test(example.name, async () => {
      const item = await require('../../src/domain/postgres-catalog-service').createItem(db, ctx, {
        name: example.name, baseCode: example.code, trackingMode: 'quantity',
      });
      const skuId = item.skuIds[0];
      await commerce.linkSupplierItem(db, ctx, { supplierId: supplier.id, skuId,
        purchaseUnit: example.pack, unitsPerPurchaseUnit: example.size, lastUnitCost: example.unitCost });
      await assert.rejects(workflows.createPurchaseOrder(db, ctx, {
        supplierId: supplier.id, destinationLocationId: location.id, idempotencyKey: randomUUID(),
        lines: [{ skuId, quantityPurchaseUnits: example.packs, quantityUnits: 1 }],
      }), /same amount/);
      const po = await workflows.createPurchaseOrder(db, ctx, {
        supplierId: supplier.id, destinationLocationId: location.id, idempotencyKey: randomUUID(),
        lines: [{ skuId, quantityPurchaseUnits: example.packs }],
      });
      const poLine = (await db.query('SELECT * FROM purchase_order_lines WHERE id=$1', [po.lineIds[0]])).rows[0];
      assert.equal(Number(poLine.quantity_units), example.size * example.packs);
      assert.equal(Number(poLine.line_total), example.size * example.packs * example.unitCost);
      await workflows.approvePurchaseOrder(db, ctx, po.purchaseOrderId, { idempotencyKey: randomUUID() });
      await workflows.placePurchaseOrder(db, ctx, po.purchaseOrderId, { idempotencyKey: randomUUID() });
      const receipt = { idempotencyKey: randomUUID(), reference: example.code + '-DELIVERY',
        lines: [{ lineId: po.lineIds[0], quantity: example.received, locationId: location.id }] };
      assert.equal((await workflows.receivePurchaseOrder(db, ctx, po.purchaseOrderId, receipt)).status, 'PARTIALLY_RECEIVED');
      assert.equal((await workflows.receivePurchaseOrder(db, ctx, po.purchaseOrderId, receipt)).replayed, true);
      const order = await workflows.createSalesOrder(db, ctx, {
        customerId: 'wholesale-customer', deliveryMethod: 'PICKUP', fulfillmentLocationId: location.id,
        idempotencyKey: randomUUID(), lines: [{ skuId, quantity: example.ordered, unitPriceMinor: example.price }],
      });
      await workflows.confirmSalesOrder(db, ctx, order.salesOrderId, { idempotencyKey: randomUUID() });
      const held = async () => Number((await db.query(`SELECT COALESCE(sum(quantity),0) n
        FROM sales_order_allocations WHERE workspace_id=$1 AND sales_order_line_id=$2`, [ctx.workspaceId, order.lineIds[0]])).rows[0].n);
      assert.equal(await held(), example.ordered);
      const fulfillment = { idempotencyKey: randomUUID(),
        lines: [{ lineId: order.lineIds[0], quantity: example.fulfilled, locationId: location.id }] };
      assert.equal((await workflows.fulfillSalesOrder(db, ctx, order.salesOrderId, fulfillment)).status, 'PARTIALLY_FULFILLED');
      assert.equal((await workflows.fulfillSalesOrder(db, ctx, order.salesOrderId, fulfillment)).replayed, true);
      const position = (await db.query(`SELECT b.on_hand,c.quantity_units,c.total_cost_minor FROM balances b
        JOIN accounting_inventory_cost_balances c ON c.workspace_id=b.workspace_id AND c.sku_id=b.sku_id AND c.location_id=b.location_id
        WHERE b.workspace_id=$1 AND b.sku_id=$2 AND b.location_id=$3`, [ctx.workspaceId, skuId, location.id])).rows[0];
      const remaining = example.received - example.fulfilled;
      assert.equal(Number(position.on_hand), remaining);
      assert.equal(Number(position.quantity_units), remaining);
      assert.equal(Number(position.total_cost_minor), Math.round(remaining * example.unitCost * 100));
      assert.equal(await held(), example.ordered - example.fulfilled);
      assert.equal(Number(position.on_hand) - await held(), example.received - example.ordered);
      const invoice = (await db.query('SELECT total_minor FROM accounting_customer_invoices WHERE sales_order_id=$1', [order.salesOrderId])).rows[0];
      assert.equal(Number(invoice.total_minor), example.fulfilled * example.price);
      await workflows.cancelSalesOrder(db, ctx, order.salesOrderId, { idempotencyKey: randomUUID(), reason: 'Customer cancelled the unfulfilled remainder' });
      assert.equal(await held(), 0);
      assert.equal(Number((await db.query('SELECT on_hand FROM balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3', [ctx.workspaceId, skuId, location.id])).rows[0].on_hand), remaining);
    });
    assert.equal((await db.query(`SELECT entry.id FROM accounting_journal_entries entry
      JOIN accounting_journal_lines line ON line.entry_id=entry.id WHERE entry.workspace_id=$1
      GROUP BY entry.id HAVING sum(line.debit_minor)<>sum(line.credit_minor)`, [ctx.workspaceId])).rows.length, 0);
  });
