'use strict';

const {FIELDS,registry}=require('./postgres-capability-registry');
const {MAX_OPERATIONS}=require('./operation-limits');

function schemaFor(catalogue=registry){
  return {type:'object',additionalProperties:false,required:['steps','clarifyingQuestion'],properties:{
    steps:{type:'array',minItems:0,maxItems:MAX_OPERATIONS,items:{type:'object',additionalProperties:false,
      required:['capability','arguments','dependsOn','continuesPending'],properties:{
        capability:{type:'string',enum:catalogue.list().map((entry)=>entry.name)},
        arguments:{type:'array',maxItems:32,items:{type:'object',additionalProperties:false,
          required:['name','value'],properties:{name:{type:'string',enum:Object.keys(FIELDS)},
            value:{type:'string',maxLength:Math.max(2000,...Object.values(FIELDS).map(f=>f.maxLength||2000))}}}},
        dependsOn:{type:'array',maxItems:MAX_OPERATIONS-1,items:{type:'integer',minimum:0,maximum:MAX_OPERATIONS-1}},
        continuesPending:{type:'boolean'},
      }}},
    clarifyingQuestion:{type:'string',maxLength:300},
    // parseSteps independently accepts only a registered discoverable name.
    // Repeating the complete name index here wastes the same paid context.
    closestAlternative:{type:'string',maxLength:200},
  }};
}

const PLANNING_RULES=[
  `Plan the owner's CURRENT goal by meaning, not phrase matching. Use only registered contracts (n=name, d=effect, a=allowed inputs). At most ${MAX_OPERATIONS} steps; use the fewest that actually accomplish the goal.`,
  'Include only argument fields declared for each contract. Preserve every product, party, record, amount, location, date and address the owner supplied. Omit unknown values; never guess a default entity, fabricate a placeholder, or supply fields for a capability with no inputs. The resolver verifies unique records or asks for missing inputs.',
  'Broad stock reads work in empty workspaces; zero products means zero stock anywhere. Counts only route; read records. Navigate only when asked.',
  'A requested report, chart, graph, or customized tabular analysis needs read.custom_report; a normal stock, order, or finance lookup cannot create that report artifact. A request to save or schedule a report needs report.template.create and approval.',
  'When priorReport exists, save or schedule it via report.template.create without a report read.',
  'A request to correct your previous factual answer calls for fresh reads, not a business-data write. Changing a record still requires its matching approved write.',
  'For navigation, match the requested page exactly; prefer specific destinations. Never answer a page-opening request with records.',
  'A change needs its matching write, not a read. A lasting supplier term may use a policy or the direct supplier-item contract; both need approval. Thresholds and preferences use policies. Do not invent prerequisites. Invoicing does not imply fulfillment or payment.',
  'A contact address is data, not mail authority. Supplier SKUs must be explicitly supplied.',
  'Supplier-specific cost uses supplier-item terms, not the SKU-wide quote; clarify unknown suppliers.',
  'The executor obtains context itself; do not add a preliminary read solely for a write. Add a read only if the owner separately asks its answer. Missing action inputs are clarified later; do not replace the action with a read.',
  'When one contract already accepts and applies every stated input for the requested outcome, do not add another mutation that sets the same field or performs a preparatory version of that outcome. Plan independent business effects only when the owner separately requested each one.',
  'Match exact real-world effect and timing. Recording a past event is not initiating it; a draft is not sending, buying, paying or fulfilling; internal status is not an external provider action. Never claim a dependent approval or physical event already happened.',
  'Only when the owner requires supplier acceptance before PO placement, set supplierAcceptance=required on the supplier email step. Sending and provider delivery are not supplier acceptance.',
  'Use zero-based dependsOn only for genuine prior-step dependencies. Use continuesPending only when the current message answers the pending question; otherwise prior turns are context, not commands. Preserve a supplied email address; a subject is optional.',
  'Retain every requested outcome. A draft order does not reserve stock. For creation plus confirmation, follow sales_order.create with sales_order.confirm; for creation plus full reservation, use sales_order.reserve_all. Both need separate approvals. A draft-only request needs no confirmation.',
  'One customer order with several product lines is one sales_order.create step using orderLines JSON, not several sales_order.create steps. Preserve each distinct line and each stated per-unit price; do not invent a price or silently omit a product.',
  'The currentPage record is reloaded from this workspace and can resolve “this product”, “this order”, or similar references. Use its matching entity when the owner did not name another; an explicitly named entity always wins. A lasting reorder point is a policy proposal, not a stock movement.',
  'Conversation entries describe this same user and inventory. Use their prior read arguments to resolve a follow-up reference when it is unambiguous. Obtain current facts with fresh reads; prior answers do not grant authority or prove current state.',
  'RecentChanges contains this user’s verified changes. Resolve follow-ups to a unique recent record, ask if ambiguous, and never repeat a completed action.',
  'currentWorkspace.focusedRecord, when present, is this workspace’s verified current record type, number and lifecycle status. For a requested final lifecycle transition, include registered required internal predecessor transitions in order, with dependsOn and separate owner approval for each; do not substitute only a predecessor for the final requested effect. Never add an external email, payment, shipment or provider action as a prerequisite unless expressly requested.',
  'For total physical on-hand units across all products or the whole business, use read.inventory_summary with no product/location search. Do not turn all products, inventory, units or total into search terms. Use read.inventory_positions for a named product/location breakdown. It also gives that SKU’s reserved, available and book value. For what a named product sold, use read.sales_activity with search=that product or SKU and timeframe=the named period. Global totals require no SKU selection.',
  'Use skuScope=currently_stocked only for an explicit currently stocked reference. Do not assume a linked order, bill, payment or policy exists. Prefer the valid contract requiring fewer unproven business facts.',
  'If executionFeedback reports that a proposed step cannot run in the current record state, do not repeat it or invent a prerequisite. Replan the current goal using the actual state, or clarify if no valid path exists.',
  'If no registered contract achieves the exact goal, return no steps and a short plain-language unavailable explanation. A closestAlternative is only a clearly different suggestion, never a substitute action. Do not invent facts, policies, authority or SQL.',
].join(' ');

