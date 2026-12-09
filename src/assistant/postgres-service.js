'use strict';

const config = require('../config');
const { createProviderUnobserved } = require('../ai/provider');
const operatingInstructions = require('../manager/postgres-operating-instructions');
const pricing = require('../pricing/postgres-service');
const outboundMail = require('../connections/postgres-outbound-mail');
const accountingReports = require('../accounting/postgres-reports');
const evidenceAnswers = require('./postgres-evidence-answer');
const projections = require('../projections/postgres-service');
const autonomy = require('../autopilot/postgres-service');
const entitlements=require('../entitlements/postgres-service');
const { ValidationError, NotFoundError, InvariantError } = require('../domain/errors');
const { newId, trimOrNull } = require('../lib/util');

const EMAIL_DRAFT_SCHEMA={type:'object',additionalProperties:false,required:['subject','body'],properties:{
  subject:{type:'string',maxLength:200},body:{type:'string',maxLength:6000},
}};
const EMAIL_DRAFT_SYSTEM=`Copyedit the owner's email words. Return only the schema.
This is a grammar and spelling correction, not a composition task. Keep the same business nouns, verbs, dates, quantities, names, amounts, commitments, and uncertainties. Do not infer what a vague word such as "confirm" refers to.
Do not add a greeting, thanks, sign-off, explanation, promise, fact, deadline, price, order status, shipment claim, receipt claim, or attachment claim unless the owner explicitly supplied it. Do not invent the sender's name.
Use a short subject made only from concepts the owner explicitly stated; if there is no safe subject, return an empty string. The body should contain only the corrected version of the supplied message, ready for the owner to review before sending.`;
function summarizeCustomerOrders(rows,search){
  if(!rows.length)return search?'No customer order matched that request.':
    'No customer orders are recorded in StockChief. Sales through systems that are not connected or imported here would not appear in this list.';
  const active=rows.filter((row)=>['CONFIRMED','PARTIALLY_FULFILLED'].includes(row.status));
  const activeUnits=active.reduce((sum,row)=>sum+Number(row.openUnits||0),0);
  const drafts=rows.filter((row)=>row.status==='DRAFT').length;
  const scope=rows.length===100?'Showing the first 100 matching customer orders':
    `${rows.length} customer order${rows.length===1?'':'s'} ${search?'matched':'recorded'}`;
  return `${scope}. ${active.length} confirmed or partially fulfilled order${active.length===1?'':'s'} `+
    `have ${activeUnits.toLocaleString('en-US')} units not yet fulfilled.`+
    (drafts?` ${drafts} draft order${drafts===1?' is':'s are'} separate from that active total.`:'');
}
function recordHandoff(kind,name,extras={}) {
  const params=new URLSearchParams({name:String(name||'').trim()});
  if(kind==='customer'&&trimOrNull(extras.shippingAddress))params.set('shippingAddress',trimOrNull(extras.shippingAddress));
  const label=kind==='customer'?`Add ${name} as a customer`:`Add ${name} as a supplier`;
  return {href:kind==='customer'?`/sales/customers/new?${params}`:`/suppliers?${params}#add-supplier`,label};
}

async function resolveCustomerOrderLines(database,ctx,raw,message,currency){
  let entries;
  try{entries=JSON.parse(String(raw||''));}catch{return {answer:'I could not safely read all the product lines. Restate the items, quantities, and per-unit prices; nothing was prepared.'};}
  if(!Array.isArray(entries)||!entries.length||entries.length>500)return {answer:
    'A draft needs between one and 500 distinct product lines. Nothing was prepared.'};
  const quotedAmounts=[...String(message||'').matchAll(/[$€£¥]\s*(\d[\d,]*(?:\.\d{1,4})?)/g)]
    .map((match)=>match[1].replaceAll(',',''));
  const seen=new Set(),lines=[],summaries=[];let orderCurrency=currency||null;
  for(const [index,entry] of entries.entries()){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))
      return {answer:'One product line was not an item with a product and quantity. Nothing was prepared.'};
    const normalized=Object.fromEntries(Object.entries(entry)
      .map(([key,value])=>[key.replace(/[^a-z0-9]/gi,'').toLowerCase(),value]));
    const first=(keys)=>keys.map((key)=>normalized[key]).find((value)=>value!==undefined&&value!==null&&value!=='');
    const rawProduct=first(['sku','skucode','product','productname','item','itemname','itemcode','code','name']);
    const product=rawProduct&&typeof rawProduct==='object'
      ?rawProduct.sku||rawProduct.code||rawProduct.name:null;
    const named=trimOrNull(product||rawProduct);
    const quantity=Number(first(['quantity','qty','units','unitcount']));
    const secondaryQuantity=first(['secondaryquantity']);
    const statedPrice=first(['unitprice','priceperunit','perunitprice','sellingprice','price','amount']);
    if(!named||!Number.isFinite(quantity)||quantity<=0||quantity>1000000)
      return {answer:'Each line needs an exact product and a positive recorded quantity. Nothing was prepared.'};
    const found=await resolveRequestedSku(database,ctx.workspaceId,{sku:named});
    if(!found.row)return {answer:`I could not uniquely verify product “${named}”. Give its exact SKU code; nothing was prepared.`};
    if(seen.has(found.row.id))return {answer:`${found.row.code} appears twice. Combine its quantity into one line; nothing was prepared.`};
    seen.add(found.row.id);
    const current=await pricing.currentPrice(database,ctx.workspaceId,found.row.id);
    if(quotedAmounts.length>=entries.length&&statedPrice===undefined)
      return {answer:`Your request quotes prices for every line, but ${found.row.code} has no preserved quoted price. Nothing was prepared.`};
    orderCurrency=orderCurrency||current.currency||'USD';
    let unitPriceMinor=current.currency===orderCurrency?current.amount_minor:null;
    if(statedPrice!==undefined){
      let quotedMinor;
      try{unitPriceMinor=pricing.toMinor(String(statedPrice),'Selling price',orderCurrency);
        quotedMinor=quotedAmounts.map(value=>pricing.toMinor(value,'Quoted selling price',orderCurrency));}
      catch{return {answer:`The per-unit price for ${found.row.code} is invalid. Nothing was prepared.`};}
      if(!quotedMinor.includes(unitPriceMinor))return {answer:
        `I could not verify the proposed ${pricing.formatMinor(unitPriceMinor,orderCurrency)} per-unit price for ${found.row.code} in your request. Nothing was prepared.`};
      if(quotedMinor.length===entries.length&&quotedMinor[index]!==unitPriceMinor)return {answer:
        `The proposed per-unit prices do not follow the line order you gave. Restate the items and prices; nothing was prepared.`};
    }
    lines.push({skuId:found.row.id,quantity,unitPriceMinor,priceOverride:statedPrice!==undefined,
      ...(secondaryQuantity!=null?{secondaryQuantity}:{})});
    summaries.push(`${quantity} × ${found.row.code}`);
  }
  return {lines,currency:orderCurrency,summary:summaries.join('; ')};
}

function evidenceRow(row,href) {
  return {...row,...(href?{href}:{})};
}

function lookupSearchPatterns(search){
  if(!search)return [];
  const terms=require('./postgres-context-resolver').tokens(search);
  const escaped=terms.map((token)=>token.replace(/[\\%_]/gu,'\\$&'));
  return [`%${escaped.join('%')}%`];
}

function profitComparisonPeriods(now=new Date()){
  const year=now.getUTCFullYear();const month=now.getUTCMonth();const day=now.getUTCDate();
  const previousLastDay=new Date(Date.UTC(year,month,0)).getUTCDate();
  const iso=(value)=>value.toISOString().slice(0,10);
  return {current:{from:iso(new Date(Date.UTC(year,month,1))),to:iso(new Date(Date.UTC(year,month,day)))},
    previous:{from:iso(new Date(Date.UTC(year,month-1,1))),to:iso(new Date(Date.UTC(year,month-1,Math.min(day,previousLastDay))))}};
}

async function explainProfitChange(database,ctx){
  const scope=await entitlements.ownerScopeForWorkspace(database,ctx.workspaceId);
  const access=await entitlements.capabilityState(database,scope,'accounting.explanations');
  if(!access.enabled)return {status:'CLARIFY',answer:'Period-over-period profit explanations are available on Growth and above. Basic accounting records and reports remain available on Starter.',
    handoff:{href:'/upgrade?capability=accounting.explanations&return=/ask',label:'Review accounting intelligence plans'},rows:[],columns:[]};
  const periods=profitComparisonPeriods();const [current,previous]=await Promise.all([
    accountingReports.profitAndLoss(database,ctx.workspaceId,periods.current),
    accountingReports.profitAndLoss(database,ctx.workspaceId,periods.previous),
  ]);const money=(minor)=>pricing.formatMinor(Math.abs(Number(minor||0)),current.currency);
  const metrics=[
    {measure:'Revenue',current:current.revenueMinor,previous:previous.revenueMinor,impact:current.revenueMinor-previous.revenueMinor},
    {measure:'Cost of goods sold',current:current.cogsMinor,previous:previous.cogsMinor,impact:-(current.cogsMinor-previous.cogsMinor)},
    {measure:'Operating expenses',current:current.operatingExpenseMinor,previous:previous.operatingExpenseMinor,
      impact:-(current.operatingExpenseMinor-previous.operatingExpenseMinor)},
    {measure:'Stock count gains and losses',current:current.stockCountMinor,previous:previous.stockCountMinor,impact:current.stockCountMinor-previous.stockCountMinor},
  ];const netChange=current.netIncomeMinor-previous.netIncomeMinor;
  const drivers=metrics.filter((entry)=>entry.impact!==0).sort((left,right)=>Math.abs(right.impact)-Math.abs(left.impact)).slice(0,3)
    .map((entry)=>`${entry.measure} ${entry.impact>0?'improved':'reduced'} profit by ${money(entry.impact)}`);
  const direction=netChange<0?`fell by ${money(netChange)}`:netChange>0?`rose by ${money(netChange)}`:'did not change';
  const answer=`Net income ${direction}: ${pricing.formatMinor(current.netIncomeMinor,current.currency)} for ${current.from} through ${current.to}, `+
    `versus ${pricing.formatMinor(previous.netIncomeMinor,previous.currency)} for ${previous.from} through ${previous.to}. `+
    (drivers.length?`Largest recorded drivers: ${drivers.join('; ')}.`:'There is no posted revenue, cost-of-goods or operating-expense difference between those periods.');
  const rows=metrics.concat([{measure:'Net income',current:current.netIncomeMinor,previous:previous.netIncomeMinor,impact:netChange}])
    .map((entry)=>({measure:entry.measure,current:pricing.formatMinor(entry.current,current.currency),
      previous:pricing.formatMinor(entry.previous,previous.currency),profitImpact:`${entry.impact>=0?'+':'-'}${money(entry.impact)}`,
      currentMinor:entry.current,previousMinor:entry.previous,profitImpactMinor:entry.impact,
      currency:current.currency,previousCurrency:previous.currency}));
  return {answer,rows,columns:['measure','current','previous','profitImpact','currency'],
    handoff:{href:`/accounting/reports/profit-and-loss?from=${current.from}&to=${current.to}`,label:'Open the current profit and loss report'}};
}

function salesPeriod(timeframe,now=new Date()){
  const iso=(date)=>date.toISOString().slice(0,10);
  const year=now.getUTCFullYear(),month=now.getUTCMonth(),today=iso(now);
  if(timeframe==='today')return {from:today,to:today,label:'today'};
  if(timeframe==='month_to_date')return {from:iso(new Date(Date.UTC(year,month,1))),to:today,label:'this month'};
  if(timeframe==='previous_month')return {from:iso(new Date(Date.UTC(year,month-1,1))),
    to:iso(new Date(Date.UTC(year,month,0))),label:'last month'};
  if(timeframe==='last_30_days')return {from:iso(new Date(Date.UTC(year,month,now.getUTCDate()-29))),
    to:today,label:'in the last 30 days'};
  return {from:'1900-01-01',to:today,label:'so far'};
}

async function salesActivity(database,ctx,timeframe,search=null){
  // "Today" is the business's own calendar day, not the server's UTC day.
  const today=await require('../lib/business-time').today(database,ctx.workspaceId);
  const period=salesPeriod(timeframe,new Date(today+'T12:00:00Z'));
  const history=await require('../commercial/agent-history').access(database,ctx.workspaceId);
  if(history.salesFrom&&period.from<history.salesFrom){
    period.from=history.salesFrom;
    period.label='since '+period.from;
  }
  if(search)return productSalesActivity(database,ctx,period,search);
  // A cancelled order still sold whatever it shipped before the rest was cancelled.
  const counts=(await database.query(`SELECT COUNT(DISTINCT so.id) AS orders,
    COALESCE(SUM(sol.quantity_fulfilled),0) AS fulfilled_units
    FROM sales_orders so LEFT JOIN sales_order_lines sol ON sol.sales_order_id=so.id
    WHERE so.workspace_id=$1 AND so.order_date BETWEEN $2 AND $3
      AND so.status<>'DRAFT'
      AND (so.status<>'CANCELLED' OR EXISTS (SELECT 1 FROM sales_order_lines shipped
        WHERE shipped.workspace_id=so.workspace_id AND shipped.sales_order_id=so.id AND shipped.quantity_fulfilled>0))`,
    [ctx.workspaceId,period.from,period.to])).rows[0];
  let report=null;
  try{report=await accountingReports.profitAndLoss(database,ctx.workspaceId,{from:period.from,to:period.to});}
  catch(error){if(error.code!=='entitlement_required')throw error;}
  const orders=Number(counts.orders),fulfilledUnits=Number(counts.fulfilled_units);
  const revenue=report?pricing.formatMinor(report.revenueMinor,report.currency):null;
  const rows=[{measure:'Customer orders',value:orders},{measure:'Units fulfilled',value:fulfilledUnits},
    ...[['Posted revenue','revenueMinor'],['Posted cost of sales','cogsMinor'],['Posted gross profit','grossProfitMinor']].map(([measure,key])=>({
      measure,value:report?pricing.formatMinor(report[key],report.currency):'Not available',
      amountMinor:report?Number(report[key]):null,currency:report?.currency||null}))];
  const answer=orders===0&&report?.revenueMinor===0
    ?`I don't see any customer orders or posted sales revenue recorded in StockChief ${period.label}. Sales through systems that are not connected or imported here would not appear in this answer.`
    :orders===0&&!report
      ?`I don't see any customer orders recorded in StockChief ${period.label}. Posted revenue is not available here, so I cannot confirm whether other sales occurred.`
    :`StockChief records show ${orders} customer ${orders===1?'order':'orders'} ${period.label}, ${fulfilledUnits} units fulfilled, and ${revenue||'no available posted-revenue figure'}. Orders and posted revenue are different measures; sales outside connected or imported records are not included.`;
  return {answer,rows,columns:['measure','value'],scope:{from:period.from,to:period.to,financialBasis:'posting_date',orderBasis:'order_date'},handoff:{href:'/orders',label:'Review customer orders'}};
}

