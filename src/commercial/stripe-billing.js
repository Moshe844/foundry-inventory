'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const { providerFetch } = require('../lib/provider-http');
const { DomainError, ValidationError, AuthenticationError } = require('../domain/errors');

const API = 'https://api.stripe.com/v1';
const API_VERSION='2026-09-30.endive';

function form(values) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(values || {})) {
    if (value === undefined || value === null || value === '') continue;
    body.append(key, String(value));
  }
  return body;
}

async function call(path, options = {}) {
  const secretKey = options.secretKey || config.commercial.stripeSecretKey;
  if (!secretKey) throw new ValidationError('StockChief subscription billing is not configured yet.');
  const headers = { Authorization:`Bearer ${secretKey}`, 'Content-Type':'application/x-www-form-urlencoded','Stripe-Version':API_VERSION };
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const response = await providerFetch(`${API}${path}`, {
    method:options.method || 'POST', headers, body:options.values ? form(options.values) : undefined,
  }, { provider:'StockChief Billing', fetch:options.fetch });
  const payload = await response.json().catch(() => ({}));
  if(!response.ok&&payload?.error?.type==='invalid_request_error'){
    const diagnostic={providerStatus:response.status,operation:path.replace(/\/(?:sub|cus|si|price|sub_sched)_[A-Za-z0-9]+/g,'/:record'),parameter:payload.error.param||null,providerCode:payload.error.code||null,requestId:response.headers.get('request-id')};
    console.warn('SUBSCRIPTION_BILLING_CONTRACT_ERROR',JSON.stringify(diagnostic));
    throw new DomainError('Billing could not confirm this request. Please try again shortly or contact support.',{code:'billing_unavailable',status:503,details:diagnostic});
  }
  if (!response.ok) throw new ValidationError(payload?.error?.message || `Stripe Billing refused the request (${response.status}).`);
  return payload;
}
async function retrievePrice(id,options={}){return call(`/prices/${encodeURIComponent(id)}`,{...options,method:'GET'});}
async function createSubscriptionRefund(input,options={}){return call('/refunds',{...options,idempotencyKey:'stockchief-guarantee:'+input.requestId+':'+input.paymentIntentId,values:{payment_intent:input.paymentIntentId,amount:input.amount,reason:'requested_by_customer','metadata[stockchief_guarantee_id]':input.requestId,'metadata[stockchief_account_id]':input.accountId}});}
async function listRefunds(paymentIntentId,options={}){
 const rows=[],seen=new Set();let cursor;
 do{const page=await call('/refunds?payment_intent='+encodeURIComponent(paymentIntentId)+'&limit=100'+(cursor?'&starting_after='+encodeURIComponent(cursor):''),{...options,method:'GET'});
  if(!Array.isArray(page.data)||page.has_more&&!page.data.length)throw new ValidationError('Stripe returned incomplete refunds.');
  for(const row of page.data){if(seen.has(row.id))throw new ValidationError('Stripe repeated a refund.');seen.add(row.id);rows.push(row);}
  cursor=page.has_more?page.data.at(-1).id:null;
 }while(cursor);return rows;
}

async function createCheckout(input, options = {}) {
  const promotion=input.promotionCodeId?{'discounts[0][promotion_code]':input.promotionCodeId}:{};
  const automaticTax=options.automaticTax??config.commercial.automaticTax;
  return call('/checkout/sessions', {
    ...options,
    idempotencyKey:`stockchief-checkout:${input.attemptId}`,
    values:{
      mode:'subscription',
      success_url:input.successUrl,
      cancel_url:input.cancelUrl,
      customer:input.customerId,
      customer_email:input.customerId ? undefined : input.email,
      'line_items[0][price]':input.priceId,
      'line_items[0][quantity]':1,
      'subscription_data[metadata][stockchief_account_id]':input.accountId,
      'subscription_data[metadata][stockchief_plan_id]':input.planId,
      'subscription_data[metadata][stockchief_checkout_attempt_id]':input.attemptId,
      'subscription_data[metadata][stockchief_plan_version_id]':input.planVersionId,
      'metadata[stockchief_account_id]':input.accountId,
      'metadata[stockchief_plan_id]':input.planId,
      'metadata[stockchief_checkout_attempt_id]':input.attemptId,
      allow_promotion_codes:input.promotionCodeId?undefined:'true',
      'allowed_payment_method_types[0]':'card',
      payment_method_collection:'always',
      'saved_payment_method_options[payment_method_save]':'enabled',
      billing_address_collection:'auto',
      'automatic_tax[enabled]':automaticTax?'true':undefined,
      ...promotion,
    },
  });
}

