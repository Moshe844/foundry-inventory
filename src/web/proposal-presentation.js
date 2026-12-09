'use strict';
const {registry}=require('../assistant/postgres-capability-registry');
// Field names in words. A few common ones read as a person would say them.
const WORDS={quantityUnits:'Quantity',unitCost:'Unit cost',unitPrice:'Unit price',purchaseUnits:'Packs',purchaseUnit:'Pack',unitsPerPurchaseUnit:'Units per pack',supplierSku:'Supplier code',product:'Product'};
const label=key=>WORDS[key]||String(key).replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[._]/g,' ').replace(/^./,c=>c.toUpperCase());
// A unit cost or price held in normal currency units (0.02) reads as money ($0.02).
const MAJOR_MONEY=new Set(['unitCost','unitPrice']);
function majorMoney(amount,code){const currency=require('../domain/currency');try{return currency.format(Math.round(amount*10**currency.exponent(code)),code);}catch{return null;}}
// "Lines" item 1 is "Line 1", not "Lines · 1".
const itemLabel=(path,index)=>{const last=path.split(' · ').pop(),one=/ies$/.test(last)?last.replace(/ies$/,'y'):last.replace(/s$/,'');return (path.includes(' · ')?path.slice(0,path.lastIndexOf(' · ')+3):'')+(one||'Item')+' '+(index+1);};
// What the lines add up to, when every line has a quantity and a unit amount.
function linesTotal(payload){const lines=Array.isArray(payload?.lines)?payload.lines:null;if(!lines||!lines.length)return null;const currency=require('../domain/currency'),code=payload.currency||'USD';let digits;try{digits=currency.exponent(code);}catch{return null;}let total=0;
 for(const line of lines){const qty=Number(line?.quantityUnits??line?.quantity??line?.quantityOrdered);if(!Number.isFinite(qty))return null;
  if(line.unitCostMinor!=null||line.unitPriceMinor!=null){const minor=Number(line.unitCostMinor??line.unitPriceMinor);if(!Number.isFinite(minor))return null;total+=qty*minor;}
  else if(line.unitCost!=null||line.unitPrice!=null){const unit=Number(line.unitCost??line.unitPrice);if(!Number.isFinite(unit))return null;total+=qty*unit*10**digits;}else return null;}
 return {label:'Lines total',value:currency.format(Math.round(total),code)};}