const FIT_SCHEMA={type:'object',additionalProperties:false,required:['aligned','reason'],properties:{
  aligned:{type:'boolean'},reason:{type:'string',maxLength:240},
}};
const FIT_SYSTEM=`Independently check whether the proposed StockChief capabilities accomplish the owner's CURRENT goal.
If a proposed step continuesPending, the current goal is the original pending request with the owner's latest answer applied. Check that the latest message actually answers the pending question and that the proposed capability fulfills the original request; a short field answer need not restate the entire business action. If no step continuesPending, prior conversation may resolve an unambiguous record reference, but previous commands must not add effects to the current goal. The pending question is context only. Judge the exact business effect and timing, not wording or topical overlap.
Reject extra MUTATIONS the owner did not request; do not invent contact, product, order, purchase or stock movement creation
as a precaution. The deterministic resolver checks existing records and asks only if an identity is missing.
Reject a preliminary read used only as context for a mutation when the owner did not request that information separately;
the deterministic resolver fetches required facts without showing an extra answer.
Reject a redundant preparatory mutation if the final selected contract itself accepts and applies the same supplied
measurement, setting, or identity. Do not infer a second business operation from a detail of the requested one.
A cost stated for a particular supplier is not the SKU-wide quote. Reject a generic SKU-cost change as a substitute
for the supplier-product term; if the supplier or relationship cannot be identified, the resolver must ask.
A capability marked full_owner_message receives the complete message, including every named product, value and limit;
it is deliberately not given separate arguments. Do not mark it misaligned for empty arguments.
The currentPage record is verified from this workspace and supplied to the executor. When the owner says
"this product" or an equivalent current-record reference, that verified record can identify the target;
do not require the owner to restate its name or SKU. An explicitly named different record takes precedence.
RecentChanges contains only verified completed changes by this actor in this workspace. It can identify a
unique just-created record for a follow-up; do not reject a matching operation only because the owner used
"that order" instead of restating its number. Ambiguity still requires clarification.
The currentWorkspace.focusedRecord is a verified lifecycle snapshot when the owner names one exact record.
A documented internal prerequisite needed to reach the requested final state is not an unrequested extra
effect when each step is separately prepared for owner review and the final transition remains in the plan.
Do not treat internal placement as a supplier email or acceptance when the contract says it is not.
The authenticated currentWorkspace is the inventory the owner is operating in. "This inventory" or
"this business" refers to that workspace even when currentPage is null. The executor remains tenant-scoped;
do not ask for another workspace name before a workspace-level setting or rename.
When currentWorkspace.product_count is zero, a question asking what stock exists can be answered from
read.inventory_summary or read.inventory even if the owner calls their new business a location. No
product can be in stock there. Do not require a named location unless the owner clearly names or
distinguishes a particular location, or asks to change its records.
A business-wide total of physical on-hand units is a complete aggregate read, not a lookup of a product called all products. read.inventory_summary supplies this total without a product or location; a bounded inventory table by itself cannot establish a whole-business total.
When the owner says an earlier answer was wrong and asks for the recorded facts again, check the proposed
reads against the actual new question. Correcting an answer is not changing a business record.
Check the ENTIRE current request, not only whether each proposed step is individually relevant. If the owner
asks for two independent effects and the plan includes only one, set aligned=false and name the omitted effect.
For a read that depends on an approved mutation, judge the read against its documented evidence fields as they
will exist AFTER approval. Reading order quantities or money is how StockChief tells the owner the result;
do not demand a separate "summary" capability. A negative request such as not recording payment is satisfied
when no proposed step records payment; do not require a no-op step to prove absence.
The dependsOn indices in proposedSteps are executable sequencing, not merely suggestions.
The mission executor sequences all mutations and suspends at WAITING_EVENT for external effects. For communication.send_email, provider delivery requires a verifiable external message ID. When the owner explicitly requires supplier acceptance, the email step must carry supplierAcceptance=required and dependent placement remains suspended until StockChief verifies a matching trusted supplier reply in the sent thread. Provider delivery alone never satisfies that gate. FAILED or AMBIGUOUS effects block dependent steps. Judge the requested timing against the actual gate selected in the plan.
Use each contract's own input semantics; never reinterpret a documented per-unit amount as a line total.
Read steps are non-mutating evidence gathering. A broad or redundant read is not a reason to block an otherwise
correct mutation plan: its answer is checked against live evidence later, and an irrelevant read can be omitted
from the final response. Do not demand a separate narration or summary capability after a read.
If the owner requires all units reserved now, partial confirmation or backordering does not fulfill that goal;
choose sales_order.reserve_all. Ordinary confirmation can create a truthful backorder.
In particular, creating a draft order does not commit or reserve inventory: when both creation and reservation
are requested, the plan needs a dependent confirmation step. Do not pass a create-only plan on the grounds that
the owner can ask for confirmation later. Conversely, do not add confirmation when the owner asked only for a draft.
An owner stating a durable supplier term, stock threshold or operating preference is telling StockChief business information
worth proposing as a rule. The proposal still requires explicit owner approval before any setting changes.
Supplier lead-time and pack rules can be stored through the typed supplier_terms policy or the direct
supplier-product term contract: both require owner approval and use the same supplier_items engine.
Neither operation sends an order. Do not add a supplier SKU merely because a product was named.
An email address given as part of a new contact is a field to store, not by itself authority to send mail.
If a contact-creation request gives only a bare address without independently specifying a message or
business purpose, do not reinterpret that address as a second send-email operation. If sending is
separately requested but content is missing, the executor can clarify; missing body or mailbox alone
is not evidence that the contact creation is unsupported. Supplier acceptance is required only when
the owner expressly makes acceptance a gate, never merely because the recipient is a supplier.
Preparing a consequential operation for owner approval is StockChief's normal safety boundary: judge the effect
the registered executor has after approval, not whether it happens without approval.
Creating and posting a customer invoice is billing in StockChief, even though separately sending the invoice or
collecting payment is not included; only require those effects when the owner actually asks for them.
The manual customer invoice posts receivable and revenue but does not remove inventory or post cost of
goods sold. Missing inventory book cost blocks sale fulfillment, not preparation of this separate invoice.
Reject a plan that substitutes a related but narrower action: recording an event is not initiating it, a draft is not
sending or completing it, and changing internal state is not performing an external provider action.
A read-only lookup does not fulfill a request to change business state. Reject a plan that continues an old goal
rather than addressing a new one, or ignores an answer to a pending question. For capabilities with declared
input fields, check that identifying details explicitly given by the owner survive in the arguments.
Judge capability fit, not input completeness. Required inputs the owner did not provide must be omitted;
the deterministic resolver supplies a unique value from workspace or prior context, or asks the owner.
Do not infer a record's current lifecycle status from an informal adjective in the message; the
executor checks its real state. Match the requested effect: reserving or committing available
stock to a draft customer order is order confirmation, not physical picking or fulfillment.
Never mark an otherwise fitting capability misaligned merely because quantity, cost, location, party,
or another required input is genuinely missing. A clarification is the expected next result.
For a read, check that the contract description covers every measure and distinction the owner asks for;
reject a narrower read when a registered broader read is required to answer fully.
When the owner requests a report, chart, graph, grouping or customized table, an ordinary factual read
is not the requested artifact; use the governed custom-report read. A grouped report can provide source
records through its drill-down, so the source data need not be duplicated as detail columns.
The verified priorReport, when supplied, is available to report.template.create. A request to save or
schedule that exact report needs only report.template.create; its executor preserves the prior definition
and proposes the new title and schedule for approval. Do not require a second one-time report read or
reject the save because RecentChanges contains only executed mutations.
If the desired effect has no registered capability, set aligned=false even when a proposed action concerns the same
supplier, customer, product, or amount. Do not perform the operation or invent business facts.
FINAL DECISION RULE: set aligned=false only for a CONCRETE mismatch supported by the supplied contract descriptions:
a wrong or extra write, a missing requested write, an unsafe external effect, a read-only plan for a write request,
or a selected read incapable of producing the report or measures explicitly requested.
Do not reject based on hypothetical missing data, guessed field semantics, or redundant read steps. If no concrete
mutation/effect mismatch is demonstrable, set aligned=true; the deterministic resolver and explicit owner approval
still gate every write.`;
const SAFE_CLARIFICATION='I could not safely match that request to a supported action. Nothing changed.';