async function createPortal(input, options = {}) {
  // A generic portal may expose annual Prices configured in Stripe outside of
  // StockChief. Use only the payment-method deep link until annual is launched;
  // invoice links are rendered separately in Plan & Usage.
  const testPlans=Boolean(input.planConfigurationId&&require('./release').stagingTestCheckout()
    &&/^sk_test_/.test(options.secretKey||config.commercial.stripeSecretKey||''));
  const flow=testPlans?{configuration:input.planConfigurationId}:{
    'flow_data[type]':'payment_method_update',
    'flow_data[after_completion][type]':'redirect',
    'flow_data[after_completion][redirect][return_url]':input.returnUrl,
  };
  return call('/billing_portal/sessions', {
    ...options,
    idempotencyKey:`stockchief-portal:${input.accountId}:${input.requestId}`,
    values:{customer:input.customerId,return_url:input.returnUrl,...flow},
  });
}

async function retrieveSchedule(id,options={}){return call(`/subscription_schedules/${encodeURIComponent(id)}`,{...options,method:'GET'});}

async function createAddonCheckout(input,options={}){return call('/checkout/sessions',{...options,
 idempotencyKey:`stockchief-addon:${input.purchaseId}`,values:{mode:'payment',customer:input.customerId,
 // Subscription cards are saved as "limited". Let the billing owner select
 // that same customer's card for this purchase; Checkout still confirms payment.
 'saved_payment_method_options[allow_redisplay_filters][0]':'always',
 'saved_payment_method_options[allow_redisplay_filters][1]':'limited',
 'saved_payment_method_options[payment_method_save]':'enabled',
 success_url:input.successUrl,cancel_url:input.cancelUrl,'line_items[0][price]':input.priceId,'line_items[0][quantity]':1,
 'metadata[stockchief_purchase_id]':input.purchaseId,'metadata[stockchief_account_id]':input.accountId,
 'payment_intent_data[metadata][stockchief_purchase_id]':input.purchaseId,
 'payment_intent_data[metadata][stockchief_account_id]':input.accountId,
 'payment_intent_data[setup_future_usage]':'off_session'}});}
async function createCapacityCheckout(input,options={}){return call('/checkout/sessions',{...options,idempotencyKey:'stockchief-capacity:'+input.orderId,values:{mode:'subscription',customer:input.customerId,success_url:input.successUrl,cancel_url:input.cancelUrl,'line_items[0][price]':input.priceId,'line_items[0][quantity]':input.quantity,'metadata[stockchief_capacity_order_id]':input.orderId,'metadata[stockchief_account_id]':input.accountId,'subscription_data[metadata][stockchief_capacity_order_id]':input.orderId,'subscription_data[metadata][stockchief_account_id]':input.accountId,payment_method_collection:'always'}});}
async function createTopupPayment(input,options={}){return call('/payment_intents',{...options,
 idempotencyKey:`stockchief-topup:${input.purchaseId}`,values:{amount:input.amountMinor,currency:input.currency.toLowerCase(),
 customer:input.customerId,payment_method:input.paymentMethodId,off_session:'true',confirm:'true',
 'metadata[stockchief_purchase_id]':input.purchaseId,'metadata[stockchief_account_id]':input.accountId}});}
