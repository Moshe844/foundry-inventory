'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startCluster } = require('../helpers/postgres-cluster');
const { openPostgres } = require('../../src/db/postgres');
const { migratePostgres } = require('../../src/db/migrate-postgres');
const ledger = require('../../src/accounting/postgres-ledger');
const workflows = require('../../src/operations/postgres-business-workflows');
const jobs = require('../../src/operations/postgres-job-queue');
const businessHandlers = require('../../src/operations/postgres-business-handlers');
const assistant = require('../../src/assistant/postgres-service');

async function seed(database) {
  const at = '2026-09-23T00:00:00.000Z';
  await database.query(`INSERT INTO accounts(id,email,name,password_hash,created_at)
    VALUES('account','business-workflows@example.test','Owner','test',$1)`, [at]);
  await database.query(`INSERT INTO workspaces(id,name,owner_account_id,created_at)
    VALUES('workspace','PostgreSQL Business','account',$1)`, [at]);
  await database.query(`INSERT INTO users(id,workspace_id,account_id,name,role,created_at)
    VALUES('owner','workspace','account','Owner','owner',$1)`, [at]);
  await database.query(`INSERT INTO accounts(id,email,name,password_hash,created_at)
    VALUES('staff-account','staff-business-workflows@example.test','Staff','test',$1)`, [at]);
  await database.query(`INSERT INTO users(id,workspace_id,account_id,name,role,created_at)
    VALUES('staff','workspace','staff-account','Staff','staff',$1)`, [at]);
  await database.query(`INSERT INTO locations(id,workspace_id,name,kind,address,is_active,created_at)
    VALUES('main','workspace','Main warehouse','warehouse','1 Main St',1,$1)`, [at]);
  await database.query(`INSERT INTO items
    (id,workspace_id,name,base_code,tracking_mode,is_active,created_at,updated_at)
    VALUES('item','workspace','Safety shoe','SHOE','quantity',1,$1,$1)`, [at]);
  await database.query(`INSERT INTO skus
    (id,workspace_id,item_id,code,is_default,is_active,created_at)
    VALUES('sku','workspace','item','SHOE-9',1,1,$1)`, [at]);
  await database.query(`INSERT INTO suppliers
    (id,workspace_id,name,status,currency,created_at,updated_at)
    VALUES('supplier','workspace','Safe Supply','active','USD',$1,$1)`, [at]);
  await database.query(`INSERT INTO supplier_items
    (id,workspace_id,supplier_id,sku_id,supplier_sku,purchase_unit,units_per_purchase_unit,last_unit_cost,
     is_preferred,is_active,created_at,updated_at)
    VALUES('supplier-item','workspace','supplier','sku','SAFE-9','case',5,8.00,1,1,$1,$1)`, [at]);
  await database.query(`INSERT INTO customers
    (id,workspace_id,name,email,shipping_address,record_state,created_by_user_id,created_at,updated_at)
    VALUES('customer','workspace','Builder Co','buyer@example.test','10 Jobsite Rd','ACTIVE','owner',$1,$1)`, [at]);
  const ctx = { workspaceId: 'workspace', actorId: 'owner' };
  await ledger.configure(database, ctx, { startDate: '2026-01-01', currency: 'USD' });
  return ctx;
}

async function accountBalance(database, key) {
  const result = await database.query(`SELECT COALESCE(SUM(jl.debit_minor-jl.credit_minor),0) AS balance
    FROM accounting_journal_lines jl JOIN accounting_accounts a ON a.id=jl.account_id
    WHERE jl.workspace_id='workspace' AND a.system_key=$1`, [key]);
  return Number(result.rows[0].balance);
}

