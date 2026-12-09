'use strict';

const express=require('express');
const commerce=require('../../operations/postgres-commerce');
const workflows=require('../../operations/postgres-business-workflows');
const returns=require('../../operations/postgres-returns');
const shipping=require('../../shipping/postgres-service');
const payments=require('../../payments/postgres-collection');
const paymentConnect=require('../../payments/postgres-connect');
const planning=require('../../forecasting/postgres-planning-service');
const presenters=require('../postgres-presenters');
const permissions=require('../../actions/permissions');
const supplierLinks=require('../../purchasing/supplier-order-link');
const exactQuantity=require('../../domain/exact-quantity');
const {requireAuth,requireOwner,requirePermission,asyncRoute}=require('../middleware');
const {newId,nowIso,trimOrNull,requireText}=require('../../lib/util');
const {ValidationError,NotFoundError,AuthorizationError}=require('../../domain/errors');

function key(req,kind){return trimOrNull(req.body.idempotencyKey)||`${kind}:${newId('form')}`;}
async function submitOrder(database,ctx,input,nextStep){
  if(!['draft','confirm','fulfill'].includes(nextStep))throw new ValidationError('Choose whether to save, reserve or complete this order.');
  if(nextStep==='fulfill'&&input.deliveryMethod!=='PICKUP')throw new ValidationError('A shipped order needs its shipment handoff before fulfillment.');
  // A form key alone cannot identify an approval: back/edit and concurrent tabs
  // can submit different scopes or consequences under that same original key.
  input={...input,idempotencyKey:'order-form:'+require('../../pricing/postgres-promotions').hash({input,nextStep})};
  return database.transaction(async client=>{
    const created=await workflows.createSalesOrderInTransaction(client,ctx,input);if(nextStep==='draft')return {...created,status:'DRAFT'};
    if(nextStep==='fulfill'){const prior=(await client.query("SELECT result FROM stockchief_runtime.business_operations WHERE workspace_id=$1 AND kind='sales_order.fulfill' AND idempotency_key=$2 AND status='COMPLETED'",[ctx.workspaceId,input.idempotencyKey+':fulfill'])).rows[0];if(prior&&prior.result.salesOrderId===created.salesOrderId)return {...created,...prior.result};}
    const confirmed=await workflows.confirmSalesOrderInTransaction(client,ctx,created.salesOrderId,{idempotencyKey:input.idempotencyKey+':confirm',requireFullAllocation:nextStep==='fulfill'});if(nextStep==='confirm')return {...created,status:confirmed.status};
    const allocations=(await client.query('SELECT a.sales_order_line_id,a.location_id,a.quantity,l.secondary_quantity_ordered,l.secondary_quantity_fulfilled,count(*) OVER(PARTITION BY a.sales_order_line_id) AS allocation_count FROM sales_order_allocations a JOIN sales_order_lines l ON l.id=a.sales_order_line_id AND l.workspace_id=a.workspace_id WHERE a.workspace_id=$1 AND l.sales_order_id=$2',[ctx.workspaceId,created.salesOrderId])).rows;
    const parts=await require('../../operations/postgres-kit-order-view').load(client,ctx.workspaceId,created.salesOrderId),kitLines=[...parts].map(([lineId,components])=>({lineId,kit:true,quantity:require('../../operations/postgres-kit-order-view').ready(components)})).filter(l=>l.quantity>0);
    const fulfilled=await workflows.fulfillSalesOrderInTransaction(client,ctx,created.salesOrderId,{idempotencyKey:input.idempotencyKey+':fulfill',lines:[...allocations.map(a=>{if(a.secondary_quantity_ordered!=null&&Number(a.allocation_count)!==1)throw new ValidationError('This weighed line is reserved at multiple locations. Record the actual weight leaving each location from the order page.');return {lineId:a.sales_order_line_id,locationId:a.location_id,quantity:Number(a.quantity),secondaryQuantity:a.secondary_quantity_ordered==null?undefined:require('../../domain/exact-quantity').safeNumber(require('../../domain/exact-quantity').subtract(a.secondary_quantity_ordered,a.secondary_quantity_fulfilled||0))};}),...kitLines]});return {...created,status:fulfilled.status,invoiceId:fulfilled.invoiceId};
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

// "$130.00 cash recorded." — what the person just did, in their words.
function paidWords(amountMinor,currency,method){
  let amount;try{amount=new Intl.NumberFormat('en-US',{style:'currency',currency:currency||'USD'}).format(amountMinor/100);}
  catch{amount=(amountMinor/100).toFixed(2);}
  return `${amount}${method?` ${String(method).replace(/_/g,' ')}`:''} recorded. The receipt is on the order.`;
}

function minor(value,label,currency='USD'){
  return require('../../domain/currency').userToMinor(value,currency,{label});
}

function dateToday(req){return require('../../lib/business-time').context(req?.businessTimeZone||req?.account?.time_zone||'UTC').calendarDate;}

function purchasingPermissions(req){return {
  suppliers:permissions.can(req.user,permissions.MANAGE_SUPPLIERS),
  create:permissions.can(req.user,permissions.CREATE_PO),
  approve:permissions.can(req.user,permissions.APPROVE_PO),
  receive:permissions.can(req.user,permissions.RECEIVE_PO),
  payments:permissions.can(req.user,permissions.RECORD_PAYMENTS),
  landedCosts:permissions.can(req.user,permissions.ALLOCATE_LANDED_COST),
};}

function jsonValue(value,fallback){
  if(value===null||value===undefined||value==='')return fallback;
  if(typeof value!=='string')return value;
  try{return JSON.parse(value);}catch{return fallback;}
}

async function purchaseOrderPage(database,workspaceId,id){
  const detail=await commerce.purchaseOrder(database,workspaceId,id);
  const direct=detail.order.delivery_kind==='CUSTOMER_DIRECT'?(await database.query('SELECT id,facts FROM stockchief_runtime.agent_direct_orders WHERE workspace_id=$1 AND purchase_order_id=$2',[workspaceId,id])).rows[0]:null;
  const [receiptLines,charges,documents,communications,supplierRows,billedLines]=await Promise.all([
    database.query(`SELECT rl.*,i.name AS item_name,s.variant_label,l.name AS location_name
      FROM purchase_order_receipt_lines rl
      JOIN skus s ON s.id=rl.sku_id AND s.workspace_id=rl.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      JOIN locations l ON l.id=rl.location_id AND l.workspace_id=rl.workspace_id
      JOIN purchase_order_receipts r ON r.id=rl.receipt_id AND r.workspace_id=rl.workspace_id
      WHERE rl.workspace_id=$1 AND r.purchase_order_id=$2 ORDER BY rl.created_at,rl.id`,[workspaceId,id]),
    database.query(`SELECT label,kind,amount_minor FROM purchase_order_charges
      WHERE workspace_id=$1 AND purchase_order_id=$2 ORDER BY created_at,id`,[workspaceId,id]),
    database.query(`SELECT * FROM supplier_documents WHERE workspace_id=$1 AND purchase_order_id=$2
      ORDER BY processed_at DESC,id DESC`,[workspaceId,id]),
    database.query(`SELECT sc.*,wc.display_name AS mailbox_name,wc.provider_type
      FROM supplier_communications sc LEFT JOIN workspace_connectors wc
        ON wc.id=sc.connector_id AND wc.workspace_id=sc.workspace_id
      WHERE sc.workspace_id=$1 AND sc.purchase_order_id=$2 ORDER BY sc.created_at DESC,sc.id DESC`,[workspaceId,id]),
    database.query(`SELECT * FROM suppliers WHERE workspace_id=$1 AND id=$2`,[workspaceId,detail.order.supplier_id]),
    database.query(`SELECT bl.purchase_order_line_id,sum(bl.quantity) AS quantity FROM accounting_supplier_bill_lines bl JOIN accounting_supplier_bills b ON b.id=bl.bill_id AND b.workspace_id=bl.workspace_id WHERE bl.workspace_id=$1 AND b.purchase_order_id=$2 AND b.status IN ('OPEN','PARTIALLY_PAID','PAID') GROUP BY bl.purchase_order_line_id`,[workspaceId,id]),
  ]);
  const billedByLine=new Map(billedLines.rows.map(l=>[l.purchase_order_line_id,Number(l.quantity)]));
  const lines=detail.lines.map((line)=>({
    ...line,displayName:line.item_name+(line.variant_label?` / ${line.variant_label}`:''),skuCode:line.code,
    supplierSku:line.supplier_sku,unitLabel:line.unit_label||'unit',trackingMode:line.tracking_mode,
    purchaseUnit:line.purchase_unit||'unit',unitsPerPurchaseUnit:Number(line.units_per_purchase_unit||1),
    quantityPurchaseUnits:Number(line.quantity_purchase_units||line.quantity_units),quantityUnits:Number(line.quantity_units),
    quantityReceivedUnits:Number(line.quantity_received_units),outstandingUnits:Math.max(0,Number(line.quantity_units)-Number(line.quantity_received_units)),
    quantityBilledUnits:billedByLine.get(line.id)||0,quantityUnbilledUnits:Math.max(0,Number(line.quantity_received_units)-(billedByLine.get(line.id)||0)),
    unitCost:line.unit_cost===null?null:Number(line.unit_cost),lineTotal:line.line_total===null?null:Number(line.line_total),
    destinationLocationName:line.location_name,isComplete:Number(line.quantity_received_units)>=Number(line.quantity_units),
  }));
  const orderedUnits=lines.reduce((sum,line)=>sum+line.quantityUnits,0);
  const receivedUnits=lines.reduce((sum,line)=>sum+line.quantityReceivedUnits,0);
  const order={...detail.order,poNumber:detail.order.po_number,supplierName:detail.order.supplier_name,
    orderDate:detail.order.order_date,expectedDate:detail.order.expected_date,createdAt:detail.order.created_at,
    cancelReason:detail.order.cancel_reason,sourceDetail:jsonValue(detail.order.source_detail,{}),
    supplierItemCodeLabel:supplierRows.rows[0]?.item_code_label||'Supplier code',lines,orderedUnits,receivedUnits,
    outstandingUnits:Math.max(0,orderedUnits-receivedUnits),subtotal:lines.reduce((sum,line)=>sum+Number(line.lineTotal||0),0),
    hasCosts:lines.length>0&&lines.every((line)=>line.unitCost!==null),isEditable:['DRAFT','AWAITING_APPROVAL'].includes(detail.order.status),
    isOpen:['ORDERED','PARTIALLY_RECEIVED'].includes(detail.order.status),
    canCancel:!['RECEIVED','CANCELLED'].includes(detail.order.status),integrityHash:detail.order.integrity_hash||'',
    directDeliveryId:direct?.id||null,directCustomerName:direct?.facts.customer.name||null,directShipToAddress:direct?.facts.customer.address||null,
    destinationLocationName:lines.find((line)=>line.destinationLocationName)?.destinationLocationName||null};
  const receiptLineMap=new Map();
  for(const line of receiptLines.rows){
    if(!receiptLineMap.has(line.receipt_id))receiptLineMap.set(line.receipt_id,[]);
    receiptLineMap.get(line.receipt_id).push({displayName:line.item_name+(line.variant_label?` / ${line.variant_label}`:''),
      locationName:line.location_name,quantityUnits:Number(line.quantity_units),lotCode:line.lot_code,
      serials:jsonValue(line.serials,[]),overByUnits:Number(line.over_by_units||0)});
  }
  const receipts=detail.receipts.map((receipt)=>{const receiptItems=receiptLineMap.get(receipt.id)||[];return {
    ...receipt,receivedAt:receipt.received_at,overReceiptApproved:Boolean(Number(receipt.over_receipt_approved)),
    totalUnits:receiptItems.reduce((sum,line)=>sum+line.quantityUnits,0),lines:receiptItems};});
  const supplierBills=detail.bills;
  const approvedBills=supplierBills.filter((bill)=>['OPEN','PARTIALLY_PAID','PAID'].includes(bill.status));
  const billSummary={invoiceCount:supplierBills.length,
    invoiceTotalMinor:supplierBills.reduce((sum,bill)=>sum+Number(bill.total_minor),0),
    approvedTotalMinor:approvedBills.reduce((sum,bill)=>sum+Number(bill.total_minor),0),
    paidMinor:approvedBills.reduce((sum,bill)=>sum+Number(bill.total_minor)-Number(bill.balance_minor),0),
    owedMinor:approvedBills.reduce((sum,bill)=>sum+Number(bill.balance_minor),0),
    needsReview:supplierBills.some((bill)=>['DRAFT','DISPUTED'].includes(bill.status))};
  return {detail,order,receipts,supplierBills,billSummary,supplierMailboxConnected:Boolean((await database.query("SELECT 1 FROM workspace_connectors WHERE workspace_id=$1 AND provider_type IN ('gmail','microsoft365') AND status='connected' LIMIT 1",[workspaceId])).rows.length),
    events:detail.events.map((event)=>({...event,createdAt:event.created_at,actorName:null})),
    charges:charges.rows.map((charge)=>({...charge,amountMinor:Number(charge.amount_minor)})),
    supplierDocuments:documents.rows,
    communications:communications.rows.map((communication)=>({...communication,
      connectorId:communication.connector_id,mailboxName:communication.mailbox_name||'the connected mailbox',
      mailboxProviderName:communication.provider_type==='gmail'?'Gmail':communication.provider_type==='microsoft365'?'Microsoft 365':null})),
    supplier:supplierRows.rows[0]||null};
}

async function salesOrderPage(database,workspaceId,id){
  const detail=await commerce.salesOrder(database,workspaceId,id);
  const [shipmentLines,communications,receipts,accountingRows,catalogue,customers,paymentAccount,directRows]=await Promise.all([
    database.query(`SELECT sl.*,l.name AS location_name FROM sales_shipment_stock_lines sl
      LEFT JOIN locations l ON l.id=sl.location_id AND l.workspace_id=sl.workspace_id
      JOIN sales_shipments sh ON sh.id=sl.shipment_id AND sh.workspace_id=sl.workspace_id
      WHERE sl.workspace_id=$1 AND sh.sales_order_id=$2 ORDER BY sl.created_at,sl.id`,[workspaceId,id]),
    database.query(`SELECT * FROM customer_communications WHERE workspace_id=$1 AND sales_order_id=$2
      ORDER BY created_at,id`,[workspaceId,id]),
    database.query(`SELECT p.*,COALESCE((SELECT SUM(a.amount_minor) FROM accounting_payment_allocations a
        JOIN accounting_customer_invoices i ON i.id=a.customer_invoice_id
        WHERE a.workspace_id=p.workspace_id AND a.payment_id=p.id AND i.sales_order_id=$2),p.amount_minor)::bigint AS order_amount_minor
      FROM accounting_payments p WHERE p.workspace_id=$1 AND p.sales_order_id=$2
        AND p.direction='CUSTOMER_RECEIPT' AND p.status='POSTED' ORDER BY p.payment_date,p.created_at,p.id`,[workspaceId,id]),
    database.query(`SELECT e.id,e.status,e.entry_number,e.source_record_type,
        COALESCE(SUM(CASE WHEN a.system_key IN ('SALES_REVENUE','SALES_RETURNS') THEN l.credit_minor-l.debit_minor ELSE 0 END),0)::bigint AS revenue_minor,
        COALESCE(SUM(CASE WHEN a.system_key='COST_OF_GOODS_SOLD' THEN l.debit_minor-l.credit_minor ELSE 0 END),0)::bigint AS cogs_minor
      FROM accounting_journal_entries e JOIN accounting_journal_lines l ON l.entry_id=e.id
      JOIN accounting_accounts a ON a.id=l.account_id
      WHERE e.workspace_id=$1 AND e.status='POSTED' AND ((e.source_record_type='sales_order' AND e.source_record_id=$2) OR (e.source_record_type='customer_return' AND EXISTS(SELECT 1 FROM customer_returns r WHERE r.workspace_id=e.workspace_id AND r.id=e.source_record_id AND r.sales_order_id=$2))) GROUP BY e.id,e.status,e.entry_number,e.source_record_type ORDER BY e.created_at DESC,e.entry_number DESC`,[workspaceId,id]),
    commerce.catalogue(database,workspaceId,{limit:50}),commerce.customers(database,workspaceId),paymentConnect.describe(database,workspaceId),
    detail.lines.some(line=>Object.hasOwn(line,'direct_committed_quantity'))?database.query(`SELECT d.id,p.po_number,p.status
      FROM stockchief_runtime.agent_direct_orders d JOIN purchase_orders p ON p.workspace_id=d.workspace_id AND p.id=d.purchase_order_id
      WHERE d.workspace_id=$1 AND d.sales_order_id=$2 ORDER BY d.created_at,d.id`,[workspaceId,id]):{rows:[]},
  ]);
  const lines=detail.lines.map((line)=>{
    const ordered=Number(line.quantity_ordered);const fulfilled=Number(line.quantity_fulfilled);const allocated=Number(line.allocated);
    const directCommitted=Number(line.direct_committed_quantity||0);
    const unfulfilled=exactQuantity.subtract(ordered,fulfilled);
    const locallyUnreserved=exactQuantity.subtract(exactQuantity.subtract(unfulfilled,allocated),directCommitted);
    return {...line,displayName:line.item_name+(line.variant_label?` / ${line.variant_label}`:''),
      lineTotalMinor:line.pricing_snapshot?.grossMinor??(line.unit_price_minor===null?null:ordered*Number(line.unit_price_minor)),allocated,
      directCommitted,backordered:detail.order.status==='CANCELLED'?0:Math.max(0,Number(locallyUnreserved)),quantity_fulfilled:fulfilled,isKit:line.isKit,
      allocations:line.allocations.map((allocation)=>({...allocation,quantity:Number(allocation.quantity),
        location_name:allocation.location_name,kit_component_id:null}))};
  });
  const totals={ordered:lines.reduce((sum,line)=>sum+Number(line.quantity_ordered),0),
    fulfilled:lines.reduce((sum,line)=>sum+Number(line.quantity_fulfilled),0),
    allocated:lines.reduce((sum,line)=>sum+Number(line.allocated),0),
    directCommitted:Number(lines.reduce((sum,line)=>exactQuantity.add(sum,line.directCommitted),'0')),
    backordered:lines.reduce((sum,line)=>sum+Number(line.backordered),0)};
  const subtotalMinor=lines.reduce((sum,line)=>sum+Number(line.lineTotalMinor||0),0);
  const order={...detail.order,customer:{id:detail.order.customer_id,name:detail.order.customer_name,
    email:detail.order.contact_email,phone:detail.order.contact_phone},lines,totals,
    customer_decision_required:Number(detail.order.customer_decision_required)===1,
    delivery_decision_required:Number(detail.order.delivery_decision_required)===1,
    pricing:{missingPriceLines:lines.filter((line)=>line.unit_price_minor===null).length,subtotalMinor,
      discountMinor:Number(detail.order.discount_minor||0),chargesMinor:Number(detail.order.charges_minor||0),taxMinor:Number(detail.order.tax_minor||0),totalMinor:detail.orderTotalMinor},
    events:detail.events.map((event)=>({...event,event_type:String(event.event_type||event.event||'updated').toUpperCase(),actor_name:null}))};
  const linesByShipment=new Map();
  for(const line of shipmentLines.rows){
    if(!linesByShipment.has(line.shipment_id))linesByShipment.set(line.shipment_id,[]);
    linesByShipment.get(line.shipment_id).push(line);
  }
  const shipments=detail.shipments.map((shipment)=>{const packed=linesByShipment.get(shipment.id)||[];return {...shipment,
    units:packed.reduce((sum,line)=>sum+Number(line.quantity),0),trackingUrl:shipment.tracking_url,
    wentBy:shipment.handover==='COLLECTED'?'Collected by the customer':shipment.handover==='DELIVERED_BY_US'
      ?'Delivered by us':shipment.carrier||'Carrier'};});
  const pickable=lines.flatMap((line)=>[...line.allocations.map((allocation)=>({lineId:line.id,locationId:allocation.location_id,
    available:Number(allocation.quantity),displayName:line.displayName,locationName:allocation.location_name})),...(line.kitReady>0?[{lineId:line.id,kit:true,available:line.kitReady,displayName:line.displayName}]:[])]);
  const invoiceTotal=detail.invoices.reduce((sum,invoice)=>sum+Number(invoice.total_minor),0);
  const invoiceOutstanding=detail.invoices.reduce((sum,invoice)=>sum+Number(invoice.balance_minor),0);
  const refunds=(await database.query("SELECT coalesce(sum(r.revenue_minor+r.tax_minor),0)::bigint refunded_minor,coalesce(sum(r.revenue_minor+r.tax_minor) FILTER(WHERE r.destination='CASH'),0)::bigint cash_minor FROM accounting_sale_refunds r JOIN accounting_journal_entries e ON e.workspace_id=r.workspace_id AND e.id=r.journal_entry_id JOIN customer_returns c ON c.workspace_id=e.workspace_id AND c.id=e.source_record_id WHERE r.workspace_id=$1 AND e.source_record_type='customer_return' AND c.sales_order_id=$2 AND e.status='POSTED' AND r.recognition_stage='ON_REFUND'",[workspaceId,id])).rows[0];const credits=(await database.query('SELECT coalesce(sum(c.revenue_minor+c.tax_minor),0)::bigint credited,coalesce(sum(c.cash_refunded_minor),0)::bigint repaid FROM accounting_return_receipt_credits c JOIN customer_returns r ON r.workspace_id=c.workspace_id AND r.id=c.customer_return_id WHERE c.workspace_id=$1 AND r.sales_order_id=$2',[workspaceId,id])).rows[0];const creditedMinor=Number(refunds.refunded_minor)+Number(credits.credited),refundedMinor=Number(refunds.cash_minor)+Number(credits.repaid),paidMinor=receipts.rows.reduce((sum,payment)=>sum+Number(payment.order_amount_minor||payment.amount_minor),0)-Number(refunds.cash_minor)-Number(credits.repaid);if(order.status==='CANCELLED'){order.pricing.originalTotalMinor=order.pricing.totalMinor;order.pricing.totalMinor=invoiceTotal;order.pricing.cancelledRemainder=true;order.pricing.cancelledUnbilledMinor=Math.max(0,order.pricing.originalTotalMinor-invoiceTotal-creditedMinor);order.pricing.creditedMinor=creditedMinor;}
  const currentCustomerTerms=await require('../../sales/customer-commercial-terms').current(database,workspaceId,detail.order.customer_id);
  order.customer.creditLimitMinor=currentCustomerTerms?.credit_limit_minor??null;
  order.customer.creditCurrency=(await database.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',[workspaceId])).rows[0]?.base_currency||'USD';
  const terms=detail.paymentTerms;
  const termsText=require('../../sales/customer-commercial-terms').describe(terms,detail.order.currency);
  const held=detail.pickDueMinor>0,shippingHeld=detail.shipDueMinor>0;
  const money={refundedMinor,creditedMinor,invoiced:detail.invoices.length>0,hasInvoice:detail.invoices.length>0,invoices:detail.invoices,
    totalMinor:detail.invoices.length?invoiceTotal:detail.orderTotalMinor,paidMinor,
    outstandingMinor:detail.invoices.length?invoiceOutstanding:Math.max(0,detail.orderTotalMinor-paidMinor),
    dueNowMinor:detail.depositDueMinor||0,currency:detail.order.currency,state:invoiceOutstanding===0&&detail.invoices.length?'Paid':
      paidMinor>0?'Partially paid':'Unpaid',terms:terms||{source:'business default'},termsText,
    heldReason:{pick:held?'The agreed payment is still due before this order can be picked.':null,
      ship:shippingHeld?'The agreed payment is still due before this order can ship.':null},
    blocksPicking:held,blocksShipping:shippingHeld,override:null,dueDate:detail.invoices[0]?.due_date||null};
  // Money the order can no longer use (it was cancelled, or the customer paid
  // more than it came to) is the customer's to get back.
  if(['CANCELLED','FULFILLED'].includes(detail.order.status)){const deposit=await require('../../sales/postgres-deposit-refunds').forOrder(database,workspaceId,id);
    money.depositToRefundMinor=deposit?.toRefundMinor||0;money.refundedMinor+=deposit?.refundedMinor||0;}
  // A cancelled order with no invoice owes nothing.
  if(detail.order.status==='CANCELLED'&&!detail.invoices.length)Object.assign(money,{outstandingMinor:0,dueNowMinor:0,blocksPicking:false,blocksShipping:false,state:'Cancelled',heldReason:{pick:null,ship:null}});
  const accountingTotals=accountingRows.rows.reduce((total,row)=>({revenueMinor:total.revenueMinor+Number(row.revenue_minor),
    cogsMinor:total.cogsMinor+Number(row.cogs_minor)}),{revenueMinor:0,cogsMinor:0});
  const latestAccounting=accountingRows.rows[0];const accounting=latestAccounting?{id:latestAccounting.id,
    journal_entry_id:latestAccounting.id,status:latestAccounting.status,outcome:accountingTotals,
    entries:accountingRows.rows.map(row=>({id:row.id,number:row.entry_number,sourceType:row.source_record_type,
      label:row.source_record_type==='customer_return'?'Return / credit':'Sale / fulfilment'}))}:{status:'DISABLED',outcome:{}};
  const fulfilmentState=totals.fulfilled===totals.ordered?require('../../sales/order-status').label('FULFILLED',totals.fulfilled,order.delivery_method):shipments.some((shipment)=>['PICKING','PACKED'].includes(shipment.status))
    ?'Being prepared':totals.allocated?'Ready to pick':totals.backordered?'Waiting for stock':totals.directCommitted?'Supplier delivering direct':'Not started';
  const sourcePaymentAuthority=await payments.sourcePaymentAuthority(database,workspaceId,order.id);
  const paymentProviders=sourcePaymentAuthority?[]:await payments.availableProviders(database,workspaceId);
  return {detail,order,shipments,pickable,money,accounting,directDeliveries:directRows.rows,paymentAccount:{...paymentAccount,connected:paymentAccount.connected||paymentProviders.length>0},paymentProviders,sourcePaymentAuthority,
    fulfilment:{state:fulfilmentState,label:fulfilmentState,detail:shipments.length?`${shipments.length} shipment${shipments.length===1?'':'s'}`:null},
    customerNotices:communications.rows.map((notice)=>({...notice,shipmentId:notice.shipment_id,
      messageKind:notice.message_kind,status:notice.status,sentAt:notice.sent_at})),
    customerReceipts:receipts.rows.map((row)=>({...row,voidable:!require('../../payments/postgres-collection').isProviderReceipt(row.source_key)})),paymentRequests:detail.paymentRequests.map((request)=>({...request,
      hostedUrl:request.hosted_url,amountMinor:Number(request.amount_minor),paidMinor:Number(request.paid_minor),
      lastError:request.last_error})),
    skus:catalogue.map((sku)=>({
      ...sku,
      display_name:sku.display_name,
      price:{
        isSet:sku.amount_minor!==null,
        formatted:sku.amount_minor===null?'':`${sku.currency||'USD'} ${(Number(sku.amount_minor)/100).toFixed(2)}`,
      },
    })),
    customers,
  };
}

function supplierForView(row){return {id:row.id,name:row.name,code:row.code,contactName:row.contact_name,
  email:row.email,phone:row.phone,notes:row.notes,status:row.status,defaultLeadTimeDays:row.default_lead_time_days,
  minimumOrderAmount:row.minimum_order_amount===null?null:Number(row.minimum_order_amount),currency:row.currency,
  paymentTerms:row.payment_terms,itemCodeLabel:row.item_code_label||'Supplier code',
  itemCodeAliases:Array.isArray(row.item_code_aliases)?row.item_code_aliases:(()=>{try{return JSON.parse(row.item_code_aliases||'[]');}catch{return [];}})(),
  preferredOrderingMethod:row.preferred_ordering_method||'email',watchedConnectorId:row.watched_connector_id,
  prepareCommunications:Boolean(Number(row.prepare_communications)),autoSendEnabled:Boolean(Number(row.auto_send_enabled)),
  autoSendLimit:row.auto_send_limit_minor===null?null:Number(row.auto_send_limit_minor)/100,
  priceTolerancePercent:Number(row.price_tolerance_percent??5),quantityTolerancePercent:Number(row.quantity_tolerance_percent??0),
  trustedDeliveryReceipt:Boolean(Number(row.trusted_delivery_receipt)),followUpDays:Number(row.follow_up_days||2)};}

function purchaseOrderForView(row){return {...row,poNumber:row.po_number,supplierName:row.supplier_name,
  expectedDate:row.expected_date,createdAt:row.created_at,orderedUnits:Number(row.ordered_units||0),
  outstandingUnits:Number(row.units_outstanding||0),subtotal:Number(row.total||0),
  hasCosts:Number(row.line_count||0)>0&&Number(row.priced_line_count||0)===Number(row.line_count||0),
  isOpen:['APPROVED','ORDERED','PARTIALLY_RECEIVED'].includes(row.status)};}

function createPostgresCommerceRouter(database,options={}){
  const router=express.Router();
  router.use(['/purchasing','/orders','/sales','/quotes'],requireAuth);

  for(const collection of [
    {path:'/returns',title:'Customer returns',nav:'sales',permission:permissions.VIEW_SALES,
      list:returns.listCustomerReturns,back:'/orders',backLabel:'Customer orders',customer:true},
    {path:'/supplier-returns',title:'Supplier returns',nav:'purchasing',permission:permissions.VIEW_PURCHASING,
      list:returns.listSupplierReturns,back:'/purchasing/orders',backLabel:'Purchase orders',customer:false},
  ])router.get(collection.path,requireAuth,requirePermission(collection.permission,'see '+collection.title.toLowerCase()),asyncRoute(async(req,res)=>{
    const pagination=require('../presentation/pagination'),paging=pagination.window(req);
    if(!collection.customer){const buyView=require('../buy-view'),everything=[];
      for(let offset=0;offset<5000;offset+=200){const batch=await collection.list(database,req.ctx.workspaceId,null,{limit:200,offset});everything.push(...batch);if(batch.length<200)break;}
      const list=await buyView.supplierReturnsList(database,req.ctx.workspaceId,everything,req.query),paged=pagination.slice(req,list.rows);list.rows=paged.rows;
      return res.page('buy/returns',{title:collection.title,nav:collection.nav,list,pager:paged.pager,shortDate:value=>buyView.shortDay(value,req.businessTimeZone||req.account?.time_zone||'UTC'),canStart:permissions.can(req.user,permissions.AUTHORIZE_SUPPLIER_RETURN),ownSectionTabs:true,suppressBack:true,screenGuide:null});}
    const found=await collection.list(database,req.ctx.workspaceId,null,{limit:paging.limit,offset:paging.offset}),paged=pagination.fromWindow(req,found,paging);
    const records=paged.rows.map(row=>({id:row.id,number:row.return_number,status:row.status,
      party:collection.customer?row.customer_name:row.supplier_name,createdAt:row.created_at,
      href:collection.path+'/'+encodeURIComponent(row.id),
      orderHref:collection.customer?'/orders/'+encodeURIComponent(row.sales_order_id):row.purchase_order_id?'/purchasing/orders/'+encodeURIComponent(row.purchase_order_id):null,
      orderLabel:collection.customer?row.order_number:'Purchase order'}));
    return res.page('returns/list',{title:collection.title,nav:collection.nav,collection,records,pager:paged.pager});
  }));

  router.get('/suppliers',requireAuth,requirePermission(permissions.VIEW_PURCHASING,'see suppliers'),asyncRoute(async(req,res)=>{
    const rows=(await database.query(`SELECT s.*,
      COALESCE((SELECT COUNT(*) FROM supplier_items si WHERE si.workspace_id=s.workspace_id AND si.supplier_id=s.id AND si.is_active=1),0)::integer AS item_count,
      COALESCE((SELECT COUNT(*) FROM purchase_orders po WHERE po.workspace_id=s.workspace_id AND po.supplier_id=s.id
        AND po.status IN ('DRAFT','APPROVED','ORDERED','PARTIALLY_RECEIVED')),0)::integer AS open_orders
      FROM suppliers s WHERE s.workspace_id=$1 ORDER BY lower(s.name),s.id`,[req.ctx.workspaceId])).rows;
    const suppliers=rows.map((supplier)=>({id:supplier.id,name:supplier.name,email:supplier.email,status:supplier.status,
      contactName:supplier.contact_name,defaultLeadTimeDays:supplier.default_lead_time_days,
      itemCount:Number(supplier.item_count),openOrders:Number(supplier.open_orders),isActive:supplier.status==='active'}));
    const prefill=['name','email','phone','contactName'].some((field)=>trimOrNull(req.query[field]))
      ?{name:trimOrNull(req.query.name)||'',email:trimOrNull(req.query.email)||'',phone:trimOrNull(req.query.phone)||'',
        contactName:trimOrNull(req.query.contactName)||''}:null;
    const list=await require('../buy-view').suppliersList(database,req.ctx.workspaceId,suppliers,req.query),paged=require('../presentation/pagination').slice(req,list.rows);list.matching=list.rows.length;list.rows=paged.rows;
    return res.page('buy/suppliers',{title:'Suppliers',nav:'purchasing',suppliers,list,pager:paged.pager,prefill,
      permissions:purchasingPermissions(req),ownSectionTabs:true,suppressBack:true,screenGuide:null});
  }));
  router.post('/suppliers',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'add suppliers'),asyncRoute(async(req,res)=>{
    try {const supplier=await commerce.createSupplier(database,req.ctx,req.body);req.flash('success',`${supplier.name} was added.`);
      // Added from a new purchase order: go straight back to it with the supplier chosen.
      if(req.body.returnTo==='/purchasing/orders/new')return res.redirect(303,`/purchasing/orders/new?supplier=${encodeURIComponent(supplier.id)}`);
      return res.redirect(303,`/suppliers/${supplier.id}`);}
    catch(error){if(!(error instanceof ValidationError))throw error;return res.status(400).page('purchasing/supplier-new',{title:'Add supplier',nav:'purchasing',prefill:req.body,formError:error.message,formOrigin:'/suppliers/new'});}
  }));

  router.get('/suppliers/new',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'add suppliers'),asyncRoute(async(req,res)=>res.page('purchasing/supplier-new',{title:'Add supplier',nav:'purchasing',prefill:{},formOrigin:'/suppliers/new'})));

  router.get('/suppliers/:id/catalogue/search',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'link supplier products'),asyncRoute(async(req,res)=>{
    const supplier=(await database.query('SELECT currency,default_lead_time_days FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.params.id])).rows[0];
    if(!supplier)throw new ValidationError('That supplier is not available in this inventory.');
    const found=await (async()=>{      return database.query(`SELECT s.id,s.code,s.variant_label,i.name AS item_name,i.unit_label,
        (SELECT si.last_unit_cost FROM supplier_items si WHERE si.workspace_id=s.workspace_id AND si.sku_id=s.id AND si.supplier_id=$2 AND si.is_active=1) AS supplier_unit_cost,
        (SELECT si.lead_time_days FROM supplier_items si WHERE si.workspace_id=s.workspace_id AND si.sku_id=s.id AND si.supplier_id=$2 AND si.is_active=1) AS supplier_lead_days,
        (SELECT pc.amount_minor FROM sku_purchase_costs pc WHERE pc.workspace_id=s.workspace_id AND pc.sku_id=s.id AND pc.currency=COALESCE((SELECT currency FROM suppliers WHERE workspace_id=s.workspace_id AND id=$2),(SELECT base_currency FROM accounting_settings WHERE workspace_id=s.workspace_id),'USD') ORDER BY pc.created_at DESC,pc.id DESC LIMIT 1) AS purchase_cost_minor,
        (SELECT CASE WHEN SUM(c.quantity_units)>0 THEN ROUND(SUM(c.total_cost_minor)::numeric/SUM(c.quantity_units)) END FROM accounting_inventory_cost_balances c WHERE c.workspace_id=s.workspace_id AND c.sku_id=s.id AND COALESCE((SELECT currency FROM suppliers WHERE workspace_id=s.workspace_id AND id=$2),(SELECT base_currency FROM accounting_settings WHERE workspace_id=s.workspace_id))=(SELECT base_currency FROM accounting_settings WHERE workspace_id=s.workspace_id)) AS inventory_unit_cost_minor
        FROM skus s
        JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
        WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1 AND ($3='' OR position(lower($3) in lower(s.code||' '||i.name||' '||coalesce(s.variant_label,'')))>0 OR lower(s.barcode)=lower($3)) ORDER BY lower(i.name),s.position,s.id LIMIT 50`,[req.ctx.workspaceId,req.params.id,String(req.query.q||'').trim().slice(0,120)]);})();
    res.set('Cache-Control','no-store');return res.json({products:found.rows.map(s=>({...s,purchaseCost:s.supplier_unit_cost!=null?String(s.supplier_unit_cost):(s.purchase_cost_minor??s.inventory_unit_cost_minor)==null?'':require('../../domain/currency').fromMinor(Number(s.purchase_cost_minor??s.inventory_unit_cost_minor),supplier.currency||'USD'),leadDays:s.supplier_lead_days??supplier.default_lead_time_days??''}))});
  }));
  router.get('/suppliers/:id',requireAuth,requirePermission(permissions.VIEW_PURCHASING,'see suppliers'),asyncRoute(async(req,res)=>{
    const [supplierRows,itemRows,orderRows,mailboxRows,senderRows,priceRows,catalogueRows,usageRows]=await Promise.all([
      database.query('SELECT * FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.params.id]),
      database.query(`SELECT si.*,s.code AS internal_code,s.variant_label,i.name AS item_name,
        CASE WHEN COALESCE(s.variant_label,'')='' THEN i.name ELSE i.name||' / '||s.variant_label END AS display_name
        FROM supplier_items si JOIN skus s ON s.id=si.sku_id AND s.workspace_id=si.workspace_id
        JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
        WHERE si.workspace_id=$1 AND si.supplier_id=$2 ORDER BY lower(i.name),s.position,si.id`,[req.ctx.workspaceId,req.params.id]),
      commerce.purchaseOrders(database,req.ctx.workspaceId),
      database.query(`SELECT id,display_name,provider_type,status,last_synced_at FROM workspace_connectors
        WHERE workspace_id=$1 AND provider_type IN ('gmail','microsoft365','supplier_email') ORDER BY lower(display_name)`,[req.ctx.workspaceId]),
      database.query(`SELECT r.*,wc.display_name AS connection_name FROM connection_email_rules r
        JOIN workspace_connectors wc ON wc.id=r.connector_id AND wc.workspace_id=r.workspace_id
        WHERE r.workspace_id=$1 AND r.supplier_id=$2 AND r.is_active=1 ORDER BY lower(r.sender_pattern)`,[req.ctx.workspaceId,req.params.id]),
      database.query(`SELECT h.*,s.code AS sku_code,i.name AS item_name FROM supplier_price_history h
        JOIN skus s ON s.id=h.sku_id JOIN items i ON i.id=s.item_id
        WHERE h.workspace_id=$1 AND h.supplier_id=$2 ORDER BY h.observed_at DESC LIMIT 20`,[req.ctx.workspaceId,req.params.id]),
      Promise.resolve({rows:[]}),
      database.query(`SELECT
        (SELECT COUNT(*) FROM purchase_orders WHERE workspace_id=$1 AND supplier_id=$2)::integer AS orders,
        (SELECT COUNT(*) FROM accounting_supplier_bills WHERE workspace_id=$1 AND supplier_id=$2)::integer AS bills,
        (SELECT COUNT(*) FROM supplier_items WHERE workspace_id=$1 AND supplier_id=$2)::integer AS items`,[req.ctx.workspaceId,req.params.id]),
    ]);
    if(!supplierRows.rows.length)throw new ValidationError('That supplier is not available in this inventory.');
    const supplier=supplierForView(supplierRows.rows[0]);const usageRow=usageRows.rows[0];
    const used=[['orders','purchase orders'],['bills','supplier bills'],['items','linked products']]
      .filter(([key])=>Number(usageRow[key])>0).map(([key,label])=>({count:Number(usageRow[key]),label}));
    const items=itemRows.rows.map((row)=>({id:row.id,displayName:row.display_name,internalCode:row.internal_code,
      supplierSku:row.supplier_sku,purchaseUnit:row.purchase_unit,unitsPerPurchaseUnit:Number(row.units_per_purchase_unit),
      lastUnitCost:row.last_unit_cost===null?null:Number(row.last_unit_cost),
      effectiveLeadTimeDays:row.lead_time_days===null?supplier.defaultLeadTimeDays:Number(row.lead_time_days),
      minimumOrderQuantity:row.minimum_order_quantity===null?null:Number(row.minimum_order_quantity),
      orderMultiple:row.order_multiple===null?null:Number(row.order_multiple),isPreferred:Boolean(Number(row.is_preferred)),
      isActive:Boolean(Number(row.is_active))}));
    const buyView=require('../buy-view');
    const view=await buyView.supplierView(database,req.ctx.workspaceId,supplier,orderRows,purchasingPermissions(req),dateToday(req));
    // Job 211: this supplier's delivery habits.
    const habits=await require('../../autopilot/partner-habits').panel(database,req.ctx,'supplier',supplier.id);
    return res.page('buy/supplier',{title:supplier.name,nav:'purchasing',supplier,items,view,habits,shortDate:value=>buyView.shortDay(value,req.businessTimeZone||req.account?.time_zone||'UTC'),pane:['orders','bills'].includes(req.query.tab)?req.query.tab:'products',
      ownSectionTabs:true,suppressBack:true,screenGuide:null,
      orders:orderRows.filter((row)=>row.supplier_id===supplier.id).slice(0,10).map(purchaseOrderForView),
      mailboxConnections:mailboxRows.rows,senderRules:senderRows.rows,reliability:null,priceHistory:priceRows.rows,
      codeMappings:[],catalogue:catalogueRows.rows.map(s=>({...s,purchaseCost:s.supplier_unit_cost!=null?String(s.supplier_unit_cost):(s.purchase_cost_minor??s.inventory_unit_cost_minor)==null?'':require('../../domain/currency').fromMinor(Number(s.purchase_cost_minor??s.inventory_unit_cost_minor),supplier.currency||'USD'),leadDays:s.supplier_lead_days??supplier.defaultLeadTimeDays??''})),usage:{deletable:used.length===0,used,total:used.reduce((sum,row)=>sum+row.count,0)},
      permissions:purchasingPermissions(req)});
  }));

  router.post('/suppliers/:id',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
    const current=(await database.query('SELECT * FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.params.id])).rows[0];
    if(!current)throw new ValidationError('That supplier is not available in this inventory.');
    const has=(name)=>Object.prototype.hasOwnProperty.call(req.body,name);const text=(name,column)=>has(name)?trimOrNull(req.body[name]):current[column];
    const fields={name:text('name','name'),contactName:text('contactName','contact_name'),email:text('email','email'),
      phone:text('phone','phone'),notes:text('notes','notes'),paymentTerms:text('paymentTerms','payment_terms'),
      currency:has('currency')?(trimOrNull(req.body.currency)||'USD').toUpperCase():current.currency,
      preferredOrderingMethod:has('preferredOrderingMethod')?(trimOrNull(req.body.preferredOrderingMethod)||'email'):current.preferred_ordering_method};
    if(!fields.name)throw new ValidationError('Supplier name is required.');
    const optionalNumber=(name,column)=>has(name)?(req.body[name]===''?null:Number(req.body[name])):current[column];
    const lead=optionalNumber('defaultLeadTimeDays','default_lead_time_days');const minimum=optionalNumber('minimumOrderAmount','minimum_order_amount');
    const limit=has('autoSendLimit')?(req.body.autoSendLimit===''?null:minor(req.body.autoSendLimit,'Automatic order limit',fields.currency||current.currency||'USD')):current.auto_send_limit_minor;
    await database.query(`UPDATE suppliers SET name=$3,contact_name=$4,email=$5,
      phone=$6,notes=$7,default_lead_time_days=$8,minimum_order_amount=$9,currency=$10,
      payment_terms=$11,preferred_ordering_method=$12,prepare_communications=$13,auto_send_enabled=$14,
      auto_send_limit_minor=$15,price_tolerance_percent=$16,quantity_tolerance_percent=$17,trusted_delivery_receipt=$18,
      follow_up_days=$19,updated_at=$20 WHERE workspace_id=$1 AND id=$2`,[req.ctx.workspaceId,req.params.id,
      fields.name,fields.contactName,fields.email,fields.phone,fields.notes,Number.isSafeInteger(lead)&&lead>=0?lead:null,
      Number.isFinite(minimum)&&minimum>=0?minimum:null,fields.currency,fields.paymentTerms,fields.preferredOrderingMethod,
      has('prepareCommunications')?(req.body.prepareCommunications==='1'?1:0):current.prepare_communications,
      has('autoSendEnabled')?(req.body.autoSendEnabled==='1'?1:0):current.auto_send_enabled,limit,
      optionalNumber('priceTolerancePercent','price_tolerance_percent'),optionalNumber('quantityTolerancePercent','quantity_tolerance_percent'),
      has('trustedDeliveryReceipt')?(req.body.trustedDeliveryReceipt==='1'?1:0):current.trusted_delivery_receipt,
      has('followUpDays')?Math.max(1,Number(req.body.followUpDays||2)):current.follow_up_days,nowIso()]);
    req.flash('success','Supplier details and rules saved.');return res.redirect(303,`/suppliers/${req.params.id}`);
  }));

  router.post('/suppliers/:id/archive',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
    const restore=req.body.restore==='1';

    const saved=await database.query('UPDATE suppliers SET status=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2 RETURNING id',
      [req.ctx.workspaceId,req.params.id,restore?'active':'inactive',nowIso()]);
    if(!saved.rows.length)throw new NotFoundError('That supplier is not available in this inventory.');
    req.flash('success',restore?'Supplier restored.':'Supplier archived without removing purchase history.');
    return res.redirect(303,`/suppliers/${req.params.id}`);
  }));

  router.post('/suppliers/:id/senders',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
    const connectorId=trimOrNull(req.body.connectorId);const sender=trimOrNull(req.body.senderPattern);
    if(!connectorId||!sender)throw new ValidationError('Choose a connected mailbox and the supplier sender address.');const at=nowIso();
    await database.transaction(async(client)=>{await client.query(`INSERT INTO connection_email_rules
      (id,workspace_id,connector_id,sender_pattern,supplier_id,document_mode,is_active,created_by_user_id,created_at)
      VALUES($1,$2,$3,$4,$5,'supplier_documents',1,$6,$7)
      ON CONFLICT(workspace_id,connector_id,sender_pattern) DO UPDATE SET supplier_id=EXCLUDED.supplier_id,
        document_mode='supplier_documents',is_active=1`,[newId('emailrule'),req.ctx.workspaceId,connectorId,sender,req.params.id,req.ctx.actorId,at]);
      await client.query('UPDATE suppliers SET watched_connector_id=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2',
        [req.ctx.workspaceId,req.params.id,connectorId,at]);});
    req.flash('success',`Messages from ${sender} are now trusted supplier evidence.`);return res.redirect(303,`/suppliers/${req.params.id}`);
  }));

  router.post('/suppliers/:id/items',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
    await commerce.linkSupplierItem(database,req.ctx,{supplierId:req.params.id,skuId:req.body.skuId,
      supplierSku:req.body.supplierSku,purchaseUnit:req.body.purchaseUnit||'unit',
      unitsPerPurchaseUnit:req.body.unitsPerPurchaseUnit||1,lastUnitCost:req.body.lastUnitCost,
      leadTimeDays:req.body.leadTimeDays,minimumOrderQuantity:req.body.minimumOrderQuantity,
      orderMultiple:req.body.orderMultiple,isPreferred:req.body.isPreferred==='1',notes:req.body.notes});
    req.flash('success','Product linked to this supplier.');return res.redirect(303,`/suppliers/${req.params.id}`);
  }));

  router.post('/suppliers/:id/items/:supplierItemId/remove',requireAuth,
    requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
      await database.query(`UPDATE supplier_items SET is_active=0,updated_at=$4 WHERE workspace_id=$1 AND supplier_id=$2 AND id=$3`,
        [req.ctx.workspaceId,req.params.id,req.params.supplierItemId,nowIso()]);req.flash('success','Removed from this supplier.');
      return res.redirect(303,`/suppliers/${req.params.id}`);
    }));

  router.get('/fulfilment',requireAuth,requirePermission(permissions.VIEW_SALES,'view fulfilment'),asyncRoute(async(req,res)=>{
    const [openRows,readyRows,noticeRows,policyRows,mailboxRows]=await Promise.all([
      database.query(`SELECT sh.id,sh.shipment_number,sh.sales_order_id,sh.status,so.order_number,c.name AS customer_name,
        l.name AS ship_from_location_name,COALESCE(SUM(sl.quantity),0)::integer AS units
        FROM sales_shipments sh JOIN sales_orders so ON so.id=sh.sales_order_id AND so.workspace_id=sh.workspace_id
        JOIN customers c ON c.id=so.customer_id LEFT JOIN locations l ON l.id=sh.ship_from_location_id
        LEFT JOIN sales_shipment_lines sl ON sl.shipment_id=sh.id AND sl.workspace_id=sh.workspace_id
        WHERE sh.workspace_id=$1 AND sh.status IN ('PICKING','PACKED')
        GROUP BY sh.id,so.order_number,c.name,l.name ORDER BY sh.created_at`,[req.ctx.workspaceId]),
      database.query(`SELECT so.id,so.order_number,so.needed_by,c.name AS customer_name,
        COALESCE(SUM(a.quantity),0)::integer AS units FROM sales_orders so JOIN customers c ON c.id=so.customer_id
        JOIN sales_order_lines sol ON sol.sales_order_id=so.id AND sol.workspace_id=so.workspace_id
        JOIN sales_order_allocations a ON a.sales_order_line_id=sol.id AND a.workspace_id=so.workspace_id
        WHERE so.workspace_id=$1 AND so.status IN ('CONFIRMED','PARTIALLY_FULFILLED')
          AND NOT EXISTS(SELECT 1 FROM sales_shipments sh WHERE sh.workspace_id=so.workspace_id AND sh.sales_order_id=so.id
            AND sh.status IN ('PICKING','PACKED'))
        GROUP BY so.id,c.name HAVING SUM(a.quantity)>0 ORDER BY COALESCE(so.needed_by,'9999-12-31'),so.created_at`,[req.ctx.workspaceId]),
      database.query(`SELECT cc.*,c.name AS customer_name,so.order_number,sh.shipment_number FROM customer_communications cc
        LEFT JOIN customers c ON c.id=cc.customer_id LEFT JOIN sales_orders so ON so.id=cc.sales_order_id
        LEFT JOIN sales_shipments sh ON sh.id=cc.shipment_id WHERE cc.workspace_id=$1 AND cc.status IN ('PREPARED','FAILED') AND cc.message_kind<>'customer_check_in'
        ORDER BY cc.created_at`,[req.ctx.workspaceId]),
      database.query('SELECT * FROM customer_communication_policy WHERE workspace_id=$1',[req.ctx.workspaceId]),
      database.query(`SELECT id,display_name FROM workspace_connectors WHERE workspace_id=$1
        AND provider_type IN ('gmail','microsoft365') AND status='connected' ORDER BY display_name`,[req.ctx.workspaceId]),
    ]);
    const policy=policyRows.rows[0]||{};
    const agentPolicy=require('../../commercial/agent-plan'),account=await agentPolicy.accountState(database,req.ctx.workspaceId);
    const manualShippingNotices=agentPolicy.usesAgentTerms(account)&&!agentPolicy.permits(account.plan,60,'automatic');
    return res.page('sales/fulfilment',{title:'Fulfilment',nav:'sales',queue:{open:openRows.rows,ready:readyRows.rows},
      waitingNotices:noticeRows.rows.map((row)=>({shipmentId:row.shipment_id,customerName:row.customer_name,
        recipient:row.recipient,orderNumber:row.order_number,shipmentNumber:row.shipment_number,status:row.status,errorMessage:row.error_message})),
      manualShippingNotices,noticePolicy:{shippingNotice:manualShippingNotices&&policy.shipping_notice==='send'?'prepare':policy.shipping_notice||'prepare',outForDeliveryNotice:policy.out_for_delivery_notice||'prepare',
        deliveredNotice:policy.delivered_notice||'prepare',exceptionNotice:policy.exception_notice||'prepare',
        connectorId:policy.connector_id||'',businessName:policy.business_name||'',signature:policy.signature||''},
      mailboxes:mailboxRows.rows,canManageSettings:permissions.can(req.user,permissions.ADMIN),
      noticeChannels:agentPolicy.usesAgentTerms(account)?await require('../../shipping/agent-shipping-notices').channels(database,req.ctx.workspaceId):[],
      delayNotices:agentPolicy.usesAgentTerms(account)?{available:agentPolicy.permits(account.plan,62,'automatic')}:null});
  }));
  router.post('/fulfilment/settings/notices',requireAuth,requirePermission(permissions.ADMIN,'change customer notices'),asyncRoute(async(req,res)=>{
    const allowed=new Set(['off','prepare','send']);const pick=(value)=>allowed.has(value)?value:'prepare';const at=nowIso();
    const agentPolicy=require('../../commercial/agent-plan');
    const account=await agentPolicy.accountState(database,req.ctx.workspaceId),agentTerms=agentPolicy.usesAgentTerms(account);
    // Sending tracking emails (job 60) or delay emails (job 62) on their own needs the owner.
    const automatic=agentTerms&&(req.body.shippingNotice==='send'||req.body.exceptionNotice==='send');
    if(agentTerms&&req.body.shippingNotice==='send')agentPolicy.requireJob(account.plan,60,'automatic');
    if(agentTerms&&req.body.exceptionNotice==='send')agentPolicy.requireJob(account.plan,62,'automatic');
    if(automatic&&req.user.role!=='owner')throw new AuthorizationError('Only the inventory owner can authorize automatic customer shipping notices.');
    const mailbox=automatic?await require('../../shipping/agent-shipping-notices').mailbox(database,req.ctx.workspaceId,req.body.connectorId):null;
    if(automatic&&!mailbox)throw new ValidationError('Choose a connected mailbox with email sending permission to send shipping notices automatically.');
    await require('../../shipping/agent-shipping-notices').saveChannels(database,req.ctx,req.body.channelSender,req.user);
    await database.query(`INSERT INTO customer_communication_policy(workspace_id,shipping_notice,out_for_delivery_notice,
      delivered_notice,exception_notice,connector_id,business_name,signature,created_at,updated_at,shipping_authorized_by,shipping_mailbox_account)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11) ON CONFLICT(workspace_id) DO UPDATE SET shipping_notice=excluded.shipping_notice,
      out_for_delivery_notice=excluded.out_for_delivery_notice,delivered_notice=excluded.delivered_notice,
      exception_notice=excluded.exception_notice,connector_id=excluded.connector_id,business_name=excluded.business_name,
      signature=excluded.signature,updated_at=excluded.updated_at,shipping_authorized_by=excluded.shipping_authorized_by,shipping_mailbox_account=excluded.shipping_mailbox_account`,[req.ctx.workspaceId,pick(req.body.shippingNotice),
      pick(req.body.outForDeliveryNotice),pick(req.body.deliveredNotice),pick(req.body.exceptionNotice),
      trimOrNull(req.body.connectorId),trimOrNull(req.body.businessName),trimOrNull(req.body.signature),at,automatic?req.ctx.actorId:null,mailbox?.provider_account_id||null]);
    req.flash('success','Customer shipment-message policy saved.');return res.redirect(303,'/fulfilment#customer-notices');
  }));

  router.get('/purchasing',requirePermission(permissions.VIEW_PURCHASING,'see purchasing'),asyncRoute(async(req,res)=>{
    // One low-stock reading gives both the count and the SKUs What to order leads with.
    const low=String(req.query.q||'').trim()?null:await require('../../reports/low-stock-count').summary(database,req.ctx.workspaceId).catch(()=>null),lowItems=low?.items??null;
    const reorderOverview=await require('../../purchasing/postgres-shortage-list').read(database,req.ctx.workspaceId,{afterSkuId:req.query.afterSkuId,q:req.query.q,low});
    const reorder=await require('../buy-view').reorderView(database,req.ctx.workspaceId,reorderOverview,{lowItems});
    return res.page('buy/reorder',{title:'What to order',nav:'purchasing',room:true,reorder,reorderOverview,lowAsOf:low&&!low.current?low.asOf:null,draftKey:newId('reorder-drafts'),
      permissions:purchasingPermissions(req),ownSectionTabs:true,suppressBack:true,screenGuide:null});
  }));

  /*
   * Draft purchase orders straight from What to order: one per chosen supplier,
   * through the same createPurchaseOrder the New purchase order form uses, with
   * the same cost fallback. Drafts only — approving and sending stay separate.
   */
  router.post('/purchasing/reorder/drafts',requirePermission(permissions.CREATE_PO,'prepare purchase orders'),asyncRoute(async(req,res)=>{
    const chosen=trimOrNull(req.body.only)?[trimOrNull(req.body.only)]:[].concat(req.body.group||[]).map(String);
    const lines=req.body.line&&typeof req.body.line==='object'?req.body.line:{},on=req.body.on&&typeof req.body.on==='object'?req.body.on:{};
    if(!chosen.length)throw new ValidationError('Choose at least one supplier to order from.');
    const today=require('../../lib/business-time').context(req.businessTimeZone||req.account?.time_zone||'UTC').calendarDate;
    const created=[];
    for(const supplierId of chosen){
      const wanted=Object.entries(lines[supplierId]||{}).filter(([skuId,q])=>on[supplierId]?.[skuId]==='1'&&Number(q)>0);
      if(!wanted.length)continue;
      const supplier=(await database.query('SELECT id,name FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,supplierId])).rows[0];
      if(!supplier)throw new ValidationError('Choose a supplier from this inventory.');
      const linked=(await database.query('SELECT sku_id,last_unit_cost FROM supplier_items WHERE workspace_id=$1 AND supplier_id=$2 AND is_active=1',[req.ctx.workspaceId,supplierId])).rows;
      const destinationLocationId=trimOrNull(req.body.deliver?.[supplierId]);
      const orderLines=wanted.map(([skuId,quantity])=>{const link=linked.find(l=>l.sku_id===skuId);
        if(!link)throw new ValidationError('Choose products linked to this supplier.');
        return {skuId,quantityPurchaseUnits:quantity,unitCost:link.last_unit_cost==null?undefined:link.last_unit_cost,destinationLocationId};});
      const result=await workflows.createPurchaseOrder(database,req.ctx,{supplierId,orderDate:today,expectedDate:null,destinationLocationId,
        idempotencyKey:`${key(req,'reorder-drafts')}:${supplierId}`,lines:orderLines});
      created.push({id:result.purchaseOrderId,name:supplier.name});
    }
    if(!created.length)throw new ValidationError('Enter an amount to order for at least one item.');
    if(created.length===1){req.flash('success',`Draft saved. Nothing was sent to ${created[0].name}.`);return res.redirect(303,`/purchasing/orders/${created[0].id}`);}
    req.flash('success',`${created.length} drafts saved. Nothing was sent to ${created.map(c=>c.name).join(' or ')}.`);
    return res.redirect(303,'/purchasing/orders?status=approve');
  }));

  router.get(['/purchasing/supplier-for/:skuId','/suppliers/for/:skuId'],requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'link suppliers'),asyncRoute(async(req,res)=>{
    const sku=(await database.query('SELECT s.id,s.item_id,s.code,s.variant_label,i.name FROM skus s JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id WHERE s.workspace_id=$1 AND s.id=$2 AND s.is_active=1 AND i.is_active=1',[req.ctx.workspaceId,req.params.skuId])).rows[0];if(!sku)throw new NotFoundError('Choose an active variant in this inventory.');
    const supplierQuery=String(req.query.q||'').trim().slice(0,120),suppliers=(await database.query("SELECT id,name FROM suppliers WHERE workspace_id=$1 AND status='active' AND ($2='' OR name ILIKE '%'||$2||'%') ORDER BY lower(name),id LIMIT 50",[req.ctx.workspaceId,supplierQuery])).rows;
    // The links this variant already has, so changing one starts from its saved
    // pack and cost instead of a blank "unit / 1" form that would overwrite them.
    const overview=require('../../domain/postgres-product-overview');
    const links=(await database.query(`SELECT si.supplier_id,p.name AS supplier_name,p.currency,si.supplier_sku,si.purchase_unit,si.units_per_purchase_unit,si.last_unit_cost,si.minimum_order_quantity,si.is_preferred
      FROM supplier_items si JOIN suppliers p ON p.workspace_id=si.workspace_id AND p.id=si.supplier_id
      WHERE si.workspace_id=$1 AND si.sku_id=$2 AND si.is_active=1 AND p.status='active' ORDER BY si.is_preferred DESC,lower(p.name),p.id`,[req.ctx.workspaceId,sku.id])).rows
      .map(l=>({...l,packLabel:overview.packLabel(l),costLabel:overview.quotedCost(l.last_unit_cost,l.currency)}));
    const editing=links.find(l=>l.supplier_id===String(req.query.supplier||''))||null;
    return res.page('purchasing/variant-supplier',{title:editing?'Change supplier link':'Link a supplier',nav:'purchasing',sku,suppliers,supplierQuery,links,editing,from:req.query.from==='product'?'product':null});
  }));
  router.post('/purchasing/supplier-for/:skuId',requireAuth,requirePermission(permissions.MANAGE_SUPPLIERS,'link suppliers'),asyncRoute(async(req,res)=>{
    // Changing an existing link saves exactly what its filled-in form shows (a
    // cleared code or minimum is cleared) and keeps whether it is preferred.
    const changing=String(req.body.keepPreferred||'')==='1';
    await commerce.linkSupplierItem(database,req.ctx,{supplierId:req.body.supplierId,skuId:req.params.skuId,purchaseUnit:req.body.purchaseUnit,unitsPerPurchaseUnit:req.body.unitsPerPurchaseUnit,lastUnitCost:req.body.lastUnitCost,
      ...(changing?{supplierSku:req.body.supplierSku??'',minimumOrderQuantity:req.body.minimumOrderQuantity??''}:{isPreferred:true,
        ...(trimOrNull(req.body.supplierSku)?{supplierSku:req.body.supplierSku}:{}),...(String(req.body.minimumOrderQuantity||'').trim()?{minimumOrderQuantity:req.body.minimumOrderQuantity}:{})})});
    // Opened from the product page (changing a link, or linking from there): back to that product.
    if(changing||req.body.from==='product'){const item=(await database.query('SELECT item_id FROM skus WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.params.skuId])).rows[0];
      req.flash('success',changing?'Supplier link saved.':'Supplier linked.');return res.redirect(303,item?`/inventory/${item.item_id}?tab=suppliers`:'/purchasing');}
    req.flash('success','Supplier linked to this variant.');return res.redirect(303,'/purchasing');
  }));

  router.get('/purchasing/orders',requirePermission(permissions.VIEW_PURCHASING,'see purchasing'),asyncRoute(async(req,res)=>{
    const can=purchasingPermissions(req),size=require('../presentation/pagination').pageSize(req);
    const list=await require('../buy-view').purchaseOrdersList(database,req.ctx.workspaceId,
      await commerce.purchaseOrders(database,req.ctx.workspaceId),{...req.query,pageSize:size},can,dateToday(req));
    // The same items count Reports shows for low stock.
    const low=await require('../../reports/low-stock-count').summary(database,req.ctx.workspaceId).catch(()=>null),lowCount=low?.items||0,lowAsOf=low&&!low.current?low.asOf:null;
    const agentPolicy=require('../../commercial/agent-plan');
    const agentState=await agentPolicy.accountState(database,req.ctx.workspaceId);
    const purchaseRequests=agentPolicy.usesAgentTerms(agentState)?agentPolicy.allowance(agentState.plan,41):null;
    return res.page('buy/orders',{purchaseRequests,title:'Purchase orders',nav:'purchasing',room:true,list,pager:require('../presentation/pagination').pager(req,{page:list.page,size,total:list.matching,shown:list.rows.length}),lowCount,lowAsOf,suppressBack:true,
      ownSectionTabs:true,screenGuide:null,permissions:can});
  }));
  router.get('/purchasing/receive',requirePermission(permissions.RECEIVE_PO,'book in deliveries'),asyncRoute(async(req,res)=>{
    const supplierName=trimOrNull(req.query.supplier);const all=(await commerce.purchaseOrders(database,req.ctx.workspaceId))
      .filter((row)=>['APPROVED','ORDERED','PARTIALLY_RECEIVED'].includes(row.status)&&Number(row.units_outstanding)>0)
      .map((row)=>({...row,outstanding_units:Number(row.units_outstanding)}));
    const matched=supplierName?all.filter((row)=>row.supplier_name.toLowerCase().includes(supplierName.toLowerCase())):all;
    const buyView=require('../buy-view');
    const paged=require('../presentation/pagination').slice(req,matched.length?matched:all);
    return res.page('buy/receive-list',{title:'Receive',nav:'purchasing',orders:paged.rows,pager:paged.pager,
      supplierName,noMatch:Boolean(supplierName)&&matched.length===0,permissions:purchasingPermissions(req),screenGuide:null,
      today:dateToday(req),shortDate:value=>buyView.shortDay(value,req.businessTimeZone||req.account?.time_zone||'UTC'),initials:buyView.initials,ownSectionTabs:true,suppressBack:true});
  }));
  router.get('/purchasing/setup',requirePermission(permissions.VIEW_PURCHASING,'see purchasing'),asyncRoute(async(req,res)=>{
    const [rows,supplierRows]=await Promise.all([planning.position(database,req.ctx.workspaceId,{afterSkuId:req.query.after||null,limitSkus:250}),commerce.suppliers(database,req.ctx.workspaceId)]);
    const supplierLinks=(await database.query(`SELECT si.sku_id,s.name AS supplier_name FROM supplier_items si JOIN suppliers s ON s.id=si.supplier_id
      WHERE si.workspace_id=$1 AND si.sku_id=ANY($2::text[]) AND si.is_active=1 AND s.status='active' ORDER BY si.is_preferred DESC,lower(s.name)`,[req.ctx.workspaceId,[...new Set(rows.map(r=>r.sku_id))]])).rows;
    const bySku=new Map();for(const link of supplierLinks){if(!bySku.has(link.sku_id))bySku.set(link.sku_id,[]);bySku.get(link.sku_id).push({supplierName:link.supplier_name});}
    const consolidated=new Map();for(const row of rows){const current=consolidated.get(row.sku_id)||{...row,onHand:0,issuedInWindow:0,policyId:row.policy_id};
      if(row.scope!=='workspace'){current.onHand+=row.onHand;current.issuedInWindow+=row.sold90;}if(row.policy_id)current.policyId=row.policy_id;consolidated.set(row.sku_id,current);}
    const lines=[...consolidated.values()].map((row)=>{const linked=bySku.get(row.sku_id)||[];const proposal={reorderPoint:row.inferredReorder,
      targetStock:Math.max(row.inferredReorder,Math.ceil((row.issuedInWindow/90)*Math.max(30,row.leadTimeDays+14)))};
      return {skuId:row.sku_id,displayName:row.displayName,onHand:row.onHand,issuedInWindow:row.issuedInWindow,windowDays:90,
        proposal,derivedFrom:[{label:'sold in 90 days',value:row.issuedInWindow},{label:'lead time',value:`${row.leadTimeDays} days`}],
        hasSupplier:linked.length>0,suppliers:linked,because:'No outbound history yet.',policyId:row.policyId};});
    const proposals=lines.filter((row)=>!row.policyId&&row.issuedInWindow>0);const blocked=lines.filter((row)=>!row.policyId&&row.issuedInWindow<=0);
    const configured=lines.filter((row)=>row.policyId);const assessment={proposals,blocked,configured,summary:{lines:lines.length,
      canPropose:proposals.length,needHistory:blocked.length,alreadySet:configured.length,withoutSupplier:lines.filter((row)=>!row.hasSupplier).length}};
    return res.page('purchasing/setup',{title:'Set up purchasing',nav:'purchasing',assessment,coverage:rows.coverage,
      suppliers:supplierRows.map((row)=>supplierForView(row)),canManage:permissions.can(req.user,permissions.MANAGE_REPLENISHMENT),
      canManageSuppliers:permissions.can(req.user,permissions.MANAGE_SUPPLIERS)});
  }));
  router.get('/reorder-rules',requirePermission(permissions.VIEW_PURCHASING,'see reorder settings'),asyncRoute(async(req,res)=>{const paging=require('../presentation/pagination').window(req),q=String(req.query.q||'').trim().slice(0,120),rows=(await database.query("SELECT s.id,s.code,i.name FROM skus s JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id WHERE s.workspace_id=$1 AND s.is_active=1 AND i.is_active=1 AND ($2='' OR s.code ILIKE '%'||$2||'%' OR i.name ILIKE '%'||$2||'%') ORDER BY lower(i.name),s.id LIMIT $3 OFFSET $4",[req.ctx.workspaceId,q,paging.limit,paging.offset])).rows,paged=require('../presentation/pagination').fromWindow(req,rows,paging);return res.page('purchasing/reorder-rules',{title:'Reorder settings',nav:'purchasing',rows:paged.rows,pager:paged.pager,q});}));
  router.get('/purchasing/why/:skuId',requirePermission(permissions.VIEW_PURCHASING,'see replenishment settings'),asyncRoute(async(req,res)=>{
    const sku=(await database.query(`SELECT s.id,s.code,i.id AS item_id,i.name AS product
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1 AND s.id=$2`,[req.ctx.workspaceId,req.params.skuId])).rows[0];
    if(!sku)throw new NotFoundError('That product is not in this inventory.');
    const [policyResult,positionResult,supplierResult]=await Promise.all([
      database.query(`SELECT p.reorder_point,p.target_stock,p.safety_stock,p.source,
        COALESCE(l.name,'All locations') AS location_name
        FROM reorder_policies p LEFT JOIN locations l ON l.id=p.location_id AND l.workspace_id=p.workspace_id
        WHERE p.workspace_id=$1 AND p.sku_id=$2 ORDER BY p.location_id NULLS FIRST`,
      [req.ctx.workspaceId,sku.id]),
      database.query(`SELECT l.name AS location_name,b.on_hand FROM balances b
        JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
        WHERE b.workspace_id=$1 AND b.sku_id=$2 ORDER BY l.name`,[req.ctx.workspaceId,sku.id]),
      database.query(`SELECT s.name AS supplier_name,si.lead_time_days,si.minimum_order_quantity
        FROM supplier_items si JOIN suppliers s ON s.id=si.supplier_id AND s.workspace_id=si.workspace_id
        WHERE si.workspace_id=$1 AND si.sku_id=$2 AND si.is_active=1 AND s.status='active'
        ORDER BY si.is_preferred DESC,s.name`,[req.ctx.workspaceId,sku.id])]);
    return res.page('purchasing/postgres-why',{title:`Reorder settings · ${sku.product}`,nav:'purchasing',
      sku,policies:policyResult.rows,positions:positionResult.rows,suppliers:supplierResult.rows,
      locations:(await database.query('SELECT id,name FROM locations WHERE workspace_id=$1 AND is_active=1 ORDER BY name,id',[req.ctx.workspaceId])).rows,
      canManage: req.user.role==='owner'&&permissions.can(req.user,permissions.MANAGE_REPLENISHMENT)});
  }));
  router.post('/purchasing/why/:skuId/propose',requirePermission(permissions.MANAGE_REPLENISHMENT,'prepare reorder settings'),asyncRoute(async(req,res)=>{
    const sku=await require('../../pricing/postgres-service').requireSku(database,req.ctx.workspaceId,req.params.skuId);
    let location='';if(req.body.locationId){const row=(await database.query('SELECT name FROM locations WHERE workspace_id=$1 AND id=$2 AND is_active=1',[req.ctx.workspaceId,req.body.locationId])).rows[0];if(!row)throw new ValidationError('Choose an active location in this inventory.');location=row.name;}
    const proposal=await require('../../manager/postgres-operating-instructions').prepareReorderForm(database,req.ctx,{...req.body,sku:sku.code,location});
    return res.redirect(303,'/operating-instructions/'+proposal.id);
  }));
  router.post('/purchasing/setup/policies',requirePermission(permissions.MANAGE_REPLENISHMENT,'set reorder policies'),asyncRoute(async(req,res)=>{
    const skuIds=Array.isArray(req.body.skuIds)?req.body.skuIds:[req.body.skuIds].filter(Boolean);
    if(skuIds.length>250)throw new ValidationError('Choose at most 250 SKUs at a time.');
    const rows=(await planning.position(database,req.ctx.workspaceId,{onlySkuIds:skuIds})).filter(row=>row.scope!=='workspace');
    const at=nowIso();for(const skuId of skuIds){const candidates=rows.filter((row)=>row.sku_id===skuId);if(!candidates.length)continue;
      const sold=candidates.reduce((sum,row)=>sum+row.sold90,0);const lead=Math.max(...candidates.map((row)=>row.leadTimeDays));
      const reorder=Math.max(1,Math.ceil((sold/90)*(lead+7)));const target=Math.max(reorder,Math.ceil((sold/90)*(lead+30)));
      const changed=await database.query(`UPDATE reorder_policies SET reorder_point=$3,target_stock=$4,safety_stock=0,
        source='manual',notes='Set from actual 90-day usage',updated_at=$5 WHERE workspace_id=$1 AND sku_id=$2 AND location_id IS NULL`,
      [req.ctx.workspaceId,skuId,reorder,target,at]);
      if(!changed.rowCount)await database.query(`INSERT INTO reorder_policies(id,workspace_id,sku_id,location_id,reorder_point,
        target_stock,safety_stock,source,notes,created_at,updated_at)
        VALUES($1,$2,$3,NULL,$4,$5,0,'manual','Set from actual 90-day usage',$6,$6)`,
      [newId('rpol'),req.ctx.workspaceId,skuId,reorder,target,at]);}
    req.flash('success',`Reorder points set for ${skuIds.length} line${skuIds.length===1?'':'s'}, derived from actual usage.`);
    return res.redirect(303,'/purchasing/setup');
  }));
  router.post('/purchasing/setup/supplier',requirePermission(permissions.MANAGE_SUPPLIERS,'manage suppliers'),asyncRoute(async(req,res)=>{
    const skuIds=Array.isArray(req.body.skuIds)?req.body.skuIds:[req.body.skuIds].filter(Boolean);let supplierId=trimOrNull(req.body.supplierId);
    if(!supplierId){supplierId=(await commerce.createSupplier(database,req.ctx,{name:req.body.newSupplierName,
      defaultLeadTimeDays:req.body.leadTimeDays})).id;}const at=nowIso();
    for(const skuId of skuIds)await database.query(`INSERT INTO supplier_items(id,workspace_id,supplier_id,sku_id,purchase_unit,
      units_per_purchase_unit,lead_time_days,minimum_order_quantity,is_active,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$9) ON CONFLICT(workspace_id,supplier_id,sku_id) DO UPDATE SET
      purchase_unit=EXCLUDED.purchase_unit,units_per_purchase_unit=EXCLUDED.units_per_purchase_unit,
      lead_time_days=EXCLUDED.lead_time_days,minimum_order_quantity=EXCLUDED.minimum_order_quantity,is_active=1,updated_at=EXCLUDED.updated_at`,
    [newId('supitem'),req.ctx.workspaceId,supplierId,skuId,trimOrNull(req.body.purchaseUnit)||'unit',
      Math.max(1,Number(req.body.unitsPerPurchaseUnit||1)),req.body.leadTimeDays===''?null:Number(req.body.leadTimeDays),
      req.body.minimumOrderQuantity===''?null:Number(req.body.minimumOrderQuantity),at]);
    req.flash('success',`Supplier attached to ${skuIds.length} product line${skuIds.length===1?'':'s'}.`);
    return res.redirect(303,'/purchasing/setup');
  }));
  router.get('/purchasing/orders/:id/receive',requirePermission(permissions.RECEIVE_PO,'book in deliveries'),asyncRoute(async(req,res)=>{
    const [detail,locations]=await Promise.all([commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id),
      commerce.locations(database,req.ctx.workspaceId)]);
    const order={...detail.order,id:detail.order.id,poNumber:detail.order.po_number,supplierName:detail.order.supplier_name,
      orderedUnits:detail.lines.reduce((sum,line)=>sum+Number(line.quantity_units),0),
      outstandingUnits:detail.lines.reduce((sum,line)=>sum+Math.max(0,Number(line.quantity_units)-Number(line.quantity_received_units)),0)};
    const lines=detail.lines.filter((line)=>Number(line.quantity_received_units)<Number(line.quantity_units)).map((line)=>({
      id:line.id,displayName:line.item_name+(line.variant_label?` / ${line.variant_label}`:''),skuCode:line.code,
      trackingMode:line.tracking_mode,quantityPrecision:Number(line.quantity_precision||0),quantityIncrement:String(line.quantity_increment||1),secondaryUnitLabel:line.secondary_unit_label||null,secondaryIncrement:String(line.secondary_increment||'0.001'),unitLabel:line.unit_label||'unit',purchaseUnit:line.purchase_unit||'unit',
      unitsPerPurchaseUnit:Number(line.units_per_purchase_unit||1),quantityUnits:Number(line.quantity_units),
      quantityReceivedUnits:Number(line.quantity_received_units),
      outstandingUnits:Number(line.quantity_units)-Number(line.quantity_received_units),destinationLocationId:line.destination_location_id}));
    if(!lines.length){req.flash('info','There is nothing outstanding on that order.');return res.redirect(303,`/purchasing/orders/${req.params.id}`);}
    const qualityConfigured=(await database.query('SELECT EXISTS(SELECT 1 FROM stockchief_runtime.agent_quality_policies WHERE workspace_id=$1 AND enabled AND (supplier_id IS NULL OR supplier_id=$2) AND (sku_id IS NULL OR sku_id=ANY($3::text[]))) required',[req.ctx.workspaceId,detail.order.supplier_id,detail.lines.map(l=>l.sku_id)])).rows[0].required;
    const fx=await require('../../purchasing/agent-purchase-fx').receiptPreview(database,req.ctx.workspaceId,detail.order.currency);
    return res.page('buy/receive',{qualityConfigured,fx,title:`Receive ${order.poNumber}`,nav:'purchasing',order,lines,locations,
      warnings:[],overReceipt:null,submitted:null,receiptIdempotencyKey:newId('uireceipt'),sourceEvent:null,
      permissions:purchasingPermissions(req),screenGuide:null,ownSectionTabs:true,suppressBack:true});
  }));
  async function purchaseEntry(req,res,{submitted=null,errors=[],status=200}={}){
    const supplierId=trimOrNull(submitted?.supplierId||req.query.supplier),supplierQuery=String(req.query.q||'').trim().slice(0,200),supplierPage=Math.max(1,Math.min(1000000,Number.parseInt(req.query.page,10)||1));
    const matches=(await database.query(`SELECT *,count(*) OVER() AS matching_count FROM suppliers WHERE workspace_id=$1 AND status='active' AND ($2::text IS NULL OR id=$2) AND ($2::text IS NOT NULL OR $3::text='' OR name ILIKE '%'||$3||'%' OR coalesce(email,'') ILIKE '%'||$3||'%' OR coalesce(code,'') ILIKE '%'||$3||'%') ORDER BY lower(name),id LIMIT 51 OFFSET $4`,[req.ctx.workspaceId,supplierId,supplierQuery,supplierId?0:(supplierPage-1)*50])).rows,supplierHasMore=matches.length>50,supplierRows=matches.slice(0,50),supplierTotal=Number(matches[0]?.matching_count||0);
    if(supplierId&&!supplierRows.some(s=>s.id===supplierId))throw new ValidationError('Choose a supplier from this inventory.');
    const supplierItems=supplierId?(await database.query(`SELECT si.sku_id AS "skuId",i.name||coalesce(' / '||s.variant_label,'') AS "displayName",
      si.supplier_sku AS "supplierSku",si.units_per_purchase_unit AS "unitsPerPurchaseUnit",si.purchase_unit AS "purchaseUnit",
      COALESCE(pc.amount_minor / power(10,$3),si.last_unit_cost,stock.amount_minor / power(10,$3)) AS "lastUnitCost",
      coalesce(si.lead_time_days,sup.default_lead_time_days) AS "leadTimeDays"
      FROM supplier_items si JOIN suppliers sup ON sup.workspace_id=si.workspace_id AND sup.id=si.supplier_id
      JOIN skus s ON s.workspace_id=si.workspace_id AND s.id=si.sku_id JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id
      LEFT JOIN LATERAL(SELECT amount_minor FROM sku_purchase_costs pc WHERE pc.workspace_id=si.workspace_id AND pc.sku_id=si.sku_id AND pc.currency=sup.currency ORDER BY created_at DESC,id DESC LIMIT 1)pc ON true
      LEFT JOIN LATERAL(SELECT round(sum(c.total_cost_minor)::numeric/nullif(sum(c.quantity_units),0)) AS amount_minor FROM accounting_inventory_cost_balances c JOIN accounting_settings a ON a.workspace_id=c.workspace_id WHERE c.workspace_id=si.workspace_id AND c.sku_id=si.sku_id AND c.quantity_units>0 AND a.base_currency=sup.currency)stock ON true
      WHERE si.workspace_id=$1 AND si.supplier_id=$2 AND si.is_active=1 AND s.is_active=1 AND i.is_active=1 ORDER BY lower(i.name),s.code`,
      [req.ctx.workspaceId,supplierId,require('../../domain/currency').exponent(supplierRows.find(s=>s.id===supplierId).currency||'USD')])).rows:[];
    const leadTimes=supplierItems.map(i=>i.leadTimeDays).filter(v=>v!=null).map(Number),leadDays=leadTimes.length?Math.max(...leadTimes):supplierRows.find(s=>s.id===supplierId)?.default_lead_time_days;
    const today=require('../../lib/business-time').context(req.businessTimeZone||req.account?.time_zone||'UTC').calendarDate,date=new Date(today+'T12:00:00Z');if(leadDays!=null)date.setUTCDate(date.getUTCDate()+Number(leadDays));
    const buy=await require('../buy-view').purchaseEntryExtras(database,req.ctx.workspaceId,supplierId,supplierItems,supplierRows);
    const entryLocations=await commerce.locations(database,req.ctx.workspaceId);
    return res.status(status).page('buy/order-new',{title:'New purchase order',nav:'purchasing',supplierQuery,supplierPage,supplierHasMore,supplierTotal,suppliers:supplierRows.map(s=>({...s,contactName:s.contact_name,defaultLeadTimeDays:s.default_lead_time_days,paymentTerms:s.payment_terms})),supplierId,supplierItems:buy.items,buy:{...buy,leadDays},locations:entryLocations,orderErrors:errors,submitted,expectedDate:leadDays==null?'':date.toISOString().slice(0,10),today,
      permissions:purchasingPermissions(req),ownSectionTabs:true,suppressBack:true,screenGuide:null});
  }
  router.get('/purchasing/orders/new',requirePermission(permissions.CREATE_PO,'prepare purchase orders'),asyncRoute((req,res)=>purchaseEntry(req,res)));

  router.post('/purchasing/suppliers',requirePermission(permissions.MANAGE_SUPPLIERS,'add suppliers'),asyncRoute(async(req,res)=>{
    const supplier=await commerce.createSupplier(database,req.ctx,req.body);
    req.flash('success',`${supplier.name} was added.`);
    return res.redirect(303,`/suppliers/${supplier.id}`);
  }));

  router.post('/purchasing/orders',requirePermission(permissions.CREATE_PO,'prepare purchase orders'),asyncRoute(async(req,res)=>{
    try{
      const quantities=req.body.quantity&&typeof req.body.quantity==='object'?req.body.quantity:null,costs=req.body.unitCost&&typeof req.body.unitCost==='object'?req.body.unitCost:{};
      const lines=quantities?Object.entries(quantities).filter(([,q])=>String(q).trim()!==''&&Number(q)!==0).map(([skuId,quantity])=>({skuId,quantityPurchaseUnits:quantity,secondaryQuantity:req.body.secondaryQuantity?.[skuId],unitCost:costs[skuId]===''?undefined:costs[skuId],destinationLocationId:req.body.destinationLocationId})):[{skuId:req.body.skuId,quantityUnits:req.body.quantity,secondaryQuantity:req.body.secondaryQuantity,unitCost:req.body.unitCost,destinationLocationId:req.body.destinationLocationId}];
      if(quantities){const linked=(await database.query('SELECT sku_id FROM supplier_items WHERE workspace_id=$1 AND supplier_id=$2 AND is_active=1',[req.ctx.workspaceId,req.body.supplierId])).rows;if(lines.some(l=>!linked.some(s=>s.sku_id===l.skuId)))throw new ValidationError('Choose products linked to this supplier.');}
      for(const line of lines){if(line.unitCost==null||String(line.unitCost).trim()===''){const supplier=(await database.query('SELECT currency FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.body.supplierId])).rows[0],linked=(await database.query('SELECT last_unit_cost FROM supplier_items WHERE workspace_id=$1 AND supplier_id=$2 AND sku_id=$3 AND is_active=1',[req.ctx.workspaceId,req.body.supplierId,line.skuId])).rows[0];if(linked?.last_unit_cost!=null)line.unitCost=linked.last_unit_cost;else{const fallback=await require('../../pricing/postgres-service').purchaseCost(database,req.ctx.workspaceId,line.skuId);if(fallback?.currency===supplier?.currency)line.unitCost=require('../../domain/currency').fromMinor(fallback.amount_minor,fallback.currency);}}}
      if(lines.some(l=>l.unitCost!==undefined&&Number(l.unitCost)===0)&&req.body.confirmZeroCost!=='1')return purchaseEntry(req,res,{submitted:req.body,errors:['One or more selected lines have a $0 unit cost. Confirm that these are free before saving.'],status:400});
      const result=await workflows.createPurchaseOrder(database,req.ctx,{supplierId:req.body.supplierId,orderDate:req.body.orderDate||require('../../lib/business-time').context(req.businessTimeZone||req.account?.time_zone||'UTC').calendarDate,expectedDate:req.body.expectedDateAuto==='1'?null:trimOrNull(req.body.expectedDate),destinationLocationId:req.body.destinationLocationId,currency:trimOrNull(req.body.currency)||undefined,notes:trimOrNull(req.body.notes),idempotencyKey:key(req,'purchase-order'),lines});
      const supplierName=(await database.query('SELECT name FROM suppliers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.body.supplierId])).rows[0]?.name||'the supplier';
      req.flash('success',`Draft saved. Nothing was sent to ${supplierName}.`);return res.redirect(303,'/purchasing/orders/'+result.purchaseOrderId);
    }catch(e){if(!(e instanceof ValidationError)||!req.body.quantity||typeof req.body.quantity!=='object')throw e;return purchaseEntry(req,res,{submitted:req.body,errors:[e.message],status:400});}
  }));

  router.get('/purchasing/orders/:id',requirePermission(permissions.VIEW_PURCHASING,'see purchase orders'),asyncRoute(async(req,res)=>{
    const [page,supplierReturns,linkResponses]=await Promise.all([
      purchaseOrderPage(database,req.ctx.workspaceId,req.params.id),
      returns.listSupplierReturns(database,req.ctx.workspaceId,req.params.id),
      supplierLinks.responses(database,req.ctx.workspaceId,req.params.id),
    ]);
    const buyView=require('../buy-view');
    const can={...purchasingPermissions(req),accounting:permissions.can(req.user,permissions.MANAGE_ACCOUNTING),
      returns:permissions.can(req.user,permissions.AUTHORIZE_SUPPLIER_RETURN)};
    if(page.order.directDeliveryId&&req.user.role==='owner')return res.redirect(303,'/autopilot/direct-shipments/'+page.order.directDeliveryId);
    const deliveryPlan=require('../../commercial/agent-plan');
    const deliveryState=req.user.role==='owner'||can.approve?await deliveryPlan.accountState(database,req.ctx.workspaceId):null;
    const origin=require('../../config').connections.publicOrigin;
    can.shareSupplierLink=can.approve&&!page.order.directDeliveryId&&page.supplier?.status==='active'&&
      supplierLinks.canShare(deliveryState,page.order.status,origin);
    if(req.user.role==='owner'){
      can.deliveryChecks=deliveryPlan.usesAgentTerms(deliveryState)&&deliveryPlan.permits(deliveryState.plan,44,'suggest');
      can.detailedDeliveryChecks=can.deliveryChecks&&deliveryPlan.permits(deliveryState.plan,44,'draft');
      can.supplierAmendments=deliveryPlan.usesAgentTerms(deliveryState)&&deliveryPlan.permits(deliveryState.plan,31,'draft');
      can.supplierConfirmations=deliveryPlan.usesAgentTerms(deliveryState)&&deliveryPlan.permits(deliveryState.plan,29,'draft');
      can.matchSupplierFiles=deliveryPlan.usesAgentTerms(deliveryState)&&deliveryPlan.permits(deliveryState.plan,98,'draft');
      can.supplierDeliveryChases=deliveryPlan.usesAgentTerms(deliveryState)&&deliveryPlan.permits(deliveryState.plan,30,'draft');
      can.withdrawSupplierAvailability=true;
    }
    const view=await buyView.purchaseOrderView(database,req.ctx.workspaceId,page,can,dateToday(req),req.businessTimeZone||req.account?.time_zone||'UTC');
    const shipDates=linkResponses.some(reply=>reply.ship_date)?await require('../../purchasing/agent-supplier-ship-promises')
      .recorded(database,req.ctx.workspaceId,req.params.id):[];
    const portalInvoiceReviews=can.matchSupplierFiles&&linkResponses.some(reply=>reply.kind==='invoice')?
      await require('../../purchasing/supplier-portal-invoices').reviews(database,req.ctx.workspaceId,req.params.id):null;
    const dualApproval=can.approve&&page.order.hasCosts?await require('../../purchasing/dual-approval').view(database,req.ctx,req.params.id):null;
    // Job 39: the import shipment carrying this order, its deposit and balance.
    const inboundFreight=req.user.role==='owner'?await require('../../purchasing/inbound-freight-arrivals').forOrder(database,req.ctx.workspaceId,req.params.id):[];
    return res.page('buy/order',{inboundFreight,title:`${page.order.poNumber} · ${page.order.supplierName}`,nav:'purchasing',room:false,
      screenGuide:null,story:null,evidenceTrace:null,order:page.order,receipts:page.receipts,events:page.events,
      charges:page.charges,documentTotalMinor:null,view,shortDate:value=>buyView.shortDay(value,req.businessTimeZone||req.account?.time_zone||'UTC'),returnBadge:buyView.returnBadge,
      permissions:can,dualApproval,linkResponses,shipDates,portalInvoiceReviews,communications:page.communications,supplierDocuments:page.supplierDocuments,
      supplierBills:page.supplierBills,billSummary:page.billSummary,supplierReturns,ownSectionTabs:true,suppressBack:true,
      postgresPlacement:true,today:dateToday(req),returnFormKey:newId('supplier-return-form')});
  }));

  router.post('/purchasing/orders/:id/supplier-link',requirePermission(permissions.APPROVE_PO,'share an approved supplier order'),asyncRoute(async(req,res)=>{
    const origin=require('../../config').connections.publicOrigin;
    const shared=await supplierLinks.share(database,req.ctx,req.params.id,origin);
    return res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'}).page('buy/supplier-link',{
      title:'Supplier response link',nav:'purchasing',orderId:req.params.id,shared,suppressBack:true});
  }));

  router.post('/purchasing/orders/:id/supplier-availability/:noticeId/withdraw',requirePermission(permissions.APPROVE_PO,'correct a supplier availability report'),asyncRoute(async(req,res)=>{
    if(req.body.confirmed!=='yes')throw new ValidationError('Confirm that this supplier report was entered in error before withdrawing it.');
    await require('../../purchasing/agent-backup-suppliers').withdrawNotice(database,req.ctx,req.params.noticeId,req.params.id);
    res.redirect(303,'/purchasing/orders/'+req.params.id);
  }));

  router.get('/purchasing/orders/:id/supplier-files/:file',requirePermission(permissions.VIEW_PURCHASING,'review supplier documents'),asyncRoute(async(req,res)=>{
    const saved=(await database.query(`SELECT r.contents,r.kind FROM stockchief_runtime.supplier_link_submissions r
      JOIN stockchief_runtime.supplier_order_links l USING(token_hash)
      WHERE l.workspace_id=$1 AND l.purchase_order_id=$2 AND r.id=$3 AND r.contents IS NOT NULL`,
      [req.ctx.workspaceId,req.params.id,req.params.file])).rows[0];
    if(!saved) return res.sendStatus(404);
    res.set({'Cache-Control':'no-store','Content-Type':'application/pdf','Content-Disposition':'attachment; filename="'+saved.kind+'.pdf"'}).send(saved.contents);
  }));

  router.post('/purchasing/orders/:id/supplier-files/:file/match',requirePermission(permissions.VIEW_PURCHASING,'review supplier documents'),asyncRoute(async(req,res)=>{
    await require('../../purchasing/agent-supplier-invoice-intake').owner(database,req.ctx);
    await require('../../purchasing/supplier-portal-invoices').prepare(database,req.ctx.workspaceId,req.params.file,
      {actorId:req.ctx.actorId,purchaseOrderId:req.params.id});
    return res.redirect(303,'/autopilot/supplier-invoices');
  }));

  router.get('/purchasing/orders/:id/document',requirePermission(permissions.VIEW_PURCHASING,'see purchase orders'),asyncRoute(async(req,res)=>{
    const page=await purchaseOrderPage(database,req.ctx.workspaceId,req.params.id);
    return res.render('purchasing/document',{layout:false,title:page.order.poNumber,order:page.order,
      supplier:{name:page.supplier?.name||page.order.supplierName,contactName:page.supplier?.contact_name,
        email:page.supplier?.email,phone:page.supplier?.phone,paymentTerms:page.supplier?.payment_terms},
      businessName:req.ctx.workspaceName||'StockChief inventory'});
  }));

  router.post('/purchasing/orders/:id/prices',requirePermission(permissions.CREATE_PO,'edit draft purchase orders'),asyncRoute(async(req,res)=>{
    const page=await purchaseOrderPage(database,req.ctx.workspaceId,req.params.id);
    if(!page.order.isEditable)throw new ValidationError('Only a draft purchase order can be repriced.');
    const prices=req.body.unitCost&&typeof req.body.unitCost==='object'?req.body.unitCost:{};
    await database.transaction(async(client)=>{
      const order=(await client.query('SELECT status FROM purchase_orders WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[req.ctx.workspaceId,req.params.id])).rows[0];
      if(!order||!['DRAFT','AWAITING_APPROVAL'].includes(order.status))throw new ValidationError('Only a draft purchase order can be repriced.');
      for(const line of page.order.lines){
        if(!Object.prototype.hasOwnProperty.call(prices,line.id))continue;
        const unitCost=Number(prices[line.id]);
        if(!Number.isFinite(unitCost)||unitCost<0)throw new ValidationError(`Enter a valid cost for ${line.displayName}.`);
        await client.query(`UPDATE purchase_order_lines SET unit_cost=$3,line_total=$3*quantity_units
          WHERE workspace_id=$1 AND id=$2`,[req.ctx.workspaceId,line.id,unitCost]);
      }
    });
    req.flash('success','The purchase order prices are complete.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/receive-all',requirePermission(permissions.RECEIVE_PO,'book in deliveries'),asyncRoute(async(req,res)=>{
    const detail=await commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id);
    const lines=detail.lines.filter((line)=>Number(line.quantity_received_units)<Number(line.quantity_units)).map((line)=>({
      lineId:line.id,quantity:Number(line.quantity_units)-Number(line.quantity_received_units),locationId:line.destination_location_id}));
    if(!lines.length)throw new ValidationError('There is nothing outstanding on this order.');
    if(lines.some((line)=>!line.locationId))throw new ValidationError('Choose where the delivery arrived before receiving it.');
    if(detail.lines.some((line)=>Number(line.quantity_received_units)<Number(line.quantity_units)&&(line.secondary_unit_label||['lot','serial'].includes(line.tracking_mode))))
      throw new ValidationError('Actual weights, batch or serial details are required. Use delivery details to book this delivery.');
    await workflows.receivePurchaseOrder(database,req.ctx,req.params.id,{idempotencyKey:key(req,'po-receive-all'),
      reference:null,note:null,overReceiptApproved:false,lines});
    req.flash('success','The complete physical delivery was recorded through the inventory ledger.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/cancel',requirePermission(permissions.APPROVE_PO,'cancel purchase orders'),asyncRoute(async(req,res)=>{
    await workflows.cancelPurchaseOrder(database,req.ctx,req.params.id,
      {reason:trimOrNull(req.body.reason),idempotencyKey:key(req,'purchase-order-cancel')});
    req.flash('success','Purchase order cancelled. Anything already received remains in inventory.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/returns',
    requirePermission(permissions.AUTHORIZE_SUPPLIER_RETURN,'authorize supplier returns'),asyncRoute(async(req,res)=>{
      const detail=await commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id);
      const lines=detail.lines.map((line)=>({skuId:line.sku_id,locationId:line.destination_location_id,
        quantity:req.body[`quantity_${line.id}`],secondaryQuantity:req.body[`secondary_${line.id}`],lotCode:trimOrNull(req.body[`lot_${line.id}`]),
        serials:String(req.body[`serials_${line.id}`]||'').split(',').map((value)=>value.trim()).filter(Boolean)}))
        .filter((line)=>Number(line.quantity)>0);
      const result=await returns.requestSupplierReturn(database,req.ctx,{supplierId:detail.order.supplier_id,
        supplierBillId:trimOrNull(req.body.supplierBillId),
        expectedCreditMinor:minor(req.body.expectedCredit,'Expected supplier credit',detail.order.currency),reason:trimOrNull(req.body.reason),
        lines,idempotencyKey:key(req,'supplier-return-request')});
      req.flash('success',`${result.returnNumber} was requested. Stock and supplier money have not changed.`);
      return res.redirect(303,`/supplier-returns/${result.supplierReturnId}`);
    }));

  // + New return: pick the purchase order, then that order's own return panel opens.
  router.get('/supplier-returns/start',requirePermission(permissions.AUTHORIZE_SUPPLIER_RETURN,'authorize supplier returns'),asyncRoute(async(req,res)=>{
    const po=(await database.query('SELECT id FROM purchase_orders WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,String(req.query.po||'')])).rows[0];
    if(!po){if(req.query.po)req.flash('error','Choose a purchase order from this inventory.');return res.redirect(303,'/supplier-returns');}
    return res.redirect(303,`/purchasing/orders/${encodeURIComponent(po.id)}?return=1`);
  }));

  router.get('/supplier-returns/:id',requirePermission(permissions.VIEW_PURCHASING,'see supplier returns'),
    asyncRoute(async(req,res)=>{
      const supplierReturn=await returns.getSupplierReturn(database,req.ctx.workspaceId,req.params.id);
      const buyView=require('../buy-view');
      const creditPolicy=require('../../commercial/agent-plan');
      const creditState=supplierReturn.trackedCredit?.intake_id&&req.user.role==='owner'?
        await creditPolicy.accountState(database,req.ctx.workspaceId):null;
      const canApplyTrackedCredit=Boolean(creditState&&creditPolicy.usesAgentTerms(creditState)&&creditPolicy.permits(creditState.plan,105,'draft'));
      return res.page('buy/return',{title:supplierReturn.return_number,nav:'purchasing',supplierReturn,today:dateToday(req),formKey:newId('supplier-return-step'),
        badge:buyView.returnBadge(supplierReturn.status),steps:buyView.supplierReturnSteps(supplierReturn,req.businessTimeZone||req.account?.time_zone||'UTC'),shortDate:value=>buyView.shortDay(value,req.businessTimeZone||req.account?.time_zone||'UTC'),
        canApplyTrackedCredit,canReviewCreditPlans:req.user.role==='owner',ownSectionTabs:true,suppressBack:true,screenGuide:null});
    }));

  router.post('/supplier-returns/:id/authorize',
    requirePermission(permissions.AUTHORIZE_SUPPLIER_RETURN,'authorize supplier returns'),asyncRoute(async(req,res)=>{
      await returns.authorizeSupplierReturn(database,req.ctx,req.params.id,{idempotencyKey:key(req,'supplier-return-authorize')});
      req.flash('success','Marked as approved by the supplier. Nothing has left stock yet.');
      return res.redirect(303,`/supplier-returns/${req.params.id}`);
    }));

  router.post('/supplier-returns/:id/ship',
    requirePermission(permissions.SHIP_SUPPLIER_RETURN,'ship supplier returns'),asyncRoute(async(req,res)=>{
      await returns.shipSupplierReturn(database,req.ctx,req.params.id,{shippedAt:req.body.shippedAt||nowIso(),
        idempotencyKey:key(req,'supplier-return-ship')});
      req.flash('success','Shipped back. The goods left stock; the supplier credit is still to come.');
      return res.redirect(303,`/supplier-returns/${req.params.id}`);
    }));

  router.post('/supplier-returns/:id/reconcile',
    requirePermission(permissions.RECONCILE_SUPPLIER_RETURN,'reconcile supplier credits'),asyncRoute(async(req,res)=>{
      const record=await returns.getSupplierReturn(database,req.ctx.workspaceId,req.params.id);
      const result=await returns.reconcileSupplierReturn(database,req.ctx,req.params.id,{
        amountMinor:minor(req.body.amount,'Supplier credit',record.currency||await entryCurrency(req)),creditNumber:trimOrNull(req.body.creditNumber),
        creditDate:req.body.creditDate||dateToday(req),idempotencyKey:key(req,'supplier-return-reconcile')});
      req.flash(result.status==='CREDIT_MISMATCH'?'warn':'success',result.status==='CREDIT_MISMATCH'
        ?'Credit recorded, but it differs from the expected amount. The difference stays open.'
        :'Credit recorded against the bill. Stock did not change again.');
      return res.redirect(303,`/supplier-returns/${req.params.id}`);
    }));

  router.post('/purchasing/orders/:id/approve',requirePermission(permissions.APPROVE_PO,'approve purchase orders'),asyncRoute(async(req,res)=>{
    await workflows.approvePurchaseOrder(database,req.ctx,req.params.id,{idempotencyKey:key(req,'po-approve')});
    req.flash('success','Purchase order approved. It has not been sent yet.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));
  router.post('/purchasing/orders/:id/sign',requirePermission(permissions.APPROVE_PO,'sign purchase orders'),asyncRoute(async(req,res)=>{
    const result=await require('../../purchasing/dual-approval').sign(database,req.ctx,req.params.id,req.body.digest);
    req.flash('success',result.status==='APPROVED'?'Two people have signed. The purchase order is approved.':'Your signature is recorded. A second authorized person must review this order.');
    res.redirect(303,'/purchasing/orders/'+encodeURIComponent(req.params.id));
  }));

  router.post('/purchasing/orders/:id/place',requirePermission(permissions.APPROVE_PO,'place purchase orders'),asyncRoute(async(req,res)=>{
    await workflows.placePurchaseOrder(database,req.ctx,req.params.id,{idempotencyKey:key(req,'po-place'),
      externalReference:trimOrNull(req.body.externalReference)});
    req.flash('success','Supplier placement recorded. Incoming stock changed; on-hand stock did not.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/receive',requirePermission(permissions.RECEIVE_PO,'book in deliveries'),asyncRoute(async(req,res)=>{
    const detail=await commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id);
    const lines=req.body.lineId?[{lineId:req.body.lineId,quantity:req.body.quantity,locationId:req.body.locationId,secondaryQuantity:req.body.secondaryQuantity,serialWeights:require('../../domain/stock-quantity').parseSerialWeights(req.body.serialWeights)}]:
      detail.lines.filter(line=>Number(req.body[`qty_${line.id}`])>0).map((line)=>({lineId:line.id,quantity:req.body[`qty_${line.id}`],secondaryQuantity:req.body[`secondary_${line.id}`],serialWeights:require('../../domain/stock-quantity').parseSerialWeights(req.body[`weights_${line.id}`]),locationId:req.body[`location_${line.id}`]||line.destination_location_id,
        lotCode:trimOrNull(req.body[`lot_${line.id}`]),expiresAt:trimOrNull(req.body[`expires_${line.id}`]),
        serials:String(req.body[`serials_${line.id}`]||'').split(/[\n,]+/).map((value)=>value.trim()).filter(Boolean)}))
        .filter((line)=>Number(line.quantity)>0);
    if(!lines.length)throw new ValidationError('Say how much of the order physically arrived.');
    const receiptKey=key(req,'po-receive');
    const receipt=await workflows.receivePurchaseOrder(database,req.ctx,req.params.id,{idempotencyKey:receiptKey,
      damagedLineIds:lines.filter(l=>req.body['condition_'+l.lineId]==='damaged').map(l=>l.lineId),
      reference:trimOrNull(req.body.reference),note:trimOrNull(req.body.note),qcConfirmed:req.body.qcConfirmed,fxRate:trimOrNull(req.body.fxRate),
      overReceiptApproved:req.body.overReceiptApproved==='1'||req.body.approveOverReceipt==='1',lines});
    // Units marked damaged arrived and are written off at once through the
    // stock-removal path's own "damaged" reason, so they never count as
    // sellable. Batch and serial lines are always received as good.
    let damaged=0;
    for(const line of lines){const source=detail.lines.find((candidate)=>candidate.id===line.lineId);
      if(req.body[`condition_${line.lineId}`]!=='damaged'||!source||source.secondary_unit_label||['lot','serial'].includes(source.tracking_mode))continue;
      await require('../../accounting/postgres-stock-removal').issue(database,req.ctx,{skuId:source.sku_id,locationId:line.locationId,
        quantity:line.quantity,reasonCode:'damaged',notes:`Arrived damaged on ${detail.order.po_number}`,reference:detail.order.po_number,
        idempotencyKey:`${receiptKey}:damaged:${line.lineId}`});
      // The staff report stays with the receipt line as supplier-claim evidence.
      await require('../../purchasing/receipt-damage-reports').record(database,req.ctx,{receiptId:receipt.receiptId,
        purchaseOrderLineId:line.lineId,quantity:line.quantity,note:trimOrNull(req.body.note),removalKey:`${receiptKey}:damaged:${line.lineId}`});
      damaged+=Number(line.quantity);}
    const units=lines.reduce((sum,line)=>sum+Number(line.quantity),0);
    const places=[...new Set(lines.map((line)=>line.locationId))];
    const placeName=places.length===1?(await database.query('SELECT name FROM locations WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,places[0]])).rows[0]?.name:null;
    req.flash('success',`${receipt.qualityHoldIds?.length?'QC holds applied. Matching goods are unavailable until physical inspection passes. ':''}${receipt.qualitySuggestionIds?.length?'QC holds suggested to the owner; those goods stay available until the owner decides. ':''}${units} unit${units===1?'':'s'} received.${damaged?` ${damaged} damaged written off. Add photos of the damage under Deliveries on this order.`:''} Stock updated${placeName?` at ${placeName}`:''}.`);
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/invoices',requirePermission(permissions.MANAGE_ACCOUNTING,'record supplier invoices'),asyncRoute(async(req,res)=>{
    const detail=await commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id);
    const quantities=req.body.invoiceQuantity,costs=req.body.invoiceUnitCost;let invoiceLines;
    if(quantities&&typeof quantities==='object'&&!Array.isArray(quantities)){
      invoiceLines=Object.entries(quantities).map(([id,value])=>{const line=detail.lines.find(l=>l.id===id);if(!line)throw new ValidationError('Choose received lines from this purchase order.');const quantity=require('../../domain/exact-quantity').safeNumber(value||'0',{label:'Quantity billed'});if(quantity<0)throw new ValidationError('Quantity billed cannot be negative.');return quantity===0?null:{purchaseOrderLineId:line.id,skuId:line.sku_id,description:line.description,quantity,unitCostMinor:minor(costs?.[id],'Unit cost',detail.order.currency)};}).filter(Boolean);
    }else{const line=detail.lines.find((candidate)=>candidate.id===req.body.lineId);if(!line)throw new ValidationError('Choose received lines from this purchase order.');invoiceLines=[{purchaseOrderLineId:line.id,skuId:line.sku_id,description:line.description,quantity:req.body.quantity,unitCostMinor:minor(req.body.unitCost,'Unit cost',detail.order.currency)}];}
    if(!invoiceLines.length)throw new ValidationError('Enter a billed quantity for at least one received line.');
    const result=await workflows.recordSupplierInvoice(database,req.ctx,{supplierId:detail.order.supplier_id,
      purchaseOrderId:detail.order.id,purchaseReceiptId:trimOrNull(req.body.purchaseReceiptId),
      supplierInvoiceNumber:trimOrNull(req.body.supplierInvoiceNumber),issueDate:req.body.issueDate||dateToday(req),
      dueDate:trimOrNull(req.body.dueDate),currency:detail.order.currency,taxMinor:minor(req.body.tax||'0','Tax',detail.order.currency),
      idempotencyKey:key(req,'supplier-invoice'),lines:invoiceLines});
    req.flash(result.status==='DISPUTED'?'warn':'success',result.status==='DISPUTED'
      ?'Invoice recorded as disputed. No accounting journal was invented.':'Supplier invoice recorded without receiving stock again.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  router.post('/purchasing/orders/:id/payments',requirePermission(permissions.RECORD_PAYMENTS,'record supplier payments'),asyncRoute(async(req,res)=>{
    const detail=await commerce.purchaseOrder(database,req.ctx.workspaceId,req.params.id);
    const bill=detail.bills.find((candidate)=>candidate.id===req.body.billId);
    if(!bill)throw new ValidationError('Choose an open bill from this purchase order.');
    await workflows.recordSupplierPayment(database,req.ctx,{supplierId:detail.order.supplier_id,supplierBillId:bill.id,
      amountMinor:minor(req.body.amount,'Payment amount',bill.currency),paymentDate:req.body.paymentDate||dateToday(req),
      currency:bill.currency,method:trimOrNull(req.body.method),reference:trimOrNull(req.body.reference),
      idempotencyKey:key(req,'supplier-payment')});
    req.flash('success','Supplier payment recorded. Physical inventory did not change.');
    return res.redirect(303,`/purchasing/orders/${req.params.id}`);
  }));

  const renderOrders=async(req,res)=>{
    const result=await presenters.sales(database,req.ctx.workspaceId);
    const size=require('../presentation/pagination').pageSize(req),list=await require('../orders-view').ordersList(database,req.ctx.workspaceId,result,{...req.query,pageSize:size});
    const customerTerms=(await database.query(`SELECT o.id,t.kind,t.net_days,t.credit_limit_minor,a.base_currency FROM sales_orders o
      LEFT JOIN LATERAL(SELECT kind,net_days,credit_limit_minor FROM customer_payment_terms t WHERE t.workspace_id=o.workspace_id AND (t.customer_id=o.customer_id OR t.customer_id IS NULL) ORDER BY (t.customer_id IS NULL),t.updated_at DESC,t.id DESC LIMIT 1)t ON true
      LEFT JOIN accounting_settings a ON a.workspace_id=o.workspace_id WHERE o.workspace_id=$1 AND o.id=ANY($2::text[])`,[req.ctx.workspaceId,list.rows.map(row=>row.id)])).rows;
    for(const row of list.rows){const saved=customerTerms.find(t=>t.id===row.id);row.customerTerms= saved?.kind==='ON_ACCOUNT'?'Net '+(saved.net_days??30)+' days':saved?.kind==='DEPOSIT'?'Deposit before fulfillment':saved?.kind==='BEFORE_FULFILMENT'?'Payment before fulfillment':'Due when invoiced';row.customerCreditLimit=saved?.credit_limit_minor==null?'No saved limit':require('../../domain/currency').format(saved.credit_limit_minor,saved.base_currency||list.currency);}
    return res.page('sales/orders-v2',{title:'Orders',nav:'sales',room:true,list,pager:require('../presentation/pagination').pager(req,{page:list.page,size,total:list.matching,shown:list.rows.length}),suppressBack:true,screenGuide:null,
      sellingConnectionCount:result.sellingConnectionCount,canCreate:permissions.can(req.user,permissions.OPERATE)});
  };
  router.get(['/orders','/sales'],requirePermission(permissions.VIEW_SALES,'see customer orders'),asyncRoute(renderOrders));

  router.get(['/customers','/sales/customers'],requirePermission(permissions.VIEW_SALES,'see customers'),asyncRoute(async(req,res)=>{
    const all=await commerce.customers(database,req.ctx.workspaceId),q=String(req.query.q||'').trim().slice(0,120),term=q.toLowerCase(),paged=require('../presentation/pagination').slice(req,term?all.filter(c=>[c.name,c.company,c.email,c.phone].filter(Boolean).join(' ').toLowerCase().includes(term)):all);
    return res.page('sales/customers',{title:'Customers',nav:'sales',customers:paged.rows,customerTotal:all.length,matching:paged.pager.total,q,pager:paged.pager,
      canAddCustomer:permissions.can(req.user,permissions.OPERATE)});
  }));

  const entry=require('../../operations/order-entry'),entryPricing=require('../../pricing/postgres-promotions');
  const entryToday=req=>require('../../lib/business-time').context(req.businessTimeZone||req.account?.time_zone||'UTC').calendarDate;
  async function entryCurrency(req){return (await database.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])).rows[0]?.base_currency||'USD';}
  async function renderEntry(req,res,{form={},formError=null,editOrder=null,status=200,quotation=false}={}){
    const selected=Array.isArray(form.skuId)?form.skuId:form.skuId?[form.skuId]:[];
    const [customers,first,chosen,locations,taxRates,currency]=await Promise.all([commerce.customers(database,req.ctx.workspaceId),
      commerce.catalogue(database,req.ctx.workspaceId,{limit:50}),selected.length?commerce.catalogue(database,req.ctx.workspaceId,{ids:selected,limit:500}):[],
      database.query(`SELECT l.id,l.name,l.kind FROM locations l WHERE l.workspace_id=$1 AND l.is_active=1
        ORDER BY CASE WHEN EXISTS(SELECT 1 FROM balances b WHERE b.workspace_id=l.workspace_id AND b.location_id=l.id AND b.on_hand>0) THEN 0 ELSE 1 END,
        CASE WHEN l.kind='warehouse' THEN 0 ELSE 1 END,l.created_at,l.id`,[req.ctx.workspaceId]),
      database.query("SELECT * FROM accounting_tax_rates WHERE workspace_id=$1 AND active=1 AND applies_to IN ('SALES','BOTH') AND effective_from<=$2 AND (effective_to IS NULL OR effective_to>=$2) ORDER BY name",[req.ctx.workspaceId,form.orderDate||entryToday(req)]),entryCurrency(req)]);
    const catalogue=[...new Map([...first,...chosen].map(s=>[s.id,s])).values()];
    // Same readiness the order page uses before it offers a card or a link.
    const paymentsReady=(await payments.availableProviders(database,req.ctx.workspaceId)).length>0
      ||Boolean((await paymentConnect.describe(database,req.ctx.workspaceId))?.connected);
    const shippingConnected=(await require('../../shipping/postgres-accounts').describeAll(database,req.ctx.workspaceId)).length>0;
    return res.status(status).page('sales/entry',{shippingConnected,canConnectShipping:req.user?.role==='owner',title:quotation?'New quotation':editOrder?'Edit draft order':'New sales order',nav:'sales',customers:customers.map(c=>({...c,commercialSummary:require('../presentation/customer-commercial-summary').summary(c,currency)})),catalogue,locations:locations.rows,taxRates:taxRates.rows,currency,today:entryToday(req),form,formError,editOrder,quotation,operationKey:newId('order-form'),
      paymentsReady,canManagePaymentAccount:req.user?.role==='owner'});
  }
  const quotations=require('../../sales/postgres-quotes');
  router.get('/quotes',requirePermission(permissions.VIEW_SALES,'view quotations'),asyncRoute(async(req,res)=>{const paging=require('../presentation/pagination').window(req),paged=require('../presentation/pagination').fromWindow(req,await quotations.list(database,req.ctx,paging),paging);return res.page('sales/quotes',{title:'Quotes',nav:'sales',quotes:paged.rows,pager:paged.pager});}));
  router.get('/quotes/new',requirePermission(permissions.OPERATE,'prepare quotations'),asyncRoute(async(req,res)=>{
    let form={};if(req.query.revise){const q=await quotations.get(database,req.ctx.workspaceId,req.query.revise),p=q.input;form={...p,skuId:p.lines.map(l=>l.skuId),quantity:p.lines.map(l=>l.quantity),unitPrice:p.lines.map(l=>l.unitPriceMinor==null?'':require('../../domain/currency').fromMinor(l.unitPriceMinor,p.currency)),priceOverride:p.lines.map(l=>l.priceOverride?'1':'0'),customerShippingAddress:p.shipToAddress,tax:require('../../domain/currency').fromMinor(p.taxMinor,p.currency),discount:require('../../domain/currency').fromMinor(p.discountMinor,p.currency),couponCodes:(p.codes||[]).join(', '),orderDate:entryToday(req),supersedesId:q.id};}return renderEntry(req,res,{quotation:true,form});
  }));
  router.post('/quotes',requirePermission(permissions.OPERATE,'prepare quotations'),asyncRoute(async(req,res)=>{try{const input=entry.input(req.body,{today:entryToday(req),currency:await entryCurrency(req)}),q=await quotations.create(database,req.ctx,{...input,validUntil:req.body.validUntil,requestKey:req.body.idempotencyKey,supersedesId:req.body.supersedesId||null});return res.redirect(303,'/quotes/'+q.id);}catch(error){if(!(error instanceof ValidationError))throw error;return renderEntry(req,res,{quotation:true,form:req.body,formError:error.message,status:400});}}));
  const quoteBuyers=require('../../sales/agent-quote-buyers');
  const buyerUrl=id=>'/quotes/'+encodeURIComponent(id)+'/buyer';
  router.get('/quotes/:id/buyer',requireOwner,asyncRoute(async(req,res)=>{
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    return res.page('sales/quote-buyer',{title:'Private buyer acceptance',nav:'sales',model:await quoteBuyers.page(database,req.ctx,req.params.id)});
  }));
  router.post('/quotes/:id/buyer/publish',requireOwner,asyncRoute(async(req,res)=>{
    await quoteBuyers.publish(database,req.ctx,req.params.id,req.body);
    return res.redirect(303,buyerUrl(req.params.id));
  }));
  router.post('/quotes/:id/buyer/revoke',requireOwner,asyncRoute(async(req,res)=>{
    await quoteBuyers.revoke(database,req.ctx,req.params.id,req.body);
    return res.redirect(303,buyerUrl(req.params.id));
  }));
  router.post('/quotes/:id/buyer/review',requireOwner,asyncRoute(async(req,res)=>{
    const p=await require('../../assistant/postgres-service').prepareAction(database,req.ctx,'Review the exact buyer acceptance.',
      {action:'sales_quote.accept',recordReference:req.params.id});
    if(!p.proposal?.id)throw new ValidationError(p.answer||'Review the saved buyer acceptance before drafting an order.');
    return res.redirect(303,'/actions/'+p.proposal.id);
  }));
  const quoteCompanions=require('../../sales/agent-quote-companions');
  const companionUrl=id=>'/quotes/'+encodeURIComponent(id)+'/companions';
  async function companionSelection(req){
    const ids=(Array.isArray(req.body.companion)?req.body.companion:[req.body.companion]).filter(Boolean).map(String);
    if(!ids.length||ids.length>500||new Set(ids).size!==ids.length)throw new ValidationError('Choose the exact companion products.');
    const rows=(await database.query('SELECT id,code FROM skus WHERE workspace_id=$1 AND id=ANY($2::text[]) AND is_active=1',
      [req.ctx.workspaceId,ids])).rows;
    if(rows.length!==ids.length)throw new ValidationError('Choose active product variants in this inventory.');
    return ids.map(id=>({sku:rows.find(r=>r.id===id).code,quantity:req.body['quantity_'+id],
      secondaryQuantity:req.body['secondary_'+id]}));
  }
  router.get('/quotes/:id/companions',requireOwner,asyncRoute(async(req,res)=>{
    const page=Number(req.query.page||1);
    if(!Number.isSafeInteger(page)||page<1||page>1000000)throw new ValidationError('Choose a valid results page.');
    const model=await quoteCompanions.page(database,req.ctx,req.params.id,{locationId:req.query.locationId,page});
    return res.page('sales/quote-companions',{title:'Customers also buy',nav:'sales',model,formKey:newId('quote-companions')});
  }));
  router.post('/quotes/:id/companions',requireOwner,asyncRoute(async(req,res)=>{
    const args=await companionSelection(req);
    const p=await require('../../assistant/postgres-service').prepareAction(database,req.ctx,'Review these exact companion lines.',
      {action:quoteCompanions.ACTION,recordReference:req.params.id,companionWarehouse:req.body.locationId,companionLines:JSON.stringify(args)});
    if(!p.proposal?.id)throw new ValidationError(p.answer||'Review the current quote and its companion products.');
    return res.redirect(303,'/actions/'+p.proposal.id);
  }));
  router.post('/quotes/:id/companions/scope',requireOwner,asyncRoute(async(req,res)=>{
    const input={...req.body,companionLines:req.body.stop==='yes'?[]:await companionSelection(req)};
    await quoteCompanions.configuration(database,req.ctx,req.params.id,req.body.locationId,input);
    req.flash('success',req.body.stop==='yes'?'Routine companion additions stopped.':'Saved authority for future matching quotations.');
    return res.redirect(303,companionUrl(req.params.id)+'?'+new URLSearchParams({locationId:req.body.locationId}));
  }));
  router.get('/quotes/:id',requirePermission(permissions.VIEW_SALES,'view quotations'),asyncRoute(async(req,res)=>{
    const [quotation,successor,buyerLink,agent]=await Promise.all([
      quotations.get(database,req.ctx.workspaceId,req.params.id),
      database.query('SELECT id,quote_number FROM sales_quotations WHERE workspace_id=$1 AND supersedes_id=$2 LIMIT 1',
        [req.ctx.workspaceId,req.params.id]).then(r=>r.rows[0]),
      quoteBuyers.linked(database,req.ctx.workspaceId,req.params.id),
      require('../../commercial/agent-plan').accountState(database,req.ctx.workspaceId)
    ]);
    const policy=require('../../commercial/agent-plan');
    return res.page('sales/quote',{title:'Quotation',nav:'sales',quotation,successor,today:entryToday(req),
      buyerManaged:Boolean(buyerLink),canOpenBuyer:req.user?.role==='owner'&&(buyerLink||policy.usesAgentTerms(agent)&&policy.permits(agent.plan,75,'draft')),
      canEmailQuotation:req.user?.role==='owner',canReviewCompanions:req.user?.role==='owner',
      agreedPaymentTerms:quotation.pricing.customerTerms?require('../../sales/customer-commercial-terms').describe(quotation.pricing.customerTerms,quotation.pricing.currency):null});
  }));
  const quotationMail=require('../../sales/quotation-mail');
  router.get('/quotes/:id/email',requirePermission(permissions.MANAGE_SALES,'email saved quotations'),asyncRoute(async(req,res)=>res.page('sales/quote-email',{title:'Email saved quotation',nav:'sales',...await quotationMail.page(database,req.ctx,req.params.id,req.query.connectorId)})));
  router.post('/quotes/:id/email',requirePermission(permissions.MANAGE_SALES,'email saved quotations'),asyncRoute(async(req,res)=>{
    try{const sent=await quotationMail.send(database,req.ctx,req.params.id,req.body);req.flash('success',sent.replayed?'This quotation email is already recorded. Check its delivery below.':'Quotation email queued. Delivery is confirmed only after your mailbox accepts it.');return res.redirect(303,'/quotes/'+req.params.id+'/email');}
    catch(error){if(!(error instanceof ValidationError))throw error;return res.status(400).page('sales/quote-email',{title:'Review quotation email',nav:'sales',...await quotationMail.page(database,req.ctx,req.params.id,req.body.connectorId),problem:error.message});}
  }));
  router.post('/quotes/:id/decision',requirePermission(permissions.OPERATE,'decide quotations'),asyncRoute(async(req,res)=>{if(!['accept','decline'].includes(req.body.decision))throw new ValidationError('Choose accept or decline.');const result=await quotations.decide(database,req.ctx,req.params.id,{accept:req.body.decision==='accept',expectedHash:req.body.expectedHash,today:entryToday(req)});req.flash('success',result.salesOrderId?'Quotation accepted as a draft order. Review and reserve its stock when ready.':'Quotation declined.');return res.redirect(303,result.salesOrderId?'/orders/'+result.salesOrderId:'/quotes/'+req.params.id);}));
  router.get(['/orders/new','/sales/new'],requirePermission(permissions.OPERATE,'create sales orders'),asyncRoute(async(req,res)=>{
    let form={customerId:trimOrNull(req.query.customer)||'',deliveryMethod:'SHIP'};
    if(req.query.review){const review=req.session.orderPriceReviews?.[req.query.review];if(!review||review.workspaceId!==req.ctx.workspaceId||review.actorId!==req.ctx.actorId||!review.form)throw new ValidationError('That order draft is no longer available in this sign-in session.');form=review.form;delete req.session.orderPriceReviews[req.query.review];}
    if(req.query.duplicate){const d=await commerce.salesOrder(database,req.ctx.workspaceId,req.query.duplicate),q=(await database.query('SELECT quote FROM stockchief_runtime.pricing_order_snapshots WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,d.order.pricing_quote_id])).rows[0]?.quote;
      form={...entry.formFromOrder(d.order,d.lines,q),orderDate:entryToday(req),neededBy:'',reference:'',orderNumber:''};}
    return renderEntry(req,res,{form});
  }));
  router.get('/orders/:id/edit',requirePermission(permissions.OPERATE,'edit draft orders'),asyncRoute(async(req,res)=>{
    const d=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);if(!['DRAFT','CONFIRMED','BACKORDERED'].includes(d.order.status))throw new ValidationError('Only an order that has not started shipping can be edited.');
    if(d.paymentTerms?.quoteBound)throw new ValidationError('The buyer accepted the exact terms on this order. Use a new quotation for changes.');
    const q=(await database.query('SELECT quote FROM stockchief_runtime.pricing_order_snapshots WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,d.order.pricing_quote_id])).rows[0]?.quote;
    return renderEntry(req,res,{form:entry.formFromOrder(d.order,d.lines,q),editOrder:d.order});
  }));
  router.get('/sales/catalogue/search',requirePermission(permissions.VIEW_SALES,'search products'),asyncRoute(async(req,res)=>res.json({products:await commerce.catalogue(database,req.ctx.workspaceId,{search:req.query.q||'',limit:50})})));
  router.post('/sales/orders/quote',requirePermission(permissions.OPERATE,'preview order pricing'),asyncRoute(async(req,res)=>{
    try{const input=entry.input(req.body,{today:entryToday(req),currency:await entryCurrency(req)});const quote=await database.transaction(client=>entryPricing.prepareQuote(client,req.ctx,input,{orderId:req.body.editOrderId||null}),{isolation:'REPEATABLE READ',readOnly:true,retrySafe:true});return res.json({quote});}
    catch(error){if(!(error instanceof ValidationError))throw error;return res.status(400).json({error:error.message});}
  }));
  router.post('/orders/:id/edit',requirePermission(permissions.OPERATE,'edit draft orders'),asyncRoute(async(req,res)=>{
    try{const input=entry.input(req.body,{today:entryToday(req),currency:await entryCurrency(req)});
      // A confirmed order is edited by releasing and re-holding its stock; a draft as before.
      const current=(await database.query('SELECT status FROM sales_orders WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,req.params.id])).rows[0];
      if(current&&current.status!=='DRAFT'){const edited=await workflows.editOpenSalesOrder(database,req.ctx,req.params.id,{...input,expectedVersion:req.body.expectedVersion});
        req.flash('success',edited.status==='BACKORDERED'?'Order updated. Available stock is held again; the rest waits for stock.':'Order updated. Stock is held for the new items.');return res.redirect(303,'/orders/'+req.params.id);}
      await workflows.editDraftSalesOrder(database,req.ctx,req.params.id,{...input,expectedVersion:req.body.expectedVersion});req.flash('success','Draft updated. No stock moved.');return res.redirect(303,'/orders/'+req.params.id);}
    catch(error){if(!(error instanceof ValidationError))throw error;return renderEntry(req,res,{form:req.body,formError:error.message,editOrder:{id:req.params.id,version:req.body.expectedVersion},status:400});}
  }));

  function customerEntry(req,res,form={},formError=null,status=200){return res.status(status).page('sales/customer-new',{title:'New customer',nav:'sales',form,formError,screenGuide:null,postgresCustomer:true,canSetCreditLimit:req.user.role==='owner',canSetTaxExemption:permissions.can(req.user,permissions.MANAGE_ACCOUNTING)});}
  // City and state for a ZIP or postal code, for the address boxes.
  router.get('/address/postal',requirePermission(permissions.VIEW_SALES,'look up an address'),asyncRoute(async(req,res)=>{
    res.set('Cache-Control','private, max-age=86400');
    const places=await require('../../commercial/operations').run(database,req.ctx.workspaceId,
      {capability:'sales_orders.core',key:newId('postal-lookup'),provider:'zippopotam',operation:'address_lookup'},
      ()=>require('../../lib/postal-lookup').towns(req.query.country,req.query.code));
    return res.json({places});
  }));
  router.get('/sales/customers/new',requirePermission(permissions.OPERATE,'add customers'),(req,res)=>customerEntry(req,res,{name:trimOrNull(req.query.name)||'',email:trimOrNull(req.query.email)||'',phone:trimOrNull(req.query.phone)||'',shippingAddress:trimOrNull(req.query.shippingAddress)||''}));

  router.post('/sales/customers',requirePermission(permissions.OPERATE,'add customers'),asyncRoute(async(req,res)=>{
    let customer;try{customer=await commerce.createCustomer(database,req.ctx,req.body);}catch(error){if(error instanceof ValidationError){if(req.accepts(['html','json'])==='json')return res.status(400).json({ok:false,message:error.message});return customerEntry(req,res,req.body,error.message,400);}throw error;}
    if(req.accepts(['html','json'])==='json'){
      // The order form fills email, phone and Ship to from this reply, so send what was saved.
      const saved=(await database.query('SELECT id,name,email,phone,shipping_address FROM customers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,customer.id])).rows[0]||customer;
      const [terms,currency]=await Promise.all([require('../../sales/customer-commercial-terms').current(database,req.ctx.workspaceId,customer.id),entryCurrency(req)]);
      const summary=require('../presentation/customer-commercial-summary').summary({...terms,terms_kind:terms?.kind,credit_currency:currency},currency);
      return res.status(201).json({ok:true,customer:{id:saved.id,name:saved.name,email:saved.email,phone:saved.phone,shipping_address:saved.shipping_address,...summary}});
    }
    req.flash('success',`${customer.name} was added.`);
    return res.redirect(303,'/customers');
  }));

  router.get('/sales/customers/:id',requirePermission(permissions.VIEW,'view customers'),asyncRoute(async(req,res)=>{
    const customer=(await database.query(`SELECT * FROM customers WHERE workspace_id=$1 AND id=$2`,
      [req.ctx.workspaceId,req.params.id])).rows[0];
    if(!customer)throw new ValidationError('That customer was not found in this inventory.');
    const [orders,balance,settings,terms]=await Promise.all([
      database.query(`SELECT id,order_number,order_date,status FROM sales_orders
        WHERE workspace_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 100`,[req.ctx.workspaceId,customer.id]),
      database.query(`SELECT COALESCE(SUM(balance_minor),0)::bigint AS minor FROM accounting_customer_invoices
        WHERE workspace_id=$1 AND customer_id=$2 AND status IN ('OPEN','PARTIALLY_PAID')`,[req.ctx.workspaceId,customer.id]),
      database.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId]),
      require('../../sales/customer-commercial-terms').current(database,req.ctx.workspaceId,customer.id),
    ]);
    // Job 211: this customer's ordering habits.
    const habits=await require('../../autopilot/partner-habits').panel(database,req.ctx,'customer',customer.id);
    return res.page('sales/postgres-customer',{title:customer.name,nav:'sales',customer,habits,
      orders:orders.rows,balanceMinor:Number(balance.rows[0].minor),currency:settings.rows[0]?.base_currency||'USD',
      terms,creditLimitInput:terms?.credit_limit_minor!=null?require('../../domain/currency').fromMinor(terms.credit_limit_minor,settings.rows[0]?.base_currency||'USD'):'',depositInput:terms?.deposit_minor==null?'':require('../../domain/currency').fromMinor(terms.deposit_minor,terms.deposit_currency||settings.rows[0]?.base_currency||'USD'),
      canEditPrivacy:req.user?.role==='owner',canEditTerms:req.user?.role==='owner'&&customer.record_state==='ACTIVE'});
  }));
  router.post('/sales/customers/:id/decision-preference',requirePermission(permissions.ADMIN,'manage customer privacy choices'),asyncRoute(async(req,res)=>{
    const result=await require('../../sales/agent-credit-holds').saveCustomerChoice(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.automated?'Customer preference saved. Existing plan, authority and payment rules still apply.':'Manual credit review saved. Automatic rule holds released: '+result.released+'. Holds placed by a person and agreed payment terms still require your review.');
    return res.redirect(303,'/sales/customers/'+encodeURIComponent(req.params.id));
  }));
  router.post('/sales/customers/:id/payment-terms',requirePermission(permissions.ADMIN,'save agreed customer terms'),asyncRoute(async(req,res)=>{
    await database.transaction(async c=>{
      const owner=(await c.query(`SELECT 1 FROM users u JOIN workspaces w ON w.id=u.workspace_id AND w.owner_account_id=u.account_id
        JOIN customers customer ON customer.workspace_id=w.id AND customer.id=$3 AND customer.record_state='ACTIVE'
        WHERE w.id=$1 AND u.id=$2 AND u.role='owner' AND w.deletion_requested_at IS NULL`,[req.ctx.workspaceId,req.ctx.actorId,req.params.id])).rowCount;
      if(!owner)throw new ValidationError('Only the current inventory owner can save an active customer’s agreed terms.');
      const terms=require('../../sales/customer-commercial-terms'),before=await terms.current(c,req.ctx.workspaceId,req.params.id);
      const fixed=String(req.body.depositAmount||'').trim(),currency=fixed?require('../../domain/currency').code(req.body.depositCurrency):null;
      const controls=(await c.query(`SELECT credit_limit_minor,auto_request_enabled,auto_request_limit_minor,note
        FROM customer_payment_terms WHERE workspace_id=$1 AND customer_id=$2`,[req.ctx.workspaceId,req.params.id])).rows[0];
      await require('../../sales/postgres-payment-terms').saveInTransaction(c,req.ctx,{customerId:req.params.id,
        kind:req.body.kind,netDays:req.body.netDays,depositPercent:req.body.depositPercent,
        depositMinor:fixed?require('../../domain/currency').userToMinor(fixed,currency):null,depositCurrency:currency,
        holdShipping:req.body.holdShipping==='1',creditApproved:req.body.creditApproved==='1',
        expectedUpdatedAt:String(req.body.expectedUpdatedAt||''),
        // Save the owner-entered credit limit; preserve payment-link authority.
        creditLimitMinor:Object.hasOwn(req.body,'creditLimit')?(String(req.body.creditLimit).trim()===''?null:require('../../domain/currency').userToMinor(req.body.creditLimit,(await c.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])).rows[0]?.base_currency||'USD')):controls?.credit_limit_minor==null?null:String(controls.credit_limit_minor),
        autoRequestEnabled:Boolean(Number(controls?.auto_request_enabled)),autoRequestLimitMinor:controls?.auto_request_limit_minor,note:controls?.note});
      await require('../../operations/postgres-security-audit').record(c,req.ctx,{action:'Saved customer payment terms',
        reference:req.params.id,before:before??{},after:await terms.current(c,req.ctx.workspaceId,req.params.id)});
    },{isolation:'SERIALIZABLE',retrySafe:true});
    req.flash('success','Agreed payment terms saved for new quotes and orders.');
    return res.redirect(303,`/sales/customers/${req.params.id}`);
  }));
  router.post('/sales/customers/:id',requirePermission(permissions.OPERATE,'change customers'),asyncRoute(async(req,res)=>{
    const name=requireText(req.body.name,'Customer name',{max:160});
    const email=trimOrNull(req.body.email);
    if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new ValidationError('Enter a valid customer email address.');
    const updated=await database.query(`UPDATE customers SET name=$3,company=$4,email=$5,phone=$6,
      shipping_address=$7,notes=$8,updated_at=$9 WHERE workspace_id=$1 AND id=$2 RETURNING id`,
    [req.ctx.workspaceId,req.params.id,name,trimOrNull(req.body.company),email,trimOrNull(req.body.phone),
      trimOrNull(req.body.shippingAddress),trimOrNull(req.body.notes),nowIso()]);
    if(!updated.rows.length)throw new ValidationError('That customer was not found in this inventory.');
    req.flash('success','Customer details saved. Existing orders keep their original delivery address.');
    return res.redirect(303,`/sales/customers/${req.params.id}`);
  }));
  router.post('/sales/customers/:id/archive',requirePermission(permissions.OPERATE,'archive customers'),asyncRoute(async(req,res)=>{
    const restore=req.body.restore==='1';
    const updated=await database.query(`UPDATE customers SET record_state=$3,updated_at=$4
      WHERE workspace_id=$1 AND id=$2 RETURNING id`,[req.ctx.workspaceId,req.params.id,
      restore?'ACTIVE':'ARCHIVED',nowIso()]);
    if(!updated.rows.length)throw new ValidationError('That customer was not found in this inventory.');
    req.flash('success',restore?'Customer restored.':'Customer archived. Past orders and invoices remain intact.');
    return res.redirect(303,`/sales/customers/${req.params.id}`);
  }));

  router.post(['/orders','/sales/orders'],requirePermission(permissions.OPERATE,'create sales orders'),asyncRoute(async(req,res)=>{
    try{
      const input={...entry.input(req.body,{today:entryToday(req),currency:await entryCurrency(req)}),idempotencyKey:key(req,'sales-order')};
      const quote=await entryPricing.prepareQuote(database,req.ctx,input);
      if(quote.policyVersions.length||quote.codes.length||quote.discountMinor||quote.taxMinor){
        const nextStep=req.body.nextStep||'draft';if(!['draft','confirm','fulfill'].includes(nextStep))throw new ValidationError('Choose a valid order action.');
        const reviewId=newId('orderreview');req.session.orderPriceReviews={...(req.session.orderPriceReviews||{}),[reviewId]:{workspaceId:req.ctx.workspaceId,actorId:req.ctx.actorId,input,form:entry.reviewForm(req.body),nextStep,quoteHash:entryPricing.quoteHash(quote),expiresAt:Date.now()+15*60*1000}};
        for(const id of Object.keys(req.session.orderPriceReviews).slice(0,-5))delete req.session.orderPriceReviews[id];
        return res.page('sales/pricing-review',{title:'Review order pricing',nav:'sales',reviewId,nextStep,quote,products:await commerce.catalogue(database,req.ctx.workspaceId,{ids:input.lines.map(l=>l.skuId),limit:500}),customer:(await commerce.customers(database,req.ctx.workspaceId)).find(c=>c.id===input.customerId)});
      }
      const result=await submitOrder(database,req.ctx,input,req.body.nextStep||'draft');
      // A short order is not a plain success: say what is still waiting.
      if(result.status==='BACKORDERED')req.flash('warning',result.orderNumber+': not enough free stock for all of it. What is free is reserved; the rest waits for stock.');
      else req.flash('success',result.orderNumber+': '+(result.status==='DRAFT'?'draft saved; no stock reserved':result.status==='FULFILLED'?'pickup fulfilled and invoice posted; no payment recorded':'available stock reserved; nothing physically released')+'.');
      // "Save and connect shipping": connect first, then straight back to this order.
      if(req.query.connectShipping==='1'&&req.user?.role==='owner')return res.redirect(303,'/settings/shipping?returnTo='+encodeURIComponent('/orders/'+result.salesOrderId+'#ship-now'));
      return res.redirect(303,'/orders/'+result.salesOrderId);
    }catch(error){if(!(error instanceof ValidationError))throw error;return renderEntry(req,res,{form:req.body,formError:error.message,status:400});}
  }));
  router.post('/sales/pricing/order-reviews/:id/approve',requirePermission(permissions.OPERATE,'approve draft order pricing'),asyncRoute(async(req,res)=>{
    const review=req.session.orderPriceReviews?.[req.params.id];if(!review||review.workspaceId!==req.ctx.workspaceId||review.actorId!==req.ctx.actorId||review.expiresAt<Date.now())throw new ValidationError('This pricing review expired. Review the order again.');
    const result=await submitOrder(database,req.ctx,{...review.input,pricingQuoteHash:review.quoteHash},review.nextStep);
    req.flash('success',`${result.orderNumber} was saved at the reviewed prices. ${result.status==='DRAFT'?'No stock was reserved or released.':result.status==='FULFILLED'?'Pickup fulfilled and invoice posted; payment remains separate.':result.status==='BACKORDERED'?'Not enough free stock for all of it: what is free is reserved and the rest waits for stock.':'Available stock was reserved; no goods left.'}`);return res.redirect(303,'/orders/'+result.salesOrderId);
  }));

  router.get('/orders/:id/receipt/:paymentId',requirePermission(permissions.VIEW_SALES,'see customer orders'),
    requirePermission(permissions.VIEW_ACCOUNTING,'see payment receipts'),asyncRoute(async(req,res)=>{
    const payment=(await database.query(`SELECT p.* FROM accounting_payments p
      WHERE p.workspace_id=$1 AND p.id=$2 AND p.direction='CUSTOMER_RECEIPT'
      AND (p.sales_order_id=$3 OR EXISTS(SELECT 1 FROM accounting_payment_allocations a
        JOIN accounting_customer_invoices i ON i.id=a.customer_invoice_id AND i.workspace_id=a.workspace_id
        WHERE a.workspace_id=p.workspace_id AND a.payment_id=p.id AND i.sales_order_id=$3))`,
    [req.ctx.workspaceId,req.params.paymentId,req.params.id])).rows[0];
    if(!payment)throw new NotFoundError('That receipt does not belong to this customer order.');
    const [page,linked,workspace]=await Promise.all([
      salesOrderPage(database,req.ctx.workspaceId,req.params.id),
      database.query(`SELECT p.id,p.status,COALESCE((SELECT sum(a.amount_minor)
        FROM accounting_payment_allocations a JOIN accounting_customer_invoices i
          ON i.id=a.customer_invoice_id AND i.workspace_id=a.workspace_id
        WHERE a.workspace_id=p.workspace_id AND a.payment_id=p.id AND i.sales_order_id=$2),p.amount_minor)::bigint AS order_amount_minor
        FROM accounting_payments p WHERE p.workspace_id=$1 AND p.direction='CUSTOMER_RECEIPT'
        AND (p.sales_order_id=$2 OR EXISTS(SELECT 1 FROM accounting_payment_allocations a
          JOIN accounting_customer_invoices i ON i.id=a.customer_invoice_id AND i.workspace_id=a.workspace_id
          WHERE a.workspace_id=p.workspace_id AND a.payment_id=p.id AND i.sales_order_id=$2))
        ORDER BY p.created_at,p.id`,[req.ctx.workspaceId,req.params.id]),
      database.query('SELECT name FROM workspaces WHERE id=$1',[req.ctx.workspaceId])]);
    let paidAfterReceiptMinor=0,receiptAmountMinor=Number(payment.amount_minor);
    for(const row of linked.rows){if(row.status==='POSTED')paidAfterReceiptMinor+=Number(row.order_amount_minor);
      if(row.id===payment.id){receiptAmountMinor=Number(row.order_amount_minor);break;}}
    return res.page('sales/receipt',{title:`Receipt ${payment.payment_number}`,nav:'sales',screenGuide:null,
      order:page.order,payment,receiptAmountMinor,paidAfterReceiptMinor,
      outstandingAfterReceiptMinor:Math.max(0,Number(page.order.pricing.totalMinor)-paidAfterReceiptMinor),
      businessName:workspace.rows[0]?.name||'StockChief'});
  }));

  const shipFrom=()=>require('../../sales/agent-ship-from');
  router.get('/orders/:id/ship-from',requirePermission(permissions.OPERATE,'choose the shipping warehouse'),asyncRoute(async(req,res)=>{
    res.set('Cache-Control','no-store');
    const review=await shipFrom().preview(database,req.ctx,req.params.id);
    return res.page('sales/ship-from',{...review,nav:'sales',title:'Shipping warehouse',backTo:{label:review.order.order_number,href:'/orders/'+req.params.id}});
  }));
  router.post('/orders/:id/ship-from',requirePermission(permissions.OPERATE,'choose the shipping warehouse'),asyncRoute(async(req,res)=>{
    const result=await shipFrom().choose(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.location?'Shipping warehouse saved for this order.':'The order is split between these warehouses.');
    return res.redirect(303,'/orders/'+req.params.id);
  }));
  // Approve, dismiss or undo a warehouse choice, from the order or the warehouse routing page.
  for(const [step,done] of [['approve','Shipping warehouse saved for this order.'],['discard','Dismissed.'],['undo','The warehouse choice was undone.']]){
    router.post('/orders/:id/ship-from/runs/:runId/'+step,requirePermission(permissions.OPERATE,'choose the shipping warehouse'),asyncRoute(async(req,res)=>{
      const result=await shipFrom()[step](database,req.ctx,req.params.runId,req.body);
      if(result.stale)req.flash('error','The order or stock changed since this choice was made. Review the new suggestion.');
      else req.flash('success',result.replayed?'This was already done.':done);
      return res.redirect(303,req.body.returnTo==='routing'?shipFrom().href:'/orders/'+req.params.id+(step==='undo'||result.stale?'/ship-from':''));
    }));
  }
  // Job 62: a person marks a flagged parcel problem as handled.
  router.post('/orders/:id/parcel-watch/handled',requirePermission(permissions.OPERATE,'handle parcel problems'),asyncRoute(async(req,res)=>{
    const result=await require('../../shipping/agent-parcel-watch').markHandled(database,req.ctx,req.params.id,{shipmentId:req.body.shipmentId,problem:req.body.problem});
    req.flash('success',result.replayed?'This was already marked handled.':'Marked handled. It no longer shows in Needs you.');
    return res.redirect(303,'/orders/'+req.params.id+'#parcel-watch');
  }));
  // Job 55: a person releases a credit hold, or puts an order on hold.
  router.post('/orders/:id/credit-hold/release',requirePermission(permissions.VIEW_SALES,'see customer orders'),asyncRoute(async(req,res)=>{
    const result=await require('../../sales/agent-credit-holds').releaseByPerson(database,req.ctx,req.params.id,{note:req.body.note});
    req.flash('success',result.released?'The credit hold is released. The order can be picked and shipped.':'This order is not on credit hold.');
    return res.redirect(303,'/orders/'+req.params.id+'#credit-hold');
  }));
  router.post('/orders/:id/credit-hold/hold',requirePermission(permissions.VIEW_SALES,'see customer orders'),asyncRoute(async(req,res)=>{
    const result=await require('../../sales/agent-credit-holds').holdByPerson(database,req.ctx,req.params.id);
    req.flash('success',result.replayed?'This order is already on credit hold.':'The order is on credit hold. Nothing can be picked or shipped until it is released.');
    return res.redirect(303,'/orders/'+req.params.id+'#credit-hold');
  }));
  router.get(['/orders/:id','/sales/orders/:id'],requirePermission(permissions.VIEW_SALES,'see customer orders'),asyncRoute(async(req,res)=>{
    const [page,returnRows,locationRows]=await Promise.all([
      salesOrderPage(database,req.ctx.workspaceId,req.params.id),
      returns.listCustomerReturns(database,req.ctx.workspaceId,req.params.id),
      commerce.locations(database,req.ctx.workspaceId),
    ]);
    const plans=require('../../commercial/agent-plan'),agentState=await plans.accountState(database,req.ctx.workspaceId);
    const orderCredit=page.order.status==='DRAFT'&&permissions.can(req.user,permissions.VIEW_ACCOUNTING)&&
      plans.usesAgentTerms(agentState)&&plans.permits(agentState.plan,80,'suggest')
      ?await require('../../sales/order-credit-exposure').forOrder(database,req.ctx,page.order.id):null;
    const shipFromApplied=plans.usesAgentTerms(agentState)&&permissions.can(req.user,permissions.OPERATE)?await shipFrom().appliedFor(database,req.ctx.workspaceId,page.order.id):null;
    const shipFromOpen=shipFrom().eligible(page.order)&&!page.order.totals.fulfilled&&!(page.shipments||[]).some(s=>s.status!=='CANCELLED');
    const shipFromReview=plans.usesAgentTerms(agentState)&&permissions.can(req.user,permissions.OPERATE)&&(shipFromOpen||shipFromApplied)
      ?{available:plans.permits(agentState.plan,121,'draft'),applied:Boolean(shipFromApplied)}:null;
    const orderScreening=['FULFILLED','CANCELLED'].includes(page.order.status)?null
      :await require('../../sales/agent-order-screening').forOrderPage(database,req.ctx,page.order.id,agentState);
    const creditHold=await require('../../sales/agent-credit-holds').forOrderPage(database,req.ctx,
      {id:page.order.id,status:page.order.status,customer_id:page.order.customer.id},agentState,req.user);
    const bankDetails=await require('../../sales/postgres-bank-transfer-details').get(database,req.ctx.workspaceId);
    const noticeChannel=page.shipments.length&&plans.usesAgentTerms(agentState)?await require('../../shipping/agent-shipping-notices').channelFor(database,req.ctx.workspaceId,page.order.id):null;
    const parcelWatch=page.shipments.some(s=>s.status==='SHIPPED')&&plans.usesAgentTerms(agentState)?await require('../../shipping/agent-parcel-watch').forOrder(database,req.ctx.workspaceId,page.order.id):[];
    const shippingAccounts=page.order.delivery_method==='SHIP'?await require('../../shipping/postgres-accounts').describeAll(database,req.ctx.workspaceId):[];
    const shippingReady=shippingAccounts.length>0;
    // The parcel being shipped through a carrier right now: its rates and label are shown on the order itself.
    const openParcel=page.order.delivery_method==='SHIP'&&page.order.status!=='CANCELLED'?page.shipments.find(box=>['PICKING','PACKED'].includes(box.status)&&!['COLLECTED','DELIVERED_BY_US'].includes(box.handover)):null;
    const readiness=require('../../shipping/readiness'),canEditLocation=req.user?.role==='owner';
    const shipConnectHref='/settings/shipping?returnTo='+encodeURIComponent('/orders/'+page.order.id+'#ship-now');
    let shipNow=null,shipNeeds=null;
    if(openParcel&&shippingReady){const carriers=require('../../sales/carriers'),current=await shipping.state(database,req.ctx.workspaceId,openParcel.id);
      shipNow={needs:await readiness.needs(database,req.ctx.workspaceId,{orderId:page.order.id,locationId:current.shipment.ship_from_location_id,shipToAddress:current.shipment.ship_to_address}),
        shipment:current.shipment,blocked:current.blocked,accounts:shippingAccounts.map(a=>a.providerName),
        rates:current.rates.map(rate=>({...rate,carrierName:carriers.displayName(rate.carrier)})),
        carrierName:current.shipment.carrier?carriers.displayName(current.shipment.carrier):null,
        trackingUrl:current.shipment.tracking_url||carriers.trackingUrlFor(current.shipment.carrier,current.shipment.tracking_number),
        addressCheck:await require('../../shipping/agent-address-checks').view(database,req.ctx.workspaceId,openParcel.id),
        agentRun:await require('../../shipping/agent-labels').view(database,req.ctx.workspaceId,openParcel.id)};}
    else if(shippingReady&&page.order.status!=='CANCELLED'&&page.pickable.length){let locationId=null;try{locationId=require('../../sales/parcel-lines').forParcel(page.detail).locationId;}catch(error){if(!(error instanceof ValidationError))throw error;}
      if(locationId)shipNeeds=await readiness.needs(database,req.ctx.workspaceId,{orderId:page.order.id,locationId});}
    const discontinuedLines=[...(await require('../../catalog/retirement-guidance').forSkus(database,req.ctx.workspaceId,(page.order.lines||[]).map(l=>l.sku_id))).values()];
    return res.page('sales/order',{discontinuedLines,noticeChannel,parcelWatch,canHandleParcels:permissions.can(req.user,permissions.OPERATE),canEditLocation,shipConnectHref,shipNeeds,shipNoAccount:Boolean(openParcel&&!shippingReady),depositRefundKey:newId('deposit-refund'),shippingReady,shipNow,shippingAccountNames:shippingAccounts.map(a=>a.providerName),shipRequestKey:newId('shiplabel'),bankDetails,canManageBankDetails:permissions.can(req.user,permissions.MANAGE_ACCOUNTING),
      canRecordPayments:permissions.can(req.user,permissions.RECORD_PAYMENTS),canEdit:permissions.can(req.user,permissions.OPERATE),title:`${page.order.order_number} · ${page.order.customer.name}`,nav:'sales',room:false,
      suppressBack:true,screenGuide:null,story:null,evidenceTrace:null,order:page.order,shortButAvailable:0,postgresPlacement:true,
      shipFromReview,orderCredit,orderCreditDetailed:plans.permits(agentState.plan,80,'automatic'),orderScreening,creditHold,
      agentOrderChecks:req.user.role==='owner'&&plans.usesAgentTerms(agentState),
      shortageDetails:[],cameFromEmail:null,goneWord:require('../../sales/order-status').handoff(page.order.delivery_method),
      accounting:page.accounting,money:page.money,orderNext:null,openSection:['fulfilment','money'].includes(req.query.open)?req.query.open:null,
      shipments:page.shipments,pickable:page.order.delivery_method==='PICKUP'?[]:page.pickable,fulfilment:page.fulfilment,customerNotices:page.customerNotices,
      directDeliveries:page.directDeliveries,canManageDirectShipping:req.user?.role==='owner',
      directShippingAllowed:plans.usesAgentTerms(agentState)&&plans.permits(agentState.plan,37,'draft'),
      customerReceipts:page.customerReceipts,paymentRequests:page.paymentRequests,paymentCompleted:req.query.payment==='paid',
      openPaymentUrl:null,paymentProviders:page.paymentProviders,paymentAccount:page.paymentAccount,sourcePaymentAuthority:page.sourcePaymentAuthority,
      canManagePaymentAccount:req.user?.role==='owner',canSetAllocation:permissions.can(req.user,permissions.OPERATE),
      customers:page.customers,skus:page.skus,carriers:[],returns:returnRows,locations:locationRows,today:dateToday(req),
      returnFormKey:newId('return-form'),paymentRequestFormKey:newId('payment-request-form'),paymentFormKey:newId('payment-form')});
  }));

  // Bank details customers use to pay by transfer; saved from the order page.
  router.post('/settings/bank-transfer-details',requirePermission(permissions.MANAGE_ACCOUNTING,'set bank transfer details'),asyncRoute(async(req,res)=>{
    await require('../../sales/postgres-bank-transfer-details').save(database,req.ctx,req.body);
    const back=/^\/orders\/[A-Za-z0-9_-]+$/.test(String(req.body.returnTo||''))?String(req.body.returnTo):'/orders';
    req.flash('success','Bank details saved. They show whenever a customer pays by bank transfer.');
    return res.redirect(303,back+'?pay=transfer');
  }));

  router.post(['/orders/:id/returns','/sales/orders/:id/returns'],
    requirePermission(permissions.AUTHORIZE_CUSTOMER_RETURN,'authorize customer returns'),asyncRoute(async(req,res)=>{
      const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
      const lines=detail.lines.map((line)=>({salesOrderLineId:line.id,quantity:req.body[`quantity_${line.id}`]}))
        .filter((line)=>Number(line.quantity)>0);
      const result=await returns.requestCustomerReturn(database,req.ctx,{salesOrderId:req.params.id,
        quarantineLocationId:req.body.quarantineLocationId,resolution:req.body.resolution,
        reason:trimOrNull(req.body.reason),lines,idempotencyKey:key(req,'customer-return-request')});
      req.flash('success',`${result.returnNumber} was requested. No stock or money moved.`);
      return res.redirect(303,`/returns/${result.customerReturnId}`);
    }));

  router.get('/returns/:id',requirePermission(permissions.VIEW_SALES,'see customer returns'),asyncRoute(async(req,res)=>{
    const [customerReturn,locationRows,refundRequestResult,managedRefund,refundAccess]=await Promise.all([
      returns.getCustomerReturn(database,req.ctx.workspaceId,req.params.id),
      commerce.locations(database,req.ctx.workspaceId),
      database.query(`SELECT refund.*,effect.id AS effect_id,effect.status AS effect_status,effect.error_code AS effect_error_code,effect.error_message AS effect_error_message
        FROM payment_refund_requests refund LEFT JOIN stockchief_runtime.provider_effects effect
          ON effect.workspace_id=refund.workspace_id AND effect.kind='payment.refund.create'
          AND effect.payload->>'refundRequestId'=refund.id
        WHERE refund.workspace_id=$1 AND refund.customer_return_id=$2 AND refund.agent_part_id IS NULL ORDER BY refund.created_at DESC LIMIT 1`,
      [req.ctx.workspaceId,req.params.id]),
      require('../../operations/agent-return-refunds').view(database,req.ctx.workspaceId,req.params.id),
      req.user?.role==='owner'?require('../../operations/return-refund-evidence').access(database,req.ctx).then(()=>true,()=>false):false,
    ]);
    const needsReceiptMeasures=['REQUESTED','AUTHORIZED','PARTIALLY_RECEIVED'].includes(customerReturn.status)&&customerReturn.lines.some(line=>line.secondary_unit_label||line.tracking_mode!=='quantity');
    const receiptPreview=customerReturn.receipt_credit_policy==='RECEIPT_CREDIT_V1'&&!needsReceiptMeasures&&['REQUESTED','AUTHORIZED','PARTIALLY_RECEIVED'].includes(customerReturn.status)?await returns.previewReceiptCredit(database,req.ctx,customerReturn.id):null,refundFinancials=receiptPreview?{...receiptPreview,posted:false}:returns.refundSummary(customerReturn),refundableMinor=refundFinancials.totalMinor;
    return res.page('sales/postgres-return',{title:customerReturn.return_number,nav:'sales',customerReturn,
      returnParcel:await require('../../shipping/postgres-return-parcels').current(database,req.ctx.workspaceId,customerReturn.id),
      returnLabel:req.user?.role==='owner'?await require('../../shipping/agent-return-labels').view(database,req.ctx.workspaceId,customerReturn.id):null,
      returnCheck:await require('../../operations/agent-return-disposition').check(database,req.ctx,customerReturn.id),
      locations:locationRows,refundableMinor,refundFinancials,needsReceiptMeasures,refundRequest:refundRequestResult.rows[0]||null,
      managedRefund,refundAccess,isRefundOwner:req.user?.role==='owner',
      today:dateToday(req),formKey:newId('return-step')});
  }));

  // Job 112: the return label StockChief prepared, bought or is waiting to email.
  router.post('/returns/:id/return-label/approve',requireOwner,asyncRoute(async(req,res)=>{
    const result=await require('../../shipping/agent-return-labels').approve(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.changed?'The rate changed. Check the new label before approving it.':'Label approved. The customer is emailed once the carrier confirms it.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-label');
  }));
  router.post('/returns/:id/return-label/send',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../shipping/agent-return-labels').send(database,req.ctx,req.params.id,req.body);
    req.flash('success','The label and instructions are on their way to the customer.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-label');
  }));
  router.post('/returns/:id/return-label/dismiss',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../shipping/agent-return-labels').dismiss(database,req.ctx,req.params.id,req.body);
    req.flash('success','StockChief will not buy a label for this return.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-label');
  }));
  router.post('/returns/:id/return-label/rule',requireOwner,asyncRoute(async(req,res)=>{
    const result=await require('../../shipping/agent-return-labels').configure(database,req.ctx,req.body);
    req.flash('success',result.removed!==undefined?'Return label rule removed. Labels now wait for your approval.':'Rule saved. StockChief sends return labels like this one on its own.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-label');
  }));

  // Job 114: staff check the received goods on the phone; good goods go back into stock.
  router.post('/returns/:id/check',requirePermission(permissions.INSPECT_CUSTOMER_RETURN,'check returned goods'),asyncRoute(async(req,res)=>{
    await require('../../operations/agent-return-disposition').observe(database,req.ctx,{...req.body,returnId:req.params.id});
    req.flash('success','Check saved. Good goods go back into stock as your plan and limits allow.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-check');
  }));
  router.post('/returns/:id/check/apply',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../operations/agent-return-disposition').apply(database,req.ctx,req.body.assessmentId,req.body);
    req.flash('success','The checked goods are back in stock.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-check');
  }));
  router.post('/returns/:id/check/limit',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../operations/agent-return-disposition').saveRestockLimit(database,req.ctx,req.body);
    req.flash('success',req.body.remove==='yes'?'Good returns now wait for you to confirm.':'Good returns within this limit now go back into stock on their own.');
    return res.redirect(303,'/returns/'+req.params.id+'#return-check');
  }));

  router.post('/returns/:id/authorize',requirePermission(permissions.AUTHORIZE_CUSTOMER_RETURN,'authorize customer returns'),
    asyncRoute(async(req,res)=>{
      await returns.authorizeCustomerReturn(database,req.ctx,req.params.id,{idempotencyKey:key(req,'customer-return-authorize')});
      req.flash('success','Return authorized. Inventory still has not changed.');
      return res.redirect(303,`/returns/${req.params.id}`);
    }));

  router.post('/returns/:id/receive',requirePermission(permissions.INSPECT_CUSTOMER_RETURN,'receive customer returns'),
    asyncRoute(async(req,res)=>{
      const customerReturn=await returns.getCustomerReturn(database,req.ctx.workspaceId,req.params.id);
      const lines=customerReturn.lines.map((line)=>({lineId:line.id,quantity:req.body[`quantity_${line.id}`],
        secondaryQuantity:req.body[`secondary_${line.id}`],
        lotCode:trimOrNull(req.body[`lot_${line.id}`]),
        serials:String(req.body[`serials_${line.id}`]||'').split(',').map((value)=>value.trim()).filter(Boolean)}))
        .filter((line)=>Number(line.quantity)>0);
      await returns.receiveCustomerReturn(database,req.ctx,req.params.id,{lines,
        idempotencyKey:key(req,'customer-return-receive')});
      req.flash('success','Returned goods received into quarantine. Stock and original product cost were restored together.');
      return res.redirect(303,`/returns/${req.params.id}`);
    }));

  router.post('/returns/:id/inspect',requirePermission(permissions.INSPECT_CUSTOMER_RETURN,'inspect customer returns'),
    asyncRoute(async(req,res)=>{
      const customerReturn=await returns.getCustomerReturn(database,req.ctx.workspaceId,req.params.id);
      const lines=customerReturn.lines.map((line)=>({lineId:line.id,restock:req.body[`restock_${line.id}`],
        scrap:req.body[`scrap_${line.id}`],repair:req.body[`repair_${line.id}`],
        restockSecondaryQuantity:req.body[`restockSecondary_${line.id}`],repairSecondaryQuantity:req.body[`repairSecondary_${line.id}`],
        scrapSecondaryQuantity:req.body[`scrapSecondary_${line.id}`],
        restockLocationId:trimOrNull(req.body[`restockLocation_${line.id}`]),
        repairLocationId:trimOrNull(req.body[`repairLocation_${line.id}`]),
        conditionNote:trimOrNull(req.body[`condition_${line.id}`])}));
      const result=await returns.inspectCustomerReturn(database,req.ctx,req.params.id,{lines,
        idempotencyKey:key(req,'customer-return-inspect')});
      // A credited, unpaid invoice has nothing to repay: say so instead of "refund ready".
      let credited=false;
      if(result.status==='AWAITING_REFUND'){const summary=returns.refundSummary(await returns.getCustomerReturn(database,req.ctx.workspaceId,req.params.id));credited=Boolean(summary.credited&&!summary.cashDueMinor);}
      req.flash('success',result.status==='AWAITING_REFUND'
        ?credited?'Inspection recorded. The credit note already covers this return, so close it to finish.':'Inspection recorded. The exact customer refund is ready for approval.'
        :'Inspection and physical disposition completed.');
      return res.redirect(303,`/returns/${req.params.id}`);
    }));

  router.post('/returns/:id/prepare-refund',requirePermission(permissions.REFUND_CUSTOMER_RETURN,'prepare customer refunds'),
    asyncRoute(async(req,res)=>{
      const prepared=await require('../../assistant/postgres-service').prepareAction(database,req.ctx,'Prepare the exact credit and any repayment for this inspected return.',{
        action:'customer_return.refund',recordReference:req.params.id,refundPayments:req.body.refundPayments
      });
      if(prepared.status!=='PREPARED')throw new ValidationError(prepared.message||prepared.reason||'Review the invoice and original payments before preparing this refund.');
      return res.redirect(303,'/actions/'+prepared.proposal.id);
    }));

  router.post('/returns/:id/refunds/:partId/verify',requirePermission(permissions.REFUND_CUSTOMER_RETURN,'verify customer refunds'),
    asyncRoute(async(req,res)=>{
      await require('../../operations/agent-return-refunds').verifyProviderPart(database,req.ctx,req.params.id,req.params.partId);
      req.flash('success','The original provider refund was confirmed and recorded.');
      return res.redirect(303,'/returns/'+req.params.id);
    }));

  router.post('/returns/:id/refund',requirePermission(permissions.REFUND_CUSTOMER_RETURN,'approve customer refunds'),
    asyncRoute(async(req,res)=>{
      let result;
      if(req.body.destination==='CASH'){
        const queued=await payments.queueCustomerReturnRefund(database,req.ctx,req.params.id,{});
        if(queued.noProviderPayment)result=await returns.refundCustomerReturn(database,req.ctx,req.params.id,
          {destination:'CASH',refundDate:req.body.refundDate||dateToday(req),idempotencyKey:key(req,'customer-return-refund')});
        else {req.flash('success',queued.replayed
          ?'That provider refund is already pending or under review. It was not sent twice.'
          :'Refund queued with the original payment provider. Cash and accounting remain unchanged until confirmation.');
          return res.redirect(303,`/returns/${req.params.id}`);}
      }else result=await returns.refundCustomerReturn(database,req.ctx,req.params.id,{destination:'AR',
        refundDate:req.body.refundDate||dateToday(req),idempotencyKey:key(req,'customer-return-refund')});
      req.flash('success',Number(result.amountMinor)===0&&result.destination==='AR'
        ?'Return closed. The credit note was already applied; no cash refund was sent. Inventory did not move again.'
        :`${result.destination==='AR'?'Customer credit':'Refund'} recorded for ${(result.amountMinor/100).toFixed(2)}. Inventory did not move again.`);
      return res.redirect(303,`/returns/${req.params.id}`);
    }));

  router.post('/returns/:id/exchange',requirePermission(permissions.REFUND_CUSTOMER_RETURN,'approve return exchanges'),
    asyncRoute(async(req,res)=>{
      const customerReturn=await returns.getCustomerReturn(database,req.ctx.workspaceId,req.params.id);
      const lines=customerReturn.lines.map((line)=>({skuId:line.sku_id,quantity:req.body[`quantity_${line.id}`],
        unitPriceMinor:0})).filter((line)=>Number(line.quantity)>0);
      const result=await returns.exchangeCustomerReturn(database,req.ctx,req.params.id,{lines,
        orderDate:req.body.orderDate||dateToday(req),fulfillmentLocationId:trimOrNull(req.body.fulfillmentLocationId),
        notes:trimOrNull(req.body.notes),idempotencyKey:key(req,'customer-return-exchange')});
      req.flash('success',`${result.exchangeOrderNumber} was prepared as a zero-price replacement order for review.`);
      return res.redirect(303,`/orders/${result.exchangeOrderId}`);
    }));

  router.post(['/orders/:id/confirm','/sales/orders/:id/confirm'],requirePermission(permissions.OPERATE,'confirm sales orders'),asyncRoute(async(req,res)=>{
    const result=await workflows.confirmSalesOrder(database,req.ctx,req.params.id,{idempotencyKey:key(req,'sales-confirm')});
    req.flash(result.shortage?'warn':'success',result.shortage?'Order confirmed with a real stock shortage.':'Available stock committed to this order.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post(['/orders/:id/fulfill','/sales/orders/:id/fulfill'],requirePermission(permissions.OPERATE,'fulfill sales orders'),asyncRoute(async(req,res)=>{
    const lineIds=Array.isArray(req.body.lineId)?req.body.lineId:[req.body.lineId];
    const locationIds=Array.isArray(req.body.locationId)?req.body.locationId:[req.body.locationId];
    const quantities=Array.isArray(req.body.quantity)?req.body.quantity:[req.body.quantity],weights=Array.isArray(req.body.secondaryQuantity)?req.body.secondaryQuantity:[req.body.secondaryQuantity];
    const kitParts=await require('../../operations/postgres-kit-order-view').load(database,req.ctx.workspaceId,req.params.id);
    const lines=lineIds.map((lineId,index)=>{const locationId=locationIds[index]||locationIds[0],field=lineId+'_'+locationId,kit=locationId==='__kit__',componentSelections={};if(kit)for(const part of kitParts.get(lineId)||[]){componentSelections[part.id]={};for(const a of part.allocations){const f='kit_'+part.id+'_'+a.location_id;componentSelections[part.id][a.location_id]={lotCode:trimOrNull(req.body['lot_'+f]),lotStrategy:req.body['lotStrategy_'+f],serials:req.body['serials_'+f],secondaryQuantity:req.body['secondary_'+f]};}}return {lineId,locationId:kit?undefined:locationId,kit,componentSelections,quantity:quantities[index],secondaryQuantity:req.body['secondary_'+field]??weights[index],lotCode:trimOrNull(req.body['lot_'+field]),lotStrategy:req.body['lotStrategy_'+field],serials:req.body['serials_'+field]};})
      .filter((line)=>Number(line.quantity)>0);
    const result=await workflows.fulfillSalesOrder(database,req.ctx,req.params.id,{idempotencyKey:key(req,'sales-fulfill'),lines,
      shipment:{handover:req.body.handover,carrier:req.body.carrier,trackingNumber:req.body.trackingNumber}});
    req.flash('success',result.replayed?'These goods were already shipped. The original shipment and accounting were kept.'
      :req.body.handover==='COLLECTED'?'Picked up. Stock, the books and the invoice are updated.'
        :'Shipment and tracking saved. Inventory, revenue, COGS and the customer invoice changed together.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post('/sales/orders/:id/pick',requirePermission(permissions.OPERATE,'fulfill sales orders'),asyncRoute(async(req,res)=>{
    const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
    const {lines,locationId}=require('../../sales/parcel-lines').forParcel(detail);
    const result=await shipping.prepare(database,req.ctx,req.params.id,{idempotencyKey:key(req,'shipment-pick'),
      shipFromLocationId:locationId,shipToAddress:detail.order.ship_to_address,startPicking:true,lines});
    req.flash('success','Pick list opened. Stock remains committed until the parcel is handed over.');
    return res.redirect(303,`/fulfilment/${result.shipmentId}`);
  }));

  router.post('/sales/orders/:id/allocation-settings',requirePermission(permissions.OPERATE,'change customer allocation priorities'),asyncRoute(async(req,res)=>{
    const priority=Number(req.body.allocationPriority);
    if(!Number.isSafeInteger(priority)||priority<0||priority>1000)throw new ValidationError('Allocation priority must be a whole number from 0 to 1000.');
    const changed=await database.query(`UPDATE sales_orders SET allocation_priority=$3,needed_by=$4,updated_at=$5,version=version+1
      WHERE workspace_id=$1 AND id=$2 AND status NOT IN ('FULFILLED','CANCELLED')`,[req.ctx.workspaceId,req.params.id,
      priority,trimOrNull(req.body.neededBy),nowIso()]);
    if(!changed.rowCount)throw new ValidationError('That completed order can no longer be reprioritized.');
    req.flash('success','Customer allocation priority saved.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post('/sales/orders/:id/lines',requirePermission(permissions.OPERATE,'change sales orders'),asyncRoute(async(req,res)=>{
    const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
    const catalogue=await commerce.catalogue(database,req.ctx.workspaceId,{ids:[req.body.skuId],limit:1});const sku=catalogue[0];
    if(!sku)throw new ValidationError('Choose an active product from this inventory.');
    const submitted=String(req.body.unitPrice||'').trim();const unitPriceMinor=submitted?minor(submitted,'Selling price',detail.order.currency):sku.amount_minor;
    if(unitPriceMinor===null||unitPriceMinor===undefined)throw new ValidationError('Enter the selling price for that product.');
    const desired=detail.lines.map((line)=>({skuId:line.sku_id,quantity:Number(line.quantity_ordered),
      unitPriceMinor:Number(line.unit_price_minor),notes:line.notes}));
    const existing=desired.find((line)=>line.skuId===sku.id);
    if(existing)existing.quantity+=Number(req.body.quantity);else desired.push({skuId:sku.id,quantity:req.body.quantity,unitPriceMinor});
    await workflows.synchronizeSalesOrder(database,req.ctx,req.params.id,{lines:desired,idempotencyKey:key(req,'sales-line')});
    if(detail.order.status!=='DRAFT')await workflows.confirmSalesOrder(database,req.ctx,req.params.id,
      {idempotencyKey:key(req,'sales-line-reallocate')});
    req.flash('success','Product added and available stock recalculated.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post('/sales/orders/:id/cancel',requirePermission(permissions.OPERATE,'cancel sales orders'),asyncRoute(async(req,res)=>{
    // Whether anything already left decides the wording: the whole order, or only the rest of it.
    const shipped=(await database.query('SELECT 1 FROM sales_order_lines WHERE workspace_id=$1 AND sales_order_id=$2 AND quantity_fulfilled>0 LIMIT 1',
      [req.ctx.workspaceId,req.params.id])).rows.length>0;
    await workflows.cancelSalesOrder(database,req.ctx,req.params.id,{reason:trimOrNull(req.body.reason),
      idempotencyKey:key(req,'sales-cancel')});
    req.flash('success',shipped?'The rest of this order was cancelled and its reserved stock was released. What already left is not affected.':'Order cancelled. Its reserved stock was released.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post(['/orders/:id/shipments','/sales/orders/:id/shipments'],requirePermission(permissions.OPERATE,'prepare shipments'),asyncRoute(async(req,res)=>{
    const result=await shipping.prepare(database,req.ctx,req.params.id,{idempotencyKey:key(req,'shipment-prepare'),
      shipFromLocationId:req.body.locationId,shipToAddress:trimOrNull(req.body.shipToAddress),
      weightGrams:req.body.weightGrams,lines:[{lineId:req.body.lineId,locationId:req.body.locationId,quantity:req.body.quantity}]});
    req.flash('success','Parcel prepared. Stock remains committed until carrier handoff.');
    return res.redirect(303,`/fulfilment/${result.shipmentId}`);
  }));

  router.post(['/orders/:id/payments','/sales/orders/:id/payments'],requirePermission(permissions.RECORD_PAYMENTS,'record customer payments'),asyncRoute(async(req,res)=>{
    const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
    const invoice=detail.invoices.find((candidate)=>candidate.id===req.body.invoiceId);
    if(!invoice)throw new ValidationError('Choose an open invoice from this order.');
    await workflows.recordCustomerPayment(database,req.ctx,{customerId:detail.order.customer_id,
      customerInvoiceId:invoice.id,salesOrderId:detail.order.id,amountMinor:minor(req.body.amount,'Payment amount',invoice.currency),
      paymentDate:req.body.paymentDate||dateToday(req),currency:invoice.currency,method:trimOrNull(req.body.method),
      reference:trimOrNull(req.body.reference),idempotencyKey:key(req,'customer-payment')});
    req.flash('success','Customer payment recorded through the same receivables and journal engine.');
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post('/orders/:id/deposit-refund',requirePermission(permissions.RECORD_PAYMENTS,'refund customer deposits'),asyncRoute(async(req,res)=>{
    const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id),amountMinor=minor(req.body.amount,'Refund amount',detail.order.currency);
    await workflows.refundCustomerDeposit(database,req.ctx,{salesOrderId:detail.order.id,amountMinor,refundDate:req.body.refundDate||dateToday(req),
      method:trimOrNull(req.body.method),reference:trimOrNull(req.body.reference),idempotencyKey:key(req,'customer-deposit-refund')});
    req.flash('success','Refund of '+require('../../pricing/postgres-service').formatMinor(amountMinor,detail.order.currency)+' recorded.');
    return res.redirect(303,'/orders/'+req.params.id);
  }));
  router.post('/sales/orders/:id/payment',requirePermission(permissions.RECORD_PAYMENTS,'record customer payments'),asyncRoute(async(req,res)=>{
    const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
    const invoice=detail.invoices.find((candidate)=>['OPEN','PARTIALLY_PAID'].includes(candidate.status));
    if(!invoice&&!detail.invoices.length&&detail.order.status!=='CANCELLED'){
      // Paid before anything left: a customer deposit, which the existing
      // engine applies to the invoice when the goods go. The engine holds it to
      // what the order still owes.
      const amountMinor=minor(req.body.amount,'Payment amount',detail.order.currency);
      await workflows.recordCustomerDeposit(database,req.ctx,{customerId:detail.order.customer_id,salesOrderId:detail.order.id,amountMinor,
        paymentDate:req.body.paymentDate||dateToday(req),currency:detail.order.currency,method:trimOrNull(req.body.method),
        reference:trimOrNull(req.body.reference),idempotencyKey:key(req,'customer-deposit')});
      req.flash('success',paidWords(amountMinor,detail.order.currency,req.body.method));
      return res.redirect(303,`/orders/${req.params.id}`);
    }
    if(!invoice)throw new ValidationError('This order has no open customer invoice to pay.');
    await workflows.recordCustomerPayment(database,req.ctx,{customerId:detail.order.customer_id,
      customerInvoiceId:invoice.id,salesOrderId:detail.order.id,amountMinor:minor(req.body.amount,'Payment amount',invoice.currency),
      paymentDate:req.body.paymentDate||dateToday(req),currency:invoice.currency,method:trimOrNull(req.body.method),
      reference:trimOrNull(req.body.reference),idempotencyKey:key(req,'customer-payment')});
    req.flash('success',paidWords(minor(req.body.amount,'Payment amount',invoice.currency),invoice.currency,req.body.method));
    return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post(['/orders/:id/payment-requests','/sales/orders/:id/payment-requests'],
    requirePermission(permissions.RECORD_PAYMENTS,'prepare customer payment requests'),asyncRoute(async(req,res)=>{
      const queued=await payments.queueRequest(database,req.ctx,req.params.id,{invoiceId:trimOrNull(req.body.invoiceId),
        purpose:req.body.purpose,provider:req.body.provider,idempotencyKey:key(req,'payment-request')});
      req.flash(queued.request.status==='OPEN'?'success':'success',queued.request.status==='OPEN'
        ?'That secure payment page was already ready. No duplicate request was created.'
        :'Secure payment-page creation queued. The customer has not been sent anything yet.');
      return res.redirect(303,`/orders/${req.params.id}`);
  }));

  router.post('/sales/orders/:id/payment-request',requirePermission(permissions.RECORD_PAYMENTS,'prepare customer payment requests'),
    asyncRoute(async(req,res)=>{
      const detail=await commerce.salesOrder(database,req.ctx.workspaceId,req.params.id);
      const invoice=detail.invoices.find((candidate)=>['OPEN','PARTIALLY_PAID'].includes(candidate.status));
      const queued=await payments.queueRequest(database,req.ctx,req.params.id,{invoiceId:invoice?.id||null,
        purpose:req.body.purpose||'BALANCE',provider:'stripe',idempotencyKey:key(req,'payment-request')});
      req.flash('success',queued.request.status==='OPEN'?'That secure payment page was already ready. No duplicate request was created.':
        'Secure payment-page creation queued. The customer has not been sent anything yet.');
      return res.redirect(303,`/orders/${req.params.id}?open=money`);
    }));

  return router;
}

module.exports={createPostgresCommerceRouter};