async function retrievePaymentMethod(id,options={}){return call(`/payment_methods/${encodeURIComponent(id)}`,{...options,method:'GET'});}
async function retrieveBalanceTransaction(id,options={}){return call(`/balance_transactions/${encodeURIComponent(id)}`,{...options,method:'GET'});}
async function retrieveInvoice(id,options={}){return call(`/invoices/${encodeURIComponent(id)}`,{...options,method:'GET'});}
async function retrievePaymentIntent(id,options={}){return call(`/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge.balance_transaction`,{...options,method:'GET'});}
async function listCreditNotes(invoiceId,options={}){
 const notes=[];const seen=new Set();let cursor;
 do{const page=await call(`/credit_notes?invoice=${encodeURIComponent(invoiceId)}&limit=100${cursor?`&starting_after=${encodeURIComponent(cursor)}`:''}`,{...options,method:'GET'});
  if(!Array.isArray(page.data)||page.has_more&&!page.data.length)throw new ValidationError('Stripe returned incomplete credit-note pagination.');
  for(const note of page.data){if(seen.has(note.id))throw new ValidationError('Stripe repeated a credit note while paginating.');seen.add(note.id);notes.push(note);}
  cursor=page.has_more?page.data.at(-1).id:null;
 }while(cursor);
 return notes;
}
async function listCustomerBalanceTransactions(customerId,invoiceId,options={}){
 const transactions=[];const seen=new Set();let cursor;
 do{const page=await call(`/customers/${encodeURIComponent(customerId)}/balance_transactions?invoice=${encodeURIComponent(invoiceId)}&limit=100${cursor?`&starting_after=${encodeURIComponent(cursor)}`:''}`,
   {...options,method:'GET'});
  if(!Array.isArray(page.data)||page.has_more&&!page.data.length)throw new ValidationError('Stripe returned incomplete customer-balance pagination.');
  for(const row of page.data){if(seen.has(row.id))throw new ValidationError('Stripe repeated a customer-balance transaction while paginating.');
   seen.add(row.id);transactions.push(row);}
  cursor=page.has_more?page.data.at(-1).id:null;
 }while(cursor);
 return transactions;
}
async function listInvoicePayments(invoiceId,options={}){
 const payments=[];const seen=new Set();let cursor;
 do{const page=await call(`/invoice_payments?invoice=${encodeURIComponent(invoiceId)}&limit=100${cursor?`&starting_after=${encodeURIComponent(cursor)}`:''}`,{...options,method:'GET'});
  if(!Array.isArray(page.data)||page.has_more&&!page.data.length)throw new ValidationError('Stripe returned incomplete invoice-payment pagination.');
  for(const payment of page.data){if(seen.has(payment.id))throw new ValidationError('Stripe repeated an invoice payment while paginating.');seen.add(payment.id);payments.push(payment);}
  cursor=page.has_more?page.data.at(-1).id:null;
 }while(cursor);
 return payments;
}

async function retrieveCheckout(sessionId, options = {}) {
  return call(`/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=subscription`, {...options,method:'GET'});
}

async function retrieveSubscription(subscriptionId, options = {}) {
  return call(`/subscriptions/${encodeURIComponent(subscriptionId)}`, {...options,method:'GET'});
}

async function previewSubscriptionChange(input,options={}){
  return call('/invoices/create_preview',{...options,values:{customer:input.customerId,subscription:input.subscriptionId,
    'subscription_details[items][0][id]':input.itemId,'subscription_details[items][0][price]':input.priceId,
    'subscription_details[items][0][quantity]':1,
    'subscription_details[proration_behavior]':input.prorationBehavior||'create_prorations',
    // The pinned Endive API uses an object here and on subscription updates.
    // The portal configuration deliberately retains its separate enum shape.
    'subscription_details[billing_cycle_anchor][type]':input.billingCycleAnchor,
    'subscription_details[proration_date]':input.prorationBehavior==='none'||input.billingCycleAnchor==='now'?undefined:input.prorationDate}});
}

async function activeSubscriptionSchedule(input,options={}){
 const subscription=await retrieveSubscription(input.subscriptionId,options);
 const objectId=value=>typeof value==='string'?value:value?.id;
 if(subscription.id!==input.subscriptionId||(input.customerId&&objectId(subscription.customer)!==input.customerId))
  throw new ValidationError('Stripe returned another billing subscription.');
 const scheduleId=objectId(subscription.schedule);if(!scheduleId)return null;
 const schedule=await retrieveSchedule(scheduleId,options);
 if(schedule.id!==scheduleId||objectId(schedule.subscription)!==subscription.id||objectId(schedule.customer)!==objectId(subscription.customer)
   ||!['active','not_started'].includes(schedule.status))throw new ValidationError('Stripe returned another subscription schedule.');
 return schedule;
}
async function releaseActiveSchedule(input,options={}){
 const schedule=await activeSubscriptionSchedule(input,options);if(!schedule)return;
 const released=await call(`/subscription_schedules/${encodeURIComponent(schedule.id)}/release`,{...options,
  idempotencyKey:`stockchief-schedule-release:${schedule.id}:${input.changeId||input.requestId}`,values:{preserve_cancel_date:'false'}});
 if(released.id!==schedule.id||released.status!=='released'||released.released_subscription!==input.subscriptionId)
  throw new ValidationError('Stripe did not confirm the previous plan schedule was removed.');
}
async function updateSubscription(input,options={}){
  await releaseActiveSchedule(input,options);
  return call(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`,{...options,
    idempotencyKey:`stockchief-subscription-change:${input.changeId}`,values:{
      'items[0][id]':input.itemId,'items[0][price]':input.priceId,'items[0][quantity]':1,
      proration_behavior:input.prorationBehavior||'create_prorations',payment_behavior:input.paymentBehavior||'pending_if_incomplete',
      proration_date:input.billingCycleAnchor==='now'?undefined:input.prorationDate,'billing_cycle_anchor[type]':input.billingCycleAnchor,
    }});
}
async function scheduleDowngrade(input,options={}){
 const schedule=await activeSubscriptionSchedule(input,options)||await call('/subscription_schedules',{...options,idempotencyKey:`stockchief-schedule:${input.changeId}`,
  values:{from_subscription:input.subscriptionId}});
 return call(`/subscription_schedules/${encodeURIComponent(schedule.id)}`,{...options,
  idempotencyKey:`stockchief-schedule-phases:${input.changeId}`,values:{end_behavior:'release',proration_behavior:'none',
  'phases[0][start_date]':schedule.current_phase.start_date,'phases[0][end_date]':input.periodEnd,
  'phases[0][items][0][price]':input.currentPriceId,'phases[0][items][0][quantity]':1,
  'phases[1][start_date]':input.periodEnd,'phases[1][items][0][price]':input.priceId,'phases[1][items][0][quantity]':1,
  'phases[1][duration][interval]':input.interval==='ANNUAL'?'year':'month','phases[1][duration][interval_count]':1,
  'phases[1][proration_behavior]':'none'}});
}

async function cancelImmediately(input,options={}){return call('/subscriptions/'+encodeURIComponent(input.subscriptionId),{...options,method:'DELETE',idempotencyKey:'stockchief-refund-cancel:'+input.refundId,values:{invoice_now:'false',prorate:'false'}});}
async function setCancellation(input,options={}){
  await releaseActiveSchedule(input,options);
  return call(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`,{...options,
    idempotencyKey:`stockchief-subscription-cancellation:${input.subscriptionId}:${input.requestId}`,
    values:{cancel_at_period_end:input.cancelAtPeriodEnd?'true':'false',
      'metadata[stockchief_account_id]':input.accountId,'metadata[stockchief_plan_id]':input.planId}});
}

