'use strict';

const projections=require('../projections/postgres-service');
const commerce=require('../operations/postgres-commerce');
const reports=require('../accounting/postgres-reports');
const autonomy=require('../autopilot/postgres-service');

function number(value){return Number(value||0);}
function today(){return new Date().toISOString().slice(0,10);}
function monthStart(value=today()){return `${value.slice(0,7)}-01`;}
function daysBetween(from,to){return Math.max(0,Math.floor((Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`))/86400000));}
function checkedText(value){
  if(!value)return 'not yet';
  const elapsed=Math.max(0,Date.now()-Date.parse(value));
  if(elapsed<60000)return 'just now';
  if(elapsed<3600000)return `${Math.floor(elapsed/60000)} minutes ago`;
  if(elapsed<86400000)return `${Math.floor(elapsed/3600000)} hours ago`;
  return `${Math.floor(elapsed/86400000)} days ago`;
}

function json(value){if(value&&typeof value==='object')return value;try{return JSON.parse(value||'{}');}catch{return {};}}

const STOCK_GROUPS=Object.freeze([
  Object.freeze({key:'shortage',name:'Promised but not available',detail:'Customer orders need more units than you have.',tone:'hot',icon:'alert'}),
  Object.freeze({key:'empty',name:'Out of stock',detail:'No physical units are here yet, or the stock has run out.',tone:'hot',icon:'box'}),
  Object.freeze({key:'incoming',name:'On the way',detail:'A placed supplier order still has units to arrive.',tone:'quiet',icon:'arrive'}),
  Object.freeze({key:'healthy',name:'Available now',detail:'Physical stock covers the units promised to customers.',tone:'ok',icon:'check'}),
]);

function home(database,workspaceId,actorId=null){return require('../lib/versioned-read-model').read(database,workspaceId,['home',actorId,new Date().toISOString().slice(0,10)],()=>homeUncached(database,workspaceId,actorId));}
async function homeUncached(database,workspaceId,actorId=null){
  const clock=await require('../lib/business-time').forWorkspace(database,workspaceId);
  const dayStart=require('../lib/business-time').dayBoundary(clock.calendarDate,clock.timeZone);
  const [brief,state,completed,executing,upcoming]=await Promise.all([
    projections.brief(database,workspaceId,actorId,{includeLocationStock:false,includeAvailability:false}),autonomy.getState(database,workspaceId),
    database.query(`SELECT id,recommended_action,outcome,completed_at,COUNT(*) OVER() AS total
      FROM work_items WHERE workspace_id=$1 AND source='postgres_autopilot'
        AND approval_requirement='NONE' AND execution_status='COMPLETED'
        AND verification_status='VERIFIED' AND completed_at>=$2
      ORDER BY completed_at DESC,id DESC LIMIT 8`,[workspaceId,new Date(Date.now()-86400000).toISOString()]),
    database.query(`SELECT id,recommended_action,outcome FROM work_items WHERE workspace_id=$1
      AND source IN('postgres_autopilot','postgres_workflow_owner') AND execution_status='EXECUTING'
      ORDER BY created_at DESC LIMIT 4`,[workspaceId]),
    database.query(`SELECT kind,id,reference,party,event_date FROM (
      SELECT 'purchase' AS kind,po.id,po.po_number AS reference,s.name AS party,po.expected_date AS event_date
      FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id
      WHERE po.workspace_id=$1 AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
        AND po.expected_date>=CURRENT_DATE::text
        AND po.expected_date_source IN ('supplier_item','supplier_default','manual')
      UNION ALL
      SELECT 'customer' AS kind,so.id,so.order_number AS reference,c.name AS party,so.needed_by AS event_date
      FROM sales_orders so JOIN customers c ON c.id=so.customer_id
      WHERE so.workspace_id=$1 AND so.status IN ('CONFIRMED','BACKORDERED','PARTIALLY_FULFILLED')
        AND so.needed_by>=CURRENT_DATE::text
      ) dated ORDER BY event_date,reference LIMIT 5`,[workspaceId]),
  ]);
  const needs=brief.needs.slice(0,6).map((item)=>({
    title:item.title,
    because:item.kind==='order'?'There is not enough stock ready for this customer order.':item.why,importance:item.importance,
    href:item.href,link:item.href,action:item.actionLabel||'Open'}));
  const lastLookedAt=state.lastEvaluatedAt;
  const checkPending=!lastLookedAt;
  const stale=!!lastLookedAt&&Date.now()-Date.parse(lastLookedAt)>86400000;
  const hasInventory=brief.stats.itemCount>0;
  const hasLocations=brief.stats.locationCount>0;
  let next=null;
  if(!hasLocations)next={title:'Add the place where you keep stock',recommendation:'StockChief needs a location before it can record physical inventory.',href:'/locations#add-location',action:'Add a location'};
  else if(!hasInventory)next={title:'Add your inventory records',recommendation:'Import a file, connect a system, or enter the first product manually.',href:'/onboarding',action:'Add a source'};
  const handled=completed.rows.map(row=>{const action=json(row.recommended_action),outcome=json(row.outcome);
    return {headline:(outcome.reference||action.displayName||'Business work')+': '+(outcome.nextAction||'Completed and verified'),detail:outcome.completionProof?'Completion checked against the linked business records.':'Open the saved verification evidence.',link:outcome.href||action.href||'/autopilot/work/'+row.id,verified:true,at:row.completed_at};});
  const active=executing.rows.map(row=>{const action=json(row.recommended_action),outcome=json(row.outcome);
    const waitingFor={customer_order:'Waiting to be delivered and paid',purchase:'Waiting for the supplier order to arrive',supplier_invoice:'Waiting to be paid',transfer:'Waiting for the transfer to arrive'}[action.type];
    const said=outcome.nextAction&&outcome.nextAction!=='Check the saved business records'?outcome.nextAction:null;
    return {title:outcome.reference||action.displayName||'Business work',detail:said||waitingFor||'Being checked against your records',link:'/autopilot/work/'+row.id};});
  const nextDates=upcoming.rows.map((row)=>({text:row.kind==='purchase'
    ?`${row.party} delivery expected · ${row.reference}`:`${row.party} order needed by · ${row.reference}`,
    when:row.event_date,href:row.kind==='purchase'?`/purchasing/orders/${row.id}`:`/orders/${row.id}`}));
  const executed=actorId?(await database.query(`SELECT p.id,p.summary,p.executed_at,p.action_type,u.role,u.permissions FROM stockchief_runtime.assistant_action_proposals p JOIN users u ON u.id=p.actor_user_id AND u.workspace_id=p.workspace_id
    WHERE p.workspace_id=$1 AND p.actor_user_id=$2 AND p.status='EXECUTED' AND p.executed_at>=$3
    ORDER BY executed_at DESC,id DESC LIMIT 8`,[workspaceId,actorId,dayStart])).rows:[];
  const completedWork=[...handled.filter(e=>e.at&&new Date(e.at)>=new Date(dayStart)),...executed.filter(e=>{const contract=require('../assistant/postgres-capability-registry').registry.get(e.action_type);return contract&&(!contract.ownerOnly||e.role==='owner')&&require('../actions/permissions').can(e,contract.permission);}).map(e=>({headline:e.summary,detail:'Completed through Ask StockChief',link:'/actions/'+e.id,at:e.executed_at}))].sort((a,b)=>new Date(b.at)-new Date(a.at)).slice(0,8);
  const noticed=[];
  if(brief.stats.zeroCount>0)noticed.push({text:brief.stats.skuCount?`${brief.stats.zeroCount.toLocaleString('en-US')} of ${brief.stats.skuCount.toLocaleString('en-US')} SKU${brief.stats.skuCount===1?' is':'s are'} out of stock.`:`${brief.stats.zeroCount} item${brief.stats.zeroCount===1?' is':'s are'} currently out of stock.`,
    detail:'Open inventory to see which ones; customer shortages needing a decision are listed above.',href:'/inventory'});
  return {brief,completedWork,home:{needsYou:needs,needsYouTotal:brief.needs.length,coverageErrors:[],handling:active,setup:null,
    status:{paused:state.paused,pausedReason:state.pausedReason,suspended:state.suspended,
      suspendedReason:state.suspendedReason,lastLookedAt,lastEvaluatedText:checkedText(lastLookedAt),
      checkPending,checkStale:stale},
    did:{headline:'No automatic work completed in the last 24 hours.',actions:handled,counts:{handled:completed.rows.length?Number(completed.rows[0].total):0,
      positionsWatched:brief.stats.skuCount}},readiness:{evidenceGaps:[],evidenceGapCount:0,notes:[]},
    guidance:{operationalReady:hasInventory&&hasLocations,checklistActive:false,steps:[],next,
      examples:hasInventory?['How many products do we have?','Did we make money this month?','Show me customer orders']:[]}},
    isEmpty:brief.stats.itemCount===0,whatsNext:nextDates,noticed,operationSummary:
      `${brief.stats.available} units are available. ${brief.needs.length} exception${brief.needs.length===1?'':'s'} need${brief.needs.length===1?'s':''} you.`,homeSignature:[brief.stats.itemCount,
      brief.stats.unitsOnHand,brief.stats.openOrders,brief.stats.openPurchases,brief.needs.length,state.updatedAt].join(':'),
  };
}

// Past this many products the overview shows the stock table instead of groups
// (views/inventory/position.ejs). That is decided before anything is grouped:
// a 1,000,000-product business spent 5-6 s on every load grouping every
// position, valuing every unit and adding up the cost coverage, all for a page
// that then shows none of it.
const OVERVIEW_PRODUCT_LIMIT=250000;

// The too-large page shows only how many locations, products and SKUs there
// are. Products and SKUs are counted by the full overview's rule (an active SKU
// of an active product), so a business crosses the line at exactly the same
// size as before; anything at or under it gets the full overview unchanged.
async function largeInventoryPosition(database,workspaceId,limit){
  // At most limit+1 index entries: cheap for every size of business.
  const active=(await database.query(`SELECT count(*)::bigint AS n FROM (
      SELECT 1 FROM items WHERE workspace_id=$1 AND is_active=1 LIMIT $2::bigint) bounded`,[workspaceId,limit+1])).rows[0];
  if(number(active.n)<=limit)return null;
  const counted=await countLargeInventory(database,workspaceId);
  if(counted.products<=limit)return null;
  return {position:{tooLarge:true,groups:[],productNames:counted.names,
    totals:{locations:counted.locations,products:counted.products,skus:counted.skus}},stockValue:null};
}

async function countLargeInventory(database,workspaceId){
  const [counts,locations,names]=await Promise.all([
    database.query(`SELECT count(DISTINCT s.item_id)::bigint AS products,count(*)::bigint AS skus
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1`,[workspaceId]),
    database.query('SELECT COUNT(*)::bigint AS count FROM locations WHERE workspace_id=$1 AND is_active=1',[workspaceId]),
    // The first products of the stock table this page points to, in its order
    // and from its index (sorting a million names by lower(name) took 0.17 s).
    database.query(`SELECT name FROM items WHERE workspace_id=$1 AND is_active=1
      ORDER BY name COLLATE stockchief_natural,id LIMIT 12`,[workspaceId]),
  ]);
  return {products:number(counts.rows[0].products),skus:number(counts.rows[0].skus),
    locations:number(locations.rows[0].count),names:names.rows.map((entry)=>entry.name)};
}

// The overview is kept per business until anything it reads changes: products,
// SKUs, locations, stock, orders, purchase orders or costs all clear it through
// the read-model triggers (lib/versioned-read-model), like the cost coverage.
// A 200,000-product, 1,000,000-SKU business took 5.1 s to build it on live.
async function inventoryPosition(database,workspaceId,{productLimit=OVERVIEW_PRODUCT_LIMIT}={}){
  if(!Number.isSafeInteger(productLimit)||productLimit<0)throw new TypeError('Choose a whole-number product limit.');
  return require('../lib/versioned-read-model').read(database,workspaceId,['inventory-overview',productLimit],
    ()=>inventoryPositionUncached(database,workspaceId,productLimit),{domain:'business'});
}

async function inventoryPositionUncached(database,workspaceId,productLimit){
  const large=await largeInventoryPosition(database,workspaceId,productLimit);
  if(large)return large;
  // Every read starts at once; on live the stock totals (1.6 s) used to wait
  // for the product grouping (3.4 s) to finish first.
  const [result,locations,cost,names,coverage,stock]=await Promise.all([
    // Each product's position, read per product rather than per SKU: its
    // stock from the per-product rollup the stock trigger keeps equal to the
    // positions (domain/stock-totals.js), plus its active SKUs' promised and
    // incoming units. Joining 1,000,000 SKU stock rows to their products took
    // 3.4 s on live for a 200,000-product business. An archived variant holds
    // no stock (domain/postgres-sku-maintenance.js refuses to archive one that
    // does, and archiving a product archives all of its SKUs), so a product's
    // rollup is the stock of its active SKUs.
    database.query(`WITH product_skus AS MATERIALIZED (
      SELECT s.item_id,COUNT(*) AS skus FROM skus s WHERE s.workspace_id=$1 AND s.is_active=1 GROUP BY s.item_id
    ), product_stock AS MATERIALIZED (
      SELECT r.item_id,SUM(r.on_hand)::numeric AS on_hand FROM item_location_balances r WHERE r.workspace_id=$1 GROUP BY r.item_id
    ), committed_by_product AS MATERIALIZED (
      SELECT s.item_id,SUM(c.quantity)::numeric AS committed
      FROM sales_stock_commitments c JOIN skus s ON s.workspace_id=c.workspace_id AND s.id=c.sku_id
      WHERE c.workspace_id=$1 AND s.is_active=1 GROUP BY s.item_id
    ), incoming_by_product AS MATERIALIZED (
      SELECT s.item_id,SUM(pol.quantity_units-pol.quantity_received_units)::numeric AS incoming
      FROM purchase_order_lines pol JOIN purchase_orders po ON po.id=pol.purchase_order_id AND po.workspace_id=pol.workspace_id
      JOIN skus s ON s.workspace_id=pol.workspace_id AND s.id=pol.sku_id
      WHERE pol.workspace_id=$1 AND s.is_active=1 AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
        AND coalesce(to_jsonb(po)->>'delivery_kind','WAREHOUSE')='WAREHOUSE'
        AND to_jsonb(pol)->>'supplier_supply_hold_id' IS NULL GROUP BY s.item_id
    ), item_position AS (
      SELECT c.skus,COALESCE(t.on_hand,0) AS on_hand,
        COALESCE(a.committed,0) AS committed,COALESCE(p.incoming,0) AS incoming,
        ${require('../domain/stock-totals').MEASURED} AS measured
      FROM product_skus c JOIN items i ON i.id=c.item_id AND i.workspace_id=$1 AND i.is_active=1
      LEFT JOIN product_stock t ON t.item_id=c.item_id
      LEFT JOIN committed_by_product a ON a.item_id=c.item_id LEFT JOIN incoming_by_product p ON p.item_id=c.item_id
    ) SELECT COUNT(*)::bigint AS products,COALESCE(SUM(skus),0)::bigint AS skus,
      -- Promised and incoming add only counted units, like on hand (domain/stock-totals.js).
      COALESCE(SUM(committed) FILTER(WHERE NOT measured),0)::numeric AS committed,COALESCE(SUM(incoming) FILTER(WHERE NOT measured),0)::numeric AS incoming,
      COUNT(*) FILTER (WHERE on_hand<=0)::bigint AS empty_count,
      COUNT(*) FILTER (WHERE committed>on_hand)::bigint AS shortage_count,
      COUNT(*) FILTER (WHERE incoming>0)::bigint AS incoming_count,
      COUNT(*) FILTER (WHERE on_hand>0 AND committed<=on_hand)::bigint AS healthy_count
    FROM item_position`,[workspaceId]),
    database.query('SELECT COUNT(*)::bigint AS count FROM locations WHERE workspace_id=$1 AND is_active=1',[workspaceId]),
    require('../projections/postgres-cost-summaries').totals(database,workspaceId),
    database.query(`SELECT name FROM items WHERE workspace_id=$1 AND is_active=1 ORDER BY lower(name) LIMIT 12`,[workspaceId]),
    require('../accounting/customer-money').inventoryCoverage(database,workspaceId),
    require('../domain/stock-totals').forBusiness(database,workspaceId),
  ]);
  const row=result.rows[0];const groups=STOCK_GROUPS.flatMap((group)=>{
    const count=number(row[`${group.key}_count`]);
    return count?[{...group,count,itemIds:[],href:`/inventory/table?group=${encodeURIComponent(group.key)}`}]:[];
  });
  return {position:{tooLarge:number(row.products)>productLimit,groups,productNames:names.rows.map((entry)=>entry.name),totals:{locations:number(locations.rows[0].count),
    products:number(row.products),skus:number(row.skus),onHand:stock.units,measured:stock.measured,committed:number(row.committed),incoming:number(row.incoming)}},
    stockValue:{totalUnits:number(cost.rows[0].units),totalCostMinor:number(cost.rows[0].cost),...coverage}};
}

async function purchasing(database,workspaceId){
  const [orders,suppliers,catalogue,locations]=await Promise.all([commerce.purchaseOrders(database,workspaceId),
    commerce.suppliers(database,workspaceId),Promise.resolve([]),commerce.locations(database,workspaceId)]);
  const open=orders.filter((order)=>['APPROVED','ORDERED','PARTIALLY_RECEIVED'].includes(order.status))
    .map((order)=>({...order,outstanding_units:order.units_outstanding}));
  const now=await require('../lib/business-time').today(database,workspaceId);
  const late=open.filter((order)=>order.expected_date&&order.expected_date<now)
    .map((order)=>({...order,daysLate:daysBetween(order.expected_date,now)}));
  const drafts=orders.filter((order)=>['DRAFT','AWAITING_APPROVAL'].includes(order.status))
    .map((order)=>({...order,hasCosts:number(order.total)>0}));
  return {orders,suppliers,catalogue,locations,open,late,arriving:open.filter((order)=>!late.some((entry)=>entry.id===order.id)),drafts,
    plan:{blocked:[],recommendations:[],bySupplier:[],covered:[]},ahead:{shortages:[]},
    setup:{lines:0,alreadySet:true},aiConfigured:true};
}

function nextForOrder(order){
  if(order.status==='DRAFT')return {text:'Draft — nothing is committed yet',detail:'Review and confirm the order.',rank:80,action:'Review draft',href:`/orders/${order.id}`};
  if(order.status==='BACKORDERED')return {text:'Waiting for stock',detail:'This order has a physical shortage.',rank:100,action:'Review shortage',href:`/orders/${order.id}`};
  if(order.status==='PARTIALLY_FULFILLED')return {text:'Partly fulfilled',detail:'Some units still need to leave.',rank:60,action:'Continue fulfilment',href:`/orders/${order.id}`};
  if(order.status==='CONFIRMED')return {text:'Ready to fulfil',detail:'Inventory is committed to this customer.',rank:40,action:'Fulfil order',href:`/orders/${order.id}`};
  if(order.status==='FULFILLED'&&number(order.balance_minor)>0)return {text:'Delivered — payment is still due',detail:'The customer invoice remains open.',rank:30,action:'Review payment',href:`/orders/${order.id}`};
  if(order.status==='FULFILLED')return {text:'Delivered and settled',detail:'Nothing remains open.',rank:0,action:null,href:`/orders/${order.id}`};
  return {text:require('../sales/order-status').label(order.status,number(order.units_fulfilled)),detail:Number(order.units_fulfilled)>0?'Shipped goods and their invoice remain recorded; only the unshipped remainder was cancelled.':'No further work is planned.',rank:0,action:null,href:`/orders/${order.id}`};
}

async function sales(database,workspaceId,options={}){
  const [rows,customers,catalogue,locations,connections]=await Promise.all([commerce.salesOrders(database,workspaceId,options),
    commerce.customers(database,workspaceId),Promise.resolve([]),commerce.locations(database,workspaceId),
    database.query(`SELECT COUNT(*)::bigint AS count FROM workspace_connectors
      WHERE workspace_id=$1 AND status='connected' AND paused_at IS NULL
        AND provider_type IN ('shopify','square','clover','woocommerce','reference_webhook')`,[workspaceId])]);
  const orders=rows.map((order)=>({...order,customer:{id:order.customer_id,name:order.customer_name},
    totals:{ordered:number(order.units_ordered),fulfilled:number(order.units_fulfilled)},
    pricing:{totalMinor:number(order.total_minor)},currency:order.currency||'USD',next:nextForOrder(order),
    fulfilmentLabel:order.status==='FULFILLED'?'Delivered':null}));
  const active=orders.filter((order)=>['DRAFT','CONFIRMED','BACKORDERED','PARTIALLY_FULFILLED'].includes(order.status));
  const stuck=active.filter((order)=>order.next.rank>=80).length;
  const summary=!orders.length?'No customer orders yet.':stuck?`${stuck} customer order${stuck===1?' needs':'s need'} attention.`:
    active.length?`${active.length} customer order${active.length===1?' is':'s are'} moving.`:'No active customer order is waiting.';
  return {orders,customers,catalogue,locations,completedSales:[],summary,status:null,view:'all',
    sellingConnectionCount:number(connections.rows[0].count)};
}

async function money(database,workspaceId,input={},actorId=null){
  const to=String(input.to||await require('../lib/business-time').today(database,workspaceId));const from=String(input.from||monthStart(to));
  const [pnl,balance,receivables,payables,inventory,confirmed,changed,needItems]=await Promise.all([
    reports.profitAndLoss(database,workspaceId,{from,to}),reports.balanceSheet(database,workspaceId,{asOf:to}),
    database.query(`SELECT id,invoice_number,due_date,balance_minor,currency FROM accounting_customer_invoices
      WHERE workspace_id=$1 AND status IN ('OPEN','PARTIALLY_PAID') ORDER BY due_date NULLS LAST,id`,[workspaceId]),
    database.query(`SELECT id,bill_number,due_date,balance_minor,currency FROM accounting_supplier_bills
      WHERE workspace_id=$1 AND status IN ('OPEN','PARTIALLY_PAID','DISPUTED') ORDER BY due_date NULLS LAST,id`,[workspaceId]),
    database.query(`SELECT COALESCE(SUM(physical_units),0)::numeric AS units,
      COALESCE(SUM(missing_units),0)::numeric AS missing_units,
      COALESCE(SUM(book_cost_minor),0)::bigint AS cost_minor
      FROM inventory_cost_coverage_totals WHERE workspace_id=$1`,[workspaceId]),
    database.query(`SELECT id,order_number FROM sales_orders WHERE workspace_id=$1
      AND status IN ('CONFIRMED','BACKORDERED','PARTIALLY_FULFILLED') ORDER BY needed_by NULLS LAST,created_at LIMIT 20`,[workspaceId]),
    database.query(`SELECT posting_date AS at,description AS what FROM accounting_journal_entries
      WHERE workspace_id=$1 AND status='POSTED' AND posting_date BETWEEN $2 AND $3
      ORDER BY posting_date DESC,entry_number DESC LIMIT 6`,[workspaceId,from,to]),projections.needs(database,workspaceId,actorId),
  ]);
  const receivableMinor=receivables.rows.reduce((sum,row)=>sum+number(row.balance_minor),0);
  const billPayableMinor=payables.rows.reduce((sum,row)=>sum+number(row.balance_minor),0),receivedNotBilledMinor=Math.max(0,balance.liabilities.filter(a=>a.subtype==='RECEIVED_NOT_INVOICED').reduce((n,a)=>n+number(a.net_minor),0)),payableMinor=billPayableMinor+receivedNotBilledMinor;
  const cashMinor=balance.assets.filter((account)=>account.subtype==='CASH').reduce((sum,account)=>sum+number(account.net_minor),0);
  const comingUp=[...payables.rows.map((row)=>({direction:'out',date:row.due_date,href:'/accounting/payables',
    what:row.bill_number||'supplier bill',amountMinor:number(row.balance_minor)})),
  ...receivables.rows.map((row)=>({direction:'in',date:row.due_date,href:'/accounting/receivables',
    what:row.invoice_number||'customer invoice',amountMinor:number(row.balance_minor)}))]
    .filter((row)=>row.date).sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  const gross=pnl.revenueMinor-pnl.cogsMinor;
  const symbol=(pnl.currency||'USD')==='USD'?'$':`${pnl.currency||'USD'} `;
  const amount=(minor)=>`${symbol}${(number(minor)/100).toFixed(2)}`;
  return {from,to,pnl,balance,receivableMinor,payableMinor,story:{currency:pnl.currency||'USD',from,to,
    status:{caughtUp:true,headline:'Books need attention'},profit:{netMinor:pnl.netIncomeMinor,
      revenueMinor:pnl.revenueMinor,cogsMinor:pnl.cogsMinor,expensesMinor:pnl.operatingExpenseMinor,
      marginPct:pnl.revenueMinor?Math.round((gross/pnl.revenueMinor)*1000)/10:null,
      why:[`${amount(pnl.revenueMinor)} revenue, ${amount(pnl.cogsMinor)} stock sold, ${amount(pnl.operatingExpenseMinor)} other costs, ${pnl.stockCountMinor?`${amount(pnl.stockCountMinor)} stock count gains / losses, `:''}and ${amount(pnl.netIncomeMinor)} net income this period.`]},
    position:{suppliersCommittedMinor:payableMinor,billPayableMinor,receivedNotBilledMinor,receivableCount:receivables.rows.length,payableCount:payables.rows.length,customersOweMinor:receivableMinor,cashMinor,
      inventoryMinor:number(inventory.rows[0].cost_minor),inventoryUnits:number(inventory.rows[0].units),
      confirmedCustomerOrders:confirmed.rows},inventory:{missingCostUnits:number(inventory.rows[0].missing_units)},comingUp,
    attention:needItems.filter((item)=>['accounting','provider'].includes(item.kind)).map((item)=>({title:item.title,
      why:item.why,href:item.href,actionLabel:item.actionLabel})),changed:changed.rows,noticed:[],
    fees:{totalMinor:0,needsPlacingMinor:0,documents:[]}}};
}

module.exports={home,inventoryPosition,purchasing,sales,money,STOCK_GROUPS,OVERVIEW_PRODUCT_LIMIT};
