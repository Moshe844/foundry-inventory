'use strict';

const { newId,nowIso }=require('../lib/util');
const { ValidationError,NotFoundError,InvariantError }=require('../domain/errors');
const providerRegistry=require('./index');
const providerEffects=require('../operations/postgres-provider-effects');
const workflows=require('../operations/postgres-business-workflows');
const customerReturns=require('../operations/postgres-returns');

function scopedDatabase(client){return {query:(statement,values=[])=>client.query(statement,values),
  transaction:(operation)=>operation(client)};}

function hydrate(row){if(!row)return null;return {id:row.id,workspaceId:row.workspace_id,invoiceId:row.invoice_id,
  salesOrderId:row.sales_order_id,customerId:row.customer_id,provider:row.provider,purpose:row.purpose,
  amountMinor:Number(row.amount_minor),paidMinor:Number(row.paid_minor),currency:row.currency,status:row.status,
  externalCustomerId:row.external_customer_id,externalInvoiceId:row.external_invoice_id,hostedUrl:row.hosted_url,
  lastError:row.last_error,createdAt:row.created_at,updatedAt:row.updated_at,openedAt:row.opened_at,paidAt:row.paid_at};}

async function accountFor(database,workspaceId,provider='stripe',{refund=false}={}){
  const row=(await database.query(`SELECT p.*,c.config AS connector_config,c.status AS connector_status,c.paused_at AS connector_paused_at FROM payment_connect_accounts p LEFT JOIN workspace_connectors c ON c.id=p.connector_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=$1 AND p.provider=$2`,[workspaceId,provider])).rows[0]||null;
  if(!row)throw new ValidationError('Connect this inventory’s own payment account before asking a customer to pay online.');
  if(provider==='stripe'&&require('./stripe-live-qualification').production()){
    const q=require('./stripe-live-qualification'),proof=require('../connections/synchronization-policy').object(row.connector_config).stripeConnectEvidence;
    if(Number(row.livemode)!==1||!q.valid(proof,row.provider_account_id))throw new ValidationError('Review this inventory’s live Stripe connection before requesting a payment.');
    if(!refund&&(!q.allowed(workspaceId)||row.connector_status!=='connected'||row.connector_paused_at))throw new ValidationError('New Stripe payment requests are paused for this inventory. Existing records are kept.');
  }
  if(!refund&&Number(row.charges_enabled)!==1)throw new ValidationError('The connected payment account is not approved to take customer payments yet.');
  return row;
}

async function providerContext(account,options={},database=null){
  if(typeof options.accountContext==='function')return options.accountContext(account);
  if(account.provider==='cardknox')return require('./postgres-cardknox').context(database,account);
  if(account.provider!=='stripe')return {workspaceId:account.workspace_id,providerAccountId:account.provider_account_id};
  const secretKey=process.env.STRIPE_SECRET_KEY;
  if(!secretKey)throw new ValidationError('Stripe collection is not configured on this StockChief installation.');
  if(require('./stripe-live-qualification').production()){
    const current=await require('./connect').readStandardAccount(account.provider_account_id,secretKey);
    require('./stripe-live-qualification').evidence(current,{accountId:account.provider_account_id,liveMode:Number(account.livemode)===1});
  }
  return {workspaceId:account.workspace_id,stripeSecretKey:secretKey,stripeAccountId:account.provider_account_id};
}

async function listForOrder(database,workspaceId,orderId){const result=await database.query(`SELECT request.*,
    effect.status AS effect_status,effect.error_message AS effect_error_message
  FROM payment_requests request LEFT JOIN stockchief_runtime.provider_effects effect
    ON effect.workspace_id=request.workspace_id AND effect.kind='payment.request.create'
    AND effect.payload->>'requestId'=request.id
  WHERE request.workspace_id=$1 AND request.sales_order_id=$2
  ORDER BY request.created_at DESC,request.id DESC`,[workspaceId,orderId]);
  return result.rows.map((row)=>({...hydrate(row),effectStatus:row.effect_status,effectErrorMessage:row.effect_error_message}));}

async function get(database,workspaceId,id){const row=(await database.query(
  'SELECT * FROM payment_requests WHERE workspace_id=$1 AND id=$2',[workspaceId,id])).rows[0];
  if(!row)throw new NotFoundError('That payment request was not found.');return hydrate(row);}