async function listInvoices(customerId, options = {}) {
  return call(`/invoices?customer=${encodeURIComponent(customerId)}&limit=24`, {...options,method:'GET'});
}

async function createInvoiceItem(input,options={}){
  return call('/invoiceitems',{...options,idempotencyKey:`stockchief-overage:${input.chargeId}`,values:{
    customer:input.customerId,subscription:input.subscriptionId,amount:input.amountMinor,currency:input.currency.toLowerCase(),
    description:input.description,'metadata[stockchief_overage_charge_id]':input.chargeId,
    'metadata[stockchief_meter]':input.meter,
  }});
}

function verifyEvent(raw, headers = {}, options = {}) {
  const secret = options.webhookSecret || config.commercial.stripeWebhookSecret;
  const signature = headers['stripe-signature'] || headers['Stripe-Signature'];
  if (!secret) throw new ValidationError('StockChief billing webhook verification is not configured.');
  if (!signature) throw new AuthenticationError('That billing event has no Stripe signature.');
  const pieces = String(signature).split(',').map((part) => part.split('=', 2));
  const timestamp = pieces.find(([key]) => key === 't')?.[1];
  const signatures = pieces.filter(([key]) => key === 'v1').map(([, value]) => value);
  const body = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  if (!timestamp || !signatures.length) throw new AuthenticationError('That billing signature cannot be verified.');
  const previous=options.previousWebhookSecret||config.commercial.stripePreviousWebhookSecret;
  const previousExpires=options.previousWebhookSecretExpiresAt||config.commercial.stripePreviousWebhookSecretExpiresAt;
  const secrets=[secret];
  // A bounded overlap lets a pinned-version endpoint replace an older endpoint
  // without dropping genuine deliveries. An absent/invalid deadline fails closed.
  if(previous&&Date.parse(previousExpires)>Date.now())secrets.push(previous);
  const valid = secrets.some(candidateSecret=>{
   const expected = crypto.createHmac('sha256', candidateSecret).update(`${timestamp}.${body}`).digest('hex');
   return signatures.some((candidate) => {
    const left = Buffer.from(expected);const right = Buffer.from(candidate);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
   });
  });
  if (!valid) throw new AuthenticationError('That billing event did not come from Stripe.');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new AuthenticationError('That billing event is too old.');
  return JSON.parse(body);
}

module.exports = { createSubscriptionRefund,listRefunds,createCheckout,createPortal,retrieveCheckout,retrieveSubscription,previewSubscriptionChange,updateSubscription,
  createCapacityCheckout,createAddonCheckout,createTopupPayment,retrievePrice,retrievePaymentMethod,retrieveBalanceTransaction,retrieveInvoice,retrievePaymentIntent,listInvoicePayments,listCreditNotes,listCustomerBalanceTransactions,
  scheduleDowngrade,retrieveSchedule,
  cancelImmediately,setCancellation,listInvoices,createInvoiceItem,verifyEvent,
  __internal:{call,form,apiVersion:API_VERSION} };