// A stock question often asks, in one breath, what is on hand, what is reserved
// and what it is worth. These are SKU-wide figures. Book value is shown only to
// people who may see accounting, the same rule as the inventory valuation read.
async function skuStockFacts(database,ctx,skuIds){
  const permissions=require('../actions/permissions');
  const actor=(await database.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
  const costsVisible=Boolean(actor)&&permissions.can(actor,permissions.VIEW_ACCOUNTING);
  if(!skuIds.length)return {costsVisible,currency:null,bySku:new Map()};
  const currency=costsVisible?(await database.query(`SELECT base_currency FROM accounting_settings
    WHERE workspace_id=$1 AND enabled=1`,[ctx.workspaceId])).rows[0]?.base_currency||'USD':null;
  const rows=(await database.query(`SELECT s.id,
      COALESCE((SELECT SUM(b.on_hand) FROM balances b WHERE b.workspace_id=$1 AND b.sku_id=s.id),0) AS on_hand,
      COALESCE((SELECT SUM(a.quantity) FROM sales_order_allocations a JOIN sales_order_lines sol ON sol.id=a.sales_order_line_id
        WHERE a.workspace_id=$1 AND sol.sku_id=s.id),0) AS reserved,
      COALESCE((SELECT SUM(c.quantity_units) FROM accounting_inventory_cost_balances c WHERE c.workspace_id=$1 AND c.sku_id=s.id),0) AS costed_units,
      COALESCE((SELECT SUM(c.total_cost_minor) FROM accounting_inventory_cost_balances c WHERE c.workspace_id=$1 AND c.sku_id=s.id),0) AS book_minor
    FROM skus s WHERE s.workspace_id=$1 AND s.id=ANY($2::text[])`,[ctx.workspaceId,skuIds])).rows;
  return {costsVisible,currency,bySku:new Map(rows.map((row)=>{
    const onHand=Number(row.on_hand),reserved=Number(row.reserved),costedUnits=Number(row.costed_units);
    return [row.id,{onHand,reserved,available:Math.max(0,onHand-reserved),
      ...(costsVisible?{bookValueMinor:Number(row.book_minor),costedUnits,unitsMissingCost:Math.max(0,onHand-costedUnits)}:{})}];
  }))};
}
function skuStockSentence(code,facts,currency){
  const value=facts.bookValueMinor===undefined?''
    :facts.costedUnits?`; book value at cost ${pricing.formatMinor(facts.bookValueMinor,currency)}`+
      (facts.unitsMissingCost?` for ${facts.costedUnits.toLocaleString('en-US')} costed units (${facts.unitsMissingCost.toLocaleString('en-US')} have no recorded cost)`:'')
    :facts.onHand?'; no recorded cost, so no book value':'';
  return `${code} across all locations: ${facts.onHand.toLocaleString('en-US')} on hand, ${facts.reserved.toLocaleString('en-US')} reserved for customer orders, ${facts.available.toLocaleString('en-US')} available${value}.`;
}

// What one named product or SKU sold: units that left on customer orders (order
// date, like the summary above) and the revenue and cost posted for it (posting
// date, the same formula as the Sales report).
async function productSalesActivity(database,ctx,period,search){
  const scope={from:period.from,to:period.to,financialBasis:'posting_date',orderBasis:'order_date',search};
  const skuSelect=`SELECT s.id,s.code,i.id AS item_id,i.name,COALESCE(s.variant_label,'') AS variant FROM skus s
    JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id WHERE s.workspace_id=$1`;
  let skus=(await database.query(`${skuSelect} AND (i.name ILIKE ANY($2::text[]) OR s.code ILIKE ANY($2::text[])
      OR COALESCE(s.variant_label,'') ILIKE ANY($2::text[])) ORDER BY i.name,s.code LIMIT 51`,
    [ctx.workspaceId,lookupSearchPatterns(search)])).rows;
  // "CLAUDE-HW-100 bolts": a word that is exactly a SKU code names that SKU.
  if(!skus.length){
    const words=String(search).split(/\s+/).map((word)=>word.replace(/^[("'“]+|[)"'”.,;:!?]+$/gu,'').toLowerCase()).filter(Boolean);
    if(words.length)skus=(await database.query(`${skuSelect} AND lower(s.code)=ANY($2::text[]) ORDER BY i.name,s.code LIMIT 51`,
      [ctx.workspaceId,words])).rows;
  }
  if(!skus.length)return {answer:`No product or SKU matched “${search}”, so I cannot say what it sold ${period.label}. For one customer’s purchases, ask for their orders.`,rows:[],columns:[],scope};
  if(skus.length>50)return {status:'CLARIFY',answer:`More than 50 SKUs match “${search}”. Name the product or SKU code more exactly.`,rows:[],columns:[],scope};
  const ids=skus.map((sku)=>sku.id);
  const units=(await database.query(`SELECT sol.sku_id,COUNT(DISTINCT so.id)::int AS orders,
      COALESCE(SUM(sol.quantity_fulfilled),0)::text AS units,
      COALESCE(SUM(sol.quantity_fulfilled) FILTER (WHERE so.status='CANCELLED'),0)::text AS cancelled_units,
      COALESCE(SUM(back.quantity),0)::text AS returned_units
    FROM sales_order_lines sol JOIN sales_orders so ON so.id=sol.sales_order_id AND so.workspace_id=sol.workspace_id
    -- Units customers sent back on these same lines, so units and net money agree.
    LEFT JOIN LATERAL (SELECT SUM(crl.quantity_received) AS quantity FROM customer_return_lines crl
      WHERE crl.workspace_id=sol.workspace_id AND crl.sales_order_line_id=sol.id) back ON true
    WHERE sol.workspace_id=$1 AND sol.sku_id=ANY($2::text[]) AND so.order_date BETWEEN $3 AND $4
      AND so.status<>'DRAFT' AND sol.quantity_fulfilled>0
    GROUP BY sol.sku_id`,[ctx.workspaceId,ids,period.from,period.to])).rows;
  const posted=(await database.query(`SELECT l.sku_id,l.currency,
      SUM(CASE WHEN a.system_key IN ('SALES_REVENUE','SALES_RETURNS') THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS revenue_minor,
      SUM(CASE WHEN a.system_key='COST_OF_GOODS_SOLD' THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS cogs_minor
    FROM accounting_journal_entries e
    JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=e.workspace_id
    JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id
    WHERE e.workspace_id=$1 AND e.status='POSTED' AND e.posting_date BETWEEN $3 AND $4 AND l.sku_id=ANY($2::text[])
      AND a.system_key IN ('SALES_REVENUE','SALES_RETURNS','COST_OF_GOODS_SOLD')
    GROUP BY l.sku_id,l.currency ORDER BY l.currency`,[ctx.workspaceId,ids,period.from,period.to])).rows;
  const sold=new Map(units.map((row)=>[row.sku_id,row])),rows=[],sentences=[];
  for(const sku of skus){
    const shipped=sold.get(sku.id),money=posted.filter((row)=>row.sku_id===sku.id);
    const count=shipped?Number(shipped.units):0,orders=shipped?Number(shipped.orders):0,fromCancelled=shipped?Number(shipped.cancelled_units):0,returned=shipped?Number(shipped.returned_units):0;
    const product=sku.variant?`${sku.name} · ${sku.variant}`:sku.name;
    (money.length?money:[null]).forEach((entry,index)=>{
      const revenue=entry?Number(entry.revenue_minor):null,cogs=entry?Number(entry.cogs_minor):null;
      rows.push(evidenceRow({product,sku:sku.code,customerOrders:index?null:orders,unitsFulfilled:index?null:count,
        unitsFromCancelledOrders:index?null:fromCancelled,unitsReturned:index?null:returned,netUnitsSold:index?null:count-returned,
        postedRevenue:entry?pricing.formatMinor(revenue,entry.currency):'Nothing posted',
        postedCostOfSales:entry?pricing.formatMinor(cogs,entry.currency):'Nothing posted',
        postedGrossProfit:entry?pricing.formatMinor(revenue-cogs,entry.currency):'Nothing posted',
        revenueMinor:revenue,cogsMinor:cogs,grossProfitMinor:entry?revenue-cogs:null,currency:entry?.currency||null},`/inventory/${sku.item_id}`));
    });
    const unitsText=count
      ?`${count.toLocaleString('en-US')} ${count===1?'unit':'units'} fulfilled on ${orders} customer ${orders===1?'order':'orders'}`+
        (fromCancelled?` (${fromCancelled.toLocaleString('en-US')} of them shipped before ${orders===1?'the order':'an order'} was cancelled)`:'')+
        (returned?`, of which ${returned.toLocaleString('en-US')} came back on customer returns, so ${(count-returned).toLocaleString('en-US')} net`:'')
      :'no units fulfilled on customer orders';
    const moneyText=money.length?money.map((entry)=>{const revenue=Number(entry.revenue_minor),cogs=Number(entry.cogs_minor);
      return `posted revenue ${pricing.formatMinor(revenue,entry.currency)}, cost of sales ${pricing.formatMinor(cogs,entry.currency)}, gross profit ${pricing.formatMinor(revenue-cogs,entry.currency)}`;}).join('; ')
      :'no sales posted';
    sentences.push(`${sku.code} (${product}): ${unitsText} ${period.label}; ${moneyText}.`);
  }
  const answer=(skus.length>1?`${skus.length} SKUs matched “${search}”. `:'')+sentences.slice(0,10).join(' ')+
    (sentences.length>10?` ${sentences.length-10} more are in the table.`:'')+' Units follow order date; money follows posting date and is net of posted returns.';
  return {answer,rows,columns:['product','sku','customerOrders','unitsFulfilled','unitsFromCancelledOrders','unitsReturned','netUnitsSold','postedRevenue','postedCostOfSales','postedGrossProfit','currency'],
    scope,handoff:{href:'/orders',label:'Review customer orders'}};
}

// Job 153: the page that lists exactly what a business fact counted.
function businessFactHref(key,fact){
  if(key==='customerOrders'&&fact?.periods?.current)return '/orders?'+new URLSearchParams({from:fact.periods.current.from,to:fact.periods.current.to});
  if(key.startsWith('postedFinancials')&&fact?.from&&fact?.to)return '/accounting/reports/profit-and-loss?'+new URLSearchParams({from:fact.from,to:fact.to});
  if(key==='lastBusinessCheck')return '/needs-you';
  return null;
}

async function lookup(database,ctx,request,options={}) {
  const permissions=require('../actions/permissions'),required=require('../actions/financial-visibility').readPermissions[request.view];
  if(required){
    const actor=(await database.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
    permissions.assertCan(actor,required,'read this financial information');
  }
  const result=await lookupRecords(database,ctx,request,options);
  const kind=require('./postgres-capability-registry').registry.get('read.'+request.view)?.recordKind;
  const collection=kind&&require('../web/postgres-record-destinations').RECORDS[kind]?.collection;
  // A collection remains discoverable when its result has no record links.
  // It is navigation metadata, never a record fact or an execution grant.
  // Job 153: a list that can search opens on the same words the read searched.
  const search=trimOrNull(request.search),searchable=['/orders','/customers','/inventory','/inventory/table','/purchasing'];
  const filtered=collection&&search&&searchable.includes(collection.href)?{href:collection.href+'?'+new URLSearchParams({q:search}),label:collection.label}:collection;
  return collection&&!result.handoff?{...result,handoff:{...filtered}}:result;
}

async function lookupRecords(database,ctx,request,options={}) {
  request={...request,timeframe:require('./read-timeframes').normalize(request.timeframe)};
  const search=trimOrNull(request.search);
  if(!require('./read-timeframes').accepted({...request,search}))return {status:require('./read-timeframes').supported('sales_activity').includes(request.timeframe)?'UNSUPPORTED_PERIOD':'CLARIFY',
    answer:'I cannot verify that time period from this summary. Use an authorized date-filtered report or a reader whose contract supports that period; no unfiltered records were substituted.',
    rows:[],columns:[],scope:{requestedTimeframe:request.timeframe,supportedTimeframes:require('./read-timeframes').supported(request.view)}};
  if(request.view==='pricing'){
    const state=await require('../pricing/postgres-promotions').inspect(database,ctx,{search});
    return {...state,answer:`${state.rows.length} approved pricing rules and ${state.pending.length} pending pricing-policy proposals found. Pending proposals do not affect prices. Approved rules include enabled, disabled, scheduled and expired policies; applicability is decided by the canonical quote engine. Current policy is separate from historical transaction prices.`,columns:['id','name','kind','currency','version','priority','enabled','lifecycle','startsAt','endsAt','scope','entries','discount','code','stacking','excludes','minimumMarginBps','maximumDiscountBps'],handoff:{href:'/sales/pricing',label:'Manage pricing and promotions'}};
  }
  if(request.view==='operating_rules'){
    const warningOffset=Number(request.offset??0);if(!Number.isSafeInteger(warningOffset)||warningOffset<0||warningOffset>1000000)throw new ValidationError('Choose a valid saved-rule page offset.');
    const [alerts,replenishment,guards,automation,preferences]=await Promise.all([
      database.query(`WITH scoped AS (SELECT r.id,r.is_active,s.code AS sku,i.name AS product,l.name AS location,r.threshold,r.metric,
        r.comparator,r.armed,r.notification_settings,(SELECT jsonb_build_object('configurationHash',d.configuration_hash,'status',d.status,'messageStatus',coalesce(sm.status,cm.status),'sentAt',coalesce(sm.sent_at,cm.sent_at),'error',d.last_error,'href',CASE WHEN d.communication_id IS NOT NULL THEN '/messages/'||d.communication_kind||'/'||d.communication_id END) FROM stockchief_runtime.stock_threshold_deliveries d LEFT JOIN supplier_communications sm ON sm.workspace_id=d.workspace_id AND sm.id=d.communication_id AND d.communication_kind='supplier' LEFT JOIN customer_communications cm ON cm.workspace_id=d.workspace_id AND cm.id=d.communication_id AND d.communication_kind='customer' WHERE d.workspace_id=r.workspace_id AND d.rule_id=r.id ORDER BY d.crossing_version DESC LIMIT 1) AS notification_delivery,r.updated_at,r.last_evaluated_at,r.last_evaluation,a.id AS warning_id,a.status AS warning_status,
        a.title AS warning_title,a.metrics AS warning_metrics,a.last_evaluated_at AS warning_evaluated_at,
        row_number() OVER (PARTITION BY r.is_active ORDER BY r.updated_at DESC,r.id) AS state_position
        FROM stockchief_runtime.stock_threshold_rules r
        JOIN skus s ON s.id=r.sku_id AND s.workspace_id=r.workspace_id
        JOIN items i ON i.id=s.item_id AND i.workspace_id=r.workspace_id
        LEFT JOIN locations l ON l.id=r.location_id AND l.workspace_id=r.workspace_id
        LEFT JOIN attention_items a ON a.workspace_id=r.workspace_id AND a.fingerprint='stock-threshold:'||r.id
        WHERE r.workspace_id=$1 AND ($2::text IS NULL OR s.code ILIKE '%'||$2||'%'
          OR i.name ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')
        ), coverage AS (SELECT count(*)::int AS matching_saved_count,
          count(*) FILTER (WHERE is_active)::int AS enabled_count,
          count(*) FILTER (WHERE NOT is_active)::int AS disabled_count FROM scoped)
        SELECT scoped.*,coverage.* FROM coverage LEFT JOIN scoped
          ON scoped.state_position>$3 AND scoped.state_position<=$3+100
        ORDER BY scoped.is_active DESC,scoped.state_position`,[ctx.workspaceId,search,warningOffset]),
      database.query(`SELECT s.code AS sku,i.name AS product,l.name AS location,p.reorder_point,
        p.target_stock,p.safety_stock,p.updated_at FROM reorder_policies p
        JOIN skus s ON s.id=p.sku_id AND s.workspace_id=p.workspace_id
        JOIN items i ON i.id=s.item_id AND i.workspace_id=p.workspace_id
        LEFT JOIN locations l ON l.id=p.location_id AND l.workspace_id=p.workspace_id
        WHERE p.workspace_id=$1 AND ($2::text IS NULL OR s.code ILIKE '%'||$2||'%'
          OR i.name ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')
        ORDER BY p.updated_at DESC LIMIT 100`,[ctx.workspaceId,search]),
      database.query(`SELECT s.code AS sku,i.name AS product,l.name AS location,g.enforcement_mode,
        g.metric,g.comparator,g.threshold,g.release_condition,g.updated_at FROM operating_guards g
        JOIN skus s ON s.id=g.sku_id AND s.workspace_id=g.workspace_id
        JOIN items i ON i.id=s.item_id AND i.workspace_id=g.workspace_id
        LEFT JOIN locations l ON l.id=g.location_id AND l.workspace_id=g.workspace_id
        WHERE g.workspace_id=$1 AND g.is_active=1 AND ($2::text IS NULL OR s.code ILIKE '%'||$2||'%'
          OR i.name ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')
        ORDER BY g.updated_at DESC LIMIT 100`,[ctx.workspaceId,search]),
      database.query(`SELECT name,allowed_action_types,maximum_quantity,maximum_value,thresholds,updated_at
        FROM automation_policies WHERE workspace_id=$1 AND enabled=1 AND approved_at IS NOT NULL
        AND ($2::text IS NULL OR name ILIKE '%'||$2||'%') ORDER BY updated_at DESC LIMIT 100`,
      [ctx.workspaceId,search]),
      database.query(`SELECT key,value,updated_at FROM operational_preferences WHERE workspace_id=$1
        AND ($2::text IS NULL OR key ILIKE '%'||$2||'%') ORDER BY updated_at DESC LIMIT 100`,
      [ctx.workspaceId,search]),
    ]);
    const warningRow=row=>({id:row.id,kind:'stock_warning',sku:row.sku,product:row.product,
        location:row.location||'All locations',threshold:Number(row.threshold),metric:row.metric,
        comparator:row.comparator,monitoringEnabled:row.is_active,armed:row.armed,
        lastEvaluation:row.last_evaluated_at?{checkedAt:row.last_evaluated_at,...row.last_evaluation}:null,
        currentWarning:row.warning_id?{id:row.warning_id,status:row.warning_status,title:row.warning_title,
          metrics:typeof row.warning_metrics==='string'?JSON.parse(row.warning_metrics):row.warning_metrics,
          lastEvaluatedAt:row.warning_evaluated_at}:null,
        externalEmail:row.notification_settings?.channel==='email',notification:row.notification_settings?{channel:row.notification_settings.channel,recipient:row.notification_settings.recipientEmail,mailbox:row.notification_settings.mailboxName,lastDelivery:row.notification_delivery?.configurationHash===require('../pricing/postgres-promotions').hash(row.notification_settings)?row.notification_delivery:null}:null,automaticPurchase:false,
        updatedAt:row.updated_at});
    const enabledWarnings=alerts.rows.filter(row=>row.id&&row.is_active).map(warningRow),inactiveStockWarnings=alerts.rows.filter(row=>row.id&&!row.is_active).map(warningRow),counts=alerts.rows[0];
    const warningHasMore=warningOffset+100<Math.max(counts.enabled_count,counts.disabled_count);
    const stockWarningCoverage={matchingSaved:counts.matching_saved_count,enabled:counts.enabled_count,disabled:counts.disabled_count,
      returnedEnabled:enabledWarnings.length,returnedDisabled:inactiveStockWarnings.length,offset:warningOffset,nextOffset:warningHasMore?warningOffset+100:null,
      complete:warningOffset===0&&enabledWarnings.length===counts.enabled_count&&inactiveStockWarnings.length===counts.disabled_count,
      scope:'All matching approved saved stock-warning rules, including enabled and disabled rules. Pending proposals are not activated rules. Each page returns up to 100 of each state; follow nextOffset with the same search to retrieve the rest.'};
    const rows=[
      ...enabledWarnings,
      ...replenishment.rows.map((row)=>({kind:'replenishment_setting',sku:row.sku,
        product:row.product,location:row.location||'All locations',reorderPoint:row.reorder_point,
        targetStock:row.target_stock,safetyStock:row.safety_stock,automaticPurchase:false,
        updatedAt:row.updated_at})),
      ...guards.rows.map((row)=>({kind:'outgoing_stock_protection',sku:row.sku,
        product:row.product,location:row.location||'All locations',mode:row.enforcement_mode,
        metric:row.metric,comparator:row.comparator,threshold:Number(row.threshold),
        releaseCondition:row.release_condition,updatedAt:row.updated_at})),
      ...automation.rows.map((row)=>({kind:'approved_automation_authority',name:row.name,
        actions:row.allowed_action_types,maximumQuantity:row.maximum_quantity,
        maximumValue:row.maximum_value,thresholds:row.thresholds,updatedAt:row.updated_at})),
      ...preferences.rows.map((row)=>({kind:'operating_preference',name:row.key,value:row.value,
        updatedAt:row.updated_at})),
    ];
    const detail=rows.map((row)=>row.kind==='stock_warning'
      ?`${row.sku} ${row.location}: monitoring enabled for a Needs You warning ${row.comparator==='below'?'strictly below':'at or below'} ${row.threshold} ${row.metric==='available_to_fulfill'?'available to fulfill':'physically on hand'}; ${row.externalEmail?'it emails '+row.notification.recipient+' through '+row.notification.mailbox+' once per crossing. Last email: '+(row.notification.lastDelivery?.messageStatus||row.notification.lastDelivery?.status||'none'):'it does not email'}. It never purchases. Next threshold notification: ${row.armed?'ready':'waiting for stock recovery before another notification'}. Recorded warning: ${row.currentWarning?row.currentWarning.status+' — '+row.currentWarning.title:'none'}.`
      :`${row.kind.replaceAll('_',' ')}: ${JSON.stringify(row)}`).join(' ');
    return {answer:rows.length?`Current in-force settings: ${detail}`:
      'No current approved operating rule matched that request.',rows,inactiveStockWarnings,stockWarningCoverage,
      columns:['kind','sku','product','location','threshold','metric','comparator','updatedAt'],
      semantics:{stockWarnings:{monitoringEnabled:'Whether this approved rule is enabled.',
        armed:'Ready to notify on the next threshold crossing. False suppresses duplicate notifications until stock recovers; it does not disable monitoring or resolve an existing warning.',
        lastEvaluation:'Receipt written by the canonical checker on every successful evaluation, including unchanged conditions. Null means no receipt is recorded; a saved/enabled rule alone does not prove checking. checkedAt is an observation time, not a guarantee of future monitoring.',
        currentWarning:'The independently persisted Needs You warning. Its status is separate from the rule\'s next-notification flag.'}}};
  }
  if(request.view==='inventory_positions'){
    const observed=(await database.query(`SELECT i.id AS item_id,s.id AS sku_id,i.name AS product,s.code AS sku,
      COALESCE(s.variant_label,'') AS variant,l.name AS location,b.on_hand,b.updated_at,
      count(*) OVER() AS position_count,sum(b.on_hand) OVER() AS total_on_hand
      FROM balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      WHERE b.workspace_id=$1 AND i.is_active=1 AND s.is_active=1
      AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%'
        OR COALESCE(s.variant_label,'') ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')
      ORDER BY i.name,s.code,l.name LIMIT 100`,[ctx.workspaceId,search])).rows;
    // Window aggregates and bounded rows share one database snapshot and the
    // exact same tenant, active-product and search predicates. A complete
    // total does not imply that a truncated location table is complete.
    const summary={positionCount:Number(observed[0]?.position_count||0),onHand:Number(observed[0]?.total_on_hand||0)};
    const skuIds=[...new Set(observed.map((row)=>row.sku_id))],facts=await skuStockFacts(database,ctx,skuIds);
    const rows=observed.map((row)=>{
      const sku=facts.bySku.get(row.sku_id)||{};
      return evidenceRow({product:row.product,sku:row.sku,variant:row.variant,location:row.location,
        onHand:Number(row.on_hand),updatedAt:row.updated_at,
        skuOnHandAllLocations:sku.onHand,skuReservedForCustomerOrders:sku.reserved,skuAvailable:sku.available,
        ...(facts.costsVisible?{skuBookValueAtCost:sku.costedUnits?pricing.formatMinor(sku.bookValueMinor,facts.currency):'No recorded cost'}:{})},
        `/inventory/${row.item_id}`);
    });
    const skuSentences=skuIds.length<=5?' '+skuIds.map((id)=>skuStockSentence(observed.find((row)=>row.sku_id===id).sku,facts.bySku.get(id),facts.currency)).join(' '):'';
    const question=String(options.question||'').toLocaleLowerCase();
    const named=question?rows.filter((row)=>
      (String(row.sku).length>=4&&question.includes(String(row.sku).toLocaleLowerCase())
        ||String(row.product).length>=5&&question.includes(String(row.product).toLocaleLowerCase()))
      &&String(row.location).length>=5&&question.includes(String(row.location).toLocaleLowerCase())):[];
    const answer=named.length===1
      ?`${named[0].sku} at ${named[0].location} has ${named[0].onHand} physically on hand. This is not uncommitted availability.${skuSentences}`
      :rows.length?`${summary.positionCount} recorded product-location positions matched, with ${summary.onHand} physical stock units in total.${summary.positionCount>rows.length?` Showing the first ${rows.length} positions.`:''} These are on-hand quantities, not uncommitted availability.${skuSentences}`:
        'No product-location stock position matched that request.';
    return {answer,rows,summary,coverage:{complete:summary.positionCount<=rows.length,totalRows:summary.positionCount,shownRows:rows.length,limit:100},
      columns:['product','sku','variant','location','onHand','updatedAt','skuReservedForCustomerOrders','skuAvailable',...(facts.costsVisible?['skuBookValueAtCost']:[])]};
  }
  if(request.view==='inventory_movements'){
    const rows=(await database.query(`SELECT i.id AS item_id,i.name AS product,s.code AS sku,l.name AS location,
      m.operation,m.quantity_delta,m.balance_after,m.reference,m.reason_code,m.occurred_at,
      CASE
        -- m is already restricted to $1. Keep that constant in the source probe
        -- so PostgreSQL uses this tenant's statistics and workspace index rather
        -- than estimating an average tenant and scanning everyone's import rows.
        WHEN EXISTS (SELECT 1 FROM import_rows ir WHERE ir.workspace_id=$1
          AND ir.movement_ids::jsonb ? m.id) THEN 'inventory_import'
        WHEN EXISTS (SELECT 1 FROM purchase_order_receipt_lines prl WHERE prl.workspace_id=m.workspace_id
          AND prl.movement_ids::jsonb ? m.id) THEN 'supplier_purchase_receipt'
        WHEN EXISTS (SELECT 1 FROM customer_return_lines crl WHERE crl.workspace_id=m.workspace_id
          AND (crl.receive_movement_ids::jsonb ? m.id OR crl.disposition_movement_ids::jsonb ? m.id))
          THEN 'customer_return'
        WHEN EXISTS (SELECT 1 FROM inventory_transfers t WHERE t.workspace_id=m.workspace_id
          AND t.transfer_number=m.reference) THEN 'internal_transfer'
        WHEN m.reason_code='sale' THEN 'customer_sale_fulfillment'
        ELSE 'other_recorded_movement' END AS source_kind
      FROM movements m JOIN items i ON i.id=m.item_id AND i.workspace_id=m.workspace_id
      JOIN skus s ON s.id=m.sku_id AND s.workspace_id=m.workspace_id
      JOIN locations l ON l.id=m.location_id AND l.workspace_id=m.workspace_id
      WHERE m.workspace_id=$1 AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%'
        OR s.code ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%'
        OR COALESCE(m.reference,'') ILIKE '%'||$2||'%')
      ORDER BY m.occurred_at DESC,m.seq DESC LIMIT 100`,[ctx.workspaceId,search])).rows.map((row)=>
      evidenceRow({product:row.product,sku:row.sku,location:row.location,operation:row.operation,
        change:Number(row.quantity_delta),balanceAfter:Number(row.balance_after),reference:row.reference||'',
        reason:row.reason_code||'',sourceKind:row.source_kind,at:row.occurred_at},`/inventory/${row.item_id}`));
    const groups=new Map();
    for(const row of rows){
      const key=`${row.sku}\u0000${row.sourceKind}`;
      if(!groups.has(key))groups.set(key,{sku:row.sku,sourceKind:row.sourceKind,
        incoming:0,outgoing:0,references:new Set()});
      const group=groups.get(key);
      if(row.change>0)group.incoming+=row.change;
      else group.outgoing-=row.change;
      if(row.reference)group.references.add(row.reference);
    }
    const sourceLabel={inventory_import:'inventory import',
      supplier_purchase_receipt:'supplier purchase receipt',customer_return:'customer return',
      internal_transfer:'internal transfer',customer_sale_fulfillment:'customer sale fulfillment',
      other_recorded_movement:'other recorded movement'};
    const answer=rows.length
      ?`Recorded physical stock movements${rows.length===100?' (most recent 100 only; totals may be incomplete)':''}: `+
        [...groups.values()].map((group)=>{
          const refs=[...group.references];
          const referenceText=refs.length?` [${refs.slice(0,8).join(', ')}${refs.length>8?', …':''}]`:'';
          return `${group.sku} ${sourceLabel[group.sourceKind]||group.sourceKind}: `+
            `+${group.incoming} received, -${group.outgoing} issued, net ${group.incoming-group.outgoing}${referenceText}`;
        }).join('; ')+'. Internal transfers and return restocking may have both an outgoing and incoming leg; their net is not a new supplier receipt.'
      :'No recorded stock change matched that request.';
    return {answer,rows,
      columns:['product','sku','location','operation','change','balanceAfter','reference','reason','sourceKind','at']};
  }
  if(request.view==='inventory_valuation'){
    const currency=(await database.query(`SELECT base_currency FROM accounting_settings
      WHERE workspace_id=$1 AND enabled=1`,[ctx.workspaceId])).rows[0]?.base_currency||'USD';
    // Cost coverage must include physical positions without a cost record.
    // Use the same scoped source for detail and totals, preserving missing
    // cost as unknown rather than displaying an invented zero valuation.
    const positions=`WITH physical AS (
      SELECT sku_id,location_id,on_hand FROM balances WHERE workspace_id=$1
    ),costed AS (
      SELECT sku_id,location_id,quantity_units,total_cost_minor FROM accounting_inventory_cost_balances WHERE workspace_id=$1
    ),positions AS (
      SELECT COALESCE(p.sku_id,c.sku_id) AS sku_id,COALESCE(p.location_id,c.location_id) AS location_id,
        COALESCE(p.on_hand,0) AS physical_units,COALESCE(c.quantity_units,0) AS costed_units,
        c.total_cost_minor AS cost_minor,c.sku_id IS NOT NULL AS has_cost_record
      FROM physical p FULL OUTER JOIN costed c ON c.sku_id=p.sku_id AND c.location_id=p.location_id
    ) `;
    const rows=request.summaryOnly?[]:(await database.query(positions+`SELECT i.id AS item_id,i.name AS product,s.code AS sku,
      l.name AS location,p.costed_units AS quantity_units,p.cost_minor AS total_cost_minor,
      p.has_cost_record,b.updated_at,p.physical_units AS on_hand,
      GREATEST(p.physical_units-p.costed_units,0) AS missing_cost_units
      FROM positions p JOIN skus s ON s.id=p.sku_id AND s.workspace_id=$1
      JOIN items i ON i.id=s.item_id AND i.workspace_id=$1
      JOIN locations l ON l.id=p.location_id AND l.workspace_id=$1
      LEFT JOIN accounting_inventory_cost_balances b ON b.workspace_id=$1 AND b.sku_id=p.sku_id AND b.location_id=p.location_id
      WHERE ($2::text IS NULL OR i.name ILIKE '%'||$2||'%'
        OR s.code ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')
      ORDER BY i.name,s.code,l.name LIMIT 100`,[ctx.workspaceId,search])).rows.map((row)=>
      evidenceRow({product:row.product,sku:row.sku,location:row.location,
        costedUnits:Number(row.quantity_units),onHand:row.on_hand===null?null:Number(row.on_hand),
        missingCostUnits:Number(row.missing_cost_units),hasCostRecord:row.has_cost_record,
        inventoryBookCost:row.has_cost_record?pricing.formatMinor(Number(row.total_cost_minor),currency):'Not recorded',
        inventoryBookCostMinor:row.has_cost_record?Number(row.total_cost_minor):null,currency,
        averageRecordedUnitCostMinor:row.quantity_units>0?Math.round(Number(row.total_cost_minor)/Number(row.quantity_units)):null,
        averageRecordedUnitCost:row.quantity_units>0
          ?pricing.formatMinor(Math.round(Number(row.total_cost_minor)/Number(row.quantity_units)),currency):'Not available',
        valuedAt:row.updated_at},`/inventory/${row.item_id}`));
    // Detail pagination must not make a whole-business financial question
    // depend on summing a sample. Read the same literal scope completely,
    // including physical positions that have no recorded cost layer.
    const summary=(await database.query(positions+`SELECT count(*)::text AS positions,count(*) FILTER(WHERE p.has_cost_record)::text AS cost_positions,
      COALESCE(sum(p.physical_units),0)::text AS physical_units,COALESCE(sum(p.costed_units),0)::text AS costed_units,
      COALESCE(sum(p.cost_minor),0)::text AS cost_minor,
      COALESCE(sum(GREATEST(p.physical_units-p.costed_units,0)),0)::text AS missing_cost_units,
      COALESCE(sum(GREATEST(p.physical_units-p.costed_units,0)) FILTER(WHERE NOT ${require('../domain/stock-totals').MEASURED}),0)::text AS missing_cost_counted,
      COALESCE(jsonb_agg(jsonb_build_object('unit',coalesce(nullif(i.unit_label,''),'measured'),'quantity',p.physical_units-p.costed_units))
        FILTER(WHERE ${require('../domain/stock-totals').MEASURED} AND p.physical_units>p.costed_units),'[]'::jsonb) AS missing_cost_measured
    FROM positions p JOIN skus s ON s.workspace_id=$1 AND s.id=p.sku_id
    JOIN items i ON i.workspace_id=$1 AND i.id=s.item_id JOIN locations l ON l.workspace_id=$1 AND l.id=p.location_id
    WHERE ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%')`,[ctx.workspaceId,search])).rows[0];
    const exact=value=>{const n=Number(value);if(!Number.isSafeInteger(n))throw new ValidationError('This inventory total exceeds the exact reporting range. Choose a narrower scope.');return n;};
    const quantity=value=>require('../domain/exact-quantity').safeNumber(value,{signed:true,label:'Stock quantity'});
    const totals={physicalUnits:quantity(summary.physical_units),costedUnits:quantity(summary.costed_units),
      inventoryBookCostMinor:exact(summary.cost_minor),currency,missingCostUnits:quantity(summary.missing_cost_units),
      missingCostCounted:quantity(summary.missing_cost_counted),missingCostMeasured:require('../domain/stock-totals').byUnit(summary.missing_cost_measured),complete:true};
    totals.inventoryBookCost=pricing.formatMinor(totals.inventoryBookCostMinor,currency);
    return {answer:totals.inventoryBookCost+' at recorded cost. '+(totals.missingCostUnits?require('../domain/stock-totals').missingCostText(totals)+' still need actual cost, so this value is incomplete. ':'')+(Number(summary.positions)?'This total covers every matching stock position.':'There are no recorded stock positions.'),totals,
      coverage:{scope:search?'All positions matching the literal name or code filter':'All inventory positions in this business',
        totalPositions:exact(summary.positions),costPositions:exact(summary.cost_positions),returnedPositions:rows.length,
        returnedCostPositions:rows.filter(row=>row.hasCostRecord).length,detailComplete:rows.length===exact(summary.positions)},rows,
      columns:['product','sku','location','costedUnits','onHand','missingCostUnits','inventoryBookCost','averageRecordedUnitCost','currency','valuedAt']};
  }
  if(request.view==='inventory_cost_movements'){
    const currency=(await database.query(`SELECT base_currency FROM accounting_settings
      WHERE workspace_id=$1 AND enabled=1`,[ctx.workspaceId])).rows[0]?.base_currency||'USD';
    const rows=(await database.query(`SELECT i.id AS item_id,i.name AS product,s.code AS sku,
      l.name AS location,cm.quantity_delta,cm.physical_quantity_delta,cm.source_reference,cm.cost_delta_minor,cm.unit_cost_minor,
      cm.cost_source_type,cm.created_at,ip.source_name,ir.row_number,m.reference
      FROM accounting_inventory_cost_events cm
      JOIN skus s ON s.id=cm.sku_id AND s.workspace_id=cm.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=cm.workspace_id
      JOIN locations l ON l.id=cm.location_id AND l.workspace_id=cm.workspace_id
      LEFT JOIN movements m ON m.id=cm.inventory_movement_id AND m.workspace_id=cm.workspace_id
      LEFT JOIN import_rows ir ON ir.id=cm.cost_source_record_id AND ir.workspace_id=cm.workspace_id
        AND cm.cost_source_type='opening_inventory'
      LEFT JOIN import_plans ip ON ip.id=ir.import_id AND ip.workspace_id=cm.workspace_id
      WHERE cm.workspace_id=$1 AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%'
        OR s.code ILIKE '%'||$2||'%' OR l.name ILIKE '%'||$2||'%'
        OR COALESCE(ip.source_name,'') ILIKE '%'||$2||'%'
        OR COALESCE(cm.source_reference,'') ILIKE '%'||$2||'%')
      ORDER BY cm.created_at DESC,cm.id DESC LIMIT 100`,[ctx.workspaceId,search])).rows.map((row)=>
      evidenceRow({product:row.product,sku:row.sku,location:row.location,
        change:Number(row.quantity_delta),physicalStockChange:Number(row.physical_quantity_delta),bookCostChange:pricing.formatMinor(Number(row.cost_delta_minor),currency),
        recordedUnitCost:row.unit_cost_minor===null?'Not recorded':pricing.formatMinor(Number(row.unit_cost_minor),currency),
        bookCostChangeMinor:Number(row.cost_delta_minor),recordedUnitCostMinor:row.unit_cost_minor===null?null:Number(row.unit_cost_minor),currency,
        source:row.source_name?`Import ${row.source_name}, row ${row.row_number}`:row.cost_source_type,
        reference:row.source_reference||row.reference||'',at:row.created_at},`/inventory/${row.item_id}`));
    return {answer:rows.length?`Showing ${rows.length}${rows.length===100?'+':''} recorded inventory-cost changes, including import row provenance where available.`:
      'No recorded inventory-cost change matched that request.',rows,
      columns:['product','sku','location','change','physicalStockChange','bookCostChange','recordedUnitCost','currency','source','reference','at']};
  }
  if(request.view==='prices'){
    const priceScope=request.priceScope||'current',offset=Number(request.offset??0);
    if(!['current','history'].includes(priceScope)||!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new ValidationError('Choose a valid price scope and page offset.');
    if(priceScope==='history'){
      const result=(await database.query(`WITH ordered AS (
        SELECT p.*,lag(id) OVER w AS previous_id,lag(amount_minor) OVER w AS previous_minor,lag(currency) OVER w AS previous_currency,
          row_number() OVER(PARTITION BY sku_id ORDER BY created_at DESC,id DESC)=1 AS is_current
        FROM sku_prices p WHERE workspace_id=$1 WINDOW w AS(PARTITION BY sku_id ORDER BY created_at,id)
      ), scoped AS (SELECT p.*,i.id AS item_id,i.name AS product,s.code AS sku,COALESCE(s.variant_label,'') AS variant
        FROM ordered p JOIN skus s ON s.workspace_id=p.workspace_id AND s.id=p.sku_id
        JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id
        WHERE $2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%' OR COALESCE(s.variant_label,'') ILIKE '%'||$2||'%')
        SELECT (SELECT count(*) FROM scoped) AS total_matches,COALESCE(jsonb_agg(page ORDER BY page.created_at DESC,page.id DESC),'[]'::jsonb) AS records
        FROM(SELECT * FROM scoped ORDER BY created_at DESC,id DESC LIMIT 100 OFFSET $3) page`,[ctx.workspaceId,search,offset])).rows[0];
      const sourceRows=result.records,total=Number(result.total_matches),rows=sourceRows.map(row=>evidenceRow({product:row.product,sku:row.sku,variant:row.variant,
        priceChangeId:row.id,previousPriceChangeId:row.previous_id||null,
        sellingPrice:row.amount_minor===null?'Not recorded':pricing.formatMinor(Number(row.amount_minor),row.currency),
        sellingPriceRecorded:row.amount_minor!==null,sellingPriceMinor:row.amount_minor===null?null:Number(row.amount_minor),currency:row.currency,
        previousSellingPrice:row.previous_id&&row.previous_minor!==null?pricing.formatMinor(Number(row.previous_minor),row.previous_currency):'Not recorded',
        previousSellingPriceRecorded:Boolean(row.previous_id)&&row.previous_minor!==null,previousSellingPriceMinor:row.previous_minor===null?null:Number(row.previous_minor),previousCurrency:row.previous_currency||null,
        isCurrent:row.is_current,priceRecordedAt:row.created_at,source:row.source},`/inventory/${row.item_id}`));
      return {answer:rows.length?`Showing ${rows.length} of ${total} saved selling-price changes, newest first.`:'No saved selling-price changes matched this page.',rows,
        extent:{returnedRows:rows.length,totalRows:total,offset,nextOffset:offset+rows.length<total?offset+rows.length:null,complete:offset===0&&rows.length===total,
          scope:'Immutable saved price changes, including cleared prices and inactive products. Previous values come from the immediately preceding saved record for the same SKU. isCurrent identifies the latest saved price; proposals alone prove no executed change.'},
        columns:['product','sku','variant','previousSellingPrice','previousCurrency','sellingPrice','currency','priceRecordedAt','isCurrent','source']};
    }
    const sourceRows=(await database.query(`SELECT i.id AS item_id,i.name AS product,s.code AS sku,
      COALESCE(s.variant_label,'') AS variant,p.amount_minor,p.currency,p.created_at,
      i.is_active AS product_active,s.is_active AS variant_active,count(*) OVER() AS total_matches
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      LEFT JOIN LATERAL (SELECT amount_minor,currency,created_at FROM sku_prices
        WHERE workspace_id=s.workspace_id AND sku_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) p ON true
      WHERE s.workspace_id=$1
      AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%'
        OR COALESCE(s.variant_label,'') ILIKE '%'||$2||'%')
      ORDER BY i.name,s.code LIMIT 100 OFFSET $3`,[ctx.workspaceId,search,offset])).rows;
    const rows=sourceRows.map((row)=>
      evidenceRow({product:row.product,sku:row.sku,variant:row.variant,
        productStatus:Number(row.product_active)===1?'active':'inactive',variantStatus:Number(row.variant_active)===1?'active':'inactive',
        sellingPrice:row.amount_minor===null?'Not recorded':pricing.formatMinor(Number(row.amount_minor),row.currency),
        sellingPriceRecorded:row.amount_minor!==null,
        sellingPriceMinor:row.amount_minor===null?null:Number(row.amount_minor),currency:row.currency||null,
        priceRecordedAt:row.created_at||''},`/inventory/${row.item_id}`));
    const total=sourceRows.length?Number(sourceRows[0].total_matches):offset?Number((await database.query(`SELECT count(*) AS n FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id WHERE s.workspace_id=$1 AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%' OR COALESCE(s.variant_label,'') ILIKE '%'||$2||'%')`,[ctx.workspaceId,search])).rows[0].n):0;
    return {answer:rows.length?`Showing current saved selling prices for ${rows.length} of ${total} matching SKUs, including inactive records.`:
      'No product or SKU matched that price request.',rows,
      extent:{returnedRows:rows.length,totalRows:total,offset,nextOffset:offset+rows.length<total?offset+rows.length:null,complete:offset===0&&rows.length===total,scope:'Matching SKUs including inactive products and variants. Only the latest saved price is current; zero is a recorded price. Follow nextOffset with the same search for more matching SKUs.'},
      columns:['product','sku','variant','productStatus','variantStatus','sellingPrice','currency','priceRecordedAt']};
  }
  if(request.view==='purchase_costs'){
    const offset=Number(request.offset??0);if(!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new ValidationError('Choose a valid purchase-cost page offset.');
    const result=await database.query(`WITH scoped AS (SELECT i.id AS item_id,i.name AS product,s.code AS sku,
      COALESCE(s.variant_label,'') AS variant,c.amount_minor,c.currency,c.created_at,
      i.is_active AS product_active,s.is_active AS variant_active,
      COALESCE(stock.on_hand,0) AS on_hand,COALESCE(costed.quantity_units,0) AS costed_units,
      COALESCE(costed.total_cost_minor,0) AS inventory_book_minor,
      COALESCE(opening.quantity_units,0) AS opening_import_units,
      COALESCE(opening.total_cost_minor,0) AS opening_import_minor,
      settings.base_currency AS accounting_currency
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      LEFT JOIN LATERAL (SELECT amount_minor,currency,created_at FROM sku_purchase_costs
        WHERE workspace_id=s.workspace_id AND sku_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) c ON true
      LEFT JOIN (SELECT sku_id,SUM(on_hand) AS on_hand FROM balances
        WHERE workspace_id=$1 GROUP BY sku_id) stock ON stock.sku_id=s.id
      LEFT JOIN (SELECT sku_id,SUM(quantity_units) AS quantity_units,
        SUM(total_cost_minor) AS total_cost_minor FROM accounting_inventory_cost_balances
        WHERE workspace_id=$1 GROUP BY sku_id) costed ON costed.sku_id=s.id
      LEFT JOIN (SELECT sku_id,SUM(quantity_delta) AS quantity_units,
        SUM(cost_delta_minor) AS total_cost_minor FROM accounting_inventory_cost_movements
        WHERE workspace_id=$1 AND cost_source_type='opening_inventory' GROUP BY sku_id) opening ON opening.sku_id=s.id
      LEFT JOIN accounting_settings settings ON settings.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1
      AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR s.code ILIKE '%'||$2||'%'
        OR COALESCE(s.variant_label,'') ILIKE '%'||$2||'%')
      ), coverage AS (SELECT count(*)::int AS total_matches FROM scoped),
      page AS (SELECT * FROM scoped ORDER BY product,sku LIMIT 100 OFFSET $3)
      SELECT page.*,coverage.total_matches FROM coverage LEFT JOIN page ON true
      ORDER BY page.product,page.sku`,[ctx.workspaceId,search,offset]);
    const sourceRows=result.rows.filter(row=>row.item_id);
    const rows=sourceRows.map((row)=>
      evidenceRow({product:row.product,sku:row.sku,variant:row.variant,
        productStatus:Number(row.product_active)===1?'active':'inactive',variantStatus:Number(row.variant_active)===1?'active':'inactive',
        purchaseCost:row.amount_minor===null?'Not recorded':pricing.formatMinor(Number(row.amount_minor),row.currency),
        purchaseCostMinor:row.amount_minor===null?null:Number(row.amount_minor),currency:row.currency||null,
        costRecordedAt:row.created_at||'',onHand:Number(row.on_hand),costedUnits:Number(row.costed_units),
        unitsMissingCost:Math.max(0,Number(row.on_hand)-Number(row.costed_units)),
        inventoryBookCost:Number(row.costed_units)>0
          ?pricing.formatMinor(Number(row.inventory_book_minor),row.accounting_currency||'USD'):'Not recorded',
        inventoryBookCostMinor:Number(row.costed_units)>0?Number(row.inventory_book_minor):null,
        inventoryCurrency:Number(row.costed_units)>0?(row.accounting_currency||'USD'):null,
        openingImportUnits:Number(row.opening_import_units),
        openingImportCost:Number(row.opening_import_units)>0
          ?pricing.formatMinor(Number(row.opening_import_minor),row.accounting_currency||'USD'):'Not recorded',
        openingImportCostMinor:Number(row.opening_import_units)>0?Number(row.opening_import_minor):null,
        openingImportCurrency:Number(row.opening_import_units)>0?(row.accounting_currency||'USD'):null},
      `/inventory/${row.item_id}`));
    const total=Number(result.rows[0].total_matches);
    return {answer:rows.length?`Showing current purchase quotes, recorded inventory book cost, and historical opening-import cost separately for ${rows.length} of ${total} matching SKUs, including inactive records. A missing current purchase cost does not mean stock lacks book cost.`:
      total?`No purchase-cost records on this page; ${total} matching SKUs exist.`:'No product or SKU matched that cost request.',rows,
      extent:{returnedRows:rows.length,totalRows:total,offset,nextOffset:offset+rows.length<total?offset+rows.length:null,
        complete:offset===0&&rows.length===total,scope:'Matching SKUs including inactive products and variants. Follow nextOffset with the same search for more rows. Only the latest saved purchase quote is current; zero is a recorded cost. Purchase quotes, inventory book cost and historical opening-import cost are separate facts.'},
      columns:['product','sku','variant','productStatus','variantStatus','purchaseCost','currency','costRecordedAt','onHand','costedUnits','unitsMissingCost',
        'inventoryBookCost','inventoryCurrency','openingImportUnits','openingImportCost','openingImportCurrency']};
  }
  if(request.view==='supplier_items'){
    const offset=Number(request.offset??0);if(!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new ValidationError('Choose a valid supplier-product page offset.');
    const result=await database.query(`WITH scoped AS (SELECT si.id,i.id AS item_id,i.name AS product,sku.code AS sku,
      supplier.name AS supplier,supplier.currency,si.supplier_sku,si.last_unit_cost,si.last_cost_at,
      si.lead_time_days,supplier.default_lead_time_days,
      COALESCE(si.lead_time_days,supplier.default_lead_time_days) AS effective_lead_time_days,
      si.minimum_order_quantity,si.order_multiple,si.is_preferred,si.purchase_unit,si.units_per_purchase_unit
      FROM supplier_items si JOIN suppliers supplier ON supplier.id=si.supplier_id AND supplier.workspace_id=si.workspace_id
      JOIN skus sku ON sku.id=si.sku_id AND sku.workspace_id=si.workspace_id
      JOIN items i ON i.id=sku.item_id AND i.workspace_id=si.workspace_id
      WHERE si.workspace_id=$1 AND si.is_active=1 AND supplier.status='active'
      AND ($2::text IS NULL OR i.name ILIKE '%'||$2||'%' OR sku.code ILIKE '%'||$2||'%'
        OR supplier.name ILIKE '%'||$2||'%')
      ), coverage AS (SELECT COUNT(*)::int AS total_matches FROM scoped),
      page AS (SELECT * FROM scoped ORDER BY product,is_preferred DESC,supplier,id LIMIT 100 OFFSET $3)
      SELECT page.*,coverage.total_matches FROM coverage LEFT JOIN page ON true
      ORDER BY page.product,page.is_preferred DESC,page.supplier,page.id`,[ctx.workspaceId,search,offset]);
    const rows=result.rows.filter(row=>row.id).map((row)=>
      evidenceRow({id:row.id,product:row.product,sku:row.sku,supplier:row.supplier,
        supplierCode:row.supplier_sku||'',lastUnitCost:row.last_unit_cost===null?'Not recorded':Number(row.last_unit_cost),
        currency:row.currency||null,
        costRecordedAt:row.last_cost_at||'',leadTimeDays:row.lead_time_days===null?'Not recorded':Number(row.lead_time_days),
        supplierLeadTimeDays:row.default_lead_time_days===null?'Not recorded':Number(row.default_lead_time_days),
        effectiveLeadTimeDays:row.effective_lead_time_days===null?'Not recorded':Number(row.effective_lead_time_days),
        minimumOrderQuantity:row.minimum_order_quantity===null?'Not recorded':Number(row.minimum_order_quantity),
        orderMultiple:row.order_multiple===null?'Not recorded':Number(row.order_multiple),
        preferred:Boolean(row.is_preferred),purchaseUnit:row.purchase_unit,
        unitsPerPurchaseUnit:Number(row.units_per_purchase_unit)},`/inventory/${row.item_id}`));
    const total=Number(result.rows[0].total_matches);
    return {answer:rows.length?`Showing ${rows.length} of ${total} active supplier-product relationships.`:
      'No active supplier-product relationship matched that request.',rows,
      extent:{returnedRows:rows.length,totalRows:total,offset,nextOffset:offset+rows.length<total?offset+rows.length:null,
        complete:offset===0&&rows.length===total,scope:'Active supplier-product links for active suppliers, including links to inactive products. Exact count is independent of pagination; no rows means no matching active links only when totalRows is zero.'},
      columns:['product','sku','supplier','supplierCode','lastUnitCost','currency','costRecordedAt','leadTimeDays',
        'supplierLeadTimeDays','effectiveLeadTimeDays','minimumOrderQuantity','orderMultiple','preferred','purchaseUnit','unitsPerPurchaseUnit']};
  }
  if(request.view==='messages')return require('./postgres-message-evidence').read(database,ctx,{search,offset:request.offset??0});

  if(request.view==='business_analysis'&&search)return {status:'CLARIFY',
    answer:'I cannot apply a named record filter to a business-wide summary. Ask me to show matching customer orders, or ask for the unfiltered summary.',
    rows:[],columns:[],reason:'unverified'};
  if(request.view==='sales_activity'&&request.timeframe==='unsupported')return {status:'CLARIFY',
    answer:'I cannot verify that time period from this summary. I can check all recorded time, today, this month, last month, or the last 30 days. Which would you like?',
    rows:[],columns:[],reason:'unverified'};
  if(request.view==='business_analysis'&&!['all_time','month_to_date'].includes(request.timeframe))return {status:'CLARIFY',
    answer:'This comparison covers this month to date against the same days last month. I cannot safely apply the period you named to this comparison.',
    rows:[],columns:[],reason:'unverified'};
  if(request.view==='sales_activity')return salesActivity(database,ctx,request.timeframe,search);
  if(request.view==='replenishment'){
    const actor=(await database.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
    const [overview,stock,decisions]=await Promise.all([autonomy.dashboard(database,ctx.workspaceId),require('../reports/postgres-service').run(database,ctx,actor,{dataset:'low_stock',columns:['sku','product','location','on_hand','reorder_point','target_stock']},{limit:201}),projections.needs(database,ctx.workspaceId,ctx.actorId)]);
    const recommendations=overview.recent.filter((item)=>item.category==='replenishment_plan'
      &&['WAITING_FOR_APPROVAL','AUTHORIZED','EXECUTING'].includes(item.execution_status)).slice(0,12);
    const plans=recommendations.map((item)=>{
      const action=item.recommendedAction||{};
      return evidenceRow({product:action.displayName||action.code||'Product',quantity:action.quantity||0,
        supplier:action.supplierName||'Not selected',status:item.execution_status},`/autopilot/work/${item.id}`);
    });
    const answer=plans.length?`StockChief has ${plans.length} purchase ${plans.length===1?'recommendation':'recommendations'} in progress. The first is ${plans[0].quantity} ${plans[0].product} from ${plans[0].supplier}. Review the evidence before ordering.`:
      !overview.state.lastEvaluatedAt?'StockChief has not run its first business check, so there is no verified reorder recommendation yet. Run the first check on Home.':
        'StockChief has no open purchase recommendation from its latest check. That does not prove nothing should be bought; check stock rules and current demand before deciding.';
    const rows=stock.rows.map(row=>({...row,kind:'at_or_below_reorder_point'}));
    const inventoryWarnings=decisions.filter(item=>item.kind==='inventory').map(item=>({id:item.sourceId,title:item.title,reason:item.why||item.happened,href:item.href}));
    return {answer:(rows.length?`${rows.length}${stock.hasMore?'+':''} stock positions are at or below their saved reorder point. `:'No stock position is at or below a configured reorder point. This does not classify products without a saved reorder point. ')+(inventoryWarnings.length?inventoryWarnings.length+' inventory warnings are open in Needs you. First: '+inventoryWarnings[0].title+'. ':'')+answer,
      rows,plans,inventoryWarnings,columns:['sku','product','location','on_hand','reorder_point','target_stock'],coverage:{complete:!stock.hasMore,limit:200},
      handoff:{href:'/reports/builder?dataset=low_stock',label:'Review low stock'}};
  }
  if(request.view==='general_knowledge'){
    let explained;
    try{explained=await evidenceAnswers.answer(options.provider,options.question||'',{},'general',await require('./postgres-answer-preferences').read(database,ctx));}
    catch(error){if(error.code==='entitlement_required')throw error;
      return {status:'CLARIFY',answer:'I could not verify that answer just now. Nothing was changed. Please try again.',
        rows:[],columns:[],general:true,reason:'unavailable'};}
    return {status:explained.supported?'ANSWERED':'CLARIFY',answer:explained.answer,
      rows:[],columns:[],general:true,reason:explained.supported?null:'unverified'};
  }
  if(request.view==='business_analysis'){
    const scope=await entitlements.ownerScopeForWorkspace(database,ctx.workspaceId);
    const access=await entitlements.capabilityState(database,scope,'accounting.explanations');
    const evidence=await evidenceAnswers.businessEvidence(database,ctx.workspaceId,{includeFinancials:access.enabled});
    // Native agents reason over the canonical facts themselves. Calling a
    // second model here adds latency and produces prose that cannot be
    // refreshed by model-free verification. Legacy Ask keeps its answer path.
    if(options.nativeFacts)return {status:'ANSWERED',readMode:'canonical_facts_v1',
      answer:'Current recorded business facts; compared periods and financial availability are explicit in each record.',
      rows:Object.entries(evidence).map(([id,fact])=>({id,...fact})),columns:['id'],
      sources:Object.entries(evidence).map(([id,fact])=>businessFactHref(id,fact)&&{kind:'page',href:businessFactHref(id,fact),
        label:{customerOrders:'Customer orders this month',postedFinancialsCurrent:'Profit and loss this month',postedFinancialsPriorComparable:'Profit and loss, previous comparable period',lastBusinessCheck:'Needs you'}[id]||id}).filter(Boolean),
      reason:null};
    let explained;
    try{explained=await evidenceAnswers.answer(options.provider,options.question||'',evidence,'business',await require('./postgres-answer-preferences').read(database,ctx));}
    catch(error){if(error.code==='entitlement_required')throw error;
      return {status:'CLARIFY',answer:'I could not verify an answer from the business records just now. Nothing was changed. Please try again.',
        rows:[],columns:[],reason:'unavailable'};}
    const rows=explained.evidenceKeys.map((key)=>{
      const fact=evidence[key];
      // Job 153: each figure links to the records it counted, filtered the same way.
      if(key==='customerOrders')return {measure:'Customer orders',value:`${fact.currentCount} this month; ${fact.priorComparableCount} in the comparable previous period; ${fact.openCount} open`,
        href:businessFactHref(key,fact)};
      if(key==='lastBusinessCheck')return {measure:'Last business check',value:fact.at?`${fact.at}${fact.paused?' · paused':''}`:'Not run yet',href:businessFactHref(key,fact)};
      if(key==='availability')return {measure:'Financial analysis',value:fact.postedFinancialAnalysis};
      if(key.startsWith('postedFinancials'))return {measure:key==='postedFinancialsCurrent'?'Posted financials · this month':'Posted financials · previous comparable period',
        revenueMinor:fact.revenueMinor,netIncomeMinor:fact.netIncomeMinor,currency:fact.currency,
        value:`Revenue ${pricing.formatMinor(fact.revenueMinor,fact.currency)}; net income ${pricing.formatMinor(fact.netIncomeMinor,fact.currency)}`,
        href:businessFactHref(key,fact)};
      return null;
    }).filter(Boolean);
    const keys=new Set(explained.evidenceKeys);
    const handoff=keys.has('customerOrders')&&!['postedFinancialsCurrent','postedFinancialsPriorComparable'].some((key)=>keys.has(key))
      ?{href:businessFactHref('customerOrders',evidence.customerOrders),label:'Review customer orders'}
      :keys.has('postedFinancialsCurrent')||keys.has('postedFinancialsPriorComparable')
          ?{href:'/money',label:'Review financial records'}:null;
    return {status:explained.supported?'ANSWERED':'CLARIFY',answer:explained.answer,
      rows,columns:['measure','value'],handoff,reason:explained.supported?null:'unverified'};
  }
  if(request.view==='needs_you'){
    const [needs,state]=await Promise.all([projections.needs(database,ctx.workspaceId,ctx.actorId),autonomy.getState(database,ctx.workspaceId)]);
    const lastCheck=state.lastEvaluatedAt?Date.parse(state.lastEvaluatedAt):NaN;
    const checkMissing=!Number.isFinite(lastCheck);
    const checkStale=!checkMissing&&Date.now()-lastCheck>86400000;
    const instant=value=>{if(!value||typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return null;const at=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(at)?new Date(at).toISOString():null;};
    // The canonical inbox already applied workspace, actor and permission
    // filters. Preserve that full read; the durable tool transport pages large
    // observations without forcing browser exploration to recover missing rows.
    const rows=needs.map((item)=>evidenceRow({...(item.sourceId?{id:JSON.stringify([item.kind,item.sourceId])}:{}),decision:item.title,importance:item.importance,
      reason:item.why||item.happened||'',kind:item.kind,recordedAt:instant(item.createdAt),timeLabel:item.timeLabel||'Record created',updatedAt:instant(item.updatedAt),dueDate:item.dueDate||null,...(item.approval?{approval:item.approval}:{})},item.href));
    const answer=needs.length?`${needs.length} ${needs.length===1?'thing needs':'things need'} your attention. First: ${needs[0].title}.`:
      checkMissing?'No decisions are waiting yet, but StockChief has not run its first check. This is not an all-clear.':
      checkStale?'No decisions are waiting from the last check, but that check is over a day old. Run a fresh check for a current answer.':
        'Nothing needs your attention right now.';
    const complete=rows.length===needs.length;
    return {answer:answer+(complete?'':` Showing the first ${rows.length} of ${needs.length}; this is not the complete list. Open the full list to inspect the rest.`),
      rows,columns:['decision','importance','reason','recordedAt','timeLabel','updatedAt','dueDate'],
      coverage:{total:needs.length,returned:rows.length,complete,scope:'Workspace decisions and this actor\'s native Ask approvals',allHref:'/needs-you/all'},
      handoff:needs.length?{href:complete?'/needs-you':'/needs-you/all',label:'Review what needs you'}:null};
  }
  if(request.view==='inventory_summary'){
    const {products,productsEver,skus,onHand,measured}=await require('./postgres-inventory-summary').read(database,ctx.workspaceId);
    // Measured stock (kg, m, L) is named in its own units, never added to the units.
    const plusMeasured=measured&&measured.length?`, plus ${require('../domain/stock-totals').measuredText(measured)}`:'';
    const question=String(options.question||'');
    const asksSkus=/\b(?:SKUs?|variants?)\b/i.test(question);
    const asksProducts=/\b(?:products?|items?)\b/i.test(question);
    const asksUnits=/\b(?:units?|on[ -]?hand|stock)\b/i.test(question);
    const asksHistory=/\b(?:ever|historical|previously|before|set up)\b/i.test(question);
    const answer=productsEver===0?'No products have ever been recorded in StockChief; you have 0 units on hand.':
      asksSkus&&!asksProducts&&!asksUnits&&!asksHistory
        ?`You have ${skus.toLocaleString('en-US')} active ${skus===1?'SKU':'SKUs'} recorded.`:
      asksProducts&&!asksSkus&&!asksUnits&&!asksHistory
        ?`You have ${products.toLocaleString('en-US')} active ${products===1?'product':'products'} recorded.`:
      asksUnits&&!asksSkus&&!asksProducts&&!asksHistory
        ?`You have ${onHand.toLocaleString('en-US')} units on hand across the business${plusMeasured}.`:
      `You have ${products.toLocaleString('en-US')} active ${products===1?'product':'products'} in StockChief, across ${skus.toLocaleString('en-US')} ${skus===1?'SKU':'SKUs'}, with ${onHand.toLocaleString('en-US')} units on hand${plusMeasured}.${productsEver>products?` ${productsEver.toLocaleString('en-US')} products have been recorded here over time.`:''}`;
    return {answer,
      rows:[{products,skus,onHand,productsEver}],columns:['products','skus','onHand','productsEver'],
      handoff:{href:'/inventory',label:'Open inventory'}};
  }
  if(request.view==='locations'){
    // Units at each place are counted units only, as on Home and Stock (domain/stock-totals.js).
    const rows=(await database.query(`SELECT l.id,l.name,l.kind,l.is_active,(${require('../domain/stock-totals').totalsSql('l.workspace_id','l.id')}->>'units')::numeric AS units
      FROM locations l
      WHERE l.workspace_id=$1 AND ($2::text IS NULL OR l.name ILIKE '%'||$2||'%')
      ORDER BY l.name LIMIT 101`,[ctx.workspaceId,search])).rows;
    const truncated=rows.length>100,visible=rows.slice(0,100).map(row=>evidenceRow({id:row.id,name:row.name,kind:row.kind,
      active:Boolean(Number(row.is_active)),receivingLocationEligible:Boolean(Number(row.is_active)),units:Number(row.units)},`/inventory?location=${row.id}`));
    return {answer:visible.length?`${truncated?'Showing the first 100 matching locations':`${visible.length} location${visible.length===1?'':'s'}`}, including inactive locations. `+
      'An active location meets the receiving-location activity check; product, tracking, quantity, permission and approval checks still apply.':
      'No location matched that request.',rows:visible,columns:['name','kind','active','receivingLocationEligible','units'],
      extent:{returnedRows:visible.length,totalRows:truncated?null:visible.length,complete:!truncated,scope:'Matching locations including inactive locations.'},
      scope:{includesInactive:true,eligibilityBasis:'location_activity_only',truncated,limit:100}};
  }
  if(request.view==='transfers'){
    const rows=(await database.query(`SELECT t.id,t.transfer_number,t.status,
      source.name AS source_name,destination.name AS destination_name,
      COALESCE(SUM(line.requested_quantity),0) AS requested_units,
      COALESCE(SUM(line.approved_quantity),0) AS approved_units,
      COALESCE(SUM(line.picked_quantity),0) AS picked_units,
      COALESCE(SUM(line.shipped_quantity),0) AS shipped_units,
      COALESCE(SUM(line.received_quantity),0) AS received_units,
      COALESCE(SUM(line.lost_quantity),0) AS lost_units,
      COALESCE(SUM(line.damaged_quantity),0) AS damaged_units,
      COALESCE(SUM(line.shipped_quantity-line.received_quantity-line.lost_quantity-line.damaged_quantity),0)
        AS in_transit_units,
      COALESCE(JSONB_AGG(JSONB_BUILD_OBJECT('sku',sku.code,'product',item.name,
        'requested',line.requested_quantity,'shipped',line.shipped_quantity,
        'received',line.received_quantity)) FILTER (WHERE line.id IS NOT NULL),'[]'::jsonb) AS products
      FROM inventory_transfers t
      JOIN locations source ON source.id=t.source_location_id AND source.workspace_id=t.workspace_id
      JOIN locations destination ON destination.id=t.destination_location_id AND destination.workspace_id=t.workspace_id
      LEFT JOIN inventory_transfer_lines line ON line.transfer_id=t.id AND line.workspace_id=t.workspace_id
      LEFT JOIN skus sku ON sku.id=line.sku_id AND sku.workspace_id=t.workspace_id
      LEFT JOIN items item ON item.id=sku.item_id AND item.workspace_id=t.workspace_id
      WHERE t.workspace_id=$1 AND ($2::text IS NULL OR t.transfer_number ILIKE '%'||$2||'%'
        OR t.status ILIKE '%'||$2||'%' OR source.name ILIKE '%'||$2||'%'
        OR destination.name ILIKE '%'||$2||'%')
      GROUP BY t.id,source.name,destination.name ORDER BY t.created_at DESC LIMIT 100`,
    [ctx.workspaceId,search])).rows.map((row)=>{
      const heldAtSource=['APPROVED','PICKED'].includes(row.status)?Number(row.approved_units):0;
      return evidenceRow({transfer:row.transfer_number,status:row.status,
        source:row.source_name,destination:row.destination_name,
        requestedUnits:Number(row.requested_units),heldAtSource,
        pickedUnits:Number(row.picked_units),departedUnits:Number(row.shipped_units),
        inTransitUnits:Number(row.in_transit_units),receivedUnits:Number(row.received_units),
        lostUnits:Number(row.lost_units),damagedUnits:Number(row.damaged_units),products:row.products},
      `/transfers/${row.id}`);
    });
    const answer=rows.length===1?`${rows[0].transfer} is ${rows[0].status.toLowerCase().replace(/_/g,' ')}: `+
      `${rows[0].heldAtSource} held at ${rows[0].source}, ${rows[0].departedUnits} departed, `+
      `${rows[0].inTransitUnits} in transit, ${rows[0].receivedUnits} received at ${rows[0].destination}.`:
      rows.length?`${rows.length} tracked transfers matched; ${rows.reduce((sum,row)=>sum+row.inTransitUnits,0)} units are in transit.`:
        'No tracked inventory transfer matched that request.';
    return {answer,rows,columns:['transfer','status','source','destination','requestedUnits',
      'heldAtSource','pickedUnits','departedUnits','inTransitUnits','receivedUnits',
      'lostUnits','damagedUnits','products']};
  }
  if(request.view==='customer_returns'){
    const rows=(await database.query(`SELECT r.id,r.return_number,r.status,r.resolution,
      so.order_number,c.name AS customer,q.name AS quarantine_location,
      COALESCE(lines.authorized_units,0) AS authorized_units,
      COALESCE(lines.received_units,0) AS received_units,
      COALESCE(lines.restocked_units,0) AS restocked_units,
      COALESCE(lines.scrapped_units,0) AS scrapped_units,
      COALESCE(lines.repair_units,0) AS repair_units,
      refund.destination AS refund_destination,
      COALESCE(refund.revenue_minor,0)+COALESCE(refund.tax_minor,0) AS refund_minor,
      so.currency
      FROM customer_returns r
      JOIN sales_orders so ON so.id=r.sales_order_id AND so.workspace_id=r.workspace_id
      JOIN customers c ON c.id=so.customer_id AND c.workspace_id=r.workspace_id
      JOIN locations q ON q.id=r.quarantine_location_id AND q.workspace_id=r.workspace_id
      LEFT JOIN accounting_sale_refunds refund ON refund.id=r.refund_id AND refund.workspace_id=r.workspace_id
      LEFT JOIN LATERAL (SELECT SUM(quantity_authorized) AS authorized_units,
        SUM(quantity_received) AS received_units,SUM(quantity_restocked) AS restocked_units,
        SUM(quantity_scrapped) AS scrapped_units,SUM(quantity_repair) AS repair_units
        FROM customer_return_lines WHERE workspace_id=r.workspace_id AND customer_return_id=r.id) lines ON true
      WHERE r.workspace_id=$1 AND ($2::text IS NULL OR r.return_number ILIKE '%'||$2||'%'
        OR so.order_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%'
        OR r.status ILIKE '%'||$2||'%') ORDER BY r.created_at DESC LIMIT 100`,
    [ctx.workspaceId,search])).rows.map((row)=>evidenceRow({return:row.return_number,
      status:row.status,resolution:row.resolution,customer:row.customer,order:row.order_number,
      quarantineLocation:row.quarantine_location,authorizedUnits:Number(row.authorized_units),
      physicallyReceivedUnits:Number(row.received_units),restockedUnits:Number(row.restocked_units),
      scrappedUnits:Number(row.scrapped_units),repairUnits:Number(row.repair_units),
      refundDestination:row.refund_destination||null,
      postedRefundOrCredit:row.refund_destination?pricing.formatMinor(Number(row.refund_minor),row.currency):null,
      postedRefundOrCreditMinor:row.refund_destination?Number(row.refund_minor):null,currency:row.currency,
      cashReturned:row.refund_destination==='CASH',
      unpaidInvoiceCredited:row.refund_destination==='AR'},`/returns/${row.id}`));
    const answer=rows.length===1?`${rows[0].return} is ${rows[0].status.toLowerCase().replace(/_/g,' ')}: `+
      `${rows[0].authorizedUnits} authorized, ${rows[0].physicallyReceivedUnits} physically received, `+
      `${rows[0].restockedUnits} restocked. `+
      (rows[0].refundDestination==='CASH'?`${rows[0].postedRefundOrCredit} cash refund recorded.`:
        rows[0].refundDestination==='AR'?`${rows[0].postedRefundOrCredit} unpaid-invoice credit recorded; no cash returned.`:
          'No refund or invoice credit posted.'):
      rows.length?`${rows.length} customer returns matched.`:'No customer return matched that request.';
    return {answer,rows,columns:['return','status','resolution','customer','order',
      'quarantineLocation','authorizedUnits','physicallyReceivedUnits','restockedUnits',
      'scrappedUnits','repairUnits','refundDestination','postedRefundOrCredit','currency',
      'cashReturned','unpaidInvoiceCredited']};
  }
  if(request.view==='purchase_orders'){
    const result=await database.query(`SELECT COUNT(*) OVER() AS total_matches,po.id,po.po_number,po.status,po.currency,s.name AS supplier,
      COALESCE(SUM(pol.quantity_units),0) AS ordered_units,
      COALESCE(SUM(pol.quantity_received_units),0) AS received_units,
      COALESCE(SUM(pol.quantity_units-pol.quantity_received_units),0) AS outstanding_units,
      COALESCE(SUM(pol.line_total),0) AS total_amount,
      COUNT(pol.id) FILTER (WHERE pol.unit_cost IS NULL) AS unpriced_lines,
      COALESCE(bills.invoice_count,0) AS invoice_count,
      COALESCE(bills.disputed_count,0) AS disputed_count,
      COALESCE(bills.invoice_documents_minor,0) AS invoice_documents_minor,
      COALESCE(bills.posted_payable_minor,0) AS posted_payable_minor,
      bills.invoice_documents,
      (SELECT r.received_at FROM purchase_order_receipts r WHERE r.workspace_id=po.workspace_id
        AND r.purchase_order_id=po.id ORDER BY r.received_at DESC,r.id DESC LIMIT 1) AS last_received_at
      FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id AND s.workspace_id=po.workspace_id
      LEFT JOIN purchase_order_lines pol ON pol.purchase_order_id=po.id AND pol.workspace_id=po.workspace_id
      LEFT JOIN LATERAL (SELECT COUNT(*)::int AS invoice_count,
        COUNT(*) FILTER (WHERE status='DISPUTED')::int AS disputed_count,
        SUM(total_minor) AS invoice_documents_minor,
        SUM(CASE WHEN status IN ('OPEN','PARTIALLY_PAID') THEN balance_minor ELSE 0 END) AS posted_payable_minor,
        (SELECT JSONB_AGG(JSONB_BUILD_OBJECT('number',latest.supplier_invoice_number,
          'status',latest.status,'match',latest.match_status,'total',latest.total_minor,
          'owed',latest.balance_minor,'exceptions',latest.exception_detail::jsonb->'differences'))
          FROM (SELECT supplier_invoice_number,status,match_status,total_minor,balance_minor,exception_detail
            FROM accounting_supplier_bills WHERE workspace_id=po.workspace_id
              AND purchase_order_id=po.id AND status<>'VOID'
            ORDER BY created_at DESC,id DESC LIMIT 10) latest) AS invoice_documents
        FROM accounting_supplier_bills bill WHERE bill.workspace_id=po.workspace_id
          AND bill.purchase_order_id=po.id AND bill.status<>'VOID') bills ON true
      WHERE po.workspace_id=$1 AND ($2::text IS NULL OR po.po_number ILIKE '%'||$2||'%' OR s.name ILIKE '%'||$2||'%'
        OR po.status ILIKE '%'||$2||'%') GROUP BY po.id,s.name,bills.invoice_count,bills.disputed_count,
        bills.invoice_documents_minor,bills.posted_payable_minor,bills.invoice_documents
      ORDER BY po.created_at DESC,po.id LIMIT 100`,
    [ctx.workspaceId,search]);
    const openStatuses=require('../purchasing/position').OPEN_STATUSES;
    const rows=result.rows.map((row)=>{
      const outstandingUnits=Number(row.outstanding_units),isOpen=openStatuses.includes(row.status)&&outstandingUnits>0;
      const documents=Array.isArray(row.invoice_documents)?row.invoice_documents:[];
      const invoiceDocuments=documents.map((invoice)=>{
        const exceptions=Array.isArray(invoice.exceptions)?invoice.exceptions.map((entry)=>entry.kind).filter(Boolean):[];
        return `${invoice.number||'Unnumbered invoice'} ${String(invoice.status).toLowerCase()} `+
          `${pricing.formatMinor(Number(invoice.total),row.currency)} document, `+
          `${pricing.formatMinor(Number(invoice.owed),row.currency)} balance`+
          (exceptions.length?`; exceptions: ${exceptions.join(', ')}`:'');
      });
      return evidenceRow({order:row.po_number,status:row.status,supplier:row.supplier,
      orderedUnits:Number(row.ordered_units),receivedUnits:Number(row.received_units),
      lastReceivedAt:Number(row.received_units)>0?row.last_received_at||null:null,
      outstandingUnits,isOpen,incomingUnits:isOpen?outstandingUnits:0,currency:row.currency,
      total:Number(row.unpriced_lines)?null:pricing.formatMinor(Math.round(Number(row.total_amount)*100),row.currency),
      unpricedLines:Number(row.unpriced_lines),invoiceCount:Number(row.invoice_count),
      disputedInvoiceCount:Number(row.disputed_count),
      invoiceDocumentsReceived:pricing.formatMinor(Number(row.invoice_documents_minor),row.currency),
      postedPayable:pricing.formatMinor(Number(row.posted_payable_minor),row.currency),
      invoiceDocuments,invoiceDocumentsTruncated:Number(row.invoice_count)>invoiceDocuments.length},
      `/purchasing/orders/${row.id}`);
    });
    // The day of the latest delivery, in the business's own time zone, as the purchase order page shows it.
    let lastReceived='';const receivedAt=rows.length===1?rows[0].lastReceivedAt:null;
    if(receivedAt&&!Number.isNaN(Date.parse(receivedAt))){
      const timeZone=/^\d{4}-\d{2}-\d{2}$/.test(receivedAt)?'UTC':(await require('../lib/business-time').forWorkspace(database,ctx.workspaceId)).timeZone;
      lastReceived=` (last on ${new Intl.DateTimeFormat('en-US',{timeZone,month:'short',day:'numeric',year:'numeric'}).format(new Date(receivedAt))})`;
    }
    const answer=rows.length===1?`${rows[0].order} is ${rows[0].status.toLowerCase().replace(/_/g,' ')}: `+
      `${rows[0].orderedUnits} planned, ${rows[0].receivedUnits} received${lastReceived}, ${rows[0].incomingUnits} still expected on an open order; `+
      `total ${rows[0].total===null?'not fully priced':rows[0].total}; `+
      `${rows[0].invoiceCount} supplier invoice${rows[0].invoiceCount===1?'':'s'} recorded, `+
      `${rows[0].postedPayable} posted payable.`:
      rows.length?`${rows.length} purchase orders shown; ${rows.filter(row=>row.isOpen).length} are open with `+
        `${rows.reduce((sum,row)=>sum+row.incomingUnits,0).toLocaleString('en-US')} units still expected. Draft and cancelled quantities are not incoming stock.`:
        'No purchase order matched that request.';
    return {answer,rows,columns:['order','status','supplier','orderedUnits','receivedUnits','lastReceivedAt',
      'outstandingUnits','isOpen','incomingUnits','total','currency','unpricedLines','invoiceCount','disputedInvoiceCount',
      'invoiceDocumentsReceived','postedPayable','invoiceDocuments','invoiceDocumentsTruncated'],
      extent:{rowKind:'records',returnedRows:rows.length,totalRows:result.rows.length?Number(result.rows[0].total_matches):0,
        complete:!result.rows.length||Number(result.rows[0].total_matches)===rows.length}};
  }
  if(request.view==='sales_orders'){
    const history=await require('../commercial/agent-history').access(database,ctx.workspaceId);
    const result=await database.query(`SELECT COUNT(*) OVER() AS total_matches,so.id,so.order_number,so.status,so.currency,so.reference,c.name AS customer,
      COALESCE(lines.ordered_units,0) AS ordered_units,
      COALESCE(lines.fulfilled_units,0) AS fulfilled_units,
      COALESCE(lines.line_count,0) AS line_count,
      COALESCE(so.pricing_total_minor,COALESCE(lines.order_total_minor,0)-COALESCE(so.discount_minor,0)+COALESCE(so.tax_minor,0)+COALESCE(so.charges_minor,0)) AS order_total_minor,
      COALESCE(so.priced_subtotal_minor,lines.order_total_minor,0) AS subtotal_minor,
      so.discount_minor,so.tax_minor,so.charges_minor,so.delivery_method,so.ship_to_address,
      COALESCE(pricing.quote->'charges','[]'::jsonb) AS order_charges,
      COALESCE(lines.line_items_json,'[]'::json) AS line_items_json,
      COALESCE(lines.ordered_units,0)-COALESCE(lines.fulfilled_units,0) AS open_units,
      COALESCE(held.units,0) AS held_units,COALESCE(invoices.invoice_count,0) AS invoice_count,
      COALESCE(invoices.invoiced_minor,0) AS invoiced_minor,
      COALESCE(invoices.outstanding_minor,0) AS outstanding_minor,
      COALESCE(payments.paid_minor,0) AS paid_minor,
      COALESCE(posted.revenue_minor,0) AS posted_revenue_minor,
      COALESCE(posted.cogs_minor,0) AS posted_cogs_minor,
      COALESCE(shipments.shipment_count,0) AS shipment_count,COALESCE(shipments.details,'[]'::json) AS shipment_details
      FROM sales_orders so JOIN customers c ON c.id=so.customer_id AND c.workspace_id=so.workspace_id
      LEFT JOIN stockchief_runtime.pricing_order_snapshots pricing ON pricing.workspace_id=so.workspace_id
        AND pricing.sales_order_id=so.id AND pricing.id=so.pricing_quote_id
      LEFT JOIN LATERAL (SELECT SUM(sol.quantity_ordered) AS ordered_units,
        SUM(sol.quantity_fulfilled) AS fulfilled_units,COUNT(*)::int AS line_count,
        SUM(sol.quantity_ordered*sol.unit_price_minor) AS order_total_minor,
        JSON_AGG(JSON_BUILD_OBJECT('sku',sku.code,'product',item.name,
          'quantity',sol.quantity_ordered,'unitPriceMinor',sol.unit_price_minor,
          'lineTotalMinor',sol.quantity_ordered*sol.unit_price_minor,'lineDiscountMinor',COALESCE((sol.pricing_snapshot->>'discountMinor')::bigint,0),'lineTaxMinor',COALESCE((sol.pricing_snapshot->>'taxMinor')::bigint,0),'lineNetTotalMinor',COALESCE((sol.pricing_snapshot->>'totalMinor')::bigint,sol.quantity_ordered*sol.unit_price_minor)) ORDER BY sol.id) AS line_items_json
        FROM sales_order_lines sol
        JOIN skus sku ON sku.id=sol.sku_id AND sku.workspace_id=sol.workspace_id
        JOIN items item ON item.id=sku.item_id AND item.workspace_id=sku.workspace_id
        WHERE sol.workspace_id=so.workspace_id AND sol.sales_order_id=so.id) lines ON true
      LEFT JOIN LATERAL (SELECT SUM(a.quantity) AS units FROM sales_order_allocations a
        JOIN sales_order_lines sol ON sol.id=a.sales_order_line_id AND sol.workspace_id=a.workspace_id
        WHERE a.workspace_id=so.workspace_id AND sol.sales_order_id=so.id) held ON true
      LEFT JOIN LATERAL (SELECT COUNT(*)::int AS invoice_count,SUM(total_minor) AS invoiced_minor,
        SUM(balance_minor) AS outstanding_minor FROM accounting_customer_invoices
        WHERE workspace_id=so.workspace_id AND sales_order_id=so.id
          AND status IN ('OPEN','PARTIALLY_PAID','PAID')) invoices ON true
      LEFT JOIN LATERAL (SELECT SUM(a.amount_minor) AS paid_minor
        FROM accounting_payment_allocations a
        JOIN accounting_customer_invoices inv ON inv.id=a.customer_invoice_id AND inv.workspace_id=a.workspace_id
        JOIN accounting_payments pay ON pay.id=a.payment_id AND pay.workspace_id=a.workspace_id
        WHERE a.workspace_id=so.workspace_id AND inv.sales_order_id=so.id AND pay.status='POSTED') payments ON true
      LEFT JOIN LATERAL (SELECT
        SUM(CASE WHEN acct.system_key='SALES_REVENUE' THEN line.credit_minor-line.debit_minor ELSE 0 END) AS revenue_minor,
        SUM(CASE WHEN acct.system_key='COST_OF_GOODS_SOLD' THEN line.debit_minor-line.credit_minor ELSE 0 END) AS cogs_minor
        FROM accounting_journal_entries entry
        JOIN accounting_journal_lines line ON line.entry_id=entry.id AND line.workspace_id=entry.workspace_id
        JOIN accounting_accounts acct ON acct.id=line.account_id AND acct.workspace_id=line.workspace_id
        WHERE entry.workspace_id=so.workspace_id AND entry.source_record_type='sales_order'
          AND entry.source_record_id=so.id AND entry.source_type='sale_fulfillment'
          AND entry.status='POSTED') posted ON true
      LEFT JOIN LATERAL (SELECT COALESCE(MAX(batch.total_matches),0)::int AS shipment_count,
        JSON_AGG(JSON_BUILD_OBJECT('shipment',batch.shipment_number,'status',batch.status,'handover',batch.handover,
          'handedOver',batch.status IN ('SHIPPED','DELIVERED'),'carrier',batch.carrier,'tracking',batch.tracking_number,
          'shippedAt',batch.shipped_at,'deliveredAt',batch.delivered_at,'href','/fulfilment/'||batch.id)
          ORDER BY batch.created_at,batch.id) AS details
        FROM (SELECT shipment.*,COUNT(*) OVER() AS total_matches FROM sales_shipments shipment
          WHERE workspace_id=so.workspace_id AND sales_order_id=so.id ORDER BY created_at,id LIMIT 20) batch) shipments ON true
      WHERE so.workspace_id=$1 AND ($3::text IS NULL OR so.order_date >= $3) AND ($2::text IS NULL OR so.order_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%'
        OR so.status ILIKE '%'||$2||'%' OR COALESCE(so.reference,'') ILIKE '%'||$2||'%') ORDER BY so.created_at DESC,so.id LIMIT 100`,
    [ctx.workspaceId,search,history.salesFrom]);
    const rows=result.rows.map((row)=>evidenceRow({order:row.order_number,status:row.status,customer:row.customer,reference:row.reference,
      orderedUnits:Number(row.ordered_units),heldUnits:Number(row.held_units),
      fulfilledUnits:Number(row.fulfilled_units),openUnits:Number(row.open_units),
      lineCount:Number(row.line_count),orderTotal:pricing.formatMinor(Number(row.order_total_minor),row.currency),
      orderTotalMinor:Number(row.order_total_minor),currency:row.currency,
      subtotalMinor:Number(row.subtotal_minor),discountMinor:Number(row.discount_minor||0),
      taxMinor:Number(row.tax_minor||0),chargesMinor:Number(row.charges_minor||0),
      subtotal:pricing.formatMinor(Number(row.subtotal_minor),row.currency),
      discount:pricing.formatMinor(Number(row.discount_minor||0),row.currency),
      tax:pricing.formatMinor(Number(row.tax_minor||0),row.currency),
      charges:pricing.formatMinor(Number(row.charges_minor||0),row.currency),
      chargeDetails:row.order_charges,deliveryMethod:row.delivery_method,shippingAddress:row.ship_to_address||null,
      lineItems:(Array.isArray(row.line_items_json)?row.line_items_json:[]).map((line)=>
        `${line.quantity} × ${line.sku} ${line.product} at ${pricing.formatMinor(Number(line.unitPriceMinor),row.currency)} each = `+
        pricing.formatMinor(Number(line.lineTotalMinor),row.currency)).join('; '),
      invoiceCount:Number(row.invoice_count),invoiced:pricing.formatMinor(Number(row.invoiced_minor),row.currency),
      paid:pricing.formatMinor(Number(row.paid_minor),row.currency),
      outstanding:pricing.formatMinor(Number(row.outstanding_minor),row.currency),
      postedRevenue:pricing.formatMinor(Number(row.posted_revenue_minor),row.currency),
      postedProductCost:pricing.formatMinor(Number(row.posted_cogs_minor),row.currency),
      postedGrossProfit:pricing.formatMinor(Number(row.posted_revenue_minor)-Number(row.posted_cogs_minor),row.currency),
      invoicedMinor:Number(row.invoiced_minor),paidMinor:Number(row.paid_minor),outstandingMinor:Number(row.outstanding_minor),
      postedRevenueMinor:Number(row.posted_revenue_minor),postedProductCostMinor:Number(row.posted_cogs_minor),
      postedGrossProfitMinor:Number(row.posted_revenue_minor)-Number(row.posted_cogs_minor),
      shipments:Number(row.shipment_count),shipmentDetails:row.shipment_details,
      shipmentProgress:row.shipment_details.map(s=>`${s.shipment}: ${s.status.toLowerCase().replace(/_/g,' ')}${s.handedOver&&s.handover?' · '+s.handover.toLowerCase().replace(/_/g,' '):''}`).join('; ')||'No shipment recorded',
      shipmentDetailsComplete:Number(row.shipment_count)<=row.shipment_details.length},`/orders/${row.id}`));
    return {answer:summarizeCustomerOrders(rows,search),
      rows,columns:['order','status','customer','lineCount','lineItems','subtotal','discount','tax','charges','chargeDetails','orderTotal','currency','deliveryMethod','shippingAddress',
        'orderedUnits','heldUnits','fulfilledUnits','openUnits',
        'invoiceCount','invoiced','paid','outstanding','postedRevenue','postedProductCost',
        'postedGrossProfit','shipments','shipmentProgress','reference'],
      extent:{returnedRows:rows.length,totalRows:result.rows.length?Number(result.rows[0].total_matches):0,
        complete:!result.rows.length||Number(result.rows[0].total_matches)===rows.length}};
  }
  if(['suppliers','customers'].includes(request.view)){
    const supplier=request.view==='suppliers';
    const table=supplier?'suppliers':'customers';
    const state=supplier?"status='active'":"record_state<>'ARCHIVED'";
    const offset=Number(request.offset??0);if(!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new ValidationError('Choose a valid directory page offset.');
    const fields=supplier?'currency,payment_terms,default_lead_time_days,minimum_order_amount':'company,shipping_address,record_state';
    const result=await database.query(`WITH scoped AS (SELECT id,name,email,phone,${fields} FROM ${table} WHERE workspace_id=$1 AND ${state}
      AND ($2::text IS NULL OR name ILIKE '%'||$2||'%' OR COALESCE(email,'') ILIKE '%'||$2||'%')),
      coverage AS (SELECT COUNT(*)::int AS total_matches FROM scoped),
      page AS (SELECT * FROM scoped ORDER BY name,id LIMIT 100 OFFSET $3)
      SELECT page.*,coverage.total_matches${supplier?',(SELECT COUNT(*)::int FROM supplier_items link JOIN skus sku ON sku.id=link.sku_id AND sku.workspace_id=link.workspace_id JOIN items product ON product.id=sku.item_id AND product.workspace_id=link.workspace_id WHERE link.workspace_id=$1 AND link.supplier_id=page.id AND link.is_active=1) AS active_product_links,(SELECT COUNT(*)::int FROM supplier_items link JOIN skus sku ON sku.id=link.sku_id AND sku.workspace_id=link.workspace_id JOIN items product ON product.id=sku.item_id AND product.workspace_id=link.workspace_id WHERE link.workspace_id=$1 AND link.supplier_id=page.id) AS total_product_links':''}
      FROM coverage LEFT JOIN page ON true ORDER BY page.name,page.id`,[ctx.workspaceId,search,offset]);
    const total=Number(result.rows[0].total_matches),rows=result.rows.filter(row=>row.id).map((row)=>evidenceRow({id:row.id,name:row.name,email:row.email || 'Not recorded',phone:row.phone || 'Not recorded',
      ...(supplier?{currency:row.currency,paymentTerms:row.payment_terms||null,
        defaultLeadTimeDays:row.default_lead_time_days===null?null:Number(row.default_lead_time_days),
        minimumOrderAmount:row.minimum_order_amount===null?null:String(row.minimum_order_amount),totalProductLinks:Number(row.total_product_links),activeProductLinks:Number(row.active_product_links)}:
        {company:row.company||null,shippingAddress:row.shipping_address||null,recordState:row.record_state})},
      supplier?`/suppliers/${row.id}`:`/sales/customers/${row.id}`));
    return {answer:rows.length?`${rows.length} ${supplier?'supplier':'customer'}${rows.length===1?'':'s'} matched.`:
      `No ${supplier?'supplier':'customer'} matched that request.`,rows,columns:['name','email','phone',...(supplier?['currency','paymentTerms','defaultLeadTimeDays','minimumOrderAmount','totalProductLinks','activeProductLinks']:['company','shippingAddress','recordState'])],
      extent:{returnedRows:rows.length,totalRows:total,offset,nextOffset:offset+rows.length<total?offset+rows.length:null,
        complete:offset===0&&total===rows.length,
        scope:supplier?'Active suppliers matching the supplied search.':'Non-archived customers matching the supplied search.'},
      scope:{includesInactive:false,recordState:supplier?'active':'non_archived'}};
  }
  if(request.view==='shipping'){
    const rows=(await database.query(`SELECT sh.id,sh.shipment_number,sh.status,sh.handover,sh.carrier,sh.tracking_number,sh.shipped_at,sh.delivered_at,so.order_number
      FROM sales_shipments sh JOIN sales_orders so ON so.id=sh.sales_order_id AND so.workspace_id=sh.workspace_id WHERE sh.workspace_id=$1
      AND ($2::text IS NULL OR sh.shipment_number ILIKE '%'||$2||'%' OR COALESCE(sh.tracking_number,'') ILIKE '%'||$2||'%'
        OR so.order_number ILIKE '%'||$2||'%' OR sh.status ILIKE '%'||$2||'%') ORDER BY sh.created_at DESC LIMIT 100`,
    [ctx.workspaceId,search])).rows.map((row)=>evidenceRow({shipment:row.shipment_number,order:row.order_number,status:row.status,
      handover:row.handover,handedOver:['SHIPPED','DELIVERED'].includes(row.status),shippedAt:row.shipped_at,deliveredAt:row.delivered_at,
      carrier:row.carrier || 'Not chosen',tracking:row.tracking_number || 'Not assigned'},`/fulfilment/${row.id}`));
    return {answer:rows.length?`${rows.length} shipment${rows.length===1?'':'s'} matched.`:'No shipment matched that request.',
      rows,columns:['shipment','order','status','handover','handedOver','carrier','tracking']};
  }
  if(request.view==='connections'){
    const result=await require('../connections/postgres-inspection').inspect(database,ctx,{search}),rows=result.rows;
    const unhealthy=rows.filter((row)=>row.status!=='connected').length;
    return {...result,answer:rows.length?`${rows.length-unhealthy} of ${rows.length} returned connection${rows.length===1?' is':'s are'} connected. Saved setup details and granted capabilities are separate from verified provider access and posting authority.`:
      'No connections matched this scope.',columns:['name','provider','status','health','lastSynced','error']};
  }
  if(request.view==='accounting'){
    if(search==='profit_change')return explainProfitChange(database,ctx);
    if(search==='profit_and_loss'){
      const report=await accountingReports.profitAndLoss(database,ctx.workspaceId);
      const money=(minor)=>pricing.formatMinor(Number(minor||0),report.currency);
      const result=Number(report.netIncomeMinor);
      const recorded=Number(report.revenueMinor)||Number(report.cogsMinor)||Number(report.operatingExpenseMinor);
      const outcome=result<0?`Recorded activity shows a net loss of ${money(Math.abs(result))} this month.`:
        result>0?`Recorded activity shows net income of ${money(result)} this month.`:
          recorded?'Recorded income and expenses net to zero so far this month.':
            'No income or expenses are recorded in StockChief for this month.';
      const rows=[
        {measure:'Revenue',value:money(report.revenueMinor),amountMinor:Number(report.revenueMinor),currency:report.currency},
        {measure:'Cost of goods sold',value:money(report.cogsMinor),amountMinor:Number(report.cogsMinor),currency:report.currency},
        ...(report.stockCountMinor?[{measure:'Stock count gains / losses',value:money(report.stockCountMinor),amountMinor:Number(report.stockCountMinor),currency:report.currency}]:[]),
        {measure:'Operating expenses',value:money(report.operatingExpenseMinor),amountMinor:Number(report.operatingExpenseMinor),currency:report.currency},
        {measure:'Net income',value:money(report.netIncomeMinor),amountMinor:Number(report.netIncomeMinor),currency:report.currency},
      ];
      return {answer:`${outcome} Revenue is ${money(report.revenueMinor)}, cost of goods sold is ${money(report.cogsMinor)}, ${report.stockCountMinor?`stock count gains / losses are ${money(report.stockCountMinor)}, `:''}and operating expenses are ${money(report.operatingExpenseMinor)} for ${report.from} through ${report.to}.`,
        rows,columns:['measure','value','currency']};
    }
    if(request.timeframe&&!['all_time','today','month_to_date','previous_month','last_30_days'].includes(request.timeframe))
      return {status:'CLARIFY',answer:'Which supported posting-date period should I check?',rows:[],columns:[]};
    const period=request.timeframe&&request.timeframe!=='all_time'?salesPeriod(request.timeframe):null;
    const result=(await database.query(`WITH scoped AS (
      SELECT id,status FROM accounting_journal_entries WHERE workspace_id=$1
        AND ($2::text IS NULL OR posting_date BETWEEN $2 AND $3)
      ), states AS (SELECT status,COUNT(*) AS count FROM scoped GROUP BY status
      ), posted AS (SELECT id FROM scoped WHERE status='POSTED'
      ), totals AS (
      SELECT l.currency,SUM(l.debit_minor) AS debits,SUM(l.credit_minor) AS credits
      FROM posted e JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=$1
      GROUP BY l.currency)
      SELECT (SELECT count(*) FROM posted) AS posted,(SELECT count(*) FROM scoped) AS total,
        (SELECT jsonb_build_object('configured',true,'enabled',enabled=1,'baseCurrency',base_currency,
          'costingMethod',costing_method,'startDate',accounting_start_date) FROM accounting_settings WHERE workspace_id=$1) AS configuration,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('status',status,'count',count) ORDER BY status) FROM states),'[]'::jsonb) AS states,
        COALESCE(jsonb_agg(jsonb_build_object('currency',currency,'debits',debits,'credits',credits)
          ORDER BY currency) FILTER(WHERE currency IS NOT NULL),'[]'::jsonb) AS totals FROM totals`,
    [ctx.workspaceId,period?.from||null,period?.to||null])).rows[0];
    const totals=result.totals.map(row=>{
      const debits=Number(row.debits),credits=Number(row.credits);
      if(!Number.isSafeInteger(debits)||!Number.isSafeInteger(credits))throw new InvariantError('Journal totals exceed exact supported precision.');
      return {...row,debits,credits};
    });
    // Counts and money must not share an unlabelled numeric value. Preserve
    // exact minor-unit amounts separately; display currency with canonical
    // formatting and never add amounts from different currencies together.
    const stateCounts=Object.fromEntries(result.states.map(row=>[row.status,Number(row.count)]));
    const rows=[{measure:'Posted journal entries',value:Number(result.posted),unit:'entries',amountMinor:null,currency:null},
      ...result.states.filter(row=>row.status!=='POSTED').map(row=>({measure:`${row.status} journal entries`,state:row.status,value:Number(row.count),unit:'entries',amountMinor:null,currency:null})),
      ...totals.flatMap(row=>[{measure:'Debits',value:pricing.formatMinor(row.debits,row.currency),unit:'money',amountMinor:row.debits,currency:row.currency},
        {measure:'Credits',value:pricing.formatMinor(row.credits,row.currency),unit:'money',amountMinor:row.credits,currency:row.currency}])];
    const amounts=totals.map(row=>`${row.currency}: debits ${pricing.formatMinor(row.debits,row.currency)}, credits ${pricing.formatMinor(row.credits,row.currency)}.`).join(' ');
    const states=result.states.map(row=>`${row.status}: ${Number(row.count).toLocaleString('en-US')}`).join(', ')||'none';
    // Reuse the canonical balance-sheet engine for current book balances.
    // A journal's gross debits/credits are not its cash or account balances.
    // Report entitlement still applies; journal visibility never grants it.
    let position={available:false,reason:'Accounting has not been configured.'};
    if(result.configuration?.enabled){
      try{
        const balance=await accountingReports.balanceSheet(database,ctx.workspaceId,period?{asOf:period.to}:{});
        const cashMinor=balance.assets.filter(account=>account.subtype==='CASH').reduce((sum,account)=>sum+account.net_minor,0);
        if(!Number.isSafeInteger(cashMinor))throw new InvariantError('Cash balance exceeds exact supported precision.');
        position={available:true,asOf:balance.asOf,currency:balance.currency,cashMinor,
          cash:pricing.formatMinor(cashMinor,balance.currency),cashScope:'Posted cash-account balances; not bank-verified available funds',
          assetMinor:balance.assetMinor,liabilityMinor:balance.liabilityMinor,equityMinor:balance.postedEquityMinor,
          currentEarningsMinor:balance.currentEarningsMinor,balanced:balance.balanced,
          accounts:[...balance.assets,...balance.liabilities,...balance.equities].map(account=>({
            code:account.code,name:account.name,type:account.account_type,subtype:account.subtype,
            normalBalance:account.normal_balance,netMinor:account.net_minor,currency:balance.currency}))};
      }catch(error){if(error.code!=='entitlement_required')throw error;position={available:false,reason:'The current plan does not permit accounting reports.'};}
    }
    let bankReconciliation;
    try{bankReconciliation=await require('../accounting/postgres-banking').inspect(database,ctx);}
    catch(error){if(error.code!=='forbidden')throw error;bankReconciliation={available:false,reason:'Accounting visibility is not granted.'};}
    return {answer:`The posted journal contains ${Number(result.posted).toLocaleString('en-US')} entries${period?` for ${period.from} through ${period.to}`:''}. Complete entry-state counts: ${states}. States absent from these scoped records have zero entries; this does not establish which additional states the application supports. Posted debits and credits are ${totals.every(row=>row.debits===row.credits)?'balanced':'not balanced'} within each recorded currency. ${amounts}`.trim(),
      rows,columns:['measure','value','currency'],position,bankReconciliation,handoff:{href:'/money',label:'Open Money'},configuration:result.configuration||{configured:false,enabled:false,baseCurrency:null,costingMethod:null,startDate:null},entryStates:{complete:true,total:Number(result.total),counts:stateCounts,
        scope:period?{postingDateFrom:period.from,postingDateTo:period.to}:{timeframe:'all_time'},monetaryScope:'POSTED only, separated by currency'}};
  }
  if(request.view==='payments'){
    if(request.timeframe&&!['all_time','today','month_to_date','previous_month','last_30_days'].includes(request.timeframe))
      return {status:'CLARIFY',answer:'Which supported payment-date period should I check?',rows:[],columns:[]};
    const period=request.timeframe&&request.timeframe!=='all_time'?salesPeriod(request.timeframe):null;
    const rows=(await database.query(`SELECT p.id,p.payment_number,p.direction,p.amount_minor,p.currency,p.status,p.payment_date,p.method,p.reference,
      COALESCE(c.name,s.name,'Unassigned') AS party,COALESCE(a.documents,'[]'::jsonb) AS allocations FROM accounting_payments p
      LEFT JOIN customers c ON c.id=p.customer_id AND c.workspace_id=p.workspace_id LEFT JOIN suppliers s ON s.id=p.supplier_id AND s.workspace_id=p.workspace_id
      LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('document',COALESCE(i.invoice_number,b.bill_number),
        'kind',CASE WHEN a.customer_invoice_id IS NOT NULL THEN 'customer_invoice' ELSE 'supplier_bill' END,
        'amountMinor',a.amount_minor,'currency',p.currency) ORDER BY a.id) AS documents
        FROM accounting_payment_allocations a
        LEFT JOIN accounting_customer_invoices i ON i.workspace_id=a.workspace_id AND i.id=a.customer_invoice_id
        LEFT JOIN accounting_supplier_bills b ON b.workspace_id=a.workspace_id AND b.id=a.supplier_bill_id
        WHERE a.workspace_id=p.workspace_id AND a.payment_id=p.id) a ON true
      WHERE p.workspace_id=$1 AND ($2::text IS NULL OR COALESCE(c.name,s.name,'') ILIKE '%'||$2||'%'
        OR p.status ILIKE '%'||$2||'%' OR p.payment_number ILIKE '%'||$2||'%'
        OR COALESCE(p.reference,'') ILIKE '%'||$2||'%') AND ($3::text IS NULL OR p.payment_date BETWEEN $3 AND $4)
        ORDER BY p.payment_date DESC,p.created_at DESC LIMIT 100`,
    [ctx.workspaceId,search,period?.from||null,period?.to||null])).rows.map((row)=>evidenceRow({party:row.party,direction:row.direction,status:row.status,
      amount:pricing.formatMinor(Number(row.amount_minor),row.currency),amountMinor:Number(row.amount_minor),currency:row.currency,date:row.payment_date,
      receipt:row.payment_number,method:row.method,reference:row.reference,allocations:row.allocations,
      settles:row.allocations.map(a=>`${a.document||'Document unavailable'} · ${pricing.formatMinor(Number(a.amountMinor),a.currency)}`).join('; ')||'Unallocated'},`/accounting/payments/${row.id}`));
    return {answer:rows.length?`${rows.length} payment record${rows.length===1?'':'s'} matched.`:'No payment matched that request.',
      rows,columns:['party','direction','status','amount','currency','date','receipt','method','reference','settles'],
      scope:{basis:'payment_date',from:period?.from||null,to:period?.to||null}};
  }
  if(['payables','receivables'].includes(request.view)){
    const payable=request.view==='payables';const table=payable?'accounting_supplier_bills':'accounting_customer_invoices';
    const parties=payable?'suppliers':'customers';const partyKey=payable?'supplier_id':'customer_id';
    const documentColumn=payable?'bill_number':'invoice_number';const href=payable?'/accounting/payables':'/accounting/receivables';
    // Complete counts and currency totals share the same statement snapshot as
    // the bounded detail page. A page limit must never become a balance total.
    const snapshot=(await database.query(`WITH matched AS MATERIALIZED (
      SELECT d.id,d.${documentColumn} AS document,d.status,d.due_date,d.currency,
      d.balance_minor::text AS balance_minor,p.name AS party,d.created_at FROM ${table} d
      JOIN ${parties} p ON p.id=d.${partyKey} AND p.workspace_id=d.workspace_id
      WHERE d.workspace_id=$1 AND d.status IN ('OPEN','PARTIALLY_PAID') AND d.balance_minor>0
      AND ($2::text IS NULL OR p.name ILIKE '%'||$2||'%' OR d.${documentColumn} ILIKE '%'||$2||'%'))
      ${payable?`,disputed AS MATERIALIZED (SELECT d.id,d.bill_number,d.supplier_invoice_number,d.currency,p.name AS party,d.due_date,d.created_at
        FROM accounting_supplier_bills d JOIN suppliers p ON p.id=d.supplier_id AND p.workspace_id=d.workspace_id
        WHERE d.workspace_id=$1 AND d.status='DISPUTED' AND ($2::text IS NULL OR p.name ILIKE '%'||$2||'%'
         OR d.bill_number ILIKE '%'||$2||'%' OR COALESCE(d.supplier_invoice_number,'') ILIKE '%'||$2||'%'))`:''}
      SELECT (SELECT count(*)::int FROM matched) AS total,
       COALESCE((SELECT jsonb_agg(to_jsonb(detail)) FROM
        (SELECT * FROM matched ORDER BY COALESCE(due_date,'9999-12-31'),created_at DESC,id LIMIT 100) detail),'[]'::jsonb) AS records,
       COALESCE((SELECT jsonb_agg(to_jsonb(amount) ORDER BY currency) FROM
        (SELECT currency,count(*)::int AS documents,sum(balance_minor::bigint)::text AS balance_minor FROM matched GROUP BY currency) amount),'[]'::jsonb) AS totals,
       ${payable?'(SELECT count(*)::int FROM disputed)':'0::int'} AS disputed_total,
       ${payable?`COALESCE((SELECT jsonb_agg(to_jsonb(detail)) FROM
        (SELECT * FROM disputed ORDER BY created_at DESC,id LIMIT 100) detail),'[]'::jsonb)`:`'[]'::jsonb`} AS disputed_records`,[ctx.workspaceId,search])).rows[0];
    const exactMinor=value=>{const amount=Number(value);if(!Number.isSafeInteger(amount)||amount<0)throw new InvariantError('Recorded balance exceeds exact supported precision.');return amount;};
    const result={rows:snapshot.records};
    const postedRows=result.rows.map((row)=>evidenceRow({party:row.party,document:row.document,status:row.status,
      due:row.due_date||'Not set',balance:pricing.formatMinor(exactMinor(row.balance_minor),row.currency),
      balanceMinor:exactMinor(row.balance_minor),currency:row.currency},href));
    const disputed=snapshot.disputed_records;
    const disputedRows=disputed.map((row)=>
      evidenceRow({party:row.party,document:row.supplier_invoice_number||row.bill_number,
        status:'DISPUTED — not posted debt',due:row.due_date||'Not set',balance:'Excluded from payable',
        balanceMinor:null,currency:row.currency},href));
    const rows=[...postedRows,...disputedRows];
    const totalsByCurrency=snapshot.totals.map(row=>({currency:row.currency,documents:row.documents,balanceMinor:exactMinor(row.balance_minor),balance:pricing.formatMinor(exactMinor(row.balance_minor),row.currency)}));
    const totalText=totalsByCurrency.map(row=>`${row.balance} ${row.currency}`).join(' and '),postedCount=snapshot.total,disputedCount=snapshot.disputed_total;
    const noun=payable?'open supplier bill':'open customer invoice';
    const answer=(postedCount
      ?`${payable?'We currently owe suppliers':'Customers currently owe us'} ${totalText} across ${postedCount} ${noun}${postedCount===1?'':'s'}.`
      :payable?'We currently owe suppliers nothing on open bills.':'Customers currently owe us nothing on open invoices.')+
      (disputedCount?` ${disputedCount} disputed supplier invoice document${disputedCount===1?' is':'s are'} excluded from posted payables.`:'');
    return {answer,rows,columns:['party','document','status','due','balance','currency'],totalsByCurrency,
      totalsComplete:true,scope:{timeframe:'all_time',search:search||null,postedStatuses:['OPEN','PARTIALLY_PAID'],disputedExcludedFromBalances:true},
      extent:{rowKind:'documents',returnedRows:rows.length,totalRows:postedCount+disputedCount,complete:postedRows.length===postedCount&&disputedRows.length===disputedCount,
        postedDocuments:postedCount,disputedDocuments:disputedCount},handoff:{href,label:payable?'Open supplier bills':'Open customer invoices'}};
  }
  const sourceRows=(await database.query(`WITH committed AS (
      SELECT sol.sku_id,SUM(a.quantity) AS quantity FROM sales_order_allocations a
      JOIN sales_order_lines sol ON sol.id=a.sales_order_line_id WHERE a.workspace_id=$1 GROUP BY sol.sku_id
    ), purchase_incoming AS (
      SELECT pol.sku_id,SUM(pol.quantity_units-pol.quantity_received_units) AS quantity FROM purchase_order_lines pol
      JOIN purchase_orders po ON po.id=pol.purchase_order_id WHERE pol.workspace_id=$1
      AND po.status IN ('ORDERED','PARTIALLY_RECEIVED')
      AND coalesce(to_jsonb(po)->>'delivery_kind','WAREHOUSE')='WAREHOUSE'
      AND to_jsonb(pol)->>'supplier_supply_hold_id' IS NULL GROUP BY pol.sku_id
    ), transfer_incoming AS (
      SELECT tl.sku_id,
        SUM(CASE t.status WHEN 'REQUESTED' THEN tl.requested_quantity
          WHEN 'APPROVED' THEN tl.approved_quantity WHEN 'PICKED' THEN tl.picked_quantity
          ELSE 0 END) AS planned_quantity,
        SUM(CASE WHEN t.status IN ('SHIPPED','IN_TRANSIT','PARTIALLY_RECEIVED')
          THEN tl.shipped_quantity-tl.received_quantity-tl.lost_quantity-tl.damaged_quantity
          ELSE 0 END) AS in_transit_quantity
      FROM inventory_transfer_lines tl JOIN inventory_transfers t ON t.id=tl.transfer_id
      WHERE tl.workspace_id=$1 AND t.status IN ('REQUESTED','APPROVED','PICKED','SHIPPED','IN_TRANSIT','PARTIALLY_RECEIVED')
      GROUP BY tl.sku_id
    ), costed AS (
      SELECT sku_id,SUM(quantity_units) AS quantity FROM accounting_inventory_cost_balances
      WHERE workspace_id=$1 GROUP BY sku_id
    )
    SELECT COUNT(*) OVER() AS total_matches,i.id,i.name,i.tracking_mode,s.code,s.variant_label,COALESCE(SUM(b.on_hand),0) AS on_hand,
      COALESCE(c.quantity,0) AS committed,COALESCE(pi.quantity,0) AS incoming,
      COALESCE(pi.quantity,0) AS purchase_incoming,
      COALESCE(ti.planned_quantity,0) AS internal_transfer_planned,
      COALESCE(ti.in_transit_quantity,0) AS internal_transfer_in_transit,
      COALESCE(costed.quantity,0) AS costed_units,
      COALESCE(STRING_AGG(DISTINCT l.name, ', ') FILTER (WHERE b.on_hand<>0),'') AS locations
    FROM items i JOIN skus s ON s.item_id=i.id AND s.workspace_id=i.workspace_id AND s.is_active=1 LEFT JOIN balances b ON b.sku_id=s.id
    LEFT JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
    LEFT JOIN committed c ON c.sku_id=s.id
    LEFT JOIN purchase_incoming pi ON pi.sku_id=s.id
    LEFT JOIN transfer_incoming ti ON ti.sku_id=s.id
    LEFT JOIN costed ON costed.sku_id=s.id
    WHERE i.workspace_id=$1 AND i.is_active=1 AND ($2::text IS NULL OR i.name ILIKE ANY($3::text[])
      OR s.code ILIKE ANY($3::text[]) OR COALESCE(s.variant_label,'') ILIKE ANY($3::text[]))
    GROUP BY i.id,s.id,c.quantity,pi.quantity,ti.planned_quantity,ti.in_transit_quantity,costed.quantity
    ORDER BY i.name,s.position,s.code,s.id LIMIT 100`,
  [ctx.workspaceId,search,lookupSearchPatterns(search)])).rows;
  const rows=sourceRows.map((row)=>{
      const onHand=Number(row.on_hand),committed=Number(row.committed),incoming=Number(row.incoming),
        costedUnits=Number(row.costed_units);
      return evidenceRow({product:row.variant_label?`${row.name} · ${row.variant_label}`:row.name,sku:row.code,tracking:row.tracking_mode,
        onHand,committed,available:Math.max(0,onHand-committed),incoming,
        incomingOnPurchaseOrders:Number(row.purchase_incoming),
        internalTransferPlanned:Number(row.internal_transfer_planned),
        internalTransferInTransit:Number(row.internal_transfer_in_transit),
        costedUnits,
        unitsMissingCost:Math.max(0,onHand-costedUnits),locations:row.locations||'No stock location'},`/inventory/${row.id}`);
    });
  const totals=rows.reduce((sum,row)=>({onHand:sum.onHand+row.onHand,committed:sum.committed+row.committed,
    available:sum.available+row.available,incoming:sum.incoming+row.incoming}),{onHand:0,committed:0,available:0,incoming:0});
  const places=[...new Set(rows.flatMap((row)=>row.locations==='No stock location'?[]:row.locations.split(', ')))];
  const where=places.length?` Stock is in ${places.join(', ')}.`:'';
  const missingCost=rows.reduce((sum,row)=>sum+row.unitsMissingCost,0);
  const costWarning=missingCost?` ${missingCost} on-hand units have no recorded inventory cost and cannot be posted as a sale until their cost is established.`:'';
  return {answer:rows.length?`${rows.length} SKU${rows.length===1?'':'s'} matched with ${totals.onHand.toLocaleString('en-US')} units on hand, ${totals.committed.toLocaleString('en-US')} committed, ${totals.available.toLocaleString('en-US')} available and ${totals.incoming.toLocaleString('en-US')} incoming.${where}${costWarning}`:
    'No product or SKU matched that request.',rows,extent:{returnedRows:rows.length,totalRows:sourceRows.length?Number(sourceRows[0].total_matches):0,
      complete:!sourceRows.length||Number(sourceRows[0].total_matches)===rows.length,
      scope:search?'Active SKUs matching the supplied search across all locations.':'All active SKUs across all locations.'},columns:['product','sku','tracking','onHand','committed','available',
      'incoming','incomingOnPurchaseOrders','internalTransferPlanned','internalTransferInTransit',
      'costedUnits','unitsMissingCost','locations']};
}

const MATCH_NOTHING=new Set(['the','our','my','this','that','some','item','items','product','products','unit','units']);
function matchTerms(value){
  const words=String(value||'').toLowerCase().split(/[^a-z0-9]+/).filter((word)=>word.length>=2)
    .map((word)=>word.length>3&&word.endsWith('s')&&!word.endsWith('ss')?word.slice(0,-1):word);
  const meaningful=words.filter((word)=>!MATCH_NOTHING.has(word));
  return (meaningful.length?meaningful:words).slice(0,8);
}

async function resolveOne(database,table,workspaceId,search,columns) {
  if(!search)return {missing:true};
  const allowed={skus:{select:`s.id,i.id AS item_id,s.code,i.name,s.variant_label,i.tracking_mode`,from:'skus s JOIN items i ON i.id=s.item_id',
    scope:`s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1`,search:`CONCAT_WS(' ',s.code,i.name,COALESCE(s.variant_label,''))`,
    exact:`(lower(s.code)=lower($2) OR lower(i.name)=lower($2))`},
  locations:{select:'id,name,kind',from:'locations',scope:`workspace_id=$1 AND is_active=1`,search:'name',
    exact:`lower(name)=lower($2)`}};
  const target=allowed[table];
  if(!target)throw new TypeError('Unsupported resolution target.');
  const exact=await database.query(`SELECT ${target.select} FROM ${target.from} WHERE ${target.scope}
    AND ${target.exact} ORDER BY ${columns} LIMIT 12`,[workspaceId,search]);
  if(exact.rows.length===1)return {row:exact.rows[0]};
  const broad=exact.rows.length?exact:await database.query(`SELECT ${target.select} FROM ${target.from}
    WHERE ${target.scope} AND ${target.search} ILIKE $2 ORDER BY ${columns} LIMIT 12`,[workspaceId,`%${search}%`]);
  if(broad.rows.length===1)return {row:broad.rows[0]};
  if(broad.rows.length)return {ambiguous:broad.rows};
  const terms=matchTerms(search);
  if(!terms.length)return {notFound:true};
  const tokenMatches=await database.query(`SELECT ${target.select} FROM ${target.from} WHERE ${target.scope}
    AND ${terms.map((_,index)=>`${target.search} ILIKE $${index+2}`).join(' AND ')} ORDER BY ${columns} LIMIT 12`,
  [workspaceId,...terms.map((term)=>`%${term}%`)]);
  if(tokenMatches.rows.length===1)return {row:tokenMatches.rows[0]};
  return tokenMatches.rows.length?{ambiguous:tokenMatches.rows}:{notFound:true};
}

async function resolveRequestedSku(database,workspaceId,request){
  if(request.sku)return resolveOne(database,'skus',workspaceId,request.sku,'i.name,s.position');
  if(request.skuReference!=='stocked')return {missing:true};
  const rows=(await database.query(`SELECT s.id,s.code,i.name,s.variant_label,i.tracking_mode,
    SUM(b.on_hand) AS stocked_units
    FROM balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
    WHERE b.workspace_id=$1 AND b.on_hand>0 AND s.is_active=1 AND i.is_active=1
    GROUP BY s.id,s.code,i.name,s.variant_label,i.tracking_mode
    ORDER BY lower(i.name),s.code LIMIT 12`,[workspaceId])).rows;
  if(rows.length===1)return {row:rows[0],fromCurrentStock:true};
  if(rows.length>1)return {ambiguous:rows,fromCurrentStock:true};
  return {stockEmpty:true};
}

async function resolvePurchaseSupplier(database,workspaceId,skuId,supplierName){
  if(supplierName)return resolveParty(database,'supplier',workspaceId,supplierName);
  const linked=(await database.query(`SELECT supplier.* ,si.is_preferred FROM supplier_items si
    JOIN suppliers supplier ON supplier.id=si.supplier_id AND supplier.workspace_id=si.workspace_id
    WHERE si.workspace_id=$1 AND si.sku_id=$2 AND si.is_active=1 AND supplier.status='active'
    ORDER BY si.is_preferred DESC,lower(supplier.name),supplier.id LIMIT 12`,[workspaceId,skuId])).rows;
  if(linked.length===1)return {row:linked[0],inferred:true};
  const preferred=linked.filter((row)=>Number(row.is_preferred)===1);
  if(preferred.length===1)return {row:preferred[0],inferred:true};
  return linked.length?{ambiguous:linked}:{missing:true};
}

async function resolvePurchaseDestination(database,workspaceId,skuId,locationName){
  if(locationName)return resolveOne(database,'locations',workspaceId,locationName,'name');
  const places=(await database.query(`SELECT l.id,l.name,l.kind,
    COALESCE(SUM(CASE WHEN b.on_hand>0 THEN b.on_hand ELSE 0 END),0) AS stocked_units
    FROM locations l LEFT JOIN balances b ON b.location_id=l.id AND b.workspace_id=l.workspace_id AND b.sku_id=$2
    WHERE l.workspace_id=$1 AND l.is_active=1 GROUP BY l.id,l.name,l.kind
    ORDER BY stocked_units DESC,lower(l.name) LIMIT 12`,[workspaceId,skuId])).rows;
  const stocked=places.filter((row)=>Number(row.stocked_units)>0);
  if(stocked.length===1)return {row:stocked[0],inferred:true};
  if(places.length===1)return {row:places[0],inferred:true};
  return places.length?{ambiguous:places}:{missing:true};
}

async function resolveParty(database,kind,workspaceId,search,{inferUniqueWhenUnspecified=false}={}){
  const supplier=kind==='supplier';
  const table=supplier?'suppliers':'customers';
  const state=supplier?"status='active'":"record_state='ACTIVE'";
  // A model can emit punctuation for an unspecified contact. Never turn that
  // into a proposed new customer or supplier. For a draft order, an existing
  // sole contact is unambiguous; otherwise present actual recorded choices.
  if(!/[\p{L}\p{N}]/u.test(String(search||''))){
    if(!inferUniqueWhenUnspecified)return {missing:true};
    const available=(await database.query(`SELECT * FROM ${table} WHERE workspace_id=$1 AND ${state}
      ORDER BY lower(name),id LIMIT 13`,[workspaceId])).rows;
    if(available.length===1)return {row:available[0],inferred:true};
    if(available.length>1&&available.length<=12)return {ambiguous:available};
    return {missing:true};
  }
  const exact=await database.query(`SELECT * FROM ${table} WHERE workspace_id=$1 AND ${state}
    AND (lower(name)=lower($2) OR lower(COALESCE(email,''))=lower($2)) ORDER BY lower(name),id LIMIT 12`,
  [workspaceId,search]);
  if(exact.rows.length===1)return {row:exact.rows[0]};
  const broad=exact.rows.length?exact:await database.query(`SELECT * FROM ${table} WHERE workspace_id=$1 AND ${state}
    AND (name ILIKE '%'||$2||'%' OR COALESCE(email,'') ILIKE '%'||$2||'%') ORDER BY lower(name),id LIMIT 12`,
  [workspaceId,search]);
  if(broad.rows.length===1)return {row:broad.rows[0]};
  return broad.rows.length?{ambiguous:broad.rows}:{notFound:true};
}

async function pendingContact(database,workspaceId,kind,name){
  if(!name)return null;
  return (await database.query(`SELECT id,summary FROM stockchief_runtime.assistant_action_proposals
    WHERE workspace_id=$1 AND action_type='contact.create' AND status='PENDING'
      AND payload->>'kind'=$2 AND lower(payload->>'name')=lower($3)
    ORDER BY created_at DESC,id DESC LIMIT 1`,[workspaceId,kind,name])).rows[0]||null;
}

const EMAIL_GRAMMAR_WORDS=new Set('a an and are as at be been but by can could did do for from had has have i if in is it its me my of on or our please should so that the their them there these this to us we were will with would you your hello regards best sincerely thank thanks'.split(' '));
function editDistanceAtMostTwo(left,right){
  if(Math.abs(left.length-right.length)>2)return false;
  let previous=Array.from({length:right.length+1},(_,index)=>index);
  for(let i=1;i<=left.length;i+=1){
    const current=[i];for(let j=1;j<=right.length;j+=1)
      current[j]=Math.min(current[j-1]+1,previous[j]+1,previous[j-1]+(left[i-1]===right[j-1]?0:1));
    previous=current;
  }
  return previous[right.length]<=2;
}
function noNewBusinessWords(original,drafted){
  const words=(text)=>String(text).toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g)||[];
  const source=[...new Set(words(original))];const output=words(drafted);
  if(source.length>300||output.length>450)return false;
  return output.every((word)=>EMAIL_GRAMMAR_WORDS.has(word)||source.includes(word)
    ||(word.length>3&&source.some((existing)=>existing.length>3&&existing[0]===word[0]
      &&editDistanceAtMostTwo(existing,word))));
}
function boundedEmailRewrite(original,drafted){
  const words=(text)=>String(text).toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g)||[];
  const source=[...new Set(words(original))];const output=words(drafted);
  if(source.length>300||output.length>450)return false;
  const meaningWords=['no','not','never','without','cannot',"can't","won't","don't",'only','before','after','until',
    'will','must','may','might','can','could','should','would'];
  const count=(list,word)=>list.filter((entry)=>entry===word).length;
  const sourceWords=words(original);
  if(meaningWords.some((word)=>count(sourceWords,word)!==count(output,word)))return false;
  if((String(original).match(/\?/g)||[]).length!==(String(drafted).match(/\?/g)||[]).length)return false;
  if(source.some((word)=>!EMAIL_GRAMMAR_WORDS.has(word)&&!output.some((candidate)=>candidate===word
    ||(word.length>3&&candidate.length>3&&candidate[0]===word[0]&&editDistanceAtMostTwo(word,candidate)))))return false;
  return noNewBusinessWords(original,drafted);
}
function emailOwnerWords(body,recipientName){
  const original=trimOrNull(body)||'';
  // A reply to "what should the email say?" may itself repeat the mailing
  // instruction. Remove only a leading instruction addressed to this exact
  // resolved contact; the remaining words are the owner's message to edit.
  const instruction=/^(?:please\s+)?(?:send|write|email|message)\b([\s\S]{0,200}?)\b(?:that|saying)\s+([\s\S]+)$/i.exec(original);
  if(!instruction||!recipientName||!instruction[1].toLocaleLowerCase().includes(recipientName.toLocaleLowerCase()))
    return original;
  return instruction[2].trim()||original;
}
async function draftBusinessEmail(request,businessName,provider){
  const fallback={subject:request.subject||`Message from ${businessName}`,body:request.body,polished:false};
  if(!provider)return fallback;
  try{
    const response=await provider.complete({system:EMAIL_DRAFT_SYSTEM,
      prompt:JSON.stringify({recipientName:request.recipient,ownerSubject:request.subject||null,
        ownerMessage:request.body,businessName}),schema:EMAIL_DRAFT_SCHEMA,
      schemaName:'stockchief_postgres_email_draft',maxOutputTokens:1000});
    const body=trimOrNull(response.data?.body);
    const suggestedSubject=trimOrNull(response.data?.subject);
    if(!body||body.length>6000||!boundedEmailRewrite(request.body,body))return fallback;
    const subject=suggestedSubject&&noNewBusinessWords(`${request.subject||''} ${request.body}`,suggestedSubject)
      ?suggestedSubject:fallback.subject;
    if(subject.length>200)return fallback;
    const numbers=(text)=>String(text).match(/\b\d+(?:[.,]\d+)*\b/g)||[];
    const originalNumbers=numbers(`${request.subject||''} ${request.body}`);
    const draftedNumbers=numbers(`${subject} ${body}`);
    if(originalNumbers.some((number)=>!draftedNumbers.includes(number))
      ||draftedNumbers.some((number)=>!originalNumbers.includes(number)))return fallback;
    return {subject,body,polished:true};
  }catch(error){return fallback;}
}

async function prepareAction(database,ctx,message,request,options={}) {
  if(!request.action)return {status:'CLARIFY',answer:'What would you like StockChief to change?'};
  if(request.action==='save_report'){
    let composed;
    try{if(request.reportDefinition!==undefined&&request.reportDefinition!==null&&String(request.reportDefinition).trim()!==''){const actor=await require('../reports/ask-schedules').actor(database,ctx);let definition,schedule;try{definition=JSON.parse(request.reportDefinition);schedule=request.reportSchedule==null||String(request.reportSchedule).trim()===''?{frequency:'none'}:JSON.parse(request.reportSchedule);}catch{throw new ValidationError('The report or delivery schedule is not valid JSON.');}definition=require('../reports/postgres-service').normalize(definition,actor);const timeZone=(await require('../lib/business-time').forWorkspace(database,ctx.workspaceId)).timeZone;schedule={...require('../reports/local-schedule').normalize(schedule,timeZone),recipient:actor.email};composed={definition,schedule};}else composed=await require('../reports/postgres-ask').composeForSave(database,ctx,message,
      {provider:options.reportProvider,priorReport:options.reportContext});}
    catch(error){if(error.reportProviderFailure||error.code==='rate_limited'||error.code==='entitlement_required')throw error;
      return {status:'CLARIFY',answer:'I could not safely build that report from the available data. Open Reports to choose the exact fields.'};}
    if(composed.clarify)return {status:'CLARIFY',answer:composed.clarify,
      handoff:{href:'/reports',label:'Open report builder'}};
    const {definition,schedule}=composed;
    const timing=schedule.frequency==='none'?'on demand':
      `${schedule.frequency}${schedule.frequency==='weekly'?' on '+['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][schedule.weekday]:''} at ${String(schedule.hour).padStart(2,'0')}:${String(schedule.minute).padStart(2,'0')} ${schedule.timeZone}`;
    return createProposal(database,ctx,message,'report.template.create',{definition,schedule},
      `Save “${definition.title}” as a private ${timing} report from ${definition.dataset} records.`);
  }
  if(require('./postgres-workflow-capabilities').SPECS.some((spec)=>spec.name===request.action))
    return require('./postgres-workflow-capabilities').prepare(database,ctx,message,request.action,request,createProposal);
  if(request.action==='create_contact'){
    const kind=trimOrNull(request.recipientKind)?.toLowerCase();
    if(!['supplier','customer'].includes(kind))return {status:'CLARIFY',
      answer:'Should this new business contact be a supplier or a customer?',awaitingField:'recipientKind'};
    const name=trimOrNull(request.recipient);
    if(!name||name.includes('@'))return {status:'CLARIFY',
      answer:`What name should I use for the new ${kind}?`,awaitingField:'recipient'};
    if(name.length>200)return {status:'CLARIFY',answer:'That contact name is too long. Give me a shorter name.'};
    const email=trimOrNull(request.recipientEmail);
    if(email&&(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254))return {status:'CLARIFY',
      answer:'That email address does not look valid. What address should I save?',awaitingField:'recipientEmail'};
    const table=kind==='supplier'?'suppliers':'customers';
    const existing=(await database.query(`SELECT id FROM ${table} WHERE workspace_id=$1 AND lower(name)=lower($2) LIMIT 1`,
      [ctx.workspaceId,name])).rows[0];
    if(existing)return {status:'CLARIFY',
      answer:`${name} is already recorded as a ${kind}. I did not create a duplicate. Tell me if you want to change the existing record.`,
      reason:'duplicate_contact'};
    const phone=trimOrNull(request.phone);
    const details=[email?`email ${email}`:null,phone?`phone ${phone}`:null].filter(Boolean);
    return createProposal(database,ctx,message,'contact.create',{kind,name,email,
      phone,notes:trimOrNull(request.notes)},
    `Add ${name} as a ${kind}${details.length?` with ${details.join(' and ')}`:''}. This stores contact details; it does not send email.`);
  }
  if(request.action==='send_email'){
    if(request.supplierAcceptance&&request.supplierAcceptance!=='required')return {status:'CLARIFY',
      answer:'I could not verify the requested supplier-acceptance condition. Nothing was prepared or sent.'};
    const commercialScope=await entitlements.ownerScopeForWorkspace(database,ctx.workspaceId);
    const emailAccess=await entitlements.capabilityState(database,commercialScope,'connection.email');
    if(!emailAccess.enabled)return {status:'CLARIFY',answer:'Connected supplier and customer email is available on Growth and above. Nothing was prepared or sent.',
      handoff:{href:'/upgrade?capability=connection.email&return=/ask',label:'Review email automation plans'}};
    const recipient=await outboundMail.resolveRecipient(database,ctx.workspaceId,request.recipient,request.recipientKind);
    if(recipient.missing)return {status:'CLARIFY',answer:'Who should StockChief email? Name an existing customer or supplier, or give the exact email address.',awaitingField:'recipient'};
    let addContactKind=null;let resolved=recipient;
    if(recipient.notFound){
      const kind=request.recipientKind||null;
      if(!request.recipientEmail)return {status:'CLARIFY',answer:`I could not find ${kind?`the ${kind}`:'a customer or supplier'} “${request.recipient}”. Add the contact or send this email once? Enter the exact email address below. Nothing was sent.`,
        awaitingField:'recipientEmail',emailFlow:{kind:'missing_contact',name:request.recipient,recipientKind:kind}};
      addContactKind=request.recipientMode?.startsWith('add_')?request.recipientMode.slice(4):null;
      if(addContactKind&&!['supplier','customer'].includes(addContactKind))throw new ValidationError('Choose a customer or supplier.');
      if(addContactKind&&kind&&addContactKind!==kind)throw new ValidationError('The contact type must match the request.');
      resolved={row:{id:null,name:request.recipient,email:request.recipientEmail,kind:'address'}};
    }
    if(recipient.ambiguous)return {status:'CLARIFY',answer:`“${request.recipient}” matches more than one business contact. Say whether this is the customer or supplier.`,
      choices:recipient.ambiguous.map((row)=>({label:`${row.name} · ${row.kind}`,value:`the ${row.kind} named ${row.name}`}))};
    if(request.supplierAcceptance==='required'&&(resolved.row.kind!=='supplier'||addContactKind))
      return {status:'CLARIFY',answer:'A supplier-acceptance wait needs one existing, verified supplier contact. Nothing was prepared or sent.'};
    if(!resolved.row.email&&!request.recipientEmail)return {status:'CLARIFY',answer:`I found ${resolved.row.name}, but no email address is recorded. Enter the address to use below. Nothing was sent.`,
      awaitingField:'recipientEmail',emailFlow:{kind:'missing_email',name:resolved.row.name,recipientKind:resolved.row.kind}};
    if(!request.body)return {status:'CLARIFY',answer:`What would you like the email to ${resolved.row.name} to say? I’ll polish it before you approve it.`,awaitingField:'body'};
    const mailbox=await outboundMail.resolveMailbox(database,ctx.workspaceId,request.mailbox);
    if(mailbox.unavailable){const row=mailbox.unavailable;return {status:'CLARIFY',
      answer:`${row.display_name}${row.provider_account_name?` (${row.provider_account_name})`:''} is already configured. ${row.reason} Nothing was prepared or sent.`,
      reason:'mailbox_unavailable',handoff:{href:`/settings/connections/${encodeURIComponent(row.id)}`,label:`Review ${row.display_name} connection`},
      prerequisite:{kind:'connection',id:row.id,state:row.setup_status||row.status}};}
    if(mailbox.unavailableChoices)return {status:'CLARIFY',answer:'Your configured mailboxes need attention before this email can be prepared. Choose which connection to review. Nothing was sent.',
      choices:mailbox.unavailableChoices.map(row=>({label:row.display_name,value:row.display_name})),
      handoff:{href:'/settings/connections',label:'Review connections'}};
    if(mailbox.missing)return {status:'CLARIFY',answer:'Connect and verify a Gmail or Microsoft 365 business mailbox before preparing this email.'};
    if(mailbox.notFound)return {status:'CLARIFY',answer:`No connected business mailbox matches “${request.mailbox}”. Nothing was prepared.`};
    if(mailbox.ambiguous)return {status:'CLARIFY',answer:'More than one business mailbox can send this. Name the exact mailbox to use.',awaitingField:'mailbox',
      choices:mailbox.ambiguous.map((row)=>({label:`${row.display_name}${row.provider_account_name?` · ${row.provider_account_name}`:''}`,value:row.display_name}))};
    const business=(await database.query('SELECT name FROM workspaces WHERE id=$1',[ctx.workspaceId])).rows[0];
    const ownerBody=options.preparedContent?request.body:emailOwnerWords(request.body,resolved.row.name);
    const drafted=await draftBusinessEmail({...request,body:ownerBody},business.name,options.emailDraftProvider);
    const recipientEmail=request.recipientEmail||resolved.row.email;
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(recipientEmail||'')))
      return {status:'CLARIFY',answer:'Enter a valid email address before I prepare the message.',awaitingField:'recipientEmail',
        emailFlow:{kind:recipient.notFound?'missing_contact':'missing_email',name:request.recipient,
          recipientKind:request.recipientKind||null}};
    return createProposal(database,ctx,message,'communication.send_email',{recipientKind:resolved.row.kind,
      recipientId:resolved.row.id,recipientName:resolved.row.name,recipientEmail,subject:drafted.subject,body:drafted.body,
      originalBody:ownerBody,draftPolished:drafted.polished,addContactKind,addContactName:addContactKind?request.recipient:null,
      saveEmailToContact:request.saveEmailToContact===true,
      connectorId:mailbox.row.id,mailboxName:mailbox.row.display_name},
    `Email ${resolved.row.name} at ${recipientEmail} from ${mailbox.row.display_name}.`);
  }
  if(request.action==='create_customer_invoice'){
    const customer=await resolveParty(database,'customer',ctx.workspaceId,request.customer);
    if(customer.missing)return {status:'CLARIFY',answer:'Which customer should the invoice be for?',awaitingField:'customer'};
    if(customer.notFound){const waiting=await pendingContact(database,ctx.workspaceId,'customer',request.customer);
      return waiting?{status:'CLARIFY',answer:`${request.customer} is prepared but not yet a customer. Approve that contact first; no invoice was recorded.`,
        handoff:{href:`/actions/${waiting.id}`,label:'Approve customer'}}:
        {status:'CLARIFY',answer:`I could not find customer “${request.customer}”. Nothing was prepared.`,
          handoff:recordHandoff('customer',request.customer)};}
    if(customer.ambiguous)return {status:'CLARIFY',answer:'More than one customer matches. Which one should receive the invoice?',
      awaitingField:'customer',choices:customer.ambiguous.map((row)=>({label:row.name,value:row.name}))};
    if(!Number.isSafeInteger(request.quantity)||request.quantity<1)return {status:'CLARIFY',
      answer:'How many units should this invoice cover?',awaitingField:'quantity'};
    let description=request.description||null;let unitAmount=request.amount;let invoiceSkuId=null;
    let priceCurrency=null;
    if(request.sku){
      const sku=await resolveOne(database,'skus',ctx.workspaceId,request.sku,'i.name,s.position');
      if(sku.notFound)return {status:'CLARIFY',answer:`I could not find product “${request.sku}”. Nothing was prepared.`};
      if(sku.ambiguous)return {status:'CLARIFY',answer:'More than one product matches. Which exact SKU should appear on the invoice?',
        awaitingField:'sku'};
      if(sku.row){
        invoiceSkuId=sku.row.id;
        description=description||`${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''}`;
        const price=await pricing.currentPrice(database,ctx.workspaceId,sku.row.id);
        if(unitAmount===null||unitAmount===undefined)unitAmount=price.amount_minor===null?null:price.amount_minor/100;
        priceCurrency=price.currency;
      }
    }
    if(!description)return {status:'CLARIFY',answer:'What product or service should appear on the invoice?',
      awaitingField:'description'};
    if(unitAmount===null||unitAmount===undefined||unitAmount<=0)return {status:'CLARIFY',
      answer:`What is the unit price for ${description}?`,awaitingField:'amount'};
    const base=(await database.query(`SELECT base_currency FROM accounting_settings WHERE workspace_id=$1 AND enabled=1`,
      [ctx.workspaceId])).rows[0]?.base_currency;
    if(!base)return {status:'CLARIFY',answer:'Accounting must be configured before StockChief can record an invoice. Nothing was prepared.',
      handoff:{href:'/accounting/settings',label:'Configure accounting'}};
    if(request.currency&&request.currency!==base||!request.currency&&priceCurrency&&priceCurrency!==base)
      return {status:'CLARIFY',answer:`This business records invoices in ${base}; the requested price is in ${request.currency||priceCurrency}. Nothing was prepared.`};
    const issueDate=request.issueDate||new Date().toISOString().slice(0,10);
    const tax=pricing.toMinor(String(request.tax??0),'Invoice tax');
    const unitMinor=pricing.toMinor(String(unitAmount),'Invoice unit price');
    if(unitMinor<=0)return {status:'CLARIFY',answer:'The invoice unit price must be greater than zero.'};
    return createProposal(database,ctx,message,'customer_invoice.create',{
      customerId:customer.row.id,skuId:invoiceSkuId,description,quantity:request.quantity,unitAmount:String(unitAmount),priceOverride:request.amount!==null&&request.amount!==undefined,codes:String(request.couponCodes||'').split(',').map(s=>s.trim()).filter(Boolean),priceListId:request.priceListId||null,
      tax:String(request.tax??0),issueDate,dueDate:request.dueDate||null,notes:request.reference||null,
    },`Record an invoice for ${customer.row.name}: ${request.quantity} × ${description} at ${pricing.formatMinor(unitMinor,base)} each${tax?`, plus ${pricing.formatMinor(tax,base)} tax`:`, with no tax added`}. Approval posts the invoice; it does not send it, fulfill an order, or record payment.`);
  }
  if(request.action==='receive_purchase_order'){
    if(!request.purchaseOrder)return {status:'CLARIFY',answer:'Which exact purchase order number did these goods arrive against?',awaitingField:'purchaseOrder'};
    const orders=(await database.query(`SELECT po.*,supplier.name AS supplier_name FROM purchase_orders po
      JOIN suppliers supplier ON supplier.id=po.supplier_id AND supplier.workspace_id=po.workspace_id
      WHERE po.workspace_id=$1 AND lower(po.po_number)=lower($2) ORDER BY po.created_at DESC`,
    [ctx.workspaceId,request.purchaseOrder])).rows;
    if(!orders.length)return {status:'CLARIFY',answer:`I could not find purchase order “${request.purchaseOrder}” in this inventory. Nothing was prepared.`};
    if(orders.length>1)return {status:'CLARIFY',answer:'More than one purchase order has that number. Open Purchasing and choose the exact order.'};
    const order=orders[0];
    if(!['ORDERED','PARTIALLY_RECEIVED'].includes(order.status))return {status:'CLARIFY',answer:`${order.po_number} is ${order.status}. Only a placed purchase order can be received.`};
    if(request.supplier){
      const party=await resolveParty(database,'supplier',ctx.workspaceId,request.supplier);
      if(party.notFound)return {status:'CLARIFY',answer:`I could not find supplier “${request.supplier}”. Nothing was prepared.`};
      if(party.ambiguous)return {status:'CLARIFY',answer:'More than one supplier matches that name. Use the exact supplier name.'};
      if(party.row&&party.row.id!==order.supplier_id)return {status:'CLARIFY',answer:`${order.po_number} belongs to ${order.supplier_name}, not ${party.row.name}. Nothing was prepared.`};
    }
    const sku=await resolveOne(database,'skus',ctx.workspaceId,request.sku,'i.name,s.position');
    if(sku.missing)return {status:'CLARIFY',answer:'Which product or SKU physically arrived?',awaitingField:'sku'};
    if(sku.notFound)return {status:'CLARIFY',answer:`I could not find product or SKU “${request.sku}”. Nothing was prepared.`};
    if(sku.ambiguous)return {status:'CLARIFY',answer:`More than one SKU matches “${request.sku}”. Use the exact SKU code.`};
    if(sku.row.tracking_mode!=='quantity')return {status:'CLARIFY',answer:`${sku.row.code} needs its exact ${sku.row.tracking_mode==='serial'?'serial numbers':'lot evidence'}. Open ${order.po_number} and record the physical receipt there.`};
    if(!request.quantity||request.quantity<1)return {status:'CLARIFY',answer:'How many units physically arrived?',awaitingField:'quantity'};
    if(!request.receiptReference)return {status:'CLARIFY',answer:'What delivery note, packing slip, or receipt reference proves this arrival?',awaitingField:'receiptReference'};
    const lines=(await database.query(`SELECT pol.*,COALESCE(pol.destination_location_id,po.destination_location_id) AS default_location_id
      FROM purchase_order_lines pol JOIN purchase_orders po ON po.id=pol.purchase_order_id AND po.workspace_id=pol.workspace_id
      WHERE pol.workspace_id=$1 AND pol.purchase_order_id=$2 AND pol.sku_id=$3 ORDER BY pol.line_number`,
    [ctx.workspaceId,order.id,sku.row.id])).rows;
    if(!lines.length)return {status:'CLARIFY',answer:`${sku.row.code} is not on ${order.po_number}. Nothing was prepared.`};
    if(lines.length>1)return {status:'CLARIFY',answer:`${sku.row.code} appears on more than one line of ${order.po_number}. Open the order and choose the exact line.`};
    const line=lines[0];const outstanding=Number(line.quantity_units)-Number(line.quantity_received_units);
    if(request.quantity>outstanding)return {status:'CLARIFY',answer:`${order.po_number} has ${outstanding} ${sku.row.code} still expected, but you said ${request.quantity} arrived. Review the over-receipt on the purchase order before changing stock.`};
    let locationId=line.default_location_id;let locationName=null;
    if(request.location){
      const place=await resolveOne(database,'locations',ctx.workspaceId,request.location,'name');
      if(place.notFound)return {status:'CLARIFY',answer:`I could not find receiving location “${request.location}”. Nothing was prepared.`};
      if(place.ambiguous)return {status:'CLARIFY',answer:'More than one location matches that receiving place. Use its exact name.'};
      locationId=place.row?.id||null;locationName=place.row?.name||null;
    }
    if(!locationId)return {status:'CLARIFY',answer:'Which inventory location physically received these goods?',awaitingField:'location'};
    if(!locationName)locationName=(await database.query(`SELECT name FROM locations WHERE id=$1 AND workspace_id=$2 AND is_active=1`,
      [locationId,ctx.workspaceId])).rows[0]?.name||null;
    if(!locationName)return {status:'CLARIFY',answer:'The purchase order destination is no longer active. Choose an active receiving location.'};
    return createProposal(database,ctx,message,'purchase_order.receive',{purchaseOrderId:order.id,
      reference:request.receiptReference,lines:[{lineId:line.id,quantity:request.quantity,locationId}]},
    `Receive ${request.quantity} × ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} on ${order.po_number} into ${locationName}, supported by ${request.receiptReference}.`);
  }
  if(request.action==='record_supplier_payment'){
    const party=await resolveParty(database,'supplier',ctx.workspaceId,request.supplier);
    if(party.missing)return {status:'CLARIFY',answer:'Which supplier was paid?',awaitingField:'supplier'};
    if(party.notFound)return {status:'CLARIFY',answer:`I could not find supplier “${request.supplier}”. Nothing was prepared.`};
    if(party.ambiguous)return {status:'CLARIFY',answer:'More than one supplier matches that name. Use its exact name.'};
    if(!request.supplierBill)return {status:'CLARIFY',answer:'Which exact supplier bill or supplier invoice number was paid?',awaitingField:'supplierBill'};
    const bills=(await database.query(`SELECT * FROM accounting_supplier_bills WHERE workspace_id=$1 AND supplier_id=$2
      AND (lower(bill_number)=lower($3) OR lower(COALESCE(supplier_invoice_number,''))=lower($3))
      ORDER BY created_at DESC`,[ctx.workspaceId,party.row.id,request.supplierBill])).rows;
    if(!bills.length)return {status:'CLARIFY',answer:`I could not find an open bill matching “${request.supplierBill}” for ${party.row.name}. Nothing was prepared.`};
    if(bills.length>1)return {status:'CLARIFY',answer:'More than one bill matches that number. Open Money and choose the exact bill.'};
    const bill=bills[0];
    if(!['OPEN','PARTIALLY_PAID'].includes(bill.status))return {status:'CLARIFY',answer:`${bill.bill_number} is ${bill.status} and is not open for another payment.`};
    if(request.amount===null||request.amount<=0)return {status:'CLARIFY',answer:`How much was paid toward ${bill.bill_number}?`,awaitingField:'amount'};
    if(!request.paymentDate||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(request.paymentDate))return {status:'CLARIFY',answer:'What exact date was the supplier paid, in YYYY-MM-DD format?',awaitingField:'paymentDate'};
    if(!request.paymentMethod)return {status:'CLARIFY',answer:'How was the supplier paid, for example ACH, check, wire, or card?',awaitingField:'paymentMethod'};
    const currency=request.currency||bill.currency;const amountMinor=pricing.toMinor(String(request.amount),'Payment amount',currency);
    if(request.currency&&request.currency!==bill.currency)return {status:'CLARIFY',answer:`${bill.bill_number} is in ${bill.currency}, not ${request.currency}. Nothing was prepared.`};
    if(amountMinor>Number(bill.balance_minor))return {status:'CLARIFY',answer:`${bill.bill_number} has ${pricing.formatMinor(Number(bill.balance_minor),bill.currency)} outstanding, so ${pricing.formatMinor(amountMinor,currency)} cannot be applied.`};
    return createProposal(database,ctx,message,'supplier_payment.record',{supplierId:party.row.id,supplierBillId:bill.id,
      amountMinor,paymentDate:request.paymentDate,currency,method:request.paymentMethod,reference:request.reference},
    `Record ${pricing.formatMinor(amountMinor,currency)} paid to ${party.row.name} against ${bill.bill_number} on ${request.paymentDate} by ${request.paymentMethod}. Inventory will not change.`);
  }
  if(['create_sales_order','create_purchase_order'].includes(request.action)){
    const sales=request.action==='create_sales_order';
    const multipleLines=sales&&Boolean(request.orderLines);
    const sku=multipleLines?null:await resolveRequestedSku(database,ctx.workspaceId,request);
    if(!multipleLines){
      if(sku.stockEmpty)return {status:'CLARIFY',answer:'I could not find any product currently in stock. Which product should StockChief get more of? Nothing was prepared.',awaitingField:'sku'};
      if(sku.missing)return {status:'CLARIFY',answer:`Which product or SKU ${sales?'is on the customer order':'do you need more of'}?`,awaitingField:'sku'};
      if(sku.notFound)return {status:'CLARIFY',answer:`I could not find a product or SKU matching “${request.sku}”. Nothing was prepared.`};
      if(sku.ambiguous)return {status:'CLARIFY',answer:sku.fromCurrentStock
        ?'I found more than one product currently in stock. Which one needs more? Nothing was prepared.'
        :`More than one SKU matches “${request.sku}”. Which one?`,awaitingField:'sku',
      choices:sku.ambiguous.map((row)=>({label:`${row.name}${row.variant_label?` · ${row.variant_label}`:''} · ${row.code}${row.stocked_units?` · ${row.stocked_units} on hand`:''}`,value:row.code}))};
    }
    const skuContext=multipleLines?{orderLines:request.orderLines}:{sku:sku.row.code,skuReference:''};
    if(!multipleLines&&(!request.quantity||request.quantity<1))return {status:'CLARIFY',answer:'How many units are needed?',awaitingField:'quantity',carryForward:skuContext};
    const party=sales?await resolveParty(database,'customer',ctx.workspaceId,request.customer,
      {inferUniqueWhenUnspecified:true})
      :await resolvePurchaseSupplier(database,ctx.workspaceId,sku.row.id,request.supplier);
    if(party.missing)return {status:'CLARIFY',answer:sales?'Which customer is this for?'
      :`I found ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} (${sku.row.code})${sku.row.stocked_units?` with ${sku.row.stocked_units} on hand`:''}. Which supplier should provide ${request.quantity} more? Nothing was prepared.`,awaitingField:sales?'customer':'supplier',carryForward:skuContext};
    if(party.notFound){
      const kind=sales?'customer':'supplier';const name=sales?request.customer:request.supplier;
      const waiting=await pendingContact(database,ctx.workspaceId,kind,name);
      if(waiting)return {status:'CLARIFY',answer:`${name} is prepared but not yet a ${kind}. Approve that contact first; no order was recorded.`,
        handoff:{href:`/actions/${waiting.id}`,label:`Approve ${kind}`},carryForward:skuContext};
      return {status:'CLARIFY',answer:`I could not find ${kind} “${name}”. Add the ${kind} record first, then return here to prepare the order. Nothing was prepared.`,
        handoff:recordHandoff(kind,name,{shippingAddress:request.shipToAddress}),carryForward:skuContext};
    }
    if(party.ambiguous)return {status:'CLARIFY',answer:`More than one ${sales?'customer':'supplier'} could be used. Which one? Nothing was prepared.`,
      awaitingField:sales?'customer':'supplier',carryForward:skuContext,
      choices:party.ambiguous.map((row)=>({label:`${row.name}${row.email?` · ${row.email}`:''}`,value:row.name}))};
    const orderContext={...skuContext,[sales?'customer':'supplier']:party.row.name};
    if(request.neededBy&&!/^\d{4}-\d{2}-\d{2}$/.test(request.neededBy))return {status:'CLARIFY',answer:'What exact date is needed, in YYYY-MM-DD format?'};
    if(request.orderDate&&!/^\d{4}-\d{2}-\d{2}$/.test(request.orderDate))return {status:'CLARIFY',
      answer:'What exact customer order date should be recorded, in YYYY-MM-DD format? Nothing changed.'};
    if(sales){
      const deliveryChoice=String(request.deliveryMethod||'').trim().toLowerCase().replace(/[\s-]+/g,'_');
      const deliveryMethod={ship:'SHIP',shipping:'SHIP',carrier:'SHIP',carrier_shipping:'SHIP',
        pickup:'PICKUP',pick_up:'PICKUP',customer_pickup:'PICKUP',customer_collection:'PICKUP',
        collection:'PICKUP',own_delivery:'OWN_DELIVERY',business_delivery:'OWN_DELIVERY',
        delivered_by_us:'OWN_DELIVERY'}[deliveryChoice]||null;
      if(!deliveryMethod)return {status:'CLARIFY',answer:'Should the customer order be shipped, picked up, or delivered by your business?',awaitingField:'deliveryMethod',carryForward:orderContext};
      let fulfillmentLocationId=null;let fulfillmentLocationName=null;
      if(request.location){
        const place=await resolveOne(database,'locations',ctx.workspaceId,request.location,'name');
        if(place.notFound)return {status:'CLARIFY',answer:`I could not find a location matching “${request.location}”. Nothing was prepared.`};
        if(place.ambiguous)return {status:'CLARIFY',answer:'More than one location matches that request. Use its exact name.'};
        fulfillmentLocationId=place.row?.id||null;fulfillmentLocationName=place.row?.name||null;
      }
      if(deliveryMethod==='PICKUP'&&!fulfillmentLocationId)return {status:'CLARIFY',answer:'Which location will the customer pick this order up from?',awaitingField:'location',carryForward:orderContext};
      const destination=deliveryMethod==='PICKUP'?null:
        trimOrNull(request.shipToAddress)||trimOrNull(party.row.shipping_address);
      if(deliveryMethod!=='PICKUP'&&!destination)return {status:'CLARIFY',answer:`What is the delivery address for ${party.row.name}? Nothing will be prepared without a destination.`,awaitingField:'shipToAddress',carryForward:orderContext};
      const orderLines=multipleLines
        ?await resolveCustomerOrderLines(database,ctx,request.orderLines,message,request.currency)
        :null;
      if(orderLines?.answer)return {status:'CLARIFY',answer:orderLines.answer,carryForward:orderContext};
      const current=multipleLines?null:await pricing.currentPrice(database,ctx.workspaceId,sku.row.id);
      const currency=orderLines?.currency||request.currency||current?.currency||'USD';
      const amountMinor=multipleLines?null:request.amount==null?(current.currency===currency?current.amount_minor:null):
        pricing.toMinor(String(request.amount),'Selling price',currency);
      const lines=orderLines?.lines||[{skuId:sku.row.id,quantity:request.quantity,unitPriceMinor:amountMinor,priceOverride:request.amount!==null&&request.amount!==undefined}];
      try{return await createProposal(database,ctx,message,'sales_order.create',{customerId:party.row.id,
        deliveryMethod,shipToAddress:destination,fulfillmentLocationId,orderDate:request.orderDate,
        neededBy:request.neededBy,
        currency,reference:request.reference,lines,codes:String(request.couponCodes||'').split(',').map(s=>s.trim()).filter(Boolean),priceListId:request.priceListId||null},
      `Prepare one draft customer order for ${party.row.name}: ${orderLines?.summary||
        `${request.quantity} × ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} at ${pricing.formatMinor(amountMinor,currency)} each`}, `+
        `${deliveryMethod==='PICKUP'?`pickup from ${fulfillmentLocationName}`:`to ${destination}`}.`);}
      catch(error){if(error.code!=='validation_error'||!/needs a selling price in the order currency/.test(error.message))throw error;
        return {status:'CLARIFY',answer:'What approved selling price per unit should the order use in '+currency+'?',awaitingField:'amount',carryForward:orderContext};}
    }
    const place=await resolvePurchaseDestination(database,ctx.workspaceId,sku.row.id,request.location);
    if(place.missing)return {status:'CLARIFY',answer:'Which inventory location should receive this purchase order?',awaitingField:'location',carryForward:orderContext};
    if(place.notFound)return {status:'CLARIFY',answer:`I could not find a location matching “${request.location}”. Nothing was prepared.`};
    if(place.ambiguous)return {status:'CLARIFY',answer:'Which location should receive this purchase order? Nothing was prepared.',awaitingField:'location',carryForward:orderContext,
      choices:place.ambiguous.map((row)=>({label:row.name,value:row.name}))};
    const supplierItem=(await database.query(`SELECT * FROM supplier_items WHERE workspace_id=$1 AND supplier_id=$2
      AND sku_id=$3 AND is_active=1`,[ctx.workspaceId,party.row.id,sku.row.id])).rows[0]||null;
    const unitCost=request.amount===null?(supplierItem?.last_unit_cost===null||supplierItem?.last_unit_cost===undefined
      ?null:Number(supplierItem.last_unit_cost)):request.amount;
    const currency=request.currency||party.row.currency||'USD';
    const packSize=Number(supplierItem?.units_per_purchase_unit||1);
    if(request.quantity%packSize!==0)return {status:'CLARIFY',awaitingField:'quantity',carryForward:orderContext,
      answer:`${party.row.name} supplies this product in packs of ${packSize} stock units. How many stock units should this order contain? Choose a multiple of ${packSize}; nothing has been prepared or ordered.`};
    return createProposal(database,ctx,message,'purchase_order.create',{supplierId:party.row.id,
      ...(request.poNumber?{poNumber:request.poNumber}:{}),
      destinationLocationId:place.row.id,currency,expectedDate:request.neededBy,reference:request.reference,
      lines:[{skuId:sku.row.id,quantityUnits:request.quantity,unitCost,destinationLocationId:place.row.id}]},
    `Prepare a draft purchase order${request.poNumber?` ${request.poNumber}`:''} to ${party.row.name}: ${request.quantity} × ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} for ${place.row.name}${unitCost===null?'. Supplier cost is not recorded; the draft cannot be placed until it is priced':` at ${pricing.formatMinor(Math.round(unitCost*100),currency)} per inventory unit`}.`);
  }
  if(request.action==='create_item'){
    if(!request.search && !request.sku)return {status:'CLARIFY',answer:'What is the product name?',awaitingField:'search'};
    return createProposal(database,ctx,message,'catalog.create_item',{name:request.search || request.sku,
      baseCode:request.baseCode||null,trackingMode:'quantity'},
    `Create product “${request.search || request.sku}”${request.baseCode?` with SKU ${request.baseCode}`:''} counted by quantity.`);
  }
  if(request.action==='create_location'){
    if(!request.search && !request.location)return {status:'CLARIFY',answer:'What is the location name?',awaitingField:'location'};
    return createProposal(database,ctx,message,'location.create',{name:request.search || request.location,kind:'warehouse'},
      `Create warehouse location “${request.search || request.location}”.`);
  }
  const sku=await resolveRequestedSku(database,ctx.workspaceId,request);
  if(sku.stockEmpty)return {status:'CLARIFY',answer:'I could not find any product currently in stock. Which product do you mean? Nothing was prepared.'};
  if(sku.missing)return {status:'CLARIFY',answer:'Which product or SKU is this for?',awaitingField:'sku'};
  if(sku.notFound)return {status:'CLARIFY',answer:`I could not find a product or SKU matching “${request.sku}”. Nothing was prepared.`};
  if(sku.ambiguous)return {status:'CLARIFY',answer:sku.fromCurrentStock
    ?'I found more than one product currently in stock. Which one do you mean? Nothing was prepared.'
    :`More than one SKU matches “${request.sku}”. Which one?`,awaitingField:'sku',
  choices:sku.ambiguous.map((row)=>({label:`${row.name}${row.variant_label?` · ${row.variant_label}`:''} · ${row.code}`,value:row.code}))};
  if(['set_price','set_purchase_cost'].includes(request.action)){
    if(request.amount===null)return {status:'CLARIFY',answer:`What ${request.action==='set_price'?'selling price':'purchase cost'} per unit should StockChief use?`,awaitingField:'amount'};
    const currency=request.currency||'USD';const current=request.action==='set_price'?
      await pricing.currentPrice(database,ctx.workspaceId,sku.row.id):await pricing.purchaseCost(database,ctx.workspaceId,sku.row.id);
    const actionType=request.action==='set_price'?'catalog.set_price':'catalog.set_purchase_cost';
    const label=request.action==='set_price'?'selling price':'purchase cost';
    const amountMinor=pricing.toMinor(String(request.amount),label,currency);
    if(Number(current?.amount_minor)===amountMinor&&current?.amount_minor!==null&&current?.amount_minor!==undefined
      &&current?.currency===currency)return {status:'ANSWERED',
      answer:`${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} already has a ${label} of ${pricing.formatMinor(amountMinor,currency)}. Nothing changed.`};
    return createProposal(database,ctx,message,actionType,{skuId:sku.row.id,amountMinor,
      currency,expectedCurrentId:current?.id||null},`Set ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} ${label} to ${pricing.formatMinor(amountMinor,currency)}.`);
  }
  if(sku.row.tracking_mode!=='quantity')return {status:'CLARIFY',answer:`${sku.row.name} is ${sku.row.tracking_mode}-tracked. Include the exact ${sku.row.tracking_mode==='lot'?'lot or batch':'serial numbers'} before StockChief prepares the movement.`};
  if(request.action==='transfer'){
    const from=await resolveOne(database,'locations',ctx.workspaceId,request.fromLocation,'name');
    const to=await resolveOne(database,'locations',ctx.workspaceId,request.toLocation,'name');
    if(from.missing || to.missing)return {status:'CLARIFY',answer:'Which location is stock moving from, and which location is it moving to?'};
    if(from.notFound || to.notFound)return {status:'CLARIFY',answer:'One of those locations is not in this inventory. Nothing was prepared.'};
    if(from.ambiguous || to.ambiguous)return {status:'CLARIFY',answer:'More than one location matches that request. Use the exact source and destination names.'};
    if(!request.quantity || request.quantity<1)return {status:'CLARIFY',answer:'How many units should move?',awaitingField:'quantity'};
    return createProposal(database,ctx,message,'inventory.transfer',{skuId:sku.row.id,sourceLocationId:from.row.id,
      destinationLocationId:to.row.id,quantity:request.quantity,reference:request.reference},
    `Move ${request.quantity} × ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} from ${from.row.name} to ${to.row.name}.`);
  }
  const place=await resolveOne(database,'locations',ctx.workspaceId,request.location,'name');
  if(place.missing)return {status:'CLARIFY',answer:'Which location is this for?',awaitingField:'location'};
  if(place.notFound)return {status:'CLARIFY',answer:`I could not find a location matching “${request.location}”. Nothing was prepared.`};
  if(place.ambiguous)return {status:'CLARIFY',answer:'More than one location matches that request. Use its exact name.'};
  if(request.action==='adjust'){
    if(request.countedQuantity===null)return {status:'CLARIFY',answer:'What was the physical count?',awaitingField:'countedQuantity'};
    if(!request.reason)return {status:'CLARIFY',answer:'Why is the count being corrected?',awaitingField:'reason'};
    const recorded=Number((await database.query(`SELECT on_hand FROM balances
      WHERE workspace_id=$1 AND sku_id=$2 AND location_id=$3`,
    [ctx.workspaceId,sku.row.id,place.row.id])).rows[0]?.on_hand||0);
    if(recorded===request.countedQuantity)return {status:'ANSWERED',
      answer:`${sku.row.code} at ${place.row.name} already records ${recorded} physically on hand, matching the count. No correction was prepared.`,
      rows:[],columns:[]};
    return createProposal(database,ctx,message,'inventory.adjust',{skuId:sku.row.id,locationId:place.row.id,
      countedQuantity:request.countedQuantity,reasonCode:'physical_count',notes:request.reason,reference:request.reference},
    `Correct ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} at ${place.row.name} from ${recorded} recorded units to ${request.countedQuantity} counted units. Reason: ${request.reason}.`);
  }
  if(!request.quantity || request.quantity<1)return {status:'CLARIFY',answer:'How many units?',awaitingField:'quantity'};
  const type=request.action==='receive'?'inventory.receive':'inventory.issue';
  const accountingEnabled=request.action==='receive'&&Boolean((await database.query(`SELECT 1 FROM accounting_settings
    WHERE workspace_id=$1 AND enabled=1`,[ctx.workspaceId])).rows.length);
  return createProposal(database,ctx,message,type,{skuId:sku.row.id,locationId:place.row.id,quantity:request.quantity,
    reasonCode:request.action==='issue'?'other':undefined,notes:request.reason,reference:request.reference},
  `${request.action==='receive'?'Receive':'Issue'} ${request.quantity} × ${sku.row.name}${sku.row.variant_label?` · ${sku.row.variant_label}`:''} ${request.action==='receive'?'into':'from'} ${place.row.name}.`+
    (accountingEnabled?' Physical stock only: no purchase cost or supplier liability is recorded. These units cannot be sold until their cost is established through a verified purchasing or opening-balance workflow.':''));
}

async function createProposal(database,ctx,message,actionType,payload,summary) {
  const agent=require('../commercial/agent-plan'), job=agent.actionJob(actionType,'draft',payload);
  if(job){
    const state=await agent.accountState(database,ctx.workspaceId);
    const plan=agent.actionPlan(state,actionType);
    if(plan!==undefined)agent.requireJob(plan,job,'draft');
  }
  if(actionType==='customer_invoice.create'){
    const quote=await require('../pricing/postgres-invoice-pricing').quote(database,ctx,payload);
    if(quote.violations.length)throw new ValidationError('The invoice exceeds a pricing safeguard. Nothing was prepared.');
    payload={...payload,pricingQuoteHash:require('../pricing/postgres-promotions').quoteHash(quote),expectedPricingTotalMinor:quote.totalMinor};
    const customer=(await database.query("SELECT name FROM customers WHERE workspace_id=$1 AND id=$2 AND record_state='ACTIVE'",[ctx.workspaceId,payload.customerId])).rows[0];if(!customer)throw new ValidationError('Choose an active customer in this business.');
    summary=`Record an invoice owed by ${customer.name}: ${payload.quantity} × ${payload.description} at ${pricing.formatMinor(quote.lines[0].unitPriceMinor,quote.currency)} each, discount ${pricing.formatMinor(quote.discountMinor,quote.currency)}, tax ${pricing.formatMinor(quote.taxMinor,quote.currency)}. Exact amount owed ${pricing.formatMinor(quote.totalMinor,quote.currency)}. Issue ${payload.issueDate}; due ${payload.dueDate||'not supplied'}. This posts the invoice only; no stock, payment or email changes.`;
  }
  if(actionType==='sales_order.create'){
    const promotions=require('../pricing/postgres-promotions'),original=JSON.parse(JSON.stringify(payload)),requestedPricingHash=promotions.hash(original);
    if(ctx.planStepKey){const existing=(await database.query('SELECT id,action_type,payload,summary,status FROM stockchief_runtime.assistant_action_proposals WHERE workspace_id=$1 AND actor_user_id=$2 AND idempotency_key=$3',[ctx.workspaceId,ctx.actorId,ctx.planStepKey])).rows[0];
      if(existing){if(existing.action_type!==actionType||existing.payload.requestedPricingHash!==requestedPricingHash)throw new InvariantError('The prepared order scope changed during resumption. Review the current request.','proposal_scope_changed');return {status:'PREPARED',answer:existing.status==='PENDING'?'The exact order proposal is still waiting for your approval.':'This order proposal already has a recorded decision; its canonical status is preserved.',proposal:{id:existing.id,summary:existing.summary,actionType}};}}
    const quote=await promotions.prepareQuote(database,ctx,original);
    await require('../sales/agent-customer-pricing').checkOrder(database,ctx,original,quote);
    if(quote.violations.length)throw new ValidationError('This order needs a pricing review before approval: '+[...new Set(quote.violations.map(v=>v.kind.replaceAll('_',' ')))].join(', ')+'. Nothing was changed.');
    payload={...payload,requestedPricingHash,pricingInputLines:original.lines,pricingInputDiscountMinor:original.discountMinor||0,pricingQuoteHash:promotions.quoteHash(quote),
      discountMinor:quote.discountMinor,taxMinor:quote.taxMinor,lines:quote.lines.map((line,index)=>({...original.lines[index],unitPriceMinor:line.unitPriceMinor}))};
    const products=(await database.query('SELECT s.id,s.code,i.name FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id WHERE s.workspace_id=$1 AND s.id=ANY($2::text[])',[ctx.workspaceId,quote.lines.map(l=>l.skuId)])).rows;
    const party=(await database.query('SELECT name FROM customers WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,payload.customerId])).rows[0],location=payload.fulfillmentLocationId?(await database.query('SELECT name FROM locations WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,payload.fulfillmentLocationId])).rows[0]:null;
    const agentOrder=await require('../commercial/agent-plan').accountState(database,ctx.workspaceId);
    if(require('../commercial/agent-plan').usesAgentTerms(agentOrder)&&quote.totalMinor>0)payload.training=require('../autopilot/draft-authority').scope(payload.customerId,quote.currency,quote.totalMinor,
      {delivery:payload.deliveryMethod,address:payload.shipToAddress||null,location:payload.fulfillmentLocationId||null,skus:[...new Set(quote.lines.map(l=>l.skuId))].sort()},
      'Customer order drafts for '+party.name+' using these products and delivery details. The limit is the complete order total. New customer or delivery details need individual confirmation.');
    summary=`Prepare one draft order for ${party.name}:\n`+quote.lines.map(line=>{const p=products.find(p=>p.id===line.skuId);return `${line.quantity} × ${p.name} (${p.code}) at ${pricing.formatMinor(line.unitPriceMinor,quote.currency)} each; line discount ${pricing.formatMinor(line.discountMinor,quote.currency)}.`;}).join('\n')+`\n${payload.deliveryMethod==='PICKUP'?'Pickup':'Delivery'}${location?' from '+location.name:''}${payload.shipToAddress?' to '+payload.shipToAddress:''}. Reference ${payload.reference||'not supplied'}. Exact total ${pricing.formatMinor(quote.totalMinor,quote.currency)}; discounts ${pricing.formatMinor(quote.discountMinor,quote.currency)}, tax ${pricing.formatMinor(quote.taxMinor,quote.currency)}. Draft only: no stock reservation, fulfillment, invoice, payment or email.`+(quote.unusedCodes.length?' Unused codes: '+quote.unusedCodes.join(', ')+'.':'');
  }
  const id=newId('pgprop');
  const key=ctx.planStepKey||`assistant:${id}`;
  const inserted=await database.query(`INSERT INTO stockchief_runtime.assistant_action_proposals
    (id,workspace_id,actor_user_id,action_type,payload,summary,source_message,idempotency_key)
    VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
    ON CONFLICT(workspace_id,idempotency_key) DO NOTHING RETURNING id`,
  [id,ctx.workspaceId,ctx.actorId,actionType,JSON.stringify(payload),summary,message,key]);
  let proposalId=inserted.rows[0]?.id;
  if(!proposalId){
    const existing=(await database.query(`SELECT id,action_type,payload FROM stockchief_runtime.assistant_action_proposals
      WHERE workspace_id=$1 AND idempotency_key=$2 AND actor_user_id=$3`,[ctx.workspaceId,key,ctx.actorId])).rows[0];
    if(existing&&(existing.action_type!==actionType||!require('node:util').isDeepStrictEqual(existing.payload,JSON.parse(JSON.stringify(payload)))))
      throw new InvariantError('The prepared operation changed during resumption. Review the current scope before proceeding.','proposal_scope_changed');
    proposalId=existing?.id;
  }
  if(!proposalId)throw new InvariantError('A prepared change could not be recovered safely.','proposal_idempotency');
  return {status:'PREPARED',answer:`${summary} Nothing has changed yet. Review and approve the exact change.`,
    proposal:{id:proposalId,summary,actionType}};
}

async function storeInteraction(database,ctx,message,intent,result,id=newId('pgask')) {
  const storedIntent={...intent,...(result.carryForward||{}),...(ctx.conversationId?{chatId:ctx.conversationId}:{}),...(ctx.goalId?{parentGoalId:ctx.goalId}:{}),presentation:{columns:result.columns || [],
    columnLabels:result.columnLabels||{},choices:result.choices || [],handoff:result.handoff || null,
    reason:result.reason||null,awaitingField:result.awaitingField||null,emailFlow:result.emailFlow||null,
    researchViews:result.researchViews||[],chartAmounts:result.chartAmounts||null,
    // Job 153: the filtered list and the records this answer read.
    // A page opened or a general explanation has no records behind it.
    sources:intent?.intent==='navigation'||result.general?[]:require('./answer-sources').collect(result)}};
  await database.query(`INSERT INTO stockchief_runtime.assistant_interactions
    (id,workspace_id,actor_user_id,message,intent,answer,evidence,status)
    VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8)`,[id,ctx.workspaceId,ctx.actorId,message,JSON.stringify(storedIntent),
    result.answer,JSON.stringify(result.rows || []),result.status]);
  return id;
}

function capabilityService({nativeFacts=false}={}){return {
  lookup:(db,ctx,request,options={})=>lookup(db,ctx,request,{...options,nativeFacts}),prepareAction,prepareInstruction,
  discover:(db,scope)=>require('./postgres-discovery').describe(db,scope),
  verifyProposal:async(db,scope,result)=>{
    if(!result?.proposal?.id)return false;
    const saved=await getProposal(db,scope.workspaceId,result.proposal.id).catch(()=>null);
    return Boolean(saved&&saved.status==='PENDING'&&saved.workspace_id===scope.workspaceId);
  },navigate:(_db,_scope,id)=>require('../web/postgres-navigation').destinationById(id),
  navigateRecord:(db,scope,kind,reference)=>require('../web/postgres-record-destinations').resolve(db,scope,kind,reference)};}

async function recordCapabilityOutcome(database,ctx,message,outcome,{batchId=null,planId=null,index=0,count=1,
  pending=null}={}){
  const interactionId=newId('pgask'),result=outcome.result;
  Object.assign(result,require('./capability-outcome-presentation').present(message,outcome,{batchId,planId,index,count,pending,interactionId}));
  result.interactionId=await storeInteraction(database,ctx,message,result.intent,result,interactionId);
  return result;
}

/** The production Ask entry point. Language selects registered contracts;
 * canonical services retain exclusive authority over business state. */
function fundedAskProvider(database,ctx,rawProvider,prefix,
  wrapModel=require('../commercial/model').wrap,verificationProvider=null){
  if(!rawProvider)return null;
  let call=0,fundingKey=null;
  const completeWith=async(modelProvider,request)=>{
    const key=`${prefix}:${call++}`;
    // A failed model attempt reverses its credit reservation. The next attempt
    // must establish new funding before any later calls can be internal.
    const options=fundingKey?{chargeCustomer:false,fundingKey}:{};
    const response=await wrapModel(database,ctx,modelProvider,'ask',key,options).complete(request);
    if(!fundingKey)fundingKey=key;
    return response;
  };
  return {...rawProvider,
    promptByteAllowance:async request=>{
      const bounded=wrapModel(database,ctx,rawProvider,'ask',`${prefix}:${call}`,
        fundingKey?{chargeCustomer:false,fundingKey}:{});
      return typeof bounded.promptByteAllowance==='function'?bounded.promptByteAllowance(request):Infinity;
    },complete:(request)=>completeWith(rawProvider,request),
    verifyComplete:verificationProvider?(request)=>completeWith(verificationProvider,request):null};
}

async function askCapabilities(database,ctx,message,options={}){
  await require('../commercial/enforcement').workspace(database,ctx.workspaceId,'ask.lookup');
  const clean=String(message||'').trim();if(!clean)throw new ValidationError('Ask a question or describe what should happen.');
  const rawProvider=options.provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('fast')):null);
  const strongVerifier=options.verificationProvider||(options.provider?null:
    require('./answer-verification-provider').create());
  const usageKey=String(options.usageKey||newId('askusage'));
  const provider=fundedAskProvider(database,ctx,rawProvider,`${usageKey}:capability`,
    require('../commercial/model').wrap,strongVerifier);
  const history=(await database.query(`SELECT id,message,answer,status,intent FROM stockchief_runtime.assistant_interactions
    WHERE workspace_id=$1 AND actor_user_id=$2 AND ($3::timestamptz IS NULL OR created_at > $3::timestamptz) AND ($4::text IS NULL OR intent->>'chatId'=$4)
    ORDER BY created_at DESC,id DESC LIMIT 6`,[ctx.workspaceId,ctx.actorId,options.startedAt||null,options.conversationId||null])).rows.reverse();
  const latest=history.at(-1);let pending=!options.newRequest&&['CLARIFY','PREPARED'].includes(latest?.status)
    &&latest.intent?.controlPlane?.capability
    ?{capability:latest.intent.controlPlane.capability,args:latest.intent.controlPlane.args,
      question:latest.answer,originalMessage:latest.intent.controlPlane.originalMessage||latest.message,
      status:latest.status,
      awaitingField:latest.intent.presentation?.awaitingField||null,
      choices:latest.intent.presentation?.choices||[],
      proposalId:latest.intent.controlPlane.pendingProposalId||latest.intent.proposalId||null}:null;
  if(pending?.proposalId){
    const active=await getProposal(database,ctx.workspaceId,pending.proposalId).catch(()=>null);
    if(!active||active.status!=='PENDING')pending=null;
  }
  if(options.continueInteractionId){
    if(latest?.id!==options.continueInteractionId||pending?.status!=='CLARIFY'
      ||pending.capability!=='communication.send_email'||pending.awaitingField!=='body')
      throw new ValidationError('That email question is no longer current. Reload this conversation before replying. Nothing was sent.');
    const contract=require('./postgres-capability-registry').registry.get(pending.capability);
    const actor=(await database.query(`SELECT role,permissions FROM users
      WHERE workspace_id=$1 AND id=$2`,[ctx.workspaceId,ctx.actorId])).rows[0];
    if(!actor)throw new ValidationError('This inventory membership is unavailable. Nothing was sent.');
    const step={contract,args:{...pending.args,body:clean},dependsOn:[],continuesPending:true};
    const outcome=await require('./postgres-control-plane').executeStep(capabilityService(),database,ctx,step,
      {actor,provider,rawProvider,sourceMessage:clean,pending,page:options.page||null,usageKey});
    return recordCapabilityOutcome(database,ctx,clean,{step,...outcome},{pending});
  }
  const selection=await require('./postgres-control-plane').run(capabilityService(),database,ctx,clean,
    {provider,rawProvider,history,pending,page:options.page||null,usageKey});
  const {outcomes,steps}=selection;const batchId=steps.length>1?newId('pgaskbatch'):null;
  for(const outcome of outcomes){
    if(outcome.step?.continuesPending&&pending?.proposalId&&outcome.result.status==='PREPARED'
      &&outcome.result.proposal?.id!==pending.proposalId){
      const replaced=await supersedePendingProposal(database,ctx,pending.proposalId,
        outcome.result.proposal.id,outcome.args);
      if(!replaced)Object.assign(outcome.result,{status:'CLARIFY',proposal:null,
        answer:'The earlier change was already completed or discarded. This correction was not prepared. Review the current record before asking again.',
        reason:'stale_correction'});
    }
    if(outcome.step?.continuesPending&&pending?.proposalId&&outcome.result.status==='CLARIFY')
      outcome.result.pendingProposalId=pending.proposalId;
  }
  const plan=await require('./postgres-capability-plans').save(database,ctx,clean,batchId,steps,outcomes);
  const results=[];
  for(const [index,outcome] of outcomes.entries()){
    if(outcome.result.reason==='dependency_waiting')continue;
    results.push(await recordCapabilityOutcome(database,ctx,clean,outcome,
      {batchId,planId:plan?.id,index,count:steps.length||1,pending}));
  }
  if(results.length===1)return results[0];
  return {status:results.some((row)=>row.status==='CLARIFY')?'CLARIFY':
    results.some((row)=>row.status==='PREPARED')?'PREPARED':'ANSWERED',
  answer:results.map((row)=>row.answer).filter(Boolean).join(' '),results};
}

async function buildReportDefinition(database,ctx,message,{provider=null,priorReport=null,priorRequests=[],acceptReport=null,onProgress=null}={}){
  await require('../commercial/enforcement').workspace(database,ctx.workspaceId,'ask.lookup');
  const raw=provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('reports')):null);
  if(!require('../reports/builder-entry').standardDefinition(message,'USD')){const availability=await require('../reports/build-availability').state(database,{provider:raw});if(!availability.available)return {status:'CLARIFY',answer:availability.message,creditsUsed:0,rows:[],columns:[]};}
  const reportModel=(db,context,provider,operation,key,options={})=>require('../commercial/model').wrap(db,context,provider,operation,key,{...options,includedReport:true});
  const prefix=newId('report-build'),funded=fundedAskProvider(database,ctx,raw,prefix,reportModel),settlement=require('../reports/build-usage');
  try{const result=await require('../reports/postgres-ask').prepare(database,ctx,message,{provider:funded,priorReport,priorRequests,onProgress});
    // A generated definition is only useful once its permissions and draft storage succeed.
    if(result.reportConfig&&acceptReport)result.reportConfig=await acceptReport(result.reportConfig);
    const creditsUsed=await settlement.settle(database,ctx,prefix,{failed:!result.reportConfig});return {...result,creditsUsed};
  }catch(error){await settlement.settle(database,ctx,prefix,{failed:true});error.creditsUsed=0;throw error;}
}

async function prepareInstruction(database,ctx,message,options={}){
    let proposal;
    try{proposal=await operatingInstructions.interpret(database,ctx,message,options);}
    catch(error){
      if(error.code==='validation_error'&&error.details?.reason==='instruction_input_required'&&error.effectMayHaveOccurred===false)
        return {status:'CLARIFY',reason:'clarification_required',answer:error.details.question,question:error.details.question,missingInformation:error.details.question};
      throw error;
    }
  if(proposal.questions.length)return {status:'CLARIFY',answer:proposal.questions[0],proposal:{id:proposal.id,
    summary:proposal.summary,actionType:'operating.instruction',href:`/operating-instructions/${proposal.id}?from=ask`}};
  return {status:'PREPARED',answer:`${proposal.summary} Nothing is in force yet. Review the exact limits and approve once.`,
    proposal:{id:proposal.id,summary:proposal.summary,actionType:'operating.instruction',href:`/operating-instructions/${proposal.id}?from=ask`}};
}

async function listInteractions(database,workspaceId,limit=20,{actorId=null,startedAt=null,conversationId=null}={}) {
  const result=await database.query(`SELECT i.*,parent.id AS parent_goal_id
    FROM stockchief_runtime.assistant_interactions i
    LEFT JOIN LATERAL (SELECT g.id,g.checkpoint->>'chatId' AS chat_id FROM stockchief_runtime.assistant_goals g
      WHERE g.workspace_id=i.workspace_id AND g.actor_user_id=i.actor_user_id
        AND (g.id=i.intent->>'parentGoalId' OR g.id=i.intent->>'batchId'
          OR left(i.intent->>'batchId',length(g.id)+1)=g.id||':')
      ORDER BY g.created_at DESC,g.id DESC LIMIT 1) parent ON true
    WHERE i.workspace_id=$1 AND ($3::text IS NULL OR i.actor_user_id=$3)
      AND ($4::timestamptz IS NULL OR i.created_at > $4::timestamptz)
      AND ($5::text IS NULL OR i.intent->>'chatId'=$5 OR parent.chat_id=$5 OR i.intent->>'chatId' IS NULL AND parent.chat_id IS NULL)
    ORDER BY i.created_at DESC,i.id DESC LIMIT $2`,[workspaceId,Math.min(500,Math.max(1,limit)),actorId,startedAt,conversationId]);
  return result.rows.map((row)=>({...row,intent:row.intent || {},evidence:row.evidence || []})).sort((left,right)=>{
    const byTime=new Date(left.created_at)-new Date(right.created_at);if(byTime)return byTime;
    if(left.intent.batchId&&left.intent.batchId===right.intent.batchId)return Number(left.intent.requestIndex)-Number(right.intent.requestIndex);
    return String(left.id).localeCompare(String(right.id));
  });
}

async function continueEmail(database,ctx,input,options={}){
  await require('../commercial/enforcement').workspace(database,ctx.workspaceId,'ask.lookup');
  const latest=(await database.query(`SELECT id,message,intent,status FROM stockchief_runtime.assistant_interactions
    WHERE workspace_id=$1 AND actor_user_id=$2 AND ($3::timestamptz IS NULL OR created_at > $3::timestamptz)
    ORDER BY created_at DESC,id DESC LIMIT 1`,[ctx.workspaceId,ctx.actorId,options.startedAt||null])).rows[0];
  const flow=latest?.intent?.presentation?.emailFlow;
  if(!latest||latest.id!==input.interactionId||latest.status!=='CLARIFY'
    ||latest.intent?.action!=='send_email'||!['missing_contact','missing_email'].includes(flow?.kind))
    throw new ValidationError('This email question has changed. Read the latest reply before continuing.');
  const email=trimOrNull(input.email);
  if(!email||email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new ValidationError('Enter the exact valid email address to use.');
  const mode=String(input.mode||'');
  if(flow.kind==='missing_contact'&&!['one_off','add_supplier','add_customer'].includes(mode))
    throw new ValidationError('Choose whether to add this contact or send once.');
  if(flow.kind==='missing_contact'&&flow.recipientKind&&mode.startsWith('add_')
    &&mode!==`add_${flow.recipientKind}`)throw new ValidationError('The contact type must match the original request.');
  if(flow.kind==='missing_email'&&!['once','save'].includes(mode))
    throw new ValidationError('Choose whether to save the email on this contact.');
  const original=latest.intent.resolvedRequestText||latest.message;
  const continuationArgs={...latest.intent.controlPlane?.args,recipientEmail:email,
    recipientMode:flow.kind==='missing_contact'?mode:null,
    saveEmailToContact:flow.kind==='missing_email'&&mode==='save'};
  const request={...latest.intent,...continuationArgs,action:'send_email'};
  const message=flow.kind==='missing_contact'
    ?`${mode==='one_off'?'Send once without adding':`Add ${flow.name} as a ${mode.slice(4)} and send`} to ${email}`
    :`${mode==='save'?'Save and use':'Use once'} ${email} for ${flow.name}`;
  const provider=options.provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('fast')):null);
  const result=await prepareAction(database,ctx,`${original} — ${message}`,request,{
    emailDraftProvider:provider?require('../commercial/model').wrap(database,ctx,provider,'ask',
      `${options.usageKey||newId('askusage')}:email-draft`):null});
  const storedIntent={...request,intent:'action',resolvedRequestText:original,
    controlPlane:{...latest.intent.controlPlane,args:continuationArgs,originalMessage:original},
    ...(result.proposal?{proposalId:result.proposal.id,
      proposalHref:result.proposal.href||`/actions/${result.proposal.id}`}:{})};
  result.interactionId=await storeInteraction(database,ctx,message,storedIntent,result);
  return result;
}

async function reviseEmailProposal(database,ctx,id,input){
  const subject=trimOrNull(input.subject);const body=trimOrNull(input.body);
  if(!subject||subject.length>200||!body||body.length>6000)
    throw new ValidationError('The email needs a subject and message within the allowed length.');
  return database.transaction(async(client)=>{
    const proposal=await getProposal(database,ctx.workspaceId,id,true,client);
    if(proposal.actor_user_id!==ctx.actorId||proposal.action_type!=='communication.send_email'
      ||proposal.status!=='PENDING')throw new ValidationError('That email draft is no longer editable.');
    const payload={...proposal.payload,subject,body,draftPolished:false,editedByOwner:true};
    await client.query(`UPDATE stockchief_runtime.assistant_action_proposals SET payload=$3::jsonb
      WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,[ctx.workspaceId,id,JSON.stringify(payload)]);
    return payload;
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function getProposal(database,workspaceId,id,lock=false,client=database) {
  const result=await client.query(`SELECT * FROM stockchief_runtime.assistant_action_proposals
    WHERE workspace_id=$1 AND id=$2${lock?' FOR UPDATE':''}`,[workspaceId,id]);
  if(!result.rows.length)throw new NotFoundError('That prepared change could not be found.');
  return result.rows[0];
}

async function supersedePendingProposal(database,ctx,oldId,newId,args){
  return database.transaction(async(client)=>{
    const old=await getProposal(database,ctx.workspaceId,oldId,true,client);
    const replacement=await getProposal(database,ctx.workspaceId,newId,true,client);
    if(old.actor_user_id!==ctx.actorId||replacement.actor_user_id!==ctx.actorId)
      throw new ValidationError('The prepared change does not belong to this user.');
    if(old.status!=='PENDING'){
      await client.query(`UPDATE stockchief_runtime.assistant_action_proposals
        SET status='CANCELLED',cancelled_at=now() WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,
      [ctx.workspaceId,newId]);return false;
    }
    if(replacement.status!=='PENDING')throw new ValidationError('The replacement is no longer waiting for review.');
    await client.query(`UPDATE stockchief_runtime.assistant_action_proposals
      SET status='CANCELLED',cancelled_at=now() WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,
    [ctx.workspaceId,oldId]);
    const plans=(await client.query(`SELECT * FROM stockchief_runtime.assistant_capability_plans
      WHERE workspace_id=$1 AND actor_user_id=$2 AND status='WAITING' AND steps @> $3::jsonb FOR UPDATE`,
    [ctx.workspaceId,ctx.actorId,JSON.stringify([{proposalId:oldId}])])).rows;
    for(const plan of plans){
      const steps=plan.steps;const step=steps.find((entry)=>entry.proposalId===oldId);
      if(!step)continue;
      if(old.action_type===replacement.action_type){
        step.proposalId=newId;step.args=args;step.state='WAITING';step.reason=null;
      }else{step.state='BLOCKED';step.reason='changed_operation';}
      const waiting=steps.find((entry)=>entry.state==='WAITING');
      await client.query(`UPDATE stockchief_runtime.assistant_capability_plans
        SET steps=$3::jsonb,status=$4,waiting_proposal_id=$5,updated_at=now()
        WHERE workspace_id=$1 AND id=$2`,[ctx.workspaceId,plan.id,JSON.stringify(steps),
        waiting?'WAITING':'BLOCKED',waiting?.proposalId||null]);
    }
    return true;
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function continuationProvider(database,ctx,provider){
  if(ctx.goalId){const goal=await require('./postgres-goal-store').get(database,ctx,ctx.goalId);
    if(goal?.checkpoint.runtime==='codex-staging')return {name:'openai',model:'gpt-6.1-sol',
      complete:async()=>{throw new ValidationError('UNAPPROVED_HELPER_MODEL_CALL');}};
  }
  return provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('fast')):null);
}
async function nativeOwnsMissionAnswer(database,ctx){return Boolean(ctx.goalId&&(await database.query("SELECT 1 FROM stockchief_runtime.assistant_goals WHERE workspace_id=$1 AND actor_user_id=$2 AND id=$3 AND checkpoint->>'runtime'='codex-staging'",[ctx.workspaceId,ctx.actorId,ctx.goalId])).rows.length);}
async function continueApprovedPlans(database,ctx,proposalId,options={}){
  const linked=(await require('./postgres-capability-plans').missionForProposal(database,ctx.workspaceId,ctx.actorId,proposalId));
  if(linked?.goal_id)ctx={...ctx,goalId:linked.goal_id};
  const rawProvider=await continuationProvider(database,ctx,options.provider);
  const provider=fundedAskProvider(database,ctx,rawProvider,`plan:${proposalId}`),nativeAnswerOwner=await nativeOwnsMissionAnswer(database,ctx);
  return require('./postgres-capability-plans').resume(database,ctx,proposalId,{
    service:capabilityService({nativeFacts:nativeAnswerOwner}),nativeAnswerOwner,provider,rawProvider,
    executeAuthorizedProposal:(id,missionId)=>executeProposalCore(database,ctx,id,{missionPlanId:missionId}),
    record:(plan,index,outcome)=>recordCapabilityOutcome(database,ctx,plan.source_message,outcome,
      {batchId:plan.batch_id,planId:plan.id,index,count:plan.steps.length}),
  });
}

async function executeProposalCore(database,ctx,id,{missionPlanId=null,receiptRoutine=false,invoiceRoutine=false,arrivedStockRoutine=false,pickReleaseRoutine=false,repeatRoutine=false,statementRoutine=false,quoteRoutine=false}={}){
  await entitlements.assertCapability(database,await entitlements.ownerScopeForWorkspace(database,ctx.workspaceId),'ask.prepare_actions');
  const committed=await database.transaction(async(client)=>{
    const proposal=await getProposal(database,ctx.workspaceId,id,true,client);
    if(proposal.action_type==='catalog.restore_margin')await require('../pricing/agent-margin-prices').assertOwner(client,ctx);
    if(proposal.status==='EXECUTED')return {...proposal,replayed:true};
    if(proposal.status!=='PENDING')throw new InvariantError('That prepared change is no longer waiting for approval.',
      'proposal_not_pending');
    const contract=require('./postgres-capability-registry').registry.get(proposal.action_type);
    if(!contract||contract.kind!=='mutation')throw new InvariantError('That prepared action is not registered.','proposal_action_unknown');
    const agentPolicy=require('../commercial/agent-plan'),agentAccount=await agentPolicy.accountState(client,ctx.workspaceId);
    let routineAuthority=null;
    if(receiptRoutine){
      if(contract.name!=='customer_payment.match_bank_line')throw new ValidationError('Receipt authority cannot run another kind of action.');
      routineAuthority=await require('../accounting/agent-customer-payment-matches').requireRoutineAuthority(client,ctx);
    }
    if(invoiceRoutine){
      if(contract.name!=='purchase_order.record_supplier_invoice')throw new ValidationError('Supplier invoice authority cannot run another kind of action.');
      routineAuthority=await require('../purchasing/agent-invoice-routine').requireRoutineAuthority(client,ctx);
    }
    if(arrivedStockRoutine){
      if(contract.name!=='sales_order.reserve_arrived')throw new ValidationError('Arrived stock authority cannot run another kind of action.');
      routineAuthority=await require('../sales/agent-arrived-stock').requireRoutineAuthority(client,ctx);
    }
    if(pickReleaseRoutine){
      if(contract.name!=='warehouse.release_orders')throw new ValidationError('Pick release authority cannot run another kind of action.');
      routineAuthority=await require('../warehouse/agent-pick-release').requireRoutineAuthority(client,ctx);
    }
    if(repeatRoutine){
      if(contract.name!=='sales_order.repeat')throw new ValidationError('Repeat order authority cannot run another kind of action.');
      routineAuthority=await require('../sales/agent-repeat-orders').requireRoutineAuthority(client,ctx,proposal.payload);
    }
    if(statementRoutine){
      if(contract.name!=='customer.statement')throw new ValidationError('Statement request authority cannot run another kind of action.');
      routineAuthority=await require('../accounting/agent-statement-requests').requireRoutineAuthority(client,ctx,proposal.payload);
    }
    if(quoteRoutine){
      if(contract.name!=='sales_quote.create')throw new ValidationError('Quote request authority cannot run another kind of action.');
      routineAuthority=await require('../sales/agent-quote-requests').requireRoutineAuthority(client,ctx,proposal.payload);
    }
    const automatic=Boolean(missionPlanId)||receiptRoutine||invoiceRoutine||arrivedStockRoutine||pickReleaseRoutine||repeatRoutine||statementRoutine||quoteRoutine;
    const stopped=await agentPolicy.stopped(client,ctx.workspaceId,agentAccount,contract.name,automatic,proposal.payload);
    if(stopped)throw new ValidationError(stopped);
    const operation=automatic?'automatic':'draft', job=agentPolicy.actionJob(contract.name,operation,{...proposal.payload,idempotencyKey:proposal.idempotency_key});
    const tier=agentPolicy.actionPlan(agentAccount,contract.name);
    if(automatic&&job&&tier!==undefined&&agentAccount.plan&&agentAccount.plan!=='starter'&&agentPolicy.usesAgentTerms(agentAccount)&&agentPolicy.needsPerson(contract.name,proposal.payload,agentAccount)){
      agentPolicy.requireJob(tier,job,'draft');
      throw new ValidationError('This step needs its own confirmation. Review the individual action to proceed.');
    }
    let taughtRule=false;
    if(job && tier!==undefined){
      const trained=operation==='automatic'&&agentPolicy.allowance(agentAccount.plan,job)==='trained'&&await require('../autopilot/draft-authority').trained(client,ctx.workspaceId,contract.name,proposal.payload);
      agentPolicy.requireJob(tier,job,operation,{trained});taughtRule=trained;
    }
    if(automatic && agentAccount.plan && agentPolicy.usesAgentTerms(agentAccount) && agentPolicy.needsPerson(contract.name,proposal.payload,agentAccount))
      throw new ValidationError('This step needs its own confirmation. Review the individual action to proceed.');
    if(contract.name==='sales_order.create')await require('../sales/agent-customer-pricing').checkOrder(client,ctx,proposal.payload);
    if(automatic&&['sales_order.reserve_all','sales_order.allocation_priority'].includes(contract.name))await require('../sales/agent-order-reservations').automaticAuthority(client,ctx,proposal.payload,contract.name);
    if((missionPlanId||repeatRoutine)&&agentPolicy.usesAgentTerms(agentAccount)&&await agentPolicy.customerOrderNeedsPerson(client,ctx.workspaceId,contract.name,proposal.payload,null,agentAccount))
      throw new ValidationError('Individually approve this customer order or teach an eligible routine for these delivery details.');
    if(missionPlanId){const plan=(await client.query(`SELECT * FROM stockchief_runtime.assistant_capability_plans
        WHERE workspace_id=$1 AND id=$2 FOR UPDATE`,[ctx.workspaceId,missionPlanId])).rows[0];
      if(!plan||plan.actor_user_id!==ctx.actorId||plan.authorization_mode!=='MISSION'
        ||plan.approval_status!=='APPROVED')throw new InvariantError(
        'This mission no longer has authority for automatic execution.','mission_authority_missing');
      const step=(plan.steps||[]).find((entry)=>entry.proposalId===id);
      if(!step||step.capability!==proposal.action_type)throw new InvariantError(
        'The prepared action is outside the frozen mission plan.','mission_action_mismatch');
      if(plan.plan_hash!==require('./postgres-capability-plans').planHash(plan.approved_steps||[]))
        throw new InvariantError('The frozen mission plan failed its integrity check.','mission_plan_changed');}
    const actor=(await client.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',
      [ctx.workspaceId,ctx.actorId])).rows[0];
    require('../actions/permissions').assertCan(actor,contract.permission,contract.name);
    if(contract.ownerOnly&&actor.role!=='owner')throw new ValidationError(
      'Only this inventory’s owner can approve this change.');
    // Job 176: a person's approval limit for refunds, write-offs and landed costs.
    const approvalRequest=await require('../autopilot/approval-desk').proposalRequest(client,ctx.workspaceId,proposal);
    if(approvalRequest)await require('../autopilot/approval-desk').assertLimit(client,ctx,approvalRequest);
    // Job 205: over the owner's amount, two people must have approved it.
    if(approvalRequest)await require('../autopilot/two-person-approval').assertProposal(client,ctx,proposal,approvalRequest);
    if(contract.commercialCapability)await entitlements.assertCapability(client,
      await entitlements.ownerScopeForWorkspace(client,ctx.workspaceId),contract.commercialCapability);
    for(const capability of contract.additionalCommercialCapabilities||[])await entitlements.assertCapability(client,
      await entitlements.ownerScopeForWorkspace(client,ctx.workspaceId),capability);
    const payload={...proposal.payload,idempotencyKey:proposal.idempotency_key};
    const postage=['shipping.label','shipping.batch_purchase'].includes(contract.name)&&agentPolicy.usesAgentTerms(agentAccount);
    const paymentMatch=contract.name==='customer_payment.match_bank_line'&&agentPolicy.usesAgentTerms(agentAccount);
    const invoiceMatch=contract.name==='purchase_order.record_supplier_invoice'&&agentPolicy.usesAgentTerms(agentAccount);
    const arrivedStock=contract.name==='sales_order.reserve_arrived'&&agentPolicy.usesAgentTerms(agentAccount);
    const invoiceDispute=contract.name==='supplier_invoice.dispute'&&agentPolicy.usesAgentTerms(agentAccount);
    const executionContext=contract.name==='shipping.prepare_export_papers'?{...ctx,agentExportPaperScope:automatic?'automatic':'individual'}:contract.name==='customer_return.send_label'?{...ctx,agentReturnLabelScope:automatic?'automatic':'individual'}:contract.name==='warehouse.release_partial_order'?{...ctx,agentPartialShipmentScope:automatic?'automatic':'individual'}:contract.name==='inventory.plan_annual_stocktake'?{...ctx,agentAnnualPlanningScope:automatic?'automatic':'individual'}:contract.name==='sales_quote.followup'?{...ctx,agentQuoteFollowupScope:automatic?'automatic':'individual'}:contract.name==='customer.statement'?{...ctx,agentCustomerStatementScope:automatic?'automatic':'individual'}:contract.name==='landed_cost.apply'?{...ctx,agentLandedCostScope:automatic?'automatic':'individual'}:contract.name==='warehouse.prepare_putaway'?{...ctx,agentPutawayScope:automatic?'automatic':'individual'}:postage?{...ctx,agentPostageScope:automatic?'automatic':'individual'}:paymentMatch?{...ctx,agentPaymentScope:automatic?'automatic':'individual'}:invoiceMatch?{...ctx,agentInvoiceScope:automatic?'automatic':'individual'}:arrivedStock?{...ctx,agentArrivedStockScope:automatic?'automatic':'individual'}:invoiceDispute?{...ctx,agentInvoiceDisputeScope:automatic?'automatic':'individual'}:['warehouse.wave.create','warehouse.release_orders'].includes(contract.name)&&agentPolicy.usesAgentTerms(agentAccount)?{...ctx,agentWarehouseReleaseScope:automatic?'automatic':'individual'}:ctx;
    const executed=await contract.execute(client,{...executionContext,agentReorderAutomatic:automatic,agentStockRotationAutomatic:automatic,agentRepeatAutomatic:automatic,...(contract.name==='document.save_product_facts'?{agentProductSourceScope:automatic?'automatic':'individual'}:{})},payload),result=routineAuthority?{...executed,executionAuthority:routineAuthority}:['sales_order.reserve_all','sales_order.allocation_priority'].includes(contract.name)?{...executed,automatic}:executed;
    if(!await contract.verifyExecution(client,ctx,result,payload))
      throw new InvariantError('StockChief could not verify the resulting business record. Nothing was committed.',
        'proposal_result_unverified');
    const changed=await client.query(`UPDATE stockchief_runtime.assistant_action_proposals
      SET status='EXECUTED',result=$3::jsonb,executed_at=now() WHERE workspace_id=$1 AND id=$2 AND status='PENDING'
      RETURNING *`,[ctx.workspaceId,id,JSON.stringify(result)]);
    if(!changed.rows.length)throw new InvariantError('That prepared change was updated by another request.','proposal_changed');
    // Job 181: the activity log records what allowed each completed agent action.
    if(job||automatic)await require('../autopilot/agent-activity').completed(client,ctx,{proposal,capability:contract.name,job,automatic,
      missionPlanId,routineAuthority,trained:taughtRule,account:agentAccount});
    // Job 201: a change a routine or approved plan carried out counts toward
    // StockChief's usual day, with its money when it has any.
    if(automatic)await require('../autopilot/circuit-breaker').note(client,ctx.workspaceId,{key:'proposal:'+id,
      kind:require('../autopilot/circuit-breaker').kindOf(proposal.action_type),reference:proposal.summary,
      amountMinor:approvalRequest?.amountMinor??null,currency:approvalRequest?.currency??null});
    return {...changed.rows[0],replayed:false};
  },{isolation:'SERIALIZABLE',retrySafe:true});
  await require('./postgres-business-memory').rememberProposal(database,ctx,committed).catch((error)=>
    console.warn('[stockchief] verified outcome memory failed',error.code||error.message));
  return committed;
}

async function executeProposal(database,ctx,id,options={}) {
  const committed=await require('../commercial/individual-approval').run(ctx,()=>executeProposalCore(database,ctx,id));
  try{return {...committed,continued:await continueApprovedPlans(database,ctx,id,options)};}
  catch(error){
    console.warn('[stockchief] Ask plan continuation failed',JSON.stringify({
      code:error.code||error.name||'unknown',
      frame:String(error.stack||'').split('\n').slice(1,3).map((line)=>line.trim()).join(' | '),
    }));
    return {...committed,continuationError:error.message};
  }
}

// Internal worker entry point: authority comes from the owner's saved job mode,
// never from an HTTP option or a model-supplied context field.
async function executeReceiptRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{receiptRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
async function executeInvoiceRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{invoiceRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
async function executeArrivedStockRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{arrivedStockRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
async function executePickReleaseRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{pickReleaseRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
// Job 53: a one-sentence repeat order the owner's authority lets StockChief create alone.
async function executeRepeatRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{repeatRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
// Job 81: a customer's statement request the owner's authority lets StockChief send alone.
async function executeStatementRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{statementRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
// Job 73: a customer's emailed quote request the owner's authority lets StockChief write alone.
async function executeQuoteRoutine(database,ctx,id){
  const committed=await executeProposalCore(database,ctx,id,{quoteRoutine:true});
  return continueRoutineProposal(database,ctx,committed);
}
async function continueRoutineProposal(database,ctx,committed){
  // Settle only the frozen plan's canonical dependencies. This never creates a
  // human approval or grants a paid model call to the routine worker.
  const provider={name:'openai',model:'gpt-6.1-sol',complete:async()=>{throw new ValidationError('This routine has no authority for another model call.');}};
  try{return {...committed,continued:await continueApprovedPlans(database,ctx,committed.id,{provider})};}
  catch(error){return {...committed,continuationError:error.message};}
}

async function executeMission(database,ctx,proposalId,options={}){
  const plan=await require('./postgres-capability-plans').authorize(database,ctx,proposalId,options.missionApproval);
  const committed=await executeProposalCore(database,ctx,proposalId,{missionPlanId:plan.id});
  try{return {...committed,missionId:plan.id,continued:await continueApprovedPlans(database,ctx,proposalId,options)};}
  catch(error){console.warn('[stockchief] mission continuation failed',JSON.stringify({missionId:plan.id,
    code:error.code||error.name||'unknown'}));return {...committed,missionId:plan.id,continuationError:error.message};}
}

async function resumeMission(database,ctx,missionId,options={}){
  const linkedGoal=(await database.query(`SELECT goal_id FROM stockchief_runtime.assistant_capability_plans
    WHERE id=$1 AND workspace_id=$2 AND actor_user_id=$3`,[missionId,ctx.workspaceId,ctx.actorId])).rows[0]?.goal_id;
  if(linkedGoal)ctx={...ctx,goalId:linkedGoal};
  const rawProvider=await continuationProvider(database,ctx,options.provider);
  // A mission can be woken by several distinct external events. Each model
  // assessment is a new bounded operation; reusing the mission ID as its
  // commercial idempotency key would reject the second supplier reply.
  const provider=fundedAskProvider(database,ctx,rawProvider,`mission:${missionId}:${newId('wake')}`),nativeAnswerOwner=await nativeOwnsMissionAnswer(database,ctx);
  return require('./postgres-capability-plans').resume(database,ctx,null,{missionId,
    service:capabilityService({nativeFacts:nativeAnswerOwner}),nativeAnswerOwner,provider,rawProvider,
    executeAuthorizedProposal:(id,planId)=>executeProposalCore(database,ctx,id,{missionPlanId:planId}),
    record:(plan,index,outcome)=>recordCapabilityOutcome(database,ctx,plan.source_message,outcome,
      {batchId:plan.batch_id,planId:plan.id,index,count:plan.steps.length}),
  });
}

async function cancelProposal(database,ctx,id) {
  const result=await database.query(`UPDATE stockchief_runtime.assistant_action_proposals
    SET status='CANCELLED',cancelled_at=now() WHERE workspace_id=$1 AND id=$2 AND status='PENDING' RETURNING *`,
  [ctx.workspaceId,id]);
  if(!result.rows.length)throw new InvariantError('That prepared change is no longer waiting.','proposal_not_pending');
  await continueApprovedPlans(database,ctx,id).catch(()=>{});
  return result.rows[0];
}

// A question written mostly in another alphabet, read in English with its
// numbers kept, or null (English, no model available, or the reading failed).
async function readQuestionInEnglish(database,ctx,message,options={}){
  if(!require('./ask-language').needsReading(message))return null;
  const raw=options.provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('fast')):null);
  if(!raw)return null;
  try{
    const english=await require('./ask-language').toEnglish(fundedAskProvider(database,ctx,raw,`${options.usageKey||newId('askusage')}:read-language`),message);
    return english&&english!==message?english:null;
  }catch(error){
    if(!['entitlement_required','rate_limited','validation_error'].includes(error.code))console.warn('[stockchief] question reading failed',error.code||error.message||error.name);
    return null;
  }
}

async function ask(database,ctx,message,options={}){
  ctx={...ctx,conversationId:options.conversationId||null};
  const directStarted=Date.now();
  // A question in another script (Yiddish, Hebrew, Russian, ...) is read in
  // English only to find an exact answer; the answer goes back in its language.
  // When none matches, the agent below gets the person's own words.
  let readAs=message,readInEnglish=false;
  if(!options.continueInteractionId){
    const english=options.englishReading!==undefined?options.englishReading:await readQuestionInEnglish(database,ctx,message,options);
    if(english){readAs=english;readInEnglish=true;}
  }
  const direct=options.continueInteractionId?null:await require('./direct-business-reads').run({lookup,prepareAction,executeRepeatRoutine,executeStatementRoutine,resolveSku:(db,workspaceId,name)=>resolveOne(db,'skus',workspaceId,name,'i.name,s.position')},database,ctx,readAs,options);
  if(direct){const toolMs=Date.now()-directStarted;direct.result.carryForward={...direct.result.carryForward,chatId:options.conversationId||null};
    const preferences=direct.answerPreferences||{};
    const localize=readInEnglish||preferences.answerStyle||preferences.answerLanguage&&!/^en(?:-|$)/i.test(preferences.answerLanguage);
    if(localize&&direct.result.status==='ANSWERED'&&direct.step.contract.kind==='read'){
      const raw=options.provider||(config.ai.configured?createProviderUnobserved(config.ai.provider,config.ai.tier('fast')):null);
      if(raw){
        const provider=fundedAskProvider(database,ctx,raw,`${options.usageKey||newId('askusage')}:direct-language`);
        try{
          const localized=await require('./postgres-answer-preferences').localizeRecorded(provider,message,direct.result,preferences);
          direct.provenance.modelCalls=readInEnglish?2:1;
          direct.result.answer=localized;
        }catch(error){
          if(error.modelStarted||readInEnglish)direct.provenance.modelCalls=(readInEnglish?1:0)+(error.modelStarted?1:0);
          if(!['entitlement_required','rate_limited'].includes(error.code))console.warn('[stockchief] recorded answer translation failed',error.code||error.name);
        }
      }
    }
    const result=await recordCapabilityOutcome(database,ctx,message,direct);
    console.log(JSON.stringify({kind:'ask_direct_read_finished',interactionId:result.interactionId||null,queueWaitMs:0,modelCalls:direct.provenance.modelCalls,toolCalls:1,toolMs,totalMs:Date.now()-directStarted}));return result;}
  if(options.legacy!==true&&await require('./postgres-codex-pilot').selected(database,ctx)){
    // Preserve the existing zero-model page command. This is only a shortcut:
    // unknown destinations and compound requests still reach the native agent.
    const plane=require('./postgres-control-plane');
    // "Take me to …" in any language opens the page at once (readAs is the English reading).
    if(!options.continueInteractionId&&plane.explicitPageNavigation(readAs,require('./postgres-capability-registry').registry)){
      const actor=(await database.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
      const contract=plane.explicitPageNavigation(readAs,await plane.planningCatalogue(database,ctx,actor));
      if(contract){const step={contract,args:{},dependsOn:[],continuesPending:false};
        const outcome=await plane.executeStep(capabilityService(),database,ctx,step,{actor,sourceMessage:message});
        return recordCapabilityOutcome(database,ctx,message,{step,...outcome});}
    }
    return require('./postgres-codex-pilot').start(database,ctx,message,options);
  }
  if(require('./postgres-goal-store').enabled(ctx)&&options.legacy!==true)
    return require('./postgres-goal-controller').start(database,ctx,message,options);
  return askCapabilities(database,ctx,message,options);
}

module.exports={lookup,prepareAction,createProposal,ask,readQuestionInEnglish,askLegacy:askCapabilities,listInteractions,capabilityService,recordCapabilityOutcome,
  continueEmail,reviseEmailProposal,getProposal,executeProposal,executeReceiptRoutine,executeInvoiceRoutine,executeArrivedStockRoutine,executePickReleaseRoutine,executeRepeatRoutine,executeStatementRoutine,executeQuoteRoutine,executeMission,resumeMission,cancelProposal,
  fundedAskProvider,buildReportDefinition,summarizeCustomerOrders};
