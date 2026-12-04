'use strict';

// Approval and its explanation use the same source-independent plan rules.
// Row-level evidence, authority and capacity are still checked under the plan
// lock by the canonical service. A review link never authorizes execution.
function planRequirements(plan){
 const m=plan.fieldMappings||{},t=plan.transformations||{},out=[];
 const add=(code,title,detail,href,action,error)=>out.push({code,title,detail,href,action,error});
 if(t.agentJob===43){add('receiving-document','Delivery recorded against a purchase order','Open the purchase order to review the received units and source document.','/purchasing/orders/'+t.receivingOrderId,'View purchase order','This delivery is recorded through its purchase receipt.');return out;}
 if(plan.isExpired)add('expired','Read this file again','This saved preview is more than 24 hours old. Prepare a fresh preview before approval.','/imports/start','Read the file again','This preview is more than 24 hours old. Read the source again before importing.');
 if(!t.workbook&&t.sheetCount>1&&t.worksheetScope?.confirmed!==true)add('worksheets','Review the worksheet scope','Confirm which worksheets belong in this import.','#worksheet-scope','Review worksheets','Review every worksheet before approval. Read the complete workbook again, or explicitly confirm the displayed worksheet scope; other worksheets will not be imported.');
 if((plan.sourceKind==='image'||t.visualSource===true)&&t.imageReadingConfirmed!==true)add('image','Check the image reading','Compare the extracted codes, quantities and prices with the original, then save your review.','#image-reading','Review image reading','Review the image’s product codes, quantities and prices against the original, save any SKU corrections and confirm the reading before approving.');
 if(t.handwriting?.purpose==='delivery'&&t.agentJob!==43)add('receiving-form','Receive against the purchase order','Choose the placed purchase order and confirm whether the written quantities are stock units or its purchase packs.','#receiving-form','Prepare receiving form','Use this delivery note to prepare a purchase-order receiving form. Do not import it as unrelated stock.');
 // Job 133: a column StockChief is not sure about stops the import. A clear
 // mapping proposed for a person (Starter, or automatic work held) is
 // confirmed by the person's approval of the import.
 if(t.columnReview?.state==='ask'&&(m.name!==undefined||m.code!==undefined)){
  const unclear=(t.columnReview.unclear||[]).filter(u=>u.field);
  add('columns','Tell StockChief what '+(unclear.length===1?'one column holds':unclear.length+' columns hold'),
   'StockChief is not sure about '+unclear.map(u=>'“'+u.name+'”').slice(0,3).join(', ')+(unclear.length>3?' and others':'')+'. It does not guess.',
   '#import-columns-question','Answer the column question','Tell StockChief what each unclear column holds before importing.');
 }
 if(m.name===undefined&&m.code===undefined)add('identity','Identify the products','Choose the column containing product names or codes.','#column-mapping','Review product columns','Map a product name or SKU and recalculate the preview before approving.');
 if(t.existingStockRows>0&&!t.importMode)add('stock-intent','Choose how quantities affect existing stock','Choose whether these counts replace on-hand quantities or record an additional delivery.','#import-stock-intent','Choose how to use quantities','This file matches existing stock. Choose set on-hand quantities or receive additional stock before approval.');
 if(plan.recordsInvalid>0){
  const complete=Boolean(t.workbook||m.serialTracked!==undefined||m.lotTracked!==undefined);
  if(complete||!t.allowPartialImport)add('rows','Resolve the rows needing attention',complete?'This source must be reviewed as a complete inventory. Resolve its required questions and row errors before approval.':'Correct invalid rows, or explicitly review a partial import.','#import-rows','Review rows',t.workbook?'This workbook still has unresolved source rows. Resolve them before approving the complete inventory; StockChief will not silently import only part of it.':complete?'Resolve the tracking requirements and invalid rows before approving this inventory. StockChief will not silently skip part of the source.':'Correct the invalid rows, or explicitly review and choose a partial import first.');
 }
 if(!plan.recordsValid&&!out.some(r=>r.code==='rows'))add('empty','No rows are ready','Review the column meanings and row explanations before approval.','#import-rows','Review rows','There are no valid rows to import.');
 return out;
}