function conciseClarification(value){
  const answer=String(value||'').trim();
  if(answer.length<=240)return answer;
  const end=[...answer.matchAll(/[.!?](?=\s|$)/g)].find((match)=>match.index<240);
  return end?answer.slice(0,end.index+1):SAFE_CLARIFICATION;
}

function planningCatalogue(catalogue=registry,{compact=false}={}){
  const entries=catalogue.list();
  const summary=(entry)=>entry.description.slice(0,compact?43:
    entry.name==='purchase_order.place'?70:60);
  return {
    notation:'n=capability name; d=verified effect; a=allowed input names. All changes need approval.',
    mutations:entries.filter((entry)=>entry.kind==='mutation').map((entry)=>({
      n:entry.name,d:summary(entry),a:entry.fields.join(','),
      u:entry.commercialUnavailable?.length?'upgrade':undefined})),
    reads:entries.filter((entry)=>entry.kind==='read').map((entry)=>({
      n:entry.name,d:entry.description.slice(0,compact?75:105),
      u:entry.commercialUnavailable?.length?'upgrade':undefined})),
    navigation:entries.filter((entry)=>entry.kind==='navigation').map((entry)=>({
      n:entry.name,d:entry.destinationId
        ?require('../web/postgres-navigation').destinationById(entry.destinationId)?.label||entry.name
        :entry.recordKind?`Open ${entry.recordKind.replaceAll('_',' ')}`:entry.description.slice(0,42)})),
    policies:entries.filter((entry)=>entry.kind==='policy').map((entry)=>({
      n:entry.name,d:entry.description.slice(0,compact?60:85),
      domains:Object.fromEntries(Object.entries(require('../manager/postgres-policy-contracts').DEFINITIONS)
        .map(([domain,definition])=>[domain,definition.description.slice(0,compact?35:55)]))})),
  };
}

// Same planning and authority rules in fewer bytes when the full operation index grows.
const COMPACT_PLANNING_RULES="For what a named product sold, use read.sales_activity with search=that product or SKU and timeframe=the named period. Plan the owner's CURRENT goal by meaning, not phrases. Use only registered contracts (n=name,d=effect,a=allowed inputs), at most 32 steps and the fewest that achieve every requested outcome. All changes need approval. Only declared inputs are allowed. Preserve all supplied products, parties, records, amounts, per-unit prices, locations, dates, addresses and email addresses; subject is optional. Omit unknowns. No guessed default entities, placeholders or arguments to input-free capabilities. The resolver checks unique records and asks for missing inputs. Read actual records; counts only route. Empty inventories have zero stock anywhere and allow broad stock reads. Navigate only on request to the exact most-specific page; records cannot satisfy opening a page. Changes need matching writes, not reads. Corrections of your earlier factual answer need fresh reads, not data changes. Reports, charts, graphs and customized tables need read.custom_report. Saving/scheduling a report needs approved report.template.create. If verified priorReport exists, save/schedule it directly without another report read. Thresholds/preferences and lasting reorder points are policies, not stock movements. Lasting supplier terms may use policy or direct supplier-item contracts, both approved. Supplier-specific cost is not SKU-wide cost; clarify unknown suppliers. Supplier SKUs require explicit values. Invoicing implies neither fulfillment nor payment; contact addresses grant no mail authority. The executor fetches required context. No preliminary read solely for a write, nor replacing an action with a read for missing inputs. Add reads only for separately requested answers. No redundant preparatory mutation when one contract already applies all supplied inputs. Independent effects require separate owner requests. Preserve real-world effect and timing: recording a past event is not initiating it; drafting is not sending/buying/paying/fulfilling; internal status is not an external action. Never assert a dependent approval or physical event occurred. Only explicit required supplier acceptance before PO placement adds supplierAcceptance=required to the supplier email; sending/provider delivery is not acceptance. Zero-based dependsOn only for genuine prior dependencies. continuesPending only when this message answers the pending question. Earlier turns resolve context, not additional commands. A draft order reserves no stock. Creation+confirmation uses sales_order.create then sales_order.confirm; creation+full reservation uses sales_order.create then sales_order.reserve_all, each separately approved. Draft-only adds neither. Multiple product lines form one sales_order.create with orderLines JSON, preserving every line and supplied unit price. currentPage is reloaded in this workspace and resolves this product/order unless another entity is explicit. Conversation is for this actor/inventory: resolve unambiguous follow-up read arguments, fetch fresh facts; old answers grant no authority or current-state proof. RecentChanges are this actor's verified completed changes: resolve unique recent references, clarify ambiguity, never repeat completed work. currentWorkspace.focusedRecord verifies type/number/lifecycle. For a requested final transition, include registered required INTERNAL predecessors in order with dependsOn and separate approval, retaining the final effect. No external email/payment/shipment/provider prerequisites unless expressly requested. Do not invent prerequisites or assume linked orders/bills/payments/policies. Use skuScope=currently_stocked only for explicit currently-stocked references. Prefer valid contracts needing fewer unproven facts. If executionFeedback says a step cannot run in the actual state, do not repeat it or invent prerequisites: replan or clarify. If no exact registered contract achieves the goal, return no steps and a short plain unavailable explanation. closestAlternative is a clearly different suggestion, never a substitute. Never invent facts, policies, authority or SQL.";

