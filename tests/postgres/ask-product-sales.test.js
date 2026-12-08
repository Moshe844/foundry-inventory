'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest');

// Acceptance test, 2026-12-07: Ask said "5 units fulfilled" for 50 bolts shipped
// on an order whose rest was then cancelled, would not narrow sales to the bolt,
// answered only "on hand" when asked on hand, reserved and value, and lost the
// question when the first step failed.
test('Ask counts what a part-cancelled order shipped, per product, and keeps a failed question',{timeout:240000},async t=>{
  const f=await require('../helpers/postgres-shipping-fixture').fixture(t,{units:100,baseCode:'BOLT-M6'}),{db,ctx,workflows}=f;
  const assistant=require('../../src/assistant/postgres-service'),P=require('../../src/actions/permissions');
  const bolt=f.item.skuIds[0];
  const sale=async(key,skuId,quantity,unitPriceMinor)=>{const order=await workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',
    fulfillmentLocationId:f.location.id,idempotencyKey:key,lines:[{skuId,quantity,unitPriceMinor}]});
    await workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+'-confirm'});return order;};
  const ship=(key,order,quantity)=>workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:key+'-ship',
    lines:[{lineId:order.lineIds[0],locationId:f.location.id,quantity}]});

  // 75 bolts ordered, 50 shipped, the rest cancelled.
  const partial=await sale('bolts',bolt,75,300);await ship('bolts',partial,50);
  await workflows.cancelSalesOrder(db,ctx,partial.salesOrderId,{idempotencyKey:'bolts-cancel-rest'});
  // Cancelled before anything shipped: not a sale.
  const never=await sale('never',bolt,5,300);await workflows.cancelSalesOrder(db,ctx,never.salesOrderId,{idempotencyKey:'never-cancel'});
  // Confirmed, not shipped yet: reserved, not sold.
  await sale('waiting',bolt,7,300);
  // Another product that sold in full, so the bolt filter has something to exclude.
  const carton=await require('../../src/domain/postgres-catalog-service').createItem(db,ctx,{name:'Shipping carton',baseCode:'CARTON-12',trackingMode:'quantity'});
  const po=await workflows.createPurchaseOrder(db,ctx,{supplierId:'fixture-supplier',destinationLocationId:f.location.id,idempotencyKey:'carton-po',lines:[{skuId:carton.skuIds[0],quantityUnits:10,unitCost:2}]});
  await workflows.approvePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'carton-approve'});await workflows.placePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'carton-place'});
  await workflows.receivePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'carton-receive',reference:'CARTON-RECEIPT',lines:[{lineId:po.lineIds[0],quantity:10,locationId:f.location.id}]});
  const cartons=await sale('cartons',carton.skuIds[0],4,500);await ship('cartons',cartons,4);
  // One carton comes back, so units sold net of returns is 3.
  const returns=require('../../src/operations/postgres-returns');
  const back=await returns.requestCustomerReturn(db,ctx,{salesOrderId:cartons.salesOrderId,quarantineLocationId:f.location.id,resolution:'NO_REFUND',idempotencyKey:'carton-return',lines:[{salesOrderLineId:cartons.lineIds[0],quantity:1}]});
  await returns.authorizeCustomerReturn(db,ctx,back.customerReturnId,{idempotencyKey:'carton-return-ok'});
  await returns.receiveCustomerReturn(db,ctx,back.customerReturnId,{idempotencyKey:'carton-return-in',reference:'Carton back',
    lines:(await returns.getCustomerReturn(db,ctx.workspaceId,back.customerReturnId)).lines.map(l=>({lineId:l.id,quantity:1}))});

  await t.test('the business-wide summary counts goods a cancelled order shipped',async()=>{
    const summary=await assistant.lookup(db,ctx,{view:'sales_activity',search:null,timeframe:'today'});
    const value=measure=>summary.rows.find(r=>r.measure===measure).value;
    assert.equal(value('Customer orders'),3,'the part-shipped cancelled order, the carton order and the waiting order');
    assert.equal(value('Units fulfilled'),54);
  });

  await t.test('a named product gets its own units, revenue, cost and gross profit',async()=>{
    for(const search of ['BOLT-M6','BOLT-M6 bolts','Parcel item']){
      const result=await assistant.lookup(db,ctx,{view:'sales_activity',search,timeframe:'today'});
      assert.notEqual(result.status,'CLARIFY',search);
      assert.equal(result.rows.length,1,search);
      const row=result.rows[0];
      assert.equal(row.sku,'BOLT-M6');
      assert.equal(row.unitsFulfilled,50);
      assert.equal(row.unitsFromCancelledOrders,50);
      assert.equal(row.customerOrders,1);
      assert.equal(row.revenueMinor,15000);
      assert.equal(row.cogsMinor,5000);
      assert.equal(row.grossProfitMinor,10000);
      assert.match(result.answer,/BOLT-M6 \(Parcel item\): 50 units fulfilled on 1 customer order \(50 of them shipped before the order was cancelled\) today; posted revenue \$150\.00, cost of sales \$50\.00, gross profit \$100\.00\./);
    }
    const carton=await assistant.lookup(db,ctx,{view:'sales_activity',search:'CARTON-12',timeframe:'today'});
    assert.equal(carton.rows.length,1);
    assert.equal(carton.rows[0].unitsFulfilled,4);assert.equal(carton.rows[0].unitsReturned,1);assert.equal(carton.rows[0].netUnitsSold,3);
    assert.match(carton.answer,/CARTON-12 \(Shipping carton\): 4 units fulfilled on 1 customer order, of which 1 came back on customer returns, so 3 net today; posted revenue \$20\.00, cost of sales \$6\.00, gross profit \$14\.00\./);
    const none=await assistant.lookup(db,ctx,{view:'sales_activity',search:'no such widget',timeframe:'today'});
    assert.equal(none.rows.length,0);assert.match(none.answer,/No product or SKU matched/);
    // A business-wide comparison still refuses a record filter.
    assert.equal((await assistant.lookup(db,ctx,{view:'business_analysis',search:'BOLT-M6',timeframe:'all_time'})).status,'CLARIFY');
  });

  await t.test('known planner period aliases use the same date filter and unsupported periods stay closed',async()=>{
    for(const [timeframe,canonical] of [['this month','month_to_date'],['this_month','month_to_date'],['month to date','month_to_date'],['last month','previous_month'],['last 30 days','last_30_days']]){
      const actual=await assistant.lookup(db,ctx,{view:'sales_activity',search:'BOLT-M6',timeframe});
      const expected=await assistant.lookup(db,ctx,{view:'sales_activity',search:'BOLT-M6',timeframe:canonical});
      assert.notEqual(actual.status,'CLARIFY',timeframe);
      assert.deepEqual(actual.rows,expected.rows,timeframe);
      assert.equal(actual.answer,expected.answer,timeframe);
    }
    const previous=await assistant.lookup(db,ctx,{view:'sales_activity',search:'BOLT-M6',timeframe:'last month'});
    assert.equal(previous.rows[0].unitsFulfilled,0,'last month must not silently read all time');
    const unknown=await assistant.lookup(db,ctx,{view:'sales_activity',search:'BOLT-M6',timeframe:'last century'});
    assert.equal(unknown.status,'CLARIFY');assert.deepEqual(unknown.rows,[]);
    const snapshot=await assistant.lookup(db,ctx,{view:'inventory_positions',search:'BOLT-M6',timeframe:'this month'});
    assert.equal(snapshot.status,'UNSUPPORTED_PERIOD');assert.deepEqual(snapshot.rows,[]);
  });

  await t.test('product sales preserve measured wholesale quantities',async()=>{
    const item=await require('../../src/domain/postgres-catalog-service').createItem(db,ctx,{name:'Cable by metre',baseCode:'CABLE-M',trackingMode:'quantity',unitLabel:'m',quantityPrecision:2,quantityIncrement:'0.25'});
    const po=await workflows.createPurchaseOrder(db,ctx,{supplierId:'fixture-supplier',destinationLocationId:f.location.id,idempotencyKey:'cable-po',lines:[{skuId:item.skuIds[0],quantityUnits:4,unitCost:1}]});
    await workflows.approvePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'cable-approve'});await workflows.placePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'cable-place'});
    await workflows.receivePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:'cable-receive',reference:'CABLE-RECEIPT',lines:[{lineId:po.lineIds[0],quantity:4,locationId:f.location.id}]});
    const order=await sale('cable',item.skuIds[0],1.25,500);await ship('cable',order,1.25);
    const result=await assistant.lookup(db,ctx,{view:'sales_activity',search:'CABLE-M',timeframe:'today'}),row=result.rows[0];
    assert.equal(row.unitsFulfilled,1.25);assert.equal(row.netUnitsSold,1.25);assert.equal(row.revenueMinor,625);assert.equal(row.cogsMinor,125);assert.equal(row.grossProfitMinor,500);
  });

  await t.test('sales questions and several-part stock questions skip the one-line stock count',()=>{
    const {classify}=require('../../src/assistant/direct-business-reads');
    for(const question of ['How many CLAUDE-HW-100 bolts did we actually sell today, for how much revenue, and what was the gross profit on them?',
      'How many CLAUDE-HW-100 did we sell today?',
      'What were sales of CLAUDE-HW-100 today?',
      'How many Claude Hex Bolt M6 x 20 (CLAUDE-HW-100) do we have on hand, how many are reserved, and what is that stock worth at cost?'])
      assert.equal(classify(question),null,question);
    assert.equal(classify('How many bolts do we have on hand?').kind,'stock');
    assert.equal(classify('How many salt and pepper shakers do we have?').search,'salt and pepper shakers');
    assert.equal(classify('Who owes me money, and how much?').kind,'balances');
    assert.deepEqual(classify('What were sales today?'),{kind:'sales',period:'today'});
    assert.deepEqual(classify('Show sales for this month'),{kind:'sales',period:'this_month'});
  });

  await t.test('a stock read carries on hand, reserved and value, and hides value without accounting access',async()=>{
    const reserved=Number((await db.query(`SELECT coalesce(sum(a.quantity),0) n FROM sales_order_allocations a JOIN sales_order_lines l ON l.id=a.sales_order_line_id
      WHERE a.workspace_id=$1 AND l.sku_id=$2`,[ctx.workspaceId,bolt])).rows[0].n);
    const owner=await assistant.lookup(db,ctx,{view:'inventory_positions',search:'BOLT-M6',timeframe:'all_time'},{question:'How many BOLT-M6 do we have on hand, how many are reserved, and what is that stock worth at cost?'});
    assert.equal(owner.rows[0].onHand,50);
    assert.equal(owner.rows[0].skuReservedForCustomerOrders,reserved);
    assert.equal(owner.rows[0].skuAvailable,Math.max(0,50-reserved));
    assert.equal(owner.rows[0].skuBookValueAtCost,'$50.00');
    assert(owner.answer.includes(`BOLT-M6 across all locations: 50 on hand, ${reserved} reserved for customer orders, ${Math.max(0,50-reserved)} available; book value at cost $50.00.`),owner.answer);

    const {randomUUID}=require('node:crypto');
    const other=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Clerk',businessName:'Clerk home',email:randomUUID()+'@example.test',password:'Staff!'+randomUUID()});
    await db.query(`INSERT INTO users(id,workspace_id,account_id,name,role,permissions,created_at) VALUES('stock-clerk',$1,$2,'Stock clerk','staff',$3,now())`,
      [ctx.workspaceId,other.accountId,P.encodeGrant([P.VIEW])]);
    const clerk=await assistant.lookup(db,{...ctx,actorId:'stock-clerk'},{view:'inventory_positions',search:'BOLT-M6',timeframe:'all_time'},{question:'What is BOLT-M6 worth?'});
    assert.equal(clerk.rows[0].skuReservedForCustomerOrders,reserved);
    assert.equal(Object.hasOwn(clerk.rows[0],'skuBookValueAtCost'),false,'no cost without accounting access');
    assert(!/book value|\$50\.00/.test(clerk.answer),clerk.answer);
  });

  await t.test('a question whose step fails stays in the box',async()=>{
    const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:'ask-kept-draft-secret'});
    const agent=request.agent(app),csrf=html=>/name="_csrf" value="([^"]+)"/.exec(html)?.[1];
    let page=await agent.get('/login');
    await agent.post('/login').type('form').send({_csrf:csrf(page.text),email:f.email,password:f.password});
    const original=assistant.ask;assistant.ask=async()=>{throw new Error('provider stream reset');};
    t.after(()=>{assistant.ask=original;});
    page=await agent.get('/ask');
    const question='How many BOLT-M6 did we actually sell today, for how much revenue?';
    const sent=await agent.post('/ask').type('form').send({_csrf:csrf(page.text),message:question});
    assert.equal(sent.status,303);
    assert.match(sent.headers.location,/#submission-problem$/);
    const back=await agent.get('/ask');
    assert.match(back.text,/StockChief could not finish this question/);
    assert(back.text.includes(question+'</textarea>'),'the typed question is back in the box');
  });
});