function contract(type){return registry.get(type)||registry.list('mutation').find(c=>c.legacyAction===type);}
function impact(type){
 const c=contract(type),name=c?.name||type||'',records=c?.resultingRecords||[];
 if(name==='settings.record_alias')return 'Changes a business nickname';
 if(name==='settings.ask_preferences')return 'Changes Ask preferences';
 if(name.startsWith('report.template.'))return name.endsWith('send_now')?'Sends a report':'Changes a saved report';
 if(records.some(r=>['movements','balances','serial_units','lot_balances'].includes(r)))return 'Changes stock';
 if(records.some(r=>r.startsWith('accounting_')))return 'Changes accounting';
 return 'Changes a business record';
}
function fields(payload){
 const result=[],hidden=new Set(['id','training','fingerprint','expectedState','input_hash','request_key','integrityHash','expectedHash','idempotencyKey','snapshotHash','contextHash','approvalHash','expectedSnapshot','skuId','locationId','expectedVersion','version','actorId','workspaceId','accountId','sourceEvidence','executionAuthority','needsInvoiceConfirmation','invoiceRoutineHold']);
 function walk(value,path,depth){
  if(result.length>=120||depth>5||value===null||value===undefined||value==='')return;
  if(typeof value==='string'&&/^[\[{]/.test(value.trim())){try{value=JSON.parse(value);}catch{}}
  if(Array.isArray(value)){value.forEach((v,i)=>walk(v,itemLabel(path,i),depth+1));return;}
  if(typeof value==='object'){if(Object.hasOwn(value,'$step')){result.push({label:path,value:'Result of change '+(Number(value.$step)+1)});return;}
   for(const[k,v]of Object.entries(value)){if(hidden.has(k)||/Hash$|Snapshot$|Id$/.test(k))continue;const money=/Minor$/.test(k)&&Number.isSafeInteger(Number(v));const key=label(money?k.replace(/Minor$/,''):k);const major=MAJOR_MONEY.has(k)&&v!==null&&v!==''&&Number.isFinite(Number(v))?majorMoney(Number(v),value.currency||payload.currency||'USD'):null;if(major){result.push({label:path?path+' · '+key:key,value:major});continue;}if(money)result.push({label:path?path+' · '+key:key,value:require('../domain/currency').format(Number(v),value.currency||payload.currency||'USD')});else walk(v,path?path+' · '+key:key,depth+1);}return;}
  result.push({label:path,value:typeof value==='boolean'?(value?'Yes':'No'):String(value)});
 }
 walk(payload,'',0);const total=linesTotal(payload);if(total&&result.length<120)result.push(total);return result;
}
function summary(proposal){if(proposal.action_type==='settings.ask_preferences'){let p=proposal.payload||{};if(p.answerPreferences){try{p={...p,...JSON.parse(p.answerPreferences)};}catch{}}if(p.value&&typeof p.value==='object')p={...p,...p.value};return 'Update Ask preferences'+(p.answerStyle?': '+p.answerStyle:'.')+(p.answerLanguage?' · Language: '+p.answerLanguage:'')+(p.timeZone?' · Time zone: '+p.timeZone:'');}return proposal.summary;}
function present(proposal){
 if(proposal.action_type==='connection.commerce_sync'){
  const p=proposal.payload||{},directions={off:'Off',inbound:'Provider to StockChief',outbound:'StockChief to provider',two_way:'Both directions'},sources={require_equal:'Only if values match',stockchief:'StockChief',provider:'Provider'};
  const value=(position,side)=>{const v=position[side]?.value;return v==null?'Not checked':position.field==='price'?require('../domain/currency').format(v.amount,v.currency):String(v)+' units';};
  const rows=[{label:'Product SKU',value:p.sku},{label:'Location',value:p.location},{label:'Starting source',value:sources[p.source]||'Review required'}];
  for(const position of p.positions||[]){const name=position.field==='price'?'Price':'Stock';rows.push({label:name+' direction',value:directions[position.mode]||'Review required'},
   {label:name+' in StockChief',value:value(position,'local')},{label:name+' at provider',value:value(position,'remote')});
   if(position.field==='quantity')rows.push({label:'Physical stock',value:String(position.local?.physical??0)+' units'},{label:'Costed stock',value:String(position.local?.costed??0)+' units'});
  }
  return {summary:'Review synchronization for '+p.sku+' at '+p.location,impact:'Authorizes ongoing changes only for this mapped product and location. Outgoing stock uses costed, uncommitted sellable units. Incoming count differences require physical confirmation. Conflicts are held for review; delivery is verified by reading values back from the provider.',fields:rows};
 }
 if(proposal.action_type==='communication.send_email'){
  return {summary:proposal.summary,impact:'Sends a business email',email:proposal.payload||{},fields:[]};
 }
 if(proposal.action_type==='inventory.write_down_aged'){
  const p=proposal.payload,format=value=>require('../domain/currency').format(value,p.currency);
  return {summary:proposal.summary,impact:'Reduces the inventory asset and records a write-down expense. All physical stock stays in place.',fields:[
   {label:'Product and location',value:p.sku+' · '+p.location},
   {label:'Whole valuation position',value:p.quantity+' '+p.unit+(p.weight?' · '+p.weight+' '+p.secondaryUnit:'')},
   {label:'Old stock with confirmed receipt age',value:p.agedQuantity+' '+p.unit+' · oldest '+p.oldestDays+' days'},
   {label:'Recorded carrying value',value:format(p.bookValueMinor)},
   {label:'Supported net recoverable value',value:format(p.recoverableMinor)},
   {label:'Write-down expense',value:format(p.writeDownMinor)},
   {label:'Valuation evidence',value:p.valuationReference,multiline:true},
   {label:'Posting date',value:p.date}
  ]};
 }
 if(proposal.action_type==='sales_quote.accept'&&proposal.payload.buyerAcceptanceId){
  const {offer,buyerName,buyerEmail,acceptedAt}=proposal.payload,money=require('../domain/currency');
  return {summary:proposal.summary,impact:'Creates one draft sales order',fields:[
    {label:'Quotation',value:offer.quoteNumber},{label:'Customer',value:offer.customer},
    {label:'Buyer',value:buyerName+' · '+buyerEmail},{label:'Accepted',value:new Date(acceptedAt).toISOString()},
    {label:'Products',value:offer.lines.map(l=>l.quantity+' '+l.unit+' · '+l.product).join('\n'),multiline:true},
    {label:'Discount',value:money.format(offer.discountMinor,offer.currency)},{label:'Tax',value:money.format(offer.taxMinor,offer.currency)},
    {label:'Total',value:money.format(offer.totalMinor,offer.currency)+' '+offer.currency},
    {label:'Payment terms',value:offer.terms},{label:'Delivery',value:offer.deliveryMethod==='PICKUP'?'Customer pickup':offer.shippingAddress}]};
 }
 if(proposal.action_type==='sales_quote.add_companions'){
  const p=proposal.payload,format=n=>require('../domain/currency').format(n,p.currency);
  return {summary:proposal.summary,impact:'Saves a private revision with the original quote and its terms in history.',fields:[
   {label:'Quotation and customer',value:p.quoteNumber+' · '+p.customerName},
   {label:'Warehouse for the additional stock',value:p.location.name},
   {label:'Supported additions',multiline:true,value:p.additions.map(l=>l.product+' · '+l.sku+' · '+l.quantity+' '+l.unit+
    (l.secondaryQuantity!=null?' · '+l.secondaryQuantity+' '+l.secondaryUnit:'')+' · '+format(l.price.totalMinor)+
    ' including '+format(l.price.taxMinor)+' tax · '+l.sharedOrders+' shared fulfilled orders').join('\n')},
   {label:'Original total',value:format(p.priorTotalMinor)},{label:'Revised total',value:format(p.totalMinor)},
   {label:'Valid through',value:p.validUntil}
  ]};
 }
 if(proposal.action_type==='transfer.prepare_balance'){const s=proposal.payload.balanceSummary;return {summary:s.title,impact:'Creates a native Requested transfer and holds the proposed stock until separately approved.',fields:[{label:'Stock balancing and exact goods',value:s.text,multiline:true}]};}
 if(proposal.action_type==='customer_return.refund'&&proposal.payload.sourceFingerprint){
  const p=proposal.payload,format=value=>require('../domain/currency').format(value,p.currency);
  return {summary:proposal.summary,impact:p.parts.length
    ?'Approval records offline portions you have already repaid and requests each online portion from the original provider.'
    :'Approval records the exact receivable result for these returned goods.',
   fields:[
    {label:'Return and invoice',value:p.returnNumber+' · '+p.invoice.number},
    {label:'Original selling amount of returned goods',value:format(p.priceMinor)},
    {label:'Original discount',value:format(p.discountMinor)},
    {label:'Original tax',value:format(p.taxMinor)},
    ...(p.chargesMinor?[{label:'Original allocated charges',value:format(p.chargesMinor)}]:[]),
    {label:'Total credit for returned goods',value:format(p.totalCreditMinor)},
    {label:p.creditPosted?'Credit already applied to the invoice':'Credit to apply to the invoice',value:format(p.arMinor)},
    {label:'Current unpaid balance',value:format(p.invoice.balanceMinor)},
    ...(!p.creditPosted?[{label:'Unpaid balance after credit',value:format(p.invoice.balanceAfterMinor)}]:[]),
    ...(p.parts.length?[{label:'Approved original-payment amounts',multiline:true,value:p.parts.map(s=>
      s.paymentNumber+' · '+s.methodLabel+' · '+format(s.amountMinor)+' · '+s.cashAccountName).join('\n')}]:[])
   ]};
 }
 if(proposal.action_type==='sales_order.reserve_rotation'){const s=proposal.payload.rotationSummary;return {summary:'Review '+s.strategy+' reservations for '+s.order,impact:'Binds exact stock identities to existing quantity commitments. Physical picking, dispatch, stock and money remain separate.',fields:[{label:'Order',value:s.order},{label:'Rotation',value:s.strategy},{label:'Exact reserved goods',value:s.selections,multiline:true},...(proposal.payload.needsHistoricalFifoConfirmation?[{label:'Historical fact requiring individual confirmation',value:proposal.payload.historicalEvidence,multiline:true}]:[])]};}
 if(['purchase_order.reorder_drafts','purchasing.select_supplier'].includes(proposal.action_type)){const p=proposal.payload,select=proposal.action_type==='purchasing.select_supplier';return {summary:select?'Review the buying supplier selection':'Review '+p.output.length+' supplier purchase draft'+(p.output.length===1?'':'s'),impact:select?'Changes the saved reorder supplier. Purchase orders, stock and money stay separate.':'Creates unsent purchase drafts. Approval, sending, physical receipt and payments stay separate.',fields:[{label:'Exact supplier and product terms',value:proposal.summary,multiline:true},...(p.needsPurchaseTermsConfirmation?[{label:'Your decision',value:'Individually review these first or changed supplier terms before routine work can use them.'}]:[])]};}
 if(proposal.action_type==='shipping.prepare_export_papers'){const p=proposal.payload.snapshot;return {summary:proposal.summary,impact:'Prepares a private invoice draft and packing list. The owner separately reviews it; no shipment, receivable, payment or customs filing is created.',fields:[{label:'Shipment',value:p.shipmentNumber},{label:'Exporter',value:p.exporter.name},{label:'Dispatch',value:p.from.name+' · '+p.from.country},{label:'Consignee',value:p.to.name+' · '+p.to.country},{label:'Destination',value:p.to.address},{label:'Product lines',value:String(p.lines.length)},{label:'Measured parcels',value:String(p.boxes.length)},{label:'Recorded net goods value',value:require('../domain/currency').format(p.totals.goodsNetMinor,p.currency)},{label:'Agreed delivery terms',value:p.deliveryTerms}]};}
 if(proposal.action_type==='customer_return.send_label'){const p=proposal.payload;return {summary:proposal.summary,impact:'Emails the carrier’s purchased label link and authorized return instructions. No new postage, receipt, stock, credit or refund change.',fields:[{label:'Return',value:p.returnNumber},{label:'Customer',value:p.customerName},{label:'Recipient',value:p.recipient},{label:'Return destination',value:p.returnLocation+' · '+p.returnAddress},{label:'Returned goods value',value:require('../domain/currency').format(p.goodsValueMinor,p.currency)},{label:'Subject',value:p.subject},{label:'Message',value:p.body,multiline:true}]};}
 if(proposal.action_type==='warehouse.release_partial_order'&&proposal.payload.partialSummary){const s=proposal.payload.partialSummary;return {summary:proposal.summary,impact:'Prepares picking for committed stock. Physical scanning, packing and handoff remain separate; the shortage stays on this order.',fields:[{label:'Order',value:s.order},{label:'Customer',value:s.customer},{label:'Dispatch from',value:s.location},{label:'Deliver to',value:s.delivery},{label:'Open order goods value',value:require('../domain/currency').format(s.goodsValueMinor,s.currency)},{label:'Units ready for picking',value:String(s.ready)},{label:'Units still waiting',value:String(s.waiting)},{label:'Products',value:s.lines.map(l=>l.sku+' · '+l.name+': '+l.ready+' ready, '+l.waiting+' waiting').join('\n'),multiline:true}]};}
 if(proposal.action_type==='inventory.plan_annual_stocktake'&&proposal.payload.annualSummary){const s=proposal.payload.annualSummary;return {summary:proposal.summary,impact:'Prepares a private count plan. The owner separately approves freezing stock, count differences and final sign-off.',fields:[{label:'Stocktake',value:s.title},{label:'Year',value:String(s.year)},{label:'Recorded stock positions',value:String(s.positions)},{label:'Stock locations to freeze after approval',value:s.locations.join('\n'),multiline:true},{label:'Proposed count teams',value:s.teams.join('\n'),multiline:true}]};}
 if(['sales_order.reserve_all','sales_order.allocation_priority'].includes(proposal.action_type)&&proposal.payload.reservationSummary){const p=proposal.payload,s=p.reservationSummary,priority=proposal.action_type==='sales_order.allocation_priority';return {summary:proposal.summary,impact:priority?'Changes this order’s scheduling preference; existing commitments stay in place':'Reserves available stock; physical quantities, invoices and payments stay in place',fields:[{label:'Order',value:s.order},{label:'Customer',value:s.customer},{label:'Dispatch from',value:s.location},{label:'Delivery',value:s.delivery},{label:'Open order goods value',value:require('../domain/currency').format(s.goodsValueMinor,s.currency)},...(priority?[{label:'Allocation priority',value:p.priority+' (lower numbers go first)'},{label:'Needed by',value:p.neededBy||'No date specified'}]:[{label:'Units to reserve now',value:s.lines.map(l=>l.toReserve+' '+l.unit+' · '+l.sku+' · '+l.name+(l.alreadyReserved?' ('+l.alreadyReserved+' already reserved)':'')).join('\n'),multiline:true}])]};}
 if(proposal.action_type==='landed_cost.apply'){
  const p=proposal.payload.source;return {summary:proposal.summary,impact:'Updates recorded stock cost; quantities and supplier balances stay the same',fields:[{label:'Additional stock cost',value:require('../domain/currency').format(p.totalMinor,p.currency)},{label:'Allocation method',value:p.method},{label:'Expense evidence',value:p.charges.map(c=>c.billNumber+' · '+c.description).join(', ')},{label:'Received products',value:p.lines.map(l=>l.quantity+' × '+l.sku+' at '+l.location).join(', ')}]};
 }
 if(proposal.action_type==='warehouse.prepare_putaway'){
  const p=proposal.payload.source;return {summary:proposal.summary,impact:'Prepares instructions and labels for received goods',fields:[{label:'Purchase order',value:p.order},{label:'Product',value:p.product+' · '+p.sku},{label:'Received units',value:String(p.quantity)},{label:'Receiving location',value:p.from.name},{label:'Destination bin',value:p.to.name},{label:'Physical stock',value:'Staff must carry out and record the actual movement separately.'}]};
 }
 if(proposal.action_type==='warehouse.release_orders'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Releases orders to the warehouse; stock stays on hand',fields:[{label:'Warehouse',value:p.locationName},{label:'Orders in pick order',value:(p.orders||[]).map(o=>o.position+'. '+o.orderNumber+' · '+o.why).join(String.fromCharCode(10))||p.orderNumbers.join(', ')},{label:'Most orders in this release',value:String(p.limit)},{label:'Physical checks',value:'Picking waves, scans, packing and handoff follow. Staff do the physical work.'}]};
 }
 if(proposal.action_type==='warehouse.wave.create'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Releases picking work; stock remains on hand',fields:[{label:'Customer order',value:p.orderNumber||'The selected customer order'},{label:'Picking strategy',value:p.strategy},{label:'Physical checks',value:'Staff must scan the pick and confirm actual handoff.'}]};
 }
 if(proposal.action_type==='supplier_invoice.dispute'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Queues a supplier invoice review request',fields:[{label:'Supplier invoice',value:p.invoiceNumber},{label:'To',value:p.recipient},{label:'Original document',value:p.sourceEvidence.filename},{label:'Message',value:require('../purchasing/agent-invoice-disputes').compose(p).body},...(p.needsDisputeConfirmation?[{label:'Needs your review',value:'Check the original document and invoice differences individually before sending.'}]:[])]};
 }
 if(proposal.action_type==='sales_order.notify_stock_ready'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Queues one stock-ready customer update',fields:[{label:'Order',value:p.orderNumber},{label:'To',value:p.recipient},{label:'Message',value:require('../sales/agent-stock-ready').compose(p).body}]};
 }
 if(proposal.action_type==='sales_order.reserve_arrived'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Sets aside arrived stock for a waiting order',fields:[{label:'Order',value:p.orderNumber},{label:'Customer',value:p.customerName},{label:'Dispatch from',value:p.locationName},...p.quantities.map(q=>({label:q.code,value:q.detail||q.quantity+' units'}))]};
 }
 if(proposal.action_type==='purchase_order.record_supplier_invoice'){
  const p=proposal.payload,money=require('../domain/currency');
  return {summary:proposal.summary,impact:p.expectedStatus==='DISPUTED'?'Records a disputed supplier document':'Records the supplier invoice owed',fields:[{label:'Supplier invoice',value:p.supplierInvoiceNumber},{label:'Invoice date',value:p.issueDate},{label:'Due date',value:p.dueDate||'Needs confirmation'},...(p.sourceEvidence?[{label:'Original document',value:p.sourceEvidence.filename}]:[]),...(p.lines||[]).map(l=>({label:l.description||'Invoice item',value:l.quantity+' units at '+money.format(l.unitCostMinor,p.currency)+' each'})),...(p.expectedTotalMinor!=null?[{label:'Invoice total',value:money.format(p.expectedTotalMinor,p.currency)}]:[]),...(p.invoiceRoutineHold?[{label:'Needs your review',value:p.invoiceRoutineHold}]:[])]};
 }
 if(proposal.action_type==='customer.check_in'){
  const {message,evidence}=proposal.payload;
  return {summary:proposal.summary,impact:'Saves one private check-in draft',fields:[
    {label:'Customer',value:evidence.customer},{label:'Last purchase',value:evidence.lastPurchase},
    {label:'Prior purchases',value:evidence.purchases.map(p=>p.orderNumber+' · '+p.handedOn).join('\n'),multiline:true},
    {label:'To',value:message.recipient},{label:'Subject',value:message.subject},{label:'Draft',value:message.body,multiline:true}]};
 }
 if(proposal.action_type==='customer.statement'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Queues one requested customer account statement',fields:[{label:'Customer',value:p.customerName},{label:'To',value:p.recipient},{label:'As of',value:p.asOf},{label:'Account balance',value:require('../domain/currency').format(p.balanceMinor,p.currency)},{label:'Attachment',value:require('../accounting/agent-customer-statements').filename(p)+' · '+p.entries.length+' entries, '+p.outstanding.length+' outstanding invoices'},{label:'Message',multiline:true,value:require('../accounting/agent-customer-statements').compose(p).body}]};
 }
 if(proposal.action_type==='sales_quote.followup'){
  const p=proposal.payload;return {summary:proposal.summary,impact:'Queues one quotation follow-up',fields:[{label:'Quote',value:p.quoteNumber},{label:'Customer',value:p.customerName},{label:'To',value:p.recipient},{label:'Quoted total',value:require('../domain/currency').format(p.totalMinor,p.currency)},{label:'Valid through',value:p.validUntil},{label:p.presentationBasis==='mailbox_accepted'?'Quotation emailed':'Customer received it',value:p.presentedOn},{label:p.presentationBasis==='mailbox_accepted'?'Sending confirmation':'Your delivery reference',value:p.presentationEvidence},{label:'Message',multiline:true,value:require('../sales/agent-quote-followups').compose(p).body}]};
 }
 if(proposal.action_type==='customer_credit.prepare'){
  const p=proposal.payload,f=v=>require('../domain/currency').format(v,p.currency),kinds=require('../accounting/agent-customer-credits').KINDS;
  return {summary:proposal.summary,impact:'Books a credit and prepares refunds; a person pays any money back',fields:[{label:'What happened',value:kinds[p.kind]},{label:'Customer',value:p.customerName},
   {label:p.invoiceNumber?'Invoice':'Order',value:p.invoiceNumber||p.orderNumber},{label:'Why',value:p.reason},
   ...(p.kind==='price_adjustment'?[{label:'Prices',value:p.lines.map(l=>'Line '+l.lineNumber+' ('+l.description+'): '+f(l.fromUnitMinor)+' to '+f(l.newUnitMinor)).join('\n'),multiline:true},
    {label:'Goods after discount',value:f(p.revenueMinor)},{label:'Tax',value:f(p.taxMinor)},{label:'Lowers what is owed',value:f(p.arMinor)}]:[]),
   {label:'Money back',value:p.refundMinor?p.parts.map(s=>f(s.amountMinor)+' · '+s.methodLabel+' ('+s.paymentNumber+') · '+(s.provider?'refunded through the provider after approval':'you pay it, then record it')).join('\n'):'None',multiline:true}]};
 }
 if(proposal.action_type==='customer_invoice.remind'){
  const p=proposal.payload,words=require('../accounting/agent-invoice-reminders').compose(p);
  return {summary:proposal.summary,impact:'Queues one invoice reminder',fields:[{label:'Invoice',value:p.invoiceNumber},{label:'To',value:p.recipient},{label:'Due',value:p.dueDate},{label:'Balance',value:require('../domain/currency').format(p.balanceMinor,p.currency)},{label:'Subject',value:words.subject},{label:'Message',multiline:true,value:words.body}]};
 }
 if(proposal.action_type==='customer_payment.match_bank_line'){
  const p=proposal.payload,money=require('../domain/currency');
  const batch=p.allocations?.length>1;
  const first=p.allocations?.[0];
  const balance=first?.balanceMinor??p.expectedBalanceMinor;
  const after=p.alreadyPosted?balance:balance-(first?.amountMinor??p.amountMinor);
  return {summary:proposal.summary,impact:p.existing||p.alreadyPosted?'Links recorded bank and receipt evidence':'Records and allocates received money',
    fields:[batch?{label:'Invoices',value:String(p.allocations.length)}:{label:'Invoice',value:p.invoiceNumber},
      {label:'Customer',value:p.customerName},{label:'Bank account',value:p.bankName},{label:'Bank credit',value:money.format(p.amountMinor,p.currency)},
      ...(p.paymentDate?[{label:'Received on',value:p.paymentDate}]:[]),...(!batch&&balance!=null&&!p.existing?[
        {label:'Invoice balance before matching',value:money.format(balance,p.currency)},
        {label:'Invoice balance after matching',value:money.format(after,p.currency)}]:[])]};
 }
 if(proposal.action_type==='document.save_product_facts'){
  const p=proposal.payload,labels=require('../documents/agent-product-facts').labels;
  return {summary:proposal.summary,impact:p.queueReading?'Queues the complete source reading':'Saves sourced product facts',fields:[{label:'Product',value:p.productName},{label:'Source',value:p.filename},...(p.facts||[]).flatMap(f=>[{label:labels[f.field],value:f.value},{label:'Source quote',value:f.quote}])]};
 }
 if(proposal.action_type?.startsWith('document.file_to_')){
  const p=proposal.payload;
  return {summary:proposal.summary,impact:'Files an original business document',fields:[{label:'Document',value:p.filename},{label:'File on',value:p.targetReference},{label:'Type',value:p.documentKind.replace(/_/g,' ')},{label:'Record match',value:p.needsTargetConfirmation?'Confirm the selected record':'Identified in the source'}]};
 }
 if(proposal.action_type==='purchase_order.receive_from_document'){
  const p=proposal.payload;
  return {summary:proposal.summary,impact:p.existing?'Reviews an existing receipt':'Records physically received goods',fields:[{label:'Purchase order',value:p.orderNumber},{label:'Delivery document',value:p.sourceName},
    ...(p.receiving||[]).flatMap(r=>[{label:r.code+' · '+r.name+(r.variantLabel?' / '+r.variantLabel:''),
      value:r.quantity+' '+(r.unit&&r.unit!=='unit'?r.unit:'units')+' at '+r.locationName+
        (r.secondaryQuantity==null?'':' · actual '+r.secondaryQuantity+' '+r.secondaryUnit)+' · '+
        require('../domain/currency').format(r.unitCostMinor,p.currency)+(r.secondaryUnit?' per '+r.secondaryUnit:' each')},
      ...(r.lotCode?[{label:'Batch',value:r.lotCode+(r.expiresAt?' · expires '+r.expiresAt:'')}]:[]),
      ...(r.serials.length?[{label:'Received serials',value:r.serials.map(serial=>r.serialWeights&&Object.hasOwn(r.serialWeights,serial)?
        serial+' · '+r.serialWeights[serial]+' '+r.secondaryUnit:serial).join(', ')}]:[])])]};
 }
 if(proposal.action_type==='catalog.supplier_price_list'){
  const p=proposal.payload;
  return {summary:proposal.summary,impact:'Updates purchase costs for future work',fields:[{label:'Supplier file',value:p.source.name},
   ...p.changes.map(c=>({label:c.code+' · '+c.name,value:(c.before?require('../domain/currency').format(c.before.amountMinor,c.before.currency):'No saved cost')+
    ' → '+require('../domain/currency').format(c.amountMinor,c.currency)+(c.overReviewThreshold?' · Separate approval required':' · Within 5%')}))]};
 }
 if(proposal.action_type==='catalog.fill_supplier_specs'){
  const labels=require('../domain/agent-supplier-specs').labels;
  return {summary:proposal.summary,impact:'Fills missing product details',fields:(proposal.payload?.changes||[]).map(r=>({label:r.code+' · '+labels[r.field],value:String(r.value)}))};
 }
 const p=proposal.payload||{},review=proposal.action_type==='customer_return.credit_receipt'?p.review:proposal.action_type==='customer_return.receive'?p.receiptCreditReview:null;let rows=fields(p);if(review){const amount=n=>require('../domain/currency').format(Number(n||0),review.currency),dates=review.batches?[...new Set(review.batches.map(b=>b.postingDate))].join(', '):null;rows=[{label:'Return',value:review.returnNumber||'Authorized received goods'},{label:'Credit note total',value:amount(review.totalMinor)},{label:'Included tax',value:amount(review.taxMinor)},{label:'Cash paid now',value:amount(0)},{label:'Physical stock',value:proposal.action_type==='customer_return.credit_receipt'?'Unchanged':'Only the physically received quantities'}];if(review.arCreditMinor!==undefined)rows.push({label:'Unpaid invoice reduction',value:amount(review.arCreditMinor)},{label:'Refund still owed to customer',value:amount(review.cashDueMinor)});if(dates)rows.push({label:'Posting dates',value:dates});if(review.pendingCostMinor)rows.push({label:'Deferred returned cost recognized',value:amount(review.pendingCostMinor)});}return {summary:summary(proposal),impact:impact(proposal.action_type),fields:rows};}
function cardPresentation(card){return present({action_type:card.action,payload:card.payload,summary:card.summary});}
// Display only: the immutable approval capsule and its digest stay intact.
function conversation(goal,cards=[]){const state=require('../assistant/agent-conversation').state(goal);if(goal.status!=='WAITING_APPROVAL'||!cards.length)return state;const message='Approval required. These changes are prepared, not executed:\n'+cards.map(c=>'- '+cardPresentation(c).summary).join('\n');return {...state,message,history:state.history.map(entry=>entry.role==='assistant'&&entry.phase==='approval'&&entry.text===goal.answer?{...entry,text:message}:entry)};}
function emailReviewStatus(status,delivery){
 if(status==='PENDING')return {label:'Awaiting approval',tone:'warn'};
 if(status!=='EXECUTED')return {label:status==='CANCELLED'?'Draft discarded':'Draft closed',tone:'muted'};
 if(delivery==='SENT')return {label:'Sent and confirmed',tone:'ok'};
 if(['FAILED','AMBIGUOUS'].includes(delivery))return {label:'Delivery needs attention',tone:'warn'};
 return {label:'Approved · awaiting delivery',tone:'muted'};
}
module.exports={impact,fields,present,summary,cardPresentation,conversation,emailReviewStatus};