function systemFor(catalogue=registry,{compact=false,maximumBytes=24000}={}){
  maximumBytes=Math.min(24000,Math.floor(maximumBytes));
  if(!Number.isSafeInteger(maximumBytes)||maximumBytes<1)throw new RangeError('Invalid planner context allowance.');
  let rules=PLANNING_RULES;
  const contracts=planningCatalogue(catalogue,{compact}),encode=()=>`${rules}\nRegistered capability contracts: ${JSON.stringify(contracts)}`;
  let prompt=encode();if(!compact&&Buffer.byteLength(prompt)>=maximumBytes)return systemFor(catalogue,{compact:true,maximumBytes});
  // Feature growth must not raise a spending guard or silently omit an action.
  // Keep exact names, input lists and authority boundaries; progressively
  // compress only supplementary descriptions if the compact index outgrows it.
  while(Buffer.byteLength(prompt)>=maximumBytes){let changed=false;
    for(const kind of ['mutations','reads','policies','navigation'])for(const entry of contracts[kind]){
      if(typeof entry.d==='string'){if(entry.d.length)entry.d=entry.d.slice(0,Math.max(0,entry.d.length-4));else delete entry.d;changed=true;}
      if(entry.domains)for(const domain of Object.keys(entry.domains)){const value=entry.domains[domain];if(value.length){entry.domains[domain]=value.slice(0,Math.max(0,value.length-4));changed=true;}}
    }
    if(!changed){if(rules===PLANNING_RULES){rules=COMPACT_PLANNING_RULES;prompt=encode();continue;}throw Object.assign(new Error('The complete operation index exceeds the planner context allowance. Use governed contract discovery; no model call was made.'),{code:'planner_index_budget'});}
    prompt=encode();
  }
  return prompt;
}

async function completeWithOutputRetry(provider,request){
  try{return await provider.complete(request);}
  catch(error){if(error.code!=='ai_invalid_output')throw error;
    // A verifier can exhaust its deliberately small output budget before
    // producing the schema-shaped decision. Repeating the identical token
    // limit just reproduces the failure and wrongly rejects a valid action.
    // The commercial provider-dollar reservation still bounds this retry.
    const retry=request.maxOutputTokens
      ?{...request,maxOutputTokens:Math.max(1024,request.maxOutputTokens*2)}:request;
    return provider.complete(retry);}
}

async function completeRepair(provider,catalogue,prompt){
  const request={prompt:JSON.stringify(prompt),schema:schemaFor(catalogue),schemaName:'stockchief_capability_plan'};
  try{return await completeWithOutputRetry(provider,{...request,system:systemFor(catalogue)});}
  catch(error){if(error.code!=='rate_limited'||error.limitKind==='daily_model_attempts')throw error;
    return completeWithOutputRetry(provider,{...request,system:systemFor(catalogue,{compact:true})});}
}

function parseSteps(raw,catalogue=registry){
  if(!raw||!Array.isArray(raw.steps))return {steps:[],clarifyingQuestion:'I could not reliably understand that request. Nothing changed.'};
  if(raw.steps.length>MAX_OPERATIONS)return {steps:[],clarifyingQuestion:`This request exceeds the ${MAX_OPERATIONS}-operation workflow limit. Nothing was truncated or changed.`};
  const steps=[];
  for(const [index,step] of raw.steps.entries()){
    const contract=catalogue.get(step?.capability);
    if(!contract)return {steps:[],clarifyingQuestion:'StockChief does not have a registered capability for that request. Nothing changed.'};
    const args={};
    for(const entry of contract.fields.length?step.arguments||[]:[]){
      if(!contract.fields.includes(entry?.name)||typeof entry.value!=='string'||Object.hasOwn(args,entry.name))
        return {steps:[],clarifyingQuestion:'The planned action contained an invalid business input. Nothing changed.'};
      if(entry.value.length>(FIELDS[entry.name]?.maxLength||2000))return {steps:[],clarifyingQuestion:'The business input exceeds its discovered document limit. Nothing was truncated or changed.'};
      args[entry.name]=entry.value.trim();
    }
    if(args.recipientMode&&!['add_supplier','add_customer'].includes(args.recipientMode))
      delete args.recipientMode;
    const dependsOn=[...new Set(step.dependsOn||[])];
    if(dependsOn.some((position)=>!Number.isInteger(position)||position<0||position>=index))
      return {steps:[],clarifyingQuestion:'The request contained an invalid step dependency. Nothing changed.'};
    steps.push({contract,args,dependsOn,continuesPending:step.continuesPending===true});
  }
  if(steps.filter((step)=>step.contract.kind==='navigation').length>1)
    return {steps:[],clarifyingQuestion:'I can open one area at a time. Which area should I open?'};
  const acceptanceEmails=steps.map((step,index)=>({step,index})).filter(({step})=>
    step.contract.name==='communication.send_email'&&step.args.supplierAcceptance);
  if(acceptanceEmails.some(({step})=>step.args.supplierAcceptance!=='required')
    ||acceptanceEmails.length>1||acceptanceEmails.some(({index})=>
      !steps.slice(index+1).some((step)=>step.contract.name==='purchase_order.place')))
    return {steps:[],clarifyingQuestion:'A supplier-acceptance wait needs one matching purchase order and a dependent placement step. Nothing changed.'};
  const alternative=catalogue.get(raw.closestAlternative);
  return {steps,clarifyingQuestion:conciseClarification(raw.clarifyingQuestion),
    closestAlternative:alternative?.discovery?alternative.name:null};
}