async function sourcePaymentAuthority(database,workspaceId,orderId){
  const row=(await database.query(`SELECT c.provider_account_id,m.external_id FROM connection_mappings m
    JOIN workspace_connectors c ON c.workspace_id=m.workspace_id AND c.id=m.connector_id
    WHERE m.workspace_id=$1 AND m.entity_type='sales_order' AND m.foundry_record_id=$2
      AND c.provider_type='shopify' LIMIT 1`,[workspaceId,orderId])).rows[0];
  if(!row)return null;
  const shop=String(row.provider_account_id||''),externalId=String(row.external_id||'').split('/').at(-1);
  return {provider:'shopify',message:'Collect this Shopify order’s payment in Shopify. StockChief keeps the order linked to its original checkout.',
    url:/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)&&/^\d+$/.test(externalId)?'https://'+shop+'/admin/orders/'+externalId:null};
}
async function assertPaymentRequestAllowed(database,workspaceId,orderId){
  const source=await sourcePaymentAuthority(database,workspaceId,orderId);
  if(source)throw new ValidationError(source.message);
}

async function queueRequest(database,ctx,orderId,input={}){
  const providerName=String(input.provider||'stripe').toLowerCase();
  const purpose=['DEPOSIT','BALANCE','FULL'].includes(input.purpose)?input.purpose:'BALANCE';
  return database.transaction(async(client)=>{
    const actor=(await client.query('SELECT id FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
    if(!actor)throw new ValidationError('The acting user does not belong to this inventory.');
    const order=(await client.query(`SELECT orders.*,customer.name AS customer_name,customer.email AS customer_email
      FROM sales_orders orders JOIN customers customer ON customer.id=orders.customer_id
      WHERE orders.workspace_id=$1 AND orders.id=$2 FOR UPDATE OF orders`,[ctx.workspaceId,orderId])).rows[0];
    if(!order)throw new NotFoundError('That sales order was not found.');
    await assertPaymentRequestAllowed(client,ctx.workspaceId,orderId);
    if(!order.customer_email)throw new ValidationError(`${order.customer_name} needs an email address before StockChief can prepare a payment link.`);
    const invoice=purpose==='DEPOSIT'?null:(await client.query(`SELECT * FROM accounting_customer_invoices
      WHERE workspace_id=$1 AND sales_order_id=$2 AND status IN ('OPEN','PARTIALLY_PAID')
      AND ($3::text IS NULL OR id=$3) ORDER BY issue_date DESC,id DESC LIMIT 1 FOR UPDATE`,
    [ctx.workspaceId,orderId,input.invoiceId||null])).rows[0];
    if(purpose!=='DEPOSIT'&&!invoice)throw new ValidationError('This order has no open customer invoice to collect. Fulfill the goods first or request an agreed deposit.');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [`payment-request:${ctx.workspaceId}:${providerName}:${invoice?.id||orderId}:${purpose}`]);
    const account=(await client.query(`SELECT * FROM payment_connect_accounts
      WHERE workspace_id=$1 AND provider=$2 FOR UPDATE`,[ctx.workspaceId,providerName])).rows[0];
    if(!account)throw new ValidationError('Connect this inventory’s own payment account before asking a customer to pay online.');
    if(providerName==='stripe'&&require('./stripe-live-qualification').production())await accountFor(scopedDatabase(client),ctx.workspaceId,providerName);
    if(Number(account.charges_enabled)!==1)throw new ValidationError('The connected payment account is not approved to take customer payments yet.');
    if(providerName==='cardknox'&&!require('./postgres-cardknox').enabled(account))throw new ValidationError('Sola customer payments have not been activated on this installation.');
    const other=(await client.query(`SELECT provider FROM payment_requests WHERE workspace_id=$1 AND sales_order_id=$2
      AND invoice_id IS NOT DISTINCT FROM $3 AND purpose=$4 AND provider<>$5 AND status IN ('PENDING','OPEN','REVIEW') LIMIT 1`,
      [ctx.workspaceId,orderId,invoice?.id||null,purpose,providerName])).rows[0];
    if(other)throw new ValidationError('An active payment request already exists with '+other.provider+'. Resolve that request before switching gateways.');
    const prior=(await client.query(`SELECT * FROM payment_requests WHERE workspace_id=$1 AND provider=$2
      AND invoice_id IS NOT DISTINCT FROM $3 AND sales_order_id=$4 AND purpose=$5
      AND status IN ('PENDING','OPEN','REVIEW') ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,
    [ctx.workspaceId,providerName,invoice?.id||null,orderId,purpose])).rows[0];
    if(prior){const effect=(await client.query(`SELECT id FROM stockchief_runtime.provider_effects
        WHERE workspace_id=$1 AND kind='payment.request.create' AND payload->>'requestId'=$2
        ORDER BY created_at DESC LIMIT 1`,[ctx.workspaceId,prior.id])).rows[0];
      return {request:hydrate(prior),effectId:effect?.id||null,queued:prior.status==='PENDING',replayed:true};}
    let amountMinor=Number(invoice?.balance_minor||0);let currency=invoice?.currency||order.currency;
    if(purpose==='DEPOSIT'){
      const agreements=require('../sales/customer-commercial-terms');
      const {terms}=await agreements.forOrder(client,ctx.workspaceId,order);
      if(!terms||terms.kind!=='DEPOSIT')throw new ValidationError('This customer has no agreed deposit terms. Set the terms before requesting money.');
      const lines=order.pricing_total_minor==null?(await client.query(`SELECT quantity_ordered,unit_price_minor FROM sales_order_lines
        WHERE workspace_id=$1 AND sales_order_id=$2`,[ctx.workspaceId,orderId])).rows:[];
      const total=require('../sales/order-total').orderTotalMinor(order,lines);
      amountMinor=(await agreements.position(client,ctx.workspaceId,order,total,terms)).depositDue;
      if(amountMinor===0)throw new ValidationError('The agreed deposit has already been received for this order.');
    }
    if(!Number.isSafeInteger(amountMinor)||amountMinor<=0)throw new ValidationError('This invoice has no positive balance to collect.');
    const requestId=newId('payreq');const at=nowIso();
    await client.query(`INSERT INTO payment_requests
      (id,workspace_id,invoice_id,sales_order_id,customer_id,provider,purpose,amount_minor,currency,status,
       created_by_user_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING',$10,$11,$11)`,[requestId,ctx.workspaceId,invoice?.id||null,
      orderId,order.customer_id,providerName,purpose,amountMinor,currency,ctx.actorId,at]);
    const queued=await providerEffects.enqueueInTransaction(client,{workspaceId:ctx.workspaceId,
      kind:'payment.request.create',provider:providerName,aggregateType:'payment_request',aggregateId:requestId,
      idempotencyKey:`payment-request:${requestId}`,requestedByUserId:ctx.actorId,
      payload:{requestId,orderId,invoiceId:invoice?.id||null,actorId:ctx.actorId},priority:10,maxAttempts:12});
    return {request:hydrate((await client.query('SELECT * FROM payment_requests WHERE id=$1',[requestId])).rows[0]),
      effectId:queued.effect.id,queued:true,replayed:false};
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function executeRequestEffect(database,workspaceId,effectId,options={}){
  const claimed=await providerEffects.claim(database,workspaceId,effectId);
  if(claimed.replayed)return {request:await get(database,workspaceId,claimed.effect.aggregateId),replayed:true};
  const effect=claimed.effect;const input=effect.payload;let providerCalled=false;
  try{
    const request=(await database.query(`SELECT request.*,customer.name AS customer_name,customer.email AS customer_email,
        orders.order_number,invoice.invoice_number,invoice.due_date
      FROM payment_requests request JOIN customers customer ON customer.id=request.customer_id
      JOIN sales_orders orders ON orders.id=request.sales_order_id
      LEFT JOIN accounting_customer_invoices invoice ON invoice.id=request.invoice_id
      WHERE request.workspace_id=$1 AND request.id=$2`,[workspaceId,input.requestId])).rows[0];
    if(!request||request.status!=='PENDING')throw Object.assign(new ValidationError('That payment request is no longer pending.'),
      {code:'payment_request_not_pending',status:409});
    await assertPaymentRequestAllowed(database,workspaceId,request.sales_order_id);
    const account=await accountFor(database,workspaceId,effect.provider);
    const provider=options.provider||providerRegistry.get(effect.provider);
    const ctx=await providerContext(account,options,database);
    const previous=(await database.query(`SELECT external_customer_id FROM payment_requests
      WHERE workspace_id=$1 AND customer_id=$2 AND provider=$3 AND external_customer_id IS NOT NULL
      ORDER BY created_at DESC,id DESC LIMIT 1`,[workspaceId,request.customer_id,effect.provider])).rows[0];
    providerCalled=true;
    const operations=require('../commercial/operations');
    let externalCustomerId=previous?.external_customer_id;
    const created=await operations.run(database,workspaceId,{capability:'payments.customer',key:effect.idempotencyKey,
      provider:effect.provider,operation:'invoice_create'},async()=>{
      // The prerequisite customer and hosted invoice form one requested
      // business action. Reserve once before either provider call.
      if(!externalCustomerId){externalCustomerId=(await provider.createCustomer(ctx,{name:request.customer_name,email:request.customer_email,idempotencyKey:effect.idempotencyKey+':customer'}))?.externalCustomerId;
        if(!externalCustomerId)throw Object.assign(new ValidationError('The payment provider did not confirm the customer record.'),{providerOutcomeUncertain:true});}
      // Preserve verified intermediate identity across reconciliation/retries.
      await database.query(`UPDATE payment_requests SET external_customer_id=$3 WHERE workspace_id=$1 AND id=$2 AND external_customer_id IS NULL`,[workspaceId,request.id,externalCustomerId]);
      const result=await provider.createInvoice(ctx,{externalCustomerId,attemptId:request.id,
      amountMinor:Number(request.amount_minor),currency:request.currency,
      description:request.purpose==='DEPOSIT'?`Deposit for ${request.order_number}`:request.order_number,
      reference:request.invoice_number||`${request.order_number}-deposit`,dueDate:request.due_date||null,
      idempotencyKey:effect.idempotencyKey});
      if(!result?.externalInvoiceId||!result?.hostedUrl)throw Object.assign(
      new ValidationError('The payment provider did not confirm a hosted payment page. Nothing was sent to the customer.'),
      {code:'payment_hosted_page_missing',status:422,providerOutcomeUncertain:true});
      return result;});
    await providerEffects.succeed(database,workspaceId,effectId,effect.claimToken,{providerReference:{
      customerId:externalCustomerId,invoiceId:created.externalInvoiceId},result:{hostedUrl:created.hostedUrl},
    apply:async(client)=>{const at=nowIso();await client.query(`UPDATE payment_requests SET status='OPEN',
      external_customer_id=$3,external_invoice_id=$4,hosted_url=$5,last_error=NULL,opened_at=$6,updated_at=$6
      WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,[workspaceId,request.id,externalCustomerId,
      created.externalInvoiceId,created.hostedUrl,at]);}});
    return {request:await get(database,workspaceId,input.requestId),replayed:false};
  }catch(error){const ambiguous=providerCalled&&!providerEffects.definiteFailure(error);
    await providerEffects.finishError(database,workspaceId,effectId,effect.claimToken,error,{ambiguous,
      apply:(client)=>client.query(`UPDATE payment_requests SET status=$3,last_error=$4,updated_at=$5
        WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,[workspaceId,input.requestId,
        ambiguous?'REVIEW':'FAILED',String(error.message||'Payment provider failed.').slice(0,500),nowIso()])});
    throw Object.assign(error,{code:ambiguous?'payment_request_ambiguous':(error.code||'payment_request_failed'),retryable:false});
  }
}

async function receiveVerifiedEvent(database,workspaceId,providerName,event,options={}){
  const provider=options.provider||providerRegistry.get(providerName);
  const externalEventId=String(event?.id||'').trim();
  if(!externalEventId)throw new ValidationError('That payment event has no stable identity.');
  const read=providerRegistry.normalise(provider.readEvent(event));
  return database.transaction(async(client)=>{
    const prior=(await client.query(`SELECT outcome,payment_id FROM payment_provider_events
      WHERE workspace_id=$1 AND provider=$2 AND external_event_id=$3`,[workspaceId,providerName,externalEventId])).rows[0];
    if(prior)return {applied:false,replayed:true,outcome:prior.outcome,paymentId:prior.payment_id};
    let request=read.externalInvoiceId?(await client.query(`SELECT * FROM payment_requests
      WHERE workspace_id=$1 AND provider=$2 AND external_invoice_id=$3 FOR UPDATE`,
    [workspaceId,providerName,read.externalInvoiceId])).rows[0]:null;
    // Some refund events identify the original payment rather than an invoice.
    // Only a unique, already-verified receipt in this merchant's workspace may
    // supply the missing association. This never creates a refund posting.
    if(!request&&read.kind==='REFUNDED'&&read.externalPaymentId){
      const matches=(await client.query(`SELECT DISTINCT r.* FROM payment_requests r
        JOIN payment_provider_events e ON e.workspace_id=r.workspace_id AND e.request_id=r.id AND e.provider=r.provider
        WHERE r.workspace_id=$1 AND r.provider=$2 AND e.external_payment_id=$3 AND e.payment_id IS NOT NULL LIMIT 2`,
        [workspaceId,providerName,read.externalPaymentId])).rows;
      if(matches.length===1)request=matches[0];
    }
    const eventId=newId('payevt');const at=nowIso();
    await client.query(`INSERT INTO payment_provider_events
      (id,workspace_id,provider,external_event_id,event_type,payload,request_id,external_payment_id,received_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[eventId,workspaceId,providerName,externalEventId,read.kind,
      JSON.stringify(event||{}),request?.id||null,read.externalPaymentId||null,at]);
    const costScope=await require('../commercial/entitlements').ownerScopeForWorkspace(client,workspaceId);
    await require('../commercial/control-service').recordCost(client,costScope,{provider:providerName,
      operation:'payment_webhook_reconciliation',unit:'event',quantity:1,providerVersion:'verified-webhook-v1',
      idempotencyKey:`payment-webhook:${providerName}:${workspaceId}:${externalEventId}`,
      ...(providerName==='stripe'?{amountMinor:0,costBasis:'NO_EXTRA_STRIPE_WEBHOOK_PROCESSING_FEE',costConfidence:'HIGH',costSource:'Local verified payment reconciliation; API requests and shared resource costs are recorded separately'}:{}),
      ...(providerName==='cardknox'?{amountMinor:0,costBasis:'NO_EXTRA_CARDKNOX_LOCAL_RECONCILIATION_FEE',costConfidence:'HIGH',costSource:'Local reconciliation of an already verified Sola response; no provider request. API attempts, merchant processing fees and shared infrastructure remain separate.'}:{}),
      detail:{essentialReconciliation:true,customerUsageExempt:true}});
    const finish=async(outcome,paymentId=null)=>{await client.query(`UPDATE payment_provider_events SET outcome=$2,
      payment_id=$3,processed_at=$4 WHERE id=$1`,[eventId,outcome,paymentId,nowIso()]);
      return {applied:Boolean(paymentId),replayed:false,outcome,paymentId,requestId:request?.id||null};};
    const stripeEventType=String(event.type||'').replace(/^v\d+\./,'');
    if(providerName==='stripe'&&await require('./stripe-return-refunds').queueEvent(scopedDatabase(client),workspaceId,event))return finish('Queued verification of the original Stripe refund. No new refund was sent.');
    if(providerName==='stripe'&&['account.updated','account.application.deauthorized'].includes(stripeEventType)){
      const account=(await client.query("SELECT p.*,c.config FROM payment_connect_accounts p JOIN workspace_connectors c ON c.id=p.connector_id AND c.workspace_id=p.workspace_id WHERE p.workspace_id=$1 AND p.provider='stripe' AND p.provider_account_id=$2 FOR UPDATE OF p,c",[workspaceId,event.account])).rows[0];
      if(!account)return finish('The merchant connection changed; no account state was replaced.');
      const config=require('../connections/synchronization-policy').object(account.config),created=Number(event.created);
      if(!Number.isSafeInteger(created)||created<0)throw new ValidationError('The Stripe account event needs its provider timestamp.');
      if(created<Number(config.stripeConnectLastEventCreated||0))return finish('An older Stripe account update was retained without replacing the current state.');
      const revoke=stripeEventType==='account.application.deauthorized';
      if(!revoke&&config.stripeConnectRevoked===true)return finish('Stripe authorization remains revoked until the owner reconnects.');
      let proof=null;
      if(!revoke){try{proof=require('./stripe-live-qualification').evidence(event.data?.object,{accountId:event.account,liveMode:event.livemode===true,verifiedEvent:true});}catch{}}
      const ready=!revoke&&Boolean(proof)&&require('./connect').canTakeCharges(event.data.object);
      await client.query("UPDATE payment_connect_accounts SET charges_enabled=$3,checked_at=$4,updated_at=$4 WHERE workspace_id=$1 AND provider='stripe' AND provider_account_id=$2",[workspaceId,event.account,ready?1:0,at]);
      const changed={stripeConnectLastEventCreated:created,...(proof?{stripeConnectEvidence:proof}:{}),...(revoke?{stripeConnectRevoked:true}:{})};
      await client.query("UPDATE workspace_connectors SET config=(config::jsonb||$3::jsonb)::text,status=$4,setup_status=$5,last_error=$6,updated_at=$7 WHERE workspace_id=$1 AND id=$2",[workspaceId,account.connector_id,JSON.stringify(changed),revoke||!proof?'error':'connected',revoke||!proof?'REAUTHORIZATION_REQUIRED':'CONNECTED',revoke?'Stripe authorization was revoked. Reconnect this business account to restore payment requests.':!proof?'Review this merchant account’s Stripe permissions and payment setup.':null,at]);
      return finish(revoke?'Stripe authorization revoked; payment history preserved.':proof?'Stripe merchant account status updated.':'Stripe merchant needs review before new payment requests.');
    }
    if(read.kind==='IGNORED')return finish(read.reason||'Nothing StockChief acts on.');
    if(!request)return finish('No payment request in this inventory matches that provider invoice.');
    if(read.kind==='FAILED'){await client.query(`UPDATE payment_requests SET last_error=$2,updated_at=$3 WHERE id=$1`,
      [request.id,read.reason||'The customer payment failed.',at]);return finish(read.reason||'The customer payment failed.');}
    if(read.kind==='REFUNDED')return finish('A refund was reported. StockChief recorded the evidence but did not invent a refund posting.');
    const cumulative=Number(read.amountMinor);
    if(!Number.isSafeInteger(cumulative)||cumulative<=0)return finish('The provider reported no positive paid amount. Nothing was posted.');
    const delta=cumulative-Number(request.paid_minor||0);
    if(delta<=0)return finish(`The provider reported ${cumulative} minor units paid, which StockChief already recorded.`);
    if(cumulative>Number(request.amount_minor)){const message='The provider reported more money than StockChief requested. Nothing was posted automatically.';
      await client.query(`UPDATE payment_requests SET status='REVIEW',last_error=$2,updated_at=$3 WHERE id=$1`,[request.id,message,at]);
      return finish(message);}
    const paymentInput={customerId:request.customer_id,customerInvoiceId:request.invoice_id,
      salesOrderId:request.sales_order_id,amountMinor:delta,paymentDate:(read.paidAt||at).slice(0,10),
      currency:read.currency||request.currency,method:read.method||providerName,
      reference:read.externalPaymentId||externalEventId,sourceKey:providerReceiptKey(providerName,request.id,cumulative),
      idempotencyKey:`provider-payment:${providerName}:${request.id}:${cumulative}`};
    const receipt=await (request.purpose==='DEPOSIT'?workflows.recordCustomerDeposit:workflows.recordCustomerPayment)(scopedDatabase(client),{
      workspaceId,actorId:null,systemSource:'payment_provider',providerEventId:eventId,providerRequestId:request.id,
    },paymentInput);
    const paidMinor=Number(request.paid_minor||0)+delta;const status=paidMinor>=Number(request.amount_minor)?'PAID':'OPEN';
    await client.query(`UPDATE payment_requests SET paid_minor=$2,status=$3,paid_at=CASE WHEN $3='PAID' THEN $4 ELSE paid_at END,
      last_error=NULL,updated_at=$4 WHERE id=$1`,[request.id,paidMinor,status,at]);
    if(!read.externalPaymentId)await require('./postgres-provenance').queue(scopedDatabase(client),{...request,paid_minor:paidMinor});
    return finish(`Recorded ${delta} minor units through the canonical customer-payment journal.`,receipt.paymentId);
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

function parseJson(value,fallback={}){if(value&&typeof value==='object')return value;
  try{return JSON.parse(value||JSON.stringify(fallback));}catch{return fallback;}}

async function queueCustomerReturnRefund(database,ctx,customerReturnId,input={}){
  const requestedProvider=input.provider?String(input.provider).toLowerCase():null;
  return database.transaction(async(client)=>{
    const actor=(await client.query('SELECT id FROM users WHERE workspace_id=$1 AND id=$2',
      [ctx.workspaceId,ctx.actorId])).rows[0];
    if(!actor)throw new ValidationError('The acting user does not belong to this inventory.');
    const row=(await client.query(`SELECT r.*,so.customer_id,so.currency
      FROM customer_returns r JOIN sales_orders so ON so.id=r.sales_order_id AND so.workspace_id=r.workspace_id
      WHERE r.workspace_id=$1 AND r.id=$2 FOR UPDATE OF r`,[ctx.workspaceId,customerReturnId])).rows[0];
    if(!row)throw new NotFoundError('That customer return was not found.');
    if(row.resolution!=='REFUND'||row.status!=='AWAITING_REFUND')throw new ValidationError('This return is not waiting for a refund.');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [`payment-refund:${ctx.workspaceId}:${customerReturnId}`]);
    if((await client.query('SELECT 1 FROM stockchief_runtime.agent_return_refund_plans WHERE workspace_id=$1 AND customer_return_id=$2',
      [ctx.workspaceId,customerReturnId])).rows.length)throw new ValidationError('Use the already approved refund and its original payment breakdown.');
    const prior=(await client.query(`SELECT * FROM payment_refund_requests
      WHERE workspace_id=$1 AND customer_return_id=$2 FOR UPDATE`,[ctx.workspaceId,customerReturnId])).rows[0];
    if(prior){const effect=(await client.query(`SELECT id FROM stockchief_runtime.provider_effects
        WHERE workspace_id=$1 AND kind='payment.refund.create' AND aggregate_id=$2
        ORDER BY created_at DESC LIMIT 1`,[ctx.workspaceId,customerReturnId])).rows[0];
      return {refund:prior,effectId:effect?.id||null,queued:prior.status==='PENDING',replayed:true};}
    const lines=(await client.query(`SELECT rl.tracking_evidence,sol.unit_price_minor
      FROM customer_return_lines rl JOIN sales_order_lines sol ON sol.id=rl.sales_order_line_id
      WHERE rl.workspace_id=$1 AND rl.customer_return_id=$2`,[ctx.workspaceId,customerReturnId])).rows;
    let amountMinor=lines.reduce((sum,line)=>sum+(parseJson(line.tracking_evidence).costAllocations||[])
      .reduce((lineSum,allocation)=>lineSum+(allocation.revenueMinor??Number(allocation.quantity)*Number(line.unit_price_minor))+(allocation.taxMinor||0),0),0);
    if(row.receipt_credit_policy==='RECEIPT_CREDIT_V1'){const credits=await require('../operations/postgres-return-credits').read(client,ctx.workspaceId,customerReturnId);amountMinor=credits.reduce((sum,c)=>sum+Number(c.cash_due_minor)-Number(c.cash_refunded_minor),0);if(amountMinor===0)return {queued:false,replayed:false,noProviderPayment:true,amountMinor:0};}
    if(!Number.isSafeInteger(amountMinor)||amountMinor<=0)throw new ValidationError('This return has no verified amount to refund.');
    const paid=(await client.query(`SELECT request.id AS payment_request_id,request.paid_minor,request.currency,request.provider,
        event.external_payment_id,
        COALESCE((SELECT SUM(refund.amount_minor) FROM payment_refund_requests refund
          WHERE refund.workspace_id=request.workspace_id AND refund.payment_request_id=request.id
            AND refund.status IN ('PENDING','REVIEW','SUCCEEDED')),0)::bigint AS refunded_minor
      FROM payment_requests request JOIN LATERAL (
        SELECT external_payment_id FROM payment_provider_events event
        WHERE event.workspace_id=request.workspace_id AND event.request_id=request.id
          AND event.payment_id IS NOT NULL AND event.external_payment_id IS NOT NULL
        ORDER BY event.processed_at DESC,event.received_at DESC LIMIT 1) event ON true
      WHERE request.workspace_id=$1 AND request.sales_order_id=$2 AND ($3::text IS NULL OR request.provider=$3)
        AND request.paid_minor>0 ORDER BY request.paid_at DESC,request.created_at DESC FOR UPDATE OF request`,
    [ctx.workspaceId,row.sales_order_id,requestedProvider])).rows.find((candidate)=>
      Number(candidate.paid_minor)-Number(candidate.refunded_minor)>=amountMinor);
    if(!paid){
      // Imported Shopify payments are connector observations, not necessarily
      // StockChief payment requests. Their absence cannot authorize an offline
      // cash settlement of an order owned by Shopify's original processor.
      const source=await sourcePaymentAuthority(client,ctx.workspaceId,row.sales_order_id);
      if(source)throw new ValidationError('Open this order in Shopify and refund through its original payment processor. No cash refund was recorded in StockChief.',
        {provider:source.provider,url:source.url});
      const original=(await client.query('SELECT 1 FROM payment_requests WHERE workspace_id=$1 AND sales_order_id=$2 AND paid_minor>0 LIMIT 1',[ctx.workspaceId,row.sales_order_id])).rows[0];
      if(original)throw new ValidationError('The original provider payments need review before this refund. A cash refund will not be substituted.');
      return {queued:false,replayed:false,noProviderPayment:true,amountMinor};}
    const providerName=paid.provider;
    await require('../commercial/enforcement').workspace(client,ctx.workspaceId,'payments.customer');
    await accountFor(scopedDatabase(client),ctx.workspaceId,providerName,{refund:true});
    const id=newId('payrefund');const at=nowIso();
    await client.query(`INSERT INTO payment_refund_requests
      (id,workspace_id,customer_return_id,payment_request_id,provider,amount_minor,currency,
       external_payment_id,status,created_by_user_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$10)`,
    [id,ctx.workspaceId,customerReturnId,paid.payment_request_id,providerName,amountMinor,
      paid.currency,paid.external_payment_id,ctx.actorId,at]);
    const queued=await providerEffects.enqueueInTransaction(client,{workspaceId:ctx.workspaceId,
      kind:'payment.refund.create',provider:providerName,aggregateType:'customer_return',aggregateId:customerReturnId,
      idempotencyKey:`payment-refund:${customerReturnId}`,requestedByUserId:ctx.actorId,
      payload:{refundRequestId:id,customerReturnId,actorId:ctx.actorId},priority:5,maxAttempts:12});
    return {refund:(await client.query('SELECT * FROM payment_refund_requests WHERE id=$1',[id])).rows[0],
      effectId:queued.effect.id,queued:true,replayed:false};
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function executeRefundEffect(database,workspaceId,effectId,options={}){
  const current=await providerEffects.get(database,workspaceId,effectId);
  if(current.payload.agentRefundPartId)return require('../operations/agent-return-refunds').executeProviderPart(database,current,options);
  if(current.payload.customerCreditPartId)return require('../accounting/agent-customer-credits').executeProviderPart(database,current,options);
  if(current.provider==='stripe'&&require('./stripe-live-qualification').production())return require('./stripe-return-refunds').execute(database,current,options);
  const claimed=await providerEffects.claim(database,workspaceId,effectId);
  if(claimed.replayed)return {refundId:claimed.effect.result?.refundId||null,replayed:true};
  const effect=claimed.effect;let providerCalled=false;
  try{
    const refund=(await database.query(`SELECT * FROM payment_refund_requests
      WHERE workspace_id=$1 AND id=$2`,[workspaceId,effect.payload.refundRequestId])).rows[0];
    if(!refund||refund.status!=='PENDING')throw Object.assign(new ValidationError('That refund is no longer pending.'),
      {code:'payment_refund_not_pending',status:409});
    const account=await accountFor(database,workspaceId,effect.provider,{refund:true});
    const provider=options.provider||providerRegistry.get(effect.provider);
    providerCalled=true;
    const paymentContext=await providerContext(account,options,database);
    const created=await require('../commercial/operations').run(database,workspaceId,{capability:'payments.customer',key:effect.idempotencyKey,
      provider:effect.provider,operation:'refund_create'},()=>provider.refundPayment(paymentContext,{
      externalPaymentId:refund.external_payment_id,amountMinor:Number(refund.amount_minor),
      idempotencyKey:effect.idempotencyKey}));
    if(!created?.externalRefundId)throw Object.assign(new ValidationError(
      'The payment provider did not confirm the refund. StockChief did not change cash or accounting.'),
    {code:'payment_refund_confirmation_missing',status:422});
    let accountingResult=null;
    await providerEffects.succeed(database,workspaceId,effectId,effect.claimToken,{providerReference:{
      paymentId:refund.external_payment_id,refundId:created.externalRefundId},
    result:{refundId:created.externalRefundId,amountMinor:Number(refund.amount_minor)},apply:async(client)=>{
      accountingResult=await customerReturns.refundCustomerReturnInTransaction(client,{
        workspaceId,actorId:null,systemSource:'payment_provider_refund',providerEffectId:effectId,
      },refund.customer_return_id,{destination:'CASH',refundDate:await require('../lib/business-time').today(client,workspaceId),
        idempotencyKey:`provider-refund:${refund.id}`});
      await client.query(`UPDATE payment_refund_requests SET status='SUCCEEDED',external_refund_id=$3,
        accounting_refund_id=$4,last_error=NULL,completed_at=$5,updated_at=$5 WHERE workspace_id=$1 AND id=$2`,
      [workspaceId,refund.id,created.externalRefundId,accountingResult.refundIds[0]||null,nowIso()]);
    }});
    return {refundId:created.externalRefundId,accountingResult,replayed:false};
  }catch(error){const ambiguous=providerCalled&&!providerEffects.definiteFailure(error);
    await providerEffects.finishError(database,workspaceId,effectId,effect.claimToken,error,{ambiguous,
      apply:(client)=>client.query(`UPDATE payment_refund_requests SET status=$3,last_error=$4,updated_at=$5
        WHERE workspace_id=$1 AND id=$2 AND status='PENDING'`,[workspaceId,effect.payload.refundRequestId,
        ambiguous?'REVIEW':'FAILED',String(error.message||'Payment refund failed.').slice(0,500),nowIso()])});
    throw Object.assign(error,{code:ambiguous?'payment_refund_ambiguous':(error.code||'payment_refund_failed'),retryable:false});
  }
}

async function availableProviders(database,workspaceId){return (await database.query(`SELECT a.workspace_id,a.provider,a.provider_account_id,a.livemode,c.config,c.paused_at FROM payment_connect_accounts a
 LEFT JOIN workspace_connectors c ON c.workspace_id=a.workspace_id AND c.id=a.connector_id
 WHERE a.workspace_id=$1 AND a.charges_enabled=1 AND (c.status='connected' OR (a.provider='stripe' AND a.connector_id IS NULL)) ORDER BY a.provider`,[workspaceId])).rows
 .filter(r=>{
  if(!providerRegistry.has(r.provider)||r.provider==='cardknox'&&!require('./postgres-cardknox').enabled(r))return false;
  const q=require('./stripe-live-qualification');
  if(r.provider==='stripe'&&q.production())return q.allowed(workspaceId)&&Number(r.livemode)===1&&!r.paused_at&&
   q.valid(require('../connections/synchronization-policy').object(r.config).stripeConnectEvidence,r.provider_account_id);
  return true;
 }).map(r=>r.provider);}
// Money a payment provider took is keyed by its request; it is refunded through
// the provider, never voided by hand.
function providerReceiptKey(providerName,requestId,cumulative){return `${providerName}:${requestId}:paid:${cumulative}`;}
function isProviderReceipt(sourceKey){return /^[^:]+:[^:]+:paid:\d+$/.test(String(sourceKey||''));}
module.exports={providerReceiptKey,isProviderReceipt,hydrate,get,listForOrder,accountFor,providerContext,sourcePaymentAuthority,queueRequest,executeRequestEffect,receiveVerifiedEvent,availableProviders,
  queueCustomerReturnRefund,executeRefundEffect};
require('../commercial/enforcement').guardExports(module.exports,0,1,{queueRequest:'payments.customer',
  executeRequestEffect:'payments.customer',executeRefundEffect:'payments.customer'});