test('order and shipment evidence retain physical handover, bounded coverage and preparation state',{timeout:120000},async t=>{
 const cluster=await startCluster(),db=openPostgres(cluster.connectionString);t.after(async()=>{await db.close();cluster.stop();});await migratePostgres(db);const ctx=await seed(db);
 const order=await workflows.createSalesOrder(db,ctx,{customerId:'customer',deliveryMethod:'SHIP',idempotencyKey:'read:shipment:order',lines:[{skuId:'sku',quantity:1,unitPriceMinor:1200}]});
 for(let i=0;i<21;i++){
  const at=new Date(Date.UTC(2026,8,24,0,0,i)).toISOString();
  await db.query(`INSERT INTO sales_shipments(id,workspace_id,sales_order_id,shipment_number,status,handover,ship_from_location_id,ship_to_address,created_at,updated_at)
    VALUES($1,'workspace',$2,$3,$4,$5,'main','10 Jobsite Rd',$6,$6)`,['fixture-shipment-'+i,order.salesOrderId,'SHP-'+i,i===0?'DELIVERED':i===1?'SHIPPED':'PACKED',i===0?'DELIVERED_BY_US':'CARRIER',at]);
 }
 const result=await assistant.lookup(db,ctx,{view:'sales_orders'}),row=result.rows[0];
 assert.equal(result.extent.complete,true);assert.equal(result.extent.totalRows,1);assert.equal(row.shipments,21);assert.equal(row.shipmentDetails.length,20);assert.equal(row.shipmentDetailsComplete,false);
 assert.deepEqual(row.shipmentDetails.slice(0,3).map(s=>[s.status,s.handover,s.handedOver]),[['DELIVERED','DELIVERED_BY_US',true],['SHIPPED','CARRIER',true],['PACKED','CARRIER',false]]);
 assert.match(row.shipmentProgress,/SHP-0: delivered · delivered by us/);assert.match(row.shipmentProgress,/SHP-2: packed; SHP-3/);assert.doesNotMatch(row.shipmentProgress,/packed · carrier/);
 const shipping=await assistant.lookup(db,ctx,{view:'shipping'});assert(shipping.rows.some(s=>s.handover==='DELIVERED_BY_US'&&s.handedOver));assert(shipping.rows.some(s=>s.status==='PACKED'&&!s.handedOver));
 const registry=require('../../src/reports/postgres-registry');assert.equal(registry.get('shipments').fields.handover,'text');assert.equal(registry.get('shipments').fields.handed_over,'text');
 const other={workspaceId:'not-this-workspace',actorId:'not-this-actor'};
 await assert.rejects(assistant.lookup(db,other,{view:'sales_orders'}),{code:'forbidden',status:403});
 assert.equal((await db.query('SELECT count(*)::int n FROM movements')).rows[0].n,0,'Reading delivery evidence never moves stock');
});

test('full reservation refuses shortages atomically while ordinary confirmation can backorder',
  {timeout:120000},async(context)=>{
    const cluster=await startCluster();
    const database=openPostgres(cluster.connectionString,{applicationName:'stockchief-full-reservation-test'});
    context.after(async()=>{await database.close();cluster.stop();});
    await migratePostgres(database);
    const ctx=await seed(database);
    const order=await workflows.createSalesOrder(database,ctx,{customerId:'customer',
      fulfillmentLocationId:'main',deliveryMethod:'PICKUP',idempotencyKey:'reserve:order',
      lines:[{skuId:'sku',quantity:2,unitPriceMinor:500}]});
    await assert.rejects(workflows.confirmSalesOrder(database,ctx,order.salesOrderId,
      {idempotencyKey:'reserve:all',requireFullAllocation:true}),/full order cannot be reserved/);
    const unchanged=(await database.query(`SELECT status,version FROM sales_orders WHERE id=$1`,
      [order.salesOrderId])).rows[0];
    assert.equal(unchanged.status,'DRAFT');
    assert.equal(Number(unchanged.version),1);
    assert.equal((await database.query(`SELECT COUNT(*)::int AS n FROM sales_order_allocations
      WHERE sales_order_line_id=$1`,[order.lineIds[0]])).rows[0].n,0);
    const normal=await workflows.confirmSalesOrder(database,ctx,order.salesOrderId,
      {idempotencyKey:'reserve:partial'});
    assert.equal(normal.status,'BACKORDERED');
    assert.equal(normal.shortage,true);
    const details=await assistant.lookup(database,ctx,{view:'sales_orders',search:order.orderNumber});
    assert.equal(details.rows.length,1);
    assert.deepEqual({ordered:details.rows[0].orderedUnits,held:details.rows[0].heldUnits,
      fulfilled:details.rows[0].fulfilledUnits,open:details.rows[0].openUnits,
      invoiced:details.rows[0].invoiced,paid:details.rows[0].paid,
      shipments:details.rows[0].shipments},
    {ordered:2,held:0,fulfilled:0,open:2,invoiced:'$0.00',paid:'$0.00',shipments:0});
  });