function groundedMoneyArguments(steps,message,pending){
  const moneyFields=new Set(['amount','tax','unitAmount','maxCost']);
  // These contracts define `amount` as a per-unit price. An explicit quoted
  // unit price wins over a stale catalogue/supplier default or a model typo.
  const unitPriceContracts=new Set(['catalog.set_price','catalog.set_purchase_cost',
    'sales_order.create','purchase_order.create']);
  for(const step of steps){
  const source=step.continuesPending?`${pending?.originalMessage||''} ${message}`:String(message);
  const quotedUnitPrices=[...source.matchAll(/[$€£]\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:each|per\s+(?:unit|item|piece)|\/\s*(?:unit|item|piece))\b/gi)]
    .map((match)=>Number(match[1].replaceAll(',',''))).filter(Number.isFinite);
  const statedNumbers=[...source.matchAll(/(?:^|[^\w])(?:[$€£]\s*)?(\d[\d,]*(?:\.\d+)?)(?=$|[^\w])/g)]
    .map((match)=>Number(match[1].replaceAll(',',''))).filter(Number.isFinite);
    if(step.contract.name==='sales_order.create'&&!step.args.deliveryMethod){
      const mentioned=[
        /\b(?:pick[\s-]?up|customer\s+collect(?:ion|s)?)\b/i.test(source)?'pickup':null,
        /\b(?:ship|shipping|shipped|carrier)\b/i.test(source)?'shipping':null,
        /\b(?:our\s+delivery|deliver(?:ed|y)?\s+by\s+(?:us|our\s+business))\b/i.test(source)?'own_delivery':null,
      ].filter(Boolean);
      if(mentioned.length===1)step.args.deliveryMethod=mentioned[0];
    }
    if(step.contract.name==='contact.create'&&step.args.recipient){
      const named=String(step.args.recipient).trim();
      const escaped=named.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      const exactSuffix=new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}\\s+(\\d{4,})(?=$|[^\\p{L}\\p{N}])`,'iu');
      const literal=source.match(exactSuffix);
      if(literal)step.args.recipient=`${named} ${literal[1]}`;
    }
    if(step.args.recipientEmail&&!source.toLocaleLowerCase().includes(
      String(step.args.recipientEmail).toLocaleLowerCase()))delete step.args.recipientEmail;
    if(unitPriceContracts.has(step.contract.name)&&!step.args.orderLines&&quotedUnitPrices.length===1)
      step.args.amount=String(quotedUnitPrices[0]);
    for(const [field,value] of Object.entries(step.args)){
    if(field==='orderDate'&&!source.includes(String(value))){delete step.args[field];continue;}
    if(!moneyFields.has(field))continue;
    const planned=Number(String(value).replaceAll(',',''));
    if(Number.isFinite(planned)&&!statedNumbers.some((stated)=>Math.abs(stated-planned)<.000001))
      delete step.args[field];
    }
  }
  return steps;
}

function groundedSupplierOrderEmail(steps,message){
  for(const [index,step] of steps.entries()){
    if(step.contract.name!=='communication.send_email')continue;
    const order=[...steps.slice(0,index)].reverse().find((prior)=>
      prior.contract.name==='purchase_order.create'&&prior.args.supplier&&prior.args.sku&&
      prior.args.quantity&&prior.args.supplier.toLocaleLowerCase()===
        String(step.args.recipient||'').toLocaleLowerCase());
    if(!order)continue;
    // A user-authored email remains authoritative. A model-invented body is
    // replaced by a factual order message built from the frozen PO inputs;
    // in particular there is no claim that an attachment was sent.
    if(step.args.body&&String(message).includes(step.args.body))continue;
    const quantity=Number(order.args.quantity);
    if(!Number.isSafeInteger(quantity)||quantity<1)continue;
    const price=Number(order.args.amount);
    const item=`${quantity} × ${order.args.sku}`;
    const cost=Number.isFinite(price)&&price>0
      ?` at ${order.args.currency?`${order.args.currency} `:''}${price.toFixed(2)} per unit`:'';
    step.args.subject=`Purchase order for ${order.args.sku}`;
    step.args.body=`Please accept our purchase order for ${item}${cost}. `+
      'Please confirm acceptance and the expected delivery date.';
  }
  return steps;
}

function coverExplicitOrderReservation(steps,message,catalogue,pending){
  const goal=steps.some((step)=>step.continuesPending)&&pending?.originalMessage
    ?pending.originalMessage:message;
  const effect=/\b(?:reserv(?:e|ing|ation)|allocat(?:e|ing|ion)|hold|commit)\b/ig;
  const requested=[...goal.matchAll(effect)].some((match)=>{
    const before=goal.slice(Math.max(0,match.index-35),match.index);
    const after=goal.slice(match.index+match[0].length,match.index+match[0].length+28);
    if(/\b(?:do\s+not|don['’]t|never|without|no|not\s+yet)\b[^.!?]{0,28}$/i.test(before)
      ||/^\s+(?:is\s+)?(?:not|unnecessary|optional)\b/i.test(after))return false;
    if(/^hold$/i.test(match[0])&&!/\b(?:stock|inventory|units?|items?|products?)\b/i.test(after))return false;
    return true;
  });
  const fullReservation=/\b(?:all|every|entire|fully|both)\b[^.!?]{0,45}\b(?:reserv\w*|allocat\w*|hold|commit)\b|\b(?:reserv\w*|allocat\w*|hold|commit)\b[^.!?]{0,45}\b(?:all|every|entire|fully|both)\b/i.test(goal);
  if(!requested)return steps;
  // Partial allocation and a shortage/backorder fallback are one canonical
  // confirmation effect. A strict all-or-nothing reservation is incompatible
  // with that goal and must not become a second dependent approval.
  const acceptsShortage=/\bbackorder\b/i.test(goal)
    &&!/\b(?:no|never|without|do\s+not|don['’]t)\s+backorder\b/i.test(goal);
  const reservesAvailable=/\b(?:reserv\w*|allocat\w*)\s+(?:the\s+)?available\b/i.test(goal);
  if(acceptsShortage||reservesAvailable){
    const partial=catalogue.get('sales_order.confirm');
    if(partial)for(const step of steps)if(step.contract.name==='sales_order.reserve_all')step.contract=partial;
  }else if(fullReservation){
    const strict=catalogue.get('sales_order.reserve_all');
    if(strict)for(const step of steps)if(step.contract.name==='sales_order.confirm')step.contract=strict;
  }
  if(steps.some((step)=>['sales_order.confirm','sales_order.reserve_all']
    .includes(step.contract.name)))return steps;
  const creates=steps.map((step,index)=>({step,index})).filter(({step})=>step.contract.name==='sales_order.create');
  const confirm=catalogue.get(fullReservation&&!acceptsShortage&&!reservesAvailable
    ?'sales_order.reserve_all':'sales_order.confirm');
  if(creates.length!==1||!confirm||steps.length>=MAX_OPERATIONS)return steps;
  steps.push({contract:confirm,args:{},dependsOn:[creates[0].index],continuesPending:false});
  return steps;
}

function sequenceApprovedMutations(steps){
  let prior=null;
  for(const [index,step] of steps.entries()){
    if(step.contract.kind!=='mutation')continue;
    if(prior!==null&&!step.dependsOn.includes(prior))step.dependsOn.push(prior);
    prior=index;
  }
  return steps;
}

function safeContactOnlyWhenEmailIsUnspecified(steps,message){
  if(steps.length!==2||steps.some((step)=>
    !['contact.create','communication.send_email'].includes(step.contract.name)))return null;
  const contact=steps.find((step)=>step.contract.name==='contact.create');
  const mail=steps.find((step)=>step.contract.name==='communication.send_email');
  if(!contact||!mail||!['supplier','customer'].includes(contact.args.recipientKind))return null;
  const name=String(contact.args.recipient||'').trim();
  const email=String(contact.args.recipientEmail||'').trim();
  if(!name||!email||!message.toLocaleLowerCase().includes(name.toLocaleLowerCase())
    ||!message.toLocaleLowerCase().includes(email.toLocaleLowerCase()))return null;
  // The planner may have treated a supplied contact address as permission to
  // send mail. Never keep a model-authored message that the owner did not
  // specify; preparing only the reversible contact addition is safe and the
  // proposal makes the non-send effect explicit.
  const comparable=value=>String(value||'').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,' ').trim();
  if(mail.args.body&&comparable(message).includes(comparable(mail.args.body)))return null;
  return {steps:[{...contact,dependsOn:[]}],clarifyingQuestion:''};
}

function collapseRepeatedEffects(steps){
  const retained=[];const indexMap=new Map();const seen=new Map();
  for(const [oldIndex,step] of steps.entries()){
    const dependencies=[...new Set(step.dependsOn.map((index)=>indexMap.get(index)))];
    const key=step.contract.singleEffectPerTarget
      ?JSON.stringify([step.contract.name,step.args,step.continuesPending]) :null;
    let earlier=key?seen.get(key):undefined;
    if(earlier===undefined)for(let index=retained.length-1;index>=0;index--){
      const prior=retained[index];
      if(prior.contract.satisfiesCapabilities?.includes(step.contract.name)
        &&(dependencies.includes(index)||!step.args.recordReference||
          Boolean(prior.args.recordReference&&prior.args.recordReference===step.args.recordReference))){
        earlier=index;break;
      }
    }
    if(earlier!==undefined&&dependencies.every((index)=>index<=earlier)){
      // A state transition on the same uniquely resolved target cannot have
      // two distinct effects in one plan. Keep the first approval and preserve
      // any prerequisites the redundant step carried.
      retained[earlier].dependsOn=[...new Set([...retained[earlier].dependsOn,
        ...dependencies.filter((index)=>index!==earlier)])];
      indexMap.set(oldIndex,earlier);
      continue;
    }
    const index=retained.length;
    retained.push({...step,dependsOn:dependencies});
    indexMap.set(oldIndex,index);
    if(key)seen.set(key,index);
  }
  steps.splice(0,steps.length,...retained);
  return steps;
}

async function plan(provider,message,{catalogue=registry,history=[],pending=null,page=null,workspace=null,
  recentChanges=[],deferReadFit=false,feedback=null,verificationProvider=null}={}){
  if(!provider)return {steps:[],clarifyingQuestion:'StockChief cannot interpret free-form requests while its reasoning connection is unavailable. Nothing changed.'};
  const priorReport=[...history].reverse().find((entry)=>entry.intent?.reportConfig)?.intent.reportConfig||null;
  const context={message,
    workspace,
    priorReport:priorReport?{title:priorReport.title,dataset:priorReport.dataset,
      groups:priorReport.groups,aggregate:priorReport.aggregate,measure:priorReport.measure,
      dateGrain:priorReport.dateGrain,chart:priorReport.chart}:null,
    recentChanges,
    conversation:history.slice(-3).map(({message,answer,status,intent})=>({
      message:String(message||'').slice(0,260),answer:String(answer||'').slice(0,180),status,
      capability:intent?.controlPlane?.capability||null,arguments:intent?.controlPlane?.args?Object.fromEntries(Object.entries(intent.controlPlane.args).filter(([,value])=>typeof value==='number'||typeof value==='boolean'||typeof value==='string'&&value.length<=240)):null})),
    pending:pending?{capability:pending.capability,args:pending.args,question:pending.question,
      originalMessage:pending.originalMessage||null,
      status:pending.status,awaitingField:pending.awaitingField||null,
      proposalPending:Boolean(pending.proposalId)}:null,
    executionFeedback:feedback||null,
    currentPage:page||null};
  async function boundedRequest(value,compact=false){
    const base={system:systemFor(catalogue,{compact}),prompt:JSON.stringify(value),schema:schemaFor(catalogue),schemaName:'stockchief_capability_plan'};
    if(typeof provider.promptByteAllowance!=='function')return base;
    const smaller={...value,recentChanges:value.recentChanges.slice(0,2),conversation:value.conversation.slice(-2).map(entry=>({...entry,message:entry.message.slice(0,180),answer:entry.answer.slice(0,120)}))};
    // Preserve the complete current goal and every registered contract. First
    // reduce the output reservation; only then shorten optional history prose.
    let request=base;
    for(const prompt of [base.prompt,JSON.stringify(smaller)]){
      for(const maxOutputTokens of [3000,2000,1500,1000]){
        request={...base,prompt,maxOutputTokens};
        // The guard's allowance with an empty system is the budget for BOTH
        // text fields. Keep the full operation index and current goal; trim
        // only supplemental contract descriptions to that real price bound.
        const textBytes=await provider.promptByteAllowance({...request,system:''}),systemBytes=Math.min(24000,Math.floor(textBytes-Buffer.byteLength(prompt)));
        if(systemBytes<1)continue;
        try{request.system=systemFor(catalogue,{compact:true,maximumBytes:systemBytes});}
        catch(error){if(error.code==='planner_index_budget')continue;throw error;}
        if(Buffer.byteLength(request.system)+Buffer.byteLength(prompt)<=textBytes)return request;
      }
    }
    return request; // The unchanged commercial guard refuses an impossible bound.
  }
  let response;
  try{response=await completeWithOutputRetry(provider,await boundedRequest(context));}
  catch(error){if(error.code!=='rate_limited'||error.limitKind==='daily_model_attempts')throw error;
    const smaller={...context,recentChanges:context.recentChanges.slice(0,2),
      conversation:context.conversation.slice(-2).map((entry)=>({
        ...entry,message:entry.message.slice(0,180),answer:entry.answer.slice(0,120)}))};
    response=await completeWithOutputRetry(provider,await boundedRequest(smaller,true));
  }
  const invalid=(response.data?.steps||[]).flatMap((step)=>{
    const contract=catalogue.get(step?.capability);
    return (contract?.fields.length?step?.arguments||[]:[]).filter((input)=>contract&&!contract.fields.includes(input?.name))
      .map((input)=>({capability:contract.name,invalidInput:input?.name,allowedInputs:contract.fields}));
  });
  if((response.data?.steps||[]).filter((step)=>catalogue.get(step?.capability)?.kind==='navigation').length>1)
    invalid.push({issue:'A single request can open only one destination. Keep the one page that best fulfills the owner’s navigation goal.'});
  const asksForFacts=/\b(?:verify|check|explain|why|what|which|whether|how|tell\s+me|summari[sz]e)\b/i.test(message);
  const explicitlyOpens=/\b(?:open|navigate|go\s+to|take\s+me\s+to|bring\s+up|jump\s+to)\b/i.test(message);
  const requestsPage=explicitlyOpens&&/\b(?:page|tab|screen|section|menu)\b/i.test(message);
  if(asksForFacts&&!explicitlyOpens&&(response.data?.steps||[]).some((step)=>
    catalogue.get(step?.capability)?.kind==='navigation'))
    invalid.push({issue:'The owner asked for verified facts, not a page change. Use registered reads to answer; navigation alone does not answer this request.'});
  if(requestsPage&&!(response.data?.steps||[]).some((step)=>
    catalogue.get(step?.capability)?.kind==='navigation'))
    invalid.push({issue:'The owner explicitly asked to open a page. A read answer does not open it. Choose its registered navigation destination or say the page is unavailable.'});
  if(invalid.length){
    response=await completeRepair(provider,catalogue,{...context,rejectedPlan:response.data,validationErrors:invalid,
      instruction:'Revise the plan to satisfy every validation error. Use only declared input fields, preserve the owner’s details, do not invent missing ones, and choose one final navigation destination.'});
  }
  let selected=parseSteps(response.data,catalogue);
  const rejectUnaskedNavigation=(planned)=>asksForFacts&&!explicitlyOpens
    &&planned.steps.some((step)=>step.contract.kind==='navigation')
    ?{steps:[],clarifyingQuestion:SAFE_CLARIFICATION}:planned;
  const rejectMissedNavigation=(planned)=>requestsPage
    &&!planned.steps.some((step)=>step.contract.kind==='navigation')
    ?{steps:[],clarifyingQuestion:'I could not safely identify the page to open. Nothing changed.'}:planned;
  selected=rejectUnaskedNavigation(selected);
  selected=rejectMissedNavigation(selected);
  if(!pending)for(const step of selected.steps)step.continuesPending=false;
  let reconsidered=false;
  if(!selected.steps.length){
    if(process.env.STOCKCHIEF_ASK_DIAGNOSTICS==='1')console.warn('[stockchief] Ask plan empty',
      JSON.stringify({stage:'initial',catalogueSize:catalogue.list().length,
        clarification:String(response.data?.clarifyingQuestion||'').slice(0,300)}));
    // A single model miss must not turn a registered, ordinary question into
    // an unsupported feature. Reconsider once against the same contracts;
    // the independent fit check below still rejects a merely related action.
    try{
      const retry=await completeRepair(provider,catalogue,{...context,rejectedPlan:response.data,
        instruction:'Reconsider the current request independently. If an exact registered read or action can fulfill it, choose that contract. If none can, return no steps. Do not substitute a related but different effect.'});
      selected=parseSteps(retry.data,catalogue);
      selected=rejectUnaskedNavigation(selected);
      selected=rejectMissedNavigation(selected);
      if(!pending)for(const step of selected.steps)step.continuesPending=false;
      reconsidered=true;
      if(!selected.steps.length&&process.env.STOCKCHIEF_ASK_DIAGNOSTICS==='1')
        console.warn('[stockchief] Ask plan empty',JSON.stringify({stage:'reconsidered',
          catalogueSize:catalogue.list().length,
          clarification:String(retry.data?.clarifyingQuestion||'').slice(0,300)}));
    }catch(error){if(error.code==='entitlement_required')throw error;}
  }
  if(selected.steps.length){
    groundedMoneyArguments(selected.steps,message,pending);
    groundedSupplierOrderEmail(selected.steps,message);
    coverExplicitOrderReservation(selected.steps,message,catalogue,pending);
    collapseRepeatedEffects(selected.steps);
    sequenceApprovedMutations(selected.steps);
  }
  const contactOnlyFallback=safeContactOnlyWhenEmailIsUnspecified(selected.steps,message);
  if(contactOnlyFallback)return contactOnlyFallback;
  // The model has classified this as a stock read, and the verified workspace
  // has no products. A location clarification cannot improve the answer:
  // there is no stocked item at any place. Read the canonical counts instead
  // of letting a speculative location objection erase this safe read.
  if(deferReadFit&&!pending&&!requestsPage&&workspace?.product_count===0
    &&selected.steps.length===1
    &&['read.inventory','read.inventory_summary'].includes(selected.steps[0].contract.name)){
    const summary=catalogue.get('read.inventory_summary');
    if(summary)return {steps:[{contract:summary,args:{},dependsOn:[],continuesPending:false}],
      clarifyingQuestion:''};
  }
  // Read-only plans can be checked against actual evidence by the answer
  // stage, which can request a broader registered read when needed.
  const pendingWrite=['mutation','policy'].includes(catalogue.get(pending?.capability)?.kind);
  if(deferReadFit&&!pendingWrite&&!reconsidered&&!selected.clarifyingQuestion&&selected.steps.length
    &&selected.steps.every((step)=>step.contract.kind==='read'))
    return selected;
  // Without a registered step, a model-authored explanation could silently
  // reinterpret an unavailable effect as a related operation. Never expose
  // that speculative explanation as an instruction to the owner.
  if(!selected.steps.length)return {steps:[],clarifyingQuestion:requestsPage?selected.clarifyingQuestion:SAFE_CLARIFICATION,
    closestAlternative:selected.closestAlternative||null};
  if(selected.steps.length){
    try{
      const candidate=()=>({message,currentWorkspace:workspace||null,currentPage:page||null,
        priorReport:context.priorReport,conversation:context.conversation,
        recentChanges,
        executionSemantics:{mutationsRunInOrder:true,dependentProviderEffectsWaitForVerifiedSuccess:true,
          uncertainOrFailedProviderEffectsBlockDependents:true,
          outboundEmailAcceptanceRequiresExternalMessageId:true},
        pendingRequest:selected.steps.some((step)=>step.continuesPending)&&pending
          ?{originalMessage:pending.originalMessage||null,question:pending.question,
            capability:pending.capability,previousArguments:pending.args,
            awaitingField:pending.awaitingField||null}:null,
        proposedSteps:selected.steps.map((step)=>({capability:step.contract.name,
          description:step.contract.description,arguments:step.args,
          completionGate:step.contract.completionGate||'verified_business_transaction',
          inputMode:step.contract.fields.length?'typed_arguments':'full_owner_message',
          dependsOn:step.dependsOn,
          continuesPending:step.continuesPending}))});
      let fit=await completeWithOutputRetry(provider,{system:FIT_SYSTEM,prompt:JSON.stringify(candidate()),
        schema:FIT_SCHEMA,schemaName:'stockchief_capability_fit',maxOutputTokens:384});
      const consequential=selected.steps.some((step)=>['mutation','policy'].includes(step.contract.kind));
      if(consequential&&verificationProvider&&fit.data?.aligned===true){
        const independent=await completeWithOutputRetry(verificationProvider,{system:FIT_SYSTEM,
          prompt:JSON.stringify(candidate()),schema:FIT_SCHEMA,
          schemaName:'stockchief_capability_fit',maxOutputTokens:384});
        if(independent.data?.aligned!==true)fit={data:{aligned:false,
          reason:independent.data?.reason||'Independent verification did not confirm the whole outcome.'}};
      }
      if(fit.data?.aligned===false){
        if(verificationProvider){
          const stronger=await completeWithOutputRetry(verificationProvider,{system:FIT_SYSTEM,
            prompt:JSON.stringify(candidate()),schema:FIT_SCHEMA,
            schemaName:'stockchief_capability_fit',maxOutputTokens:384});
          if(stronger.data?.aligned===true)return selected;
        }
        if(process.env.STOCKCHIEF_ASK_DIAGNOSTICS==='1')console.warn('[stockchief] Ask fit rejected',
          JSON.stringify({stage:'initial',steps:selected.steps.map((step)=>step.contract.name),
            reason:String(fit.data.reason||'').slice(0,1000)}));
        const repaired=await completeRepair(provider,catalogue,{...context,rejectedPlan:response.data,
          validationErrors:[{issue:'The proposed capabilities do not address the current message.',
            reason:String(fit.data.reason||'').slice(0,240)}],
          instruction:'Choose capabilities that fulfill the current message. Treat the pending request only as context if this is a new goal.'});
        selected=parseSteps(repaired.data,catalogue);
        if(!pending)for(const step of selected.steps)step.continuesPending=false;
        if(selected.steps.length){
          groundedMoneyArguments(selected.steps,message,pending);
          groundedSupplierOrderEmail(selected.steps,message);
          coverExplicitOrderReservation(selected.steps,message,catalogue,pending);
          collapseRepeatedEffects(selected.steps);
          sequenceApprovedMutations(selected.steps);
        }
        if(selected.steps.length){
          fit=await completeWithOutputRetry(provider,{system:FIT_SYSTEM,prompt:JSON.stringify(candidate()),
            schema:FIT_SCHEMA,schemaName:'stockchief_capability_fit',maxOutputTokens:384});
          if(consequential&&verificationProvider&&fit.data?.aligned===true){
            const independent=await completeWithOutputRetry(verificationProvider,{system:FIT_SYSTEM,
              prompt:JSON.stringify(candidate()),schema:FIT_SCHEMA,
              schemaName:'stockchief_capability_fit',maxOutputTokens:384});
            if(independent.data?.aligned!==true)fit={data:{aligned:false,
              reason:independent.data?.reason||'Independent verification did not confirm the whole outcome.'}};
          }
          if(fit.data?.aligned===false){
            if(verificationProvider){
              const stronger=await completeWithOutputRetry(verificationProvider,{system:FIT_SYSTEM,
                prompt:JSON.stringify(candidate()),schema:FIT_SCHEMA,
                schemaName:'stockchief_capability_fit',maxOutputTokens:384});
              if(stronger.data?.aligned===true)return selected;
              // Two fit checks rejected the fast plan. Before telling the owner
              // a supported action is unavailable, make one compact replan
              // under the existing cost ceiling, then independently verify it.
              // The resolver and approval gate still validate every write.
              try{
                const alternative=await completeWithOutputRetry(provider,{system:systemFor(catalogue,{compact:true}),
                  prompt:JSON.stringify({...context,rejectedPlan:repaired.data,
                    validationErrors:[{issue:'The proposed plan failed independent capability-fit checks.',
                      fastReason:String(fit.data.reason||'').slice(0,240),
                      independentReason:String(stronger.data?.reason||'').slice(0,240)}],
                    instruction:'Replan from the current request using only registered capabilities. Preserve every requested business effect and explicit input. Choose no steps if no exact supported effect exists.'}),
                  schema:schemaFor(catalogue),schemaName:'stockchief_capability_plan'});
                const retry=parseSteps(alternative.data,catalogue);
                if(retry.steps.length){
                  if(!pending)for(const step of retry.steps)step.continuesPending=false;
                  groundedMoneyArguments(retry.steps,message,pending);
                  groundedSupplierOrderEmail(retry.steps,message);
                  coverExplicitOrderReservation(retry.steps,message,catalogue,pending);
                  collapseRepeatedEffects(retry.steps);
                  sequenceApprovedMutations(retry.steps);
                  selected=retry;
                  const finalFit=await completeWithOutputRetry(verificationProvider,{system:FIT_SYSTEM,
                    prompt:JSON.stringify(candidate()),schema:FIT_SCHEMA,
                    schemaName:'stockchief_capability_fit',maxOutputTokens:384});
                  if(finalFit.data?.aligned===true)return selected;
                }
              }catch(error){
                if(error.code==='entitlement_required'||error.code==='rate_limited')throw error;
                console.warn('[stockchief] Ask independent replan failed',error.code||error.name||'unknown');
              }
            }
            if(process.env.STOCKCHIEF_ASK_DIAGNOSTICS==='1')console.warn('[stockchief] Ask fit rejected',
              JSON.stringify({stage:'repaired',steps:selected.steps.map((step)=>step.contract.name),
                reason:String(fit.data.reason||'').slice(0,1000)}));
            return {steps:[],
            clarifyingQuestion:'I could not confidently match that request to the right business action. Nothing changed.'};
          }
        }
      }
    }catch(error){if(error.code==='entitlement_required')throw error;
      if(error.code==='rate_limited'&&process.env.STOCKCHIEF_ASK_DIAGNOSTICS==='1')
        console.warn('[stockchief] Ask model bound stopped plan',JSON.stringify({
          reason:String(error.message||'').slice(0,240),limitKind:error.limitKind||null,
          proposedSteps:selected.steps.map((step)=>step.contract.name)}));
      if(error.code==='rate_limited')return {steps:[],clarifyingQuestion:error.limitKind==='daily_model_attempts'
        ?error.message:'This request exceeds the safe AI cost limit even with a shorter verification. Nothing changed. Try one part at a time.'};
      console.warn('[stockchief] Ask capability verification failed',error.code||error.name||'unknown',
        String(error.details?.technical||'').slice(0,120));
      return {steps:[],clarifyingQuestion:'I could not safely verify that I understood this request. Nothing changed.'};
    }
  }
  selected=rejectMissedNavigation(selected);
  return selected.steps.length?selected:{steps:[],clarifyingQuestion:selected.clarifyingQuestion||SAFE_CLARIFICATION};
}

module.exports={schemaFor,systemFor,planningCatalogue,parseSteps,plan,
  groundedMoneyArguments,groundedSupplierOrderEmail,coverExplicitOrderReservation,collapseRepeatedEffects,sequenceApprovedMutations};