function review(plan,evidence={}){
 const t=plan.transformations||{},requirements=planRequirements(evidence.receivingReceipt?{...plan,transformations:{...t,agentJob:43,receivingOrderId:evidence.receivingReceipt.purchaseOrderId}}:plan),extra=[];
 const add=(code,title,detail,href,action)=>extra.push({code,title,detail,href,action});
 if(evidence.capacityReview?.grouping?.choiceRequired)add('product-grouping','Choose how SKUs form products','Several SKUs share the same Product name. Choose whether they belong to one product before approving.','#import-product-grouping','Choose product grouping');
 if(evidence.capacityReview?.state==='blocked')for(const row of evidence.capacityReview.checks.filter(row=>row.blocked)){
  const number=value=>Number(value).toLocaleString('en-US');
  add('capacity-'+row.meter,row.label+' exceed the current allowance',
   row.perFile?`This file has ${number(row.additional)} rows; the current per-file allowance is ${number(row.limit)}.`:
    `This import would add ${number(row.additional)} ${row.label.toLowerCase()} to ${number(row.current)} already in your account: ${number(row.projected)} in total, above the ${number(row.limit)} allowance.`,
   '/usage','Review account allowance');
 }
 if(evidence.capacityReview?.state==='unavailable')add('capacity-check','Check the import capacity',evidence.capacityReview.reason,'#import-capacity','Review capacity check');
 if(evidence.previewRevision?.active)add('updating','Wait for the saved preview update','StockChief is recalculating your choices. You can leave and return; review the finished result before approval.','#preview-update','See preview progress');
 if(evidence.duplicatePlans?.length)add('duplicate','This file was already imported','The same completed source cannot be applied twice.','/imports/'+evidence.duplicatePlans[0].id,'See the completed import');
 if(evidence.missingAccountingSetup)add('accounting','Set up Money for the inventory value','Set the accounting currency and opening date once for this inventory.','#import-money-setup','Set up Money');
 if(evidence.missingLocationRows||(plan.conflicts||[]).length)add('location','Choose where the stock is kept','Complete or match the location choices before approval.','#import-location-review','Review stock locations');
 if(evidence.needsNumberAnswer)add('quantity','Identify the stock quantities','Choose which numbers describe on-hand stock, or explicitly confirm a product catalogue with no stock.',requirements.some(r=>r.code==='identity')?'#column-mapping':'#import-number-question','Review quantity columns');
 if(evidence.trackingQuestion?.state==='needs_input'){
  const groups=evidence.trackingQuestion.groups.filter(g=>g.missingSkus>0),counts=groups.map(g=>`${Number(g.missingSkus).toLocaleString('en-US')} ${g.mode==='serial'?'serial-tracked':'batch-tracked'} SKUs`).join(' and ');
  add('tracking','Confirm how these products are tracked',`The file marks ${counts} but does not supply the required identifiers. Confirm whether those requirements apply, or upload a source containing the missing identifiers.`,'#import-tracking-question','Review tracking choices');
 }
 // A required question explains the affected invalid rows. Do not present the
 // same issue twice as a separate, apparently unanswerable partial-import step.
 const explainsRows=extra.some(r=>['accounting','location','tracking','quantity'].includes(r.code))||requirements.some(r=>['image','identity'].includes(r.code));
 const blockers=[...extra,...requirements.filter(r=>r.code!=='rows'||!explainsRows)];
 const editable=plan.status==='READY'&&plan.approvalStatus==='AWAITING_APPROVAL';
 return {blockers,canApprove:editable&&blockers.length===0,needsAnswer:blockers.length>0,
  needsTrackingAnswer:evidence.trackingQuestion?.state==='needs_input',needsImageAnswer:requirements.some(r=>r.code==='image'),
  needsIdentity:requirements.some(r=>r.code==='identity'),needsColumns:requirements.some(r=>r.code==='columns'),needsStockIntent:requirements.some(r=>r.code==='stock-intent'),needsWorksheetScope:requirements.some(r=>r.code==='worksheets'),
  needsNumberAnswer:Boolean(evidence.needsNumberAnswer),needsLocation:Boolean(evidence.missingLocationRows),needsAccounting:Boolean(evidence.missingAccountingSetup),
  needsProductGrouping:Boolean(evidence.capacityReview?.grouping?.choiceRequired),needsCapacity:Boolean(evidence.capacityReview&&evidence.capacityReview.state!=='ready'),
  needsPartialAnswer:plan.recordsInvalid>0&&!t.allowPartialImport};
}
module.exports={planRequirements,review};