test('PostgreSQL purchasing, receiving, sales and payments remain one reconciled business story',
  { timeout: 120000 }, async (context) => {
    const cluster = await startCluster();
    const database = openPostgres(cluster.connectionString, { applicationName: 'stockchief-business-workflows-test' });
    context.after(async () => { await database.close(); cluster.stop(); });
    await migratePostgres(database);
    const ctx = await seed(database);

    await assert.rejects(workflows.createPurchaseOrder(database,
      { workspaceId: 'workspace', actorId: 'staff' }, {
        supplierId: 'supplier', destinationLocationId: 'main', idempotencyKey: 'staff:po:create',
        lines: [{ skuId: 'sku', quantityUnits: 5, unitCost: 8 }],
      }), /permission/i);
    assert.equal((await database.query(`SELECT COUNT(*) AS count FROM purchase_orders`)).rows[0].count, '0');

    const createdPo = await workflows.createPurchaseOrder(database, ctx, {
      supplierId: 'supplier', destinationLocationId: 'main', idempotencyKey: 'po:create:1',
      lines: [{ skuId: 'sku', quantityUnits: 10, unitCost: 8 }],
    });
    assert.equal(createdPo.status, 'DRAFT');
    assert.equal((await workflows.createPurchaseOrder(database, ctx, {
      supplierId: 'supplier', destinationLocationId: 'main', idempotencyKey: 'po:create:1',
      lines: [{ skuId: 'sku', quantityUnits: 10, unitCost: 8 }],
    })).replayed, true);
    await workflows.approvePurchaseOrder(database, ctx, createdPo.purchaseOrderId, { idempotencyKey: 'po:approve:1' });
    await workflows.placePurchaseOrder(database, ctx, createdPo.purchaseOrderId, { idempotencyKey: 'po:place:1' });

    const firstReceipt = await workflows.receivePurchaseOrder(database, ctx, createdPo.purchaseOrderId, {
      idempotencyKey: 'po:receive:1', reference: 'DN-1',
      lines: [{ lineId: createdPo.lineIds[0], quantity: 6, locationId: 'main' }],
    });
    assert.equal(firstReceipt.status, 'PARTIALLY_RECEIVED');
    assert.equal((await workflows.receivePurchaseOrder(database, ctx, createdPo.purchaseOrderId, {
      idempotencyKey: 'po:receive:1', reference: 'DN-1',
      lines: [{ lineId: createdPo.lineIds[0], quantity: 6, locationId: 'main' }],
    })).replayed, true);
    const finalReceipt = await workflows.receivePurchaseOrder(database, ctx, createdPo.purchaseOrderId, {
      idempotencyKey: 'po:receive:2', reference: 'DN-2',
      lines: [{ lineId: createdPo.lineIds[0], quantity: 4, locationId: 'main' }],
    });
    assert.equal(finalReceipt.status, 'RECEIVED');
    assert.equal(Number((await database.query(`SELECT on_hand FROM balances WHERE sku_id='sku' AND location_id='main'`)).rows[0].on_hand), 10);
    assert.equal(Number((await database.query(`SELECT quantity_units FROM accounting_inventory_cost_balances
      WHERE sku_id='sku' AND location_id='main'`)).rows[0].quantity_units), 10);
    assert.equal(Number((await database.query(`SELECT total_cost_minor FROM accounting_inventory_cost_balances
      WHERE sku_id='sku' AND location_id='main'`)).rows[0].total_cost_minor), 8000);
    assert.equal(await accountBalance(database, 'INVENTORY_ASSET'), 8000);
    assert.equal(await accountBalance(database, 'RECEIVED_NOT_INVOICED'), -8000);

    const movementCountBeforeInvoice = Number((await database.query(`SELECT COUNT(*) AS count FROM movements`)).rows[0].count);
    const disputedInvoice = await workflows.recordSupplierInvoice(database, ctx, {
      supplierId: 'supplier', purchaseOrderId: createdPo.purchaseOrderId,
      supplierInvoiceNumber: 'BAD-1', issueDate: '2026-09-23', idempotencyKey: 'supplier-invoice:bad',
      lines: [{ purchaseOrderLineId: createdPo.lineIds[0], skuId: 'sku', quantity: 11,
        unitCostMinor: 800, description: 'Too many shoes' }],
    });
    assert.equal(disputedInvoice.status, 'DISPUTED');
    assert.equal(disputedInvoice.matchStatus, 'EXCEPTION');
    assert.equal(disputedInvoice.journalEntryId, null);
    assert.equal(disputedInvoice.differences[0].kind, 'invoice_ahead_of_receipt');
    assert.equal(Number((await database.query(`SELECT COUNT(*) AS count FROM accounting_supplier_bills`)).rows[0].count), 1);
    assert.equal(Number((await database.query(`SELECT COUNT(*) AS count FROM movements`)).rows[0].count), movementCountBeforeInvoice);

    const supplierInvoice = await workflows.recordSupplierInvoice(database, ctx, {
      supplierId: 'supplier', purchaseOrderId: createdPo.purchaseOrderId,
      supplierInvoiceNumber: 'SUP-100', issueDate: '2026-09-23', idempotencyKey: 'supplier-invoice:1',
      lines: [{ purchaseOrderLineId: createdPo.lineIds[0], skuId: 'sku', quantity: 10,
        unitCostMinor: 800, description: 'Safety shoes' }],
    });
    assert.equal(supplierInvoice.totalMinor, 8000);
    assert.equal(Number((await database.query(`SELECT COUNT(*) AS count FROM movements`)).rows[0].count), movementCountBeforeInvoice);
    assert.equal(await accountBalance(database, 'RECEIVED_NOT_INVOICED'), 0);
    assert.equal(await accountBalance(database, 'ACCOUNTS_PAYABLE'), -8000);

    const supplierPartPayment = await workflows.recordSupplierPayment(database, ctx, {
      supplierId: 'supplier', supplierBillId: supplierInvoice.billId, amountMinor: 3000,
      paymentDate: '2026-09-23', method: 'ACH', idempotencyKey: 'supplier-payment:1',
    });
    assert.equal(supplierPartPayment.balanceMinor, 5000);
    assert.equal(supplierPartPayment.status, 'PARTIALLY_PAID');

    await assert.rejects(workflows.createSalesOrder(database, ctx, {
      customerId: 'customer', deliveryMethod: 'SHIP', shipToAddress: null,
      idempotencyKey: 'sales:create:cleared-address',
      lines: [{ skuId: 'sku', quantity: 1, unitPriceMinor: 1500 }],
    }), /delivery destination is required/i);
    assert.equal((await database.query('SELECT COUNT(*) AS count FROM sales_orders')).rows[0].count, '0');

    const order = await workflows.createSalesOrder(database, ctx, {
      customerId: 'customer', deliveryMethod: 'SHIP', idempotencyKey: 'sales:create:1',
      lines: [{ skuId: 'sku', quantity: 8, unitPriceMinor: 1500 }],
    });
    const confirmed = await workflows.confirmSalesOrder(database, ctx, order.salesOrderId,
      { idempotencyKey: 'sales:confirm:1' });
    assert.equal(confirmed.status, 'CONFIRMED');
    assert.equal(confirmed.allocations[0].quantity, 8);

    await database.query(`UPDATE accounting_accounts SET active=0
      WHERE workspace_id='workspace' AND system_key='SALES_REVENUE'`);
    const movementCountBeforeFailure = Number((await database.query(`SELECT COUNT(*) AS count FROM movements`)).rows[0].count);
    await assert.rejects(workflows.fulfillSalesOrder(database, ctx, order.salesOrderId, {
      idempotencyKey: 'sales:fulfill:forced-failure',
      lines: [{ lineId: order.lineIds[0], quantity: 1, locationId: 'main' }],
    }), /control accounts are missing/i);
    assert.equal(Number((await database.query(`SELECT COUNT(*) AS count FROM movements`)).rows[0].count), movementCountBeforeFailure);
    assert.equal(Number((await database.query(`SELECT quantity_fulfilled FROM sales_order_lines WHERE id=$1`, [order.lineIds[0]])).rows[0].quantity_fulfilled), 0);
    assert.equal(Number((await database.query(`SELECT quantity FROM sales_order_allocations WHERE sales_order_line_id=$1`, [order.lineIds[0]])).rows[0].quantity), 8);
    assert.equal(Number((await database.query(`SELECT on_hand FROM balances WHERE sku_id='sku' AND location_id='main'`)).rows[0].on_hand), 10);
    await database.query(`UPDATE accounting_accounts SET active=1
      WHERE workspace_id='workspace' AND system_key='SALES_REVENUE'`);

    const competing = await Promise.allSettled([
      workflows.fulfillSalesOrder(database, ctx, order.salesOrderId, {
        idempotencyKey: 'sales:fulfill:a', lines: [{ lineId: order.lineIds[0], quantity: 5, locationId: 'main' }],
      }),
      workflows.fulfillSalesOrder(database, ctx, order.salesOrderId, {
        idempotencyKey: 'sales:fulfill:b', lines: [{ lineId: order.lineIds[0], quantity: 5, locationId: 'main' }],
      }),
    ]);
    assert.equal(competing.filter((entry) => entry.status === 'fulfilled').length, 1);
    assert.equal(competing.filter((entry) => entry.status === 'rejected').length, 1);
    assert.equal(Number((await database.query(`SELECT quantity_fulfilled FROM sales_order_lines WHERE id=$1`, [order.lineIds[0]])).rows[0].quantity_fulfilled), 5);
    const firstFulfillment = competing.find((entry) => entry.status === 'fulfilled').value;
    const finalFulfillment = await workflows.fulfillSalesOrder(database, ctx, order.salesOrderId, {
      idempotencyKey: 'sales:fulfill:final', lines: [{ lineId: order.lineIds[0], quantity: 3, locationId: 'main' }],
    });
    assert.equal(finalFulfillment.status, 'FULFILLED');
    assert.equal(finalFulfillment.invoiceId, firstFulfillment.invoiceId);
    assert.equal(Number((await database.query(`SELECT on_hand FROM balances WHERE sku_id='sku' AND location_id='main'`)).rows[0].on_hand), 2);
    const cost = (await database.query(`SELECT quantity_units,total_cost_minor FROM accounting_inventory_cost_balances
      WHERE sku_id='sku' AND location_id='main'`)).rows[0];
    assert.deepEqual({ quantity: Number(cost.quantity_units), cost: Number(cost.total_cost_minor) }, { quantity: 2, cost: 1600 });
    const invoice = (await database.query(`SELECT * FROM accounting_customer_invoices WHERE id=$1`, [finalFulfillment.invoiceId])).rows[0];
    assert.equal(Number(invoice.total_minor), 12000);
    assert.equal(Number(invoice.balance_minor), 12000);
    assert.equal(await accountBalance(database, 'ACCOUNTS_RECEIVABLE'), 12000);
    assert.equal(await accountBalance(database, 'SALES_REVENUE'), -12000);
    assert.equal(await accountBalance(database, 'COST_OF_GOODS_SOLD'), 6400);
    assert.equal(await accountBalance(database, 'INVENTORY_ASSET'), 1600);
    const orderEvidence = await assistant.lookup(database, ctx,
      { view: 'sales_orders', search: order.orderNumber });
    assert.equal(orderEvidence.rows.length, 1);
    assert.deepEqual({ fulfilled: orderEvidence.rows[0].fulfilledUnits,
      held: orderEvidence.rows[0].heldUnits,
      postedRevenue: orderEvidence.rows[0].postedRevenue,
      postedProductCost: orderEvidence.rows[0].postedProductCost,
      postedGrossProfit: orderEvidence.rows[0].postedGrossProfit,
      outstanding: orderEvidence.rows[0].outstanding },
    { fulfilled: 8, held: 0, postedRevenue: '$120.00', postedProductCost: '$64.00',
      postedGrossProfit: '$56.00', outstanding: '$120.00' });

    const customerPartPayment = await workflows.recordCustomerPayment(database, ctx, {
      customerId: 'customer', customerInvoiceId: invoice.id, salesOrderId: order.salesOrderId,
      amountMinor: 5000, paymentDate: '2026-09-23', method: 'card', idempotencyKey: 'customer-payment:1',
    });
    assert.equal(customerPartPayment.balanceMinor, 7000);
    await workflows.recordCustomerPayment(database, ctx, {
      customerId: 'customer', customerInvoiceId: invoice.id, salesOrderId: order.salesOrderId,
      amountMinor: 7000, paymentDate: '2026-09-23', method: 'ACH', idempotencyKey: 'customer-payment:2',
    });
    await workflows.recordSupplierPayment(database, ctx, {
      supplierId: 'supplier', supplierBillId: supplierInvoice.billId, amountMinor: 5000,
      paymentDate: '2026-09-23', method: 'ACH', idempotencyKey: 'supplier-payment:2',
    });
    assert.equal((await database.query(`SELECT status FROM accounting_customer_invoices WHERE id=$1`, [invoice.id])).rows[0].status, 'PAID');
    assert.equal((await database.query(`SELECT status FROM accounting_supplier_bills WHERE id=$1`, [supplierInvoice.billId])).rows[0].status, 'PAID');
    assert.equal(await accountBalance(database, 'ACCOUNTS_RECEIVABLE'), 0);
    assert.equal(await accountBalance(database, 'ACCOUNTS_PAYABLE'), 0);

    const journals = await database.query(`SELECT je.id,SUM(jl.debit_minor) AS debit,SUM(jl.credit_minor) AS credit
      FROM accounting_journal_entries je JOIN accounting_journal_lines jl ON jl.entry_id=je.id
      GROUP BY je.id HAVING SUM(jl.debit_minor)<>SUM(jl.credit_minor)`);
    assert.equal(journals.rows.length, 0);
    const physical = await database.query(`SELECT COALESCE(SUM(quantity_delta),0) AS quantity FROM movements WHERE workspace_id='workspace'`);
    const balance = await database.query(`SELECT COALESCE(SUM(on_hand),0) AS quantity FROM balances WHERE workspace_id='workspace'`);
    assert.equal(physical.rows[0].quantity, balance.rows[0].quantity);

    const queued = await jobs.enqueue(database, { workspaceId: 'workspace', kind: 'purchase-order.create',
      idempotencyKey: 'worker:po:create', payload: { actorId: 'owner', input: {
        supplierId: 'supplier', destinationLocationId: 'main',
        lines: [{ skuId: 'sku', quantityUnits: 5, unitCost: 8 }],
      } } });
    const completed = await jobs.processOne(database, businessHandlers.create(), { owner: 'business-worker', leaseMs: 10000 });
    assert.equal(completed.id, queued.job.id);
    assert.equal(completed.status, 'COMPLETED');
    assert.ok(completed.result.purchaseOrderId);
    assert.equal((await database.query(`SELECT status FROM purchase_orders WHERE id=$1`,
      [completed.result.purchaseOrderId])).rows[0].status, 'DRAFT');
  });


test('zero-value fulfillments retain stock/cost evidence and replay without empty journals',{timeout:180000},async t=>{
  const cluster=await startCluster(),db=openPostgres(cluster.connectionString);
  t.after(async()=>{await db.close();await cluster.stop();});
  await migratePostgres(db);const ctx=await seed(db);
  const catalog=require('../../src/domain/postgres-catalog-service'),inventory=require('../../src/domain/postgres-inventory-engine'),costing=require('../../src/accounting/postgres-costing');
  for(const fixture of [
    {name:'free zero-cost',price:0,cost:0,discount:0},
    {name:'free with cost',price:0,cost:125,discount:0},
    {name:'paid zero-cost',price:250,cost:0,discount:0},
    {name:'fully discounted zero-cost',price:125,cost:0,discount:250},
  ])await t.test(fixture.name,async()=>{
    const key=fixture.name.replaceAll(' ','-'),item=await catalog.createItem(db,ctx,{name:fixture.name,baseCode:key,trackingMode:'quantity'}),skuId=item.skuIds[0];
    const receipt=await inventory.receive(db,ctx,{skuId,locationId:'main',quantity:2,reference:'Regression fixture',idempotencyKey:key+':opening'});
    await db.transaction(c=>costing.receiveInTransaction(c,ctx,{movementId:receipt.movementId,unitCostMinor:fixture.cost,sourceType:'opening_inventory',sourceRecordId:receipt.movementId}));
    const order=await workflows.createSalesOrder(db,ctx,{customerId:'customer',deliveryMethod:'PICKUP',fulfillmentLocationId:'main',discountMinor:fixture.discount,idempotencyKey:key+':create',lines:[{skuId,quantity:2,unitPriceMinor:fixture.price}]});
    await workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+':confirm'});
    const monetary=fixture.cost>0||fixture.price*2-fixture.discount>0;
    const firstInput={idempotencyKey:key+':first',lines:[{lineId:order.lineIds[0],quantity:1,locationId:'main'}]};
    const first=await workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,firstInput);
    assert.equal(first.status,'PARTIALLY_FULFILLED');
    assert.equal(first.lines[0].journalEntryId!==null,monetary);
    const replay=await workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,firstInput);assert.equal(replay.replayed,true);
    assert.equal(Number((await db.query('SELECT on_hand FROM balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3',[ctx.workspaceId,skuId,'main'])).rows[0].on_hand),1);
    const final=await workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+':second',lines:[{lineId:order.lineIds[0],quantity:1,locationId:'main'}]});
    assert.equal(final.status,'FULFILLED');assert.equal(final.lines[0].journalEntryId!==null,monetary);
    const cost=(await db.query('SELECT quantity_units,total_cost_minor FROM accounting_inventory_cost_balances WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3',[ctx.workspaceId,skuId,'main'])).rows[0];
    assert.equal(Number(cost.quantity_units),0);assert.equal(Number(cost.total_cost_minor),0);
    const movements=(await db.query('SELECT quantity_delta,cost_delta_minor,journal_entry_id FROM accounting_inventory_cost_movements WHERE workspace_id=$1 AND sku_id=$2 AND cost_source_type=$3',[ctx.workspaceId,skuId,'sales_order_fulfillment'])).rows;
    assert.equal(movements.length,2);assert.equal(movements.reduce((n,r)=>n+Number(r.quantity_delta),0),-2);
    assert.equal(movements.reduce((n,r)=>n+Number(r.cost_delta_minor),0),fixture.cost===0?0:-2*fixture.cost);
    assert(movements.every(r=>Boolean(r.journal_entry_id)===monetary));
    const invoice=(await db.query('SELECT total_minor,balance_minor FROM accounting_customer_invoices WHERE workspace_id=$1 AND sales_order_id=$2',[ctx.workspaceId,order.salesOrderId])).rows[0];
    assert.equal(Number(invoice.total_minor),fixture.price*2-fixture.discount);
    assert.equal(Number(invoice.balance_minor),Number(invoice.total_minor));
    const journals=(await db.query('SELECT id FROM accounting_journal_entries WHERE workspace_id=$1 AND source_type=$2 AND source_record_id=$3',[ctx.workspaceId,'sale_fulfillment',order.salesOrderId])).rows;
    assert.equal(journals.length,monetary?2:0);
    if(fixture.cost>0)assert.equal(Number((await db.query('SELECT sum(l.debit_minor) n FROM accounting_journal_lines l JOIN accounting_accounts a ON a.workspace_id=l.workspace_id AND a.id=l.account_id WHERE l.workspace_id=$1 AND l.entry_id=ANY($2::text[]) AND a.system_key=$3',[ctx.workspaceId,journals.map(j=>j.id),'COST_OF_GOODS_SOLD'])).rows[0].n),2*fixture.cost);
    assert.equal(Number((await db.query('SELECT count(*) n FROM movements WHERE workspace_id=$1 AND sku_id=$2 AND quantity_delta<0',[ctx.workspaceId,skuId])).rows[0].n),2);
  });
});
