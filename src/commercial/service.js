'use strict';

const config = require('../config');
const stripe = require('./stripe-billing');
const notifications = require('./notifications');
const entitlements = require('../entitlements/postgres-service');
const control = require('./control-service');
const release=require('./release');
const addons=require('./addons');
const { newId } = require('../lib/util');
const { ValidationError,NotFoundError } = require('../domain/errors');
const {assertInterval}=require('./launch-interval');

function normalizePlan(plan) {
  if (!plan) return plan;
  return {
    ...plan,
    is_public:Boolean(Number(plan.is_public)),
    is_recommended:Boolean(Number(plan.is_recommended)),
    sales_only:Boolean(Number(plan.sales_only)),
  };
}

async function listPlans(database, options = {}) {
  const filters = [options.includeDrafts ? 'status<>\'ARCHIVED\'' : "status='ACTIVE'"];
  if (!options.includePrivate) filters.push('is_public=1');
  const plans = (await database.query(`SELECT * FROM commercial_plans WHERE ${filters.join(' AND ')} ORDER BY display_order,id`)).rows.map(normalizePlan);
  const versions=(await database.query("SELECT DISTINCT ON(plan_id) * FROM commercial_plan_versions WHERE status='ACTIVE' ORDER BY plan_id,version_number DESC")).rows;
  for (const plan of plans) {
    const version=versions.find(row=>row.plan_id===plan.id);if(version){Object.assign(plan,require('./published-plans').present(plan,version));continue;}
    plan.entitlements = (await database.query(`SELECT capability,enabled,configuration FROM commercial_plan_entitlements
      WHERE plan_id=$1 ORDER BY capability`,[plan.id])).rows;
    plan.meters = (await database.query(`SELECT policy.*,definition.kind,definition.customer_visible,
      COALESCE(NULLIF(policy.label,''),definition.label) AS label
      FROM commercial_plan_meters policy JOIN commercial_meter_definitions definition ON definition.meter=policy.meter
      WHERE policy.plan_id=$1 ORDER BY definition.kind,policy.meter`,[plan.id])).rows;
  }
  return plans;
}

async function getPlan(database, planId) {
  const plan=normalizePlan((await database.query(`SELECT * FROM commercial_plans WHERE id=$1 AND status='ACTIVE'`,[planId])).rows[0]);
  if(!plan)throw new NotFoundError('That plan is not available.');
  return require('./published-plans').present(plan,await require('./published-plans').active(database,planId));
}

async function getSelfServicePlan(database,planId,options={}){
  const plan=normalizePlan((await database.query(`SELECT * FROM commercial_plans
    WHERE id=$1 AND status='ACTIVE' AND is_public=1 AND sales_only=0`,[planId])).rows[0]);
  if(!plan)throw new ValidationError('That plan is not available for self-service signup. Email support@stockchiefhq.com about a Custom plan.');
  if(options.requireApproved!==false&&plan.packaging_status!=='APPROVED'&&!release.stagingTestCheckout())throw new ValidationError(
    'Checkout is not open for this plan until its feature and pricing review is approved.');
  return require('./published-plans').present(plan,await require('./published-plans').active(database,planId));
}

async function validatePromotion(database,codeInput,planId,options={}){
  const code=String(codeInput||'').trim().toUpperCase();if(!code)return null;
  const promotion=(await database.query(`SELECT * FROM commercial_promo_codes WHERE code=$1 AND active=1
    AND (plan_id IS NULL OR plan_id=$2) AND (starts_at IS NULL OR starts_at<=now()) AND (ends_at IS NULL OR ends_at>now())
    ${options.lock?'FOR UPDATE':''}`,[code,planId])).rows[0];
  if(!promotion||promotion.redemption_limit!==null&&Number(promotion.redeemed_count)>=Number(promotion.redemption_limit))
    throw new ValidationError('That promotion is invalid, expired, exhausted or not available for this plan.');
  return promotion;
}

async function beginCheckout(database, account, input, options = {}) {
  await require('./postgres-shopify-billing').assertNoShopify(database,account.id);
  await release.assertSubscriptionCheckoutOpen(database,options);
  const plan=await getSelfServicePlan(database,input.planId);const interval=assertInterval(input.interval);
  const priceId=interval==='ANNUAL'?plan.stripe_annual_price_id:plan.stripe_monthly_price_id;
  if(!priceId)throw new ValidationError('This billing option is not configured yet. Choose another billing interval; no payment was taken.');
  const billingProvider=options.provider||stripe;
  if(typeof billingProvider.retrievePrice==='function'){
    const price=await billingProvider.retrievePrice(priceId,options.providerOptions||{});
    if(price.id!==priceId||price.active!==true||String(price.currency).toUpperCase()!==plan.currency||price.type!=='recurring'||
      Number(price.unit_amount)!==Number(interval==='ANNUAL'?plan.annual_amount_minor:plan.monthly_amount_minor)||
      price.recurring?.interval!==(interval==='ANNUAL'?'year':'month')||Number(price.recurring?.interval_count||1)!==1)
      throw new ValidationError('The billing price differs from the selected plan. No checkout was created.');
  }else if(!(options.testMode&&process.env.NODE_ENV==='test'))throw new ValidationError('The billing price could not be verified. No payment was taken.');
  const current=await entitlements.subscriptionFor(database,account.id);
  if(await require('../domain/postgres-account-access').disabled(database,account.id))throw new ValidationError('This account is disabled. Contact support before starting a subscription; no payment was taken.');
  if(current?.stripe_subscription_id&&entitlements.operationalAccess(current).canOperate)throw new ValidationError('You already have an active subscription. Use Change plan to update it; no second subscription was created.');
  if(Object.keys(await control.resourceExcess(database,{accountId:account.id,workspaceId:null},plan.id)).length)throw new ValidationError('Your saved inventory exceeds this plan. Choose a plan that covers your current resources; no payment was taken.');
  if(current?.refunded_at&&(await database.query("SELECT 1 FROM commercial_subscription_refund_retention WHERE account_id=$1 AND status<>'PURGED' LIMIT 1",[account.id])).rows.length)throw new ValidationError('Your refunded inventories are read-only during their retention period. Export your records before the displayed deletion date. A new subscription can start after deletion finishes; no card has been charged.');
  const attemptId=newId('checkout');const promoCode=String(input.promoCode||'').trim().toUpperCase();let promotion=null;
  await database.transaction(async(client)=>{
    await client.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE',[account.id]);
    await require('./postgres-shopify-billing').assertNoShopify(client,account.id);
    if(promoCode){promotion=await validatePromotion(client,promoCode,plan.id,{lock:true});
      await client.query('UPDATE commercial_promo_codes SET redeemed_count=redeemed_count+1 WHERE code=$1',[promoCode]);}
    await client.query(`INSERT INTO commercial_checkout_attempts
      (id,account_id,plan_id,billing_interval,status,return_path,promo_code,promo_status,plan_version_id)
      VALUES($1,$2,$3,$4,'CREATED',$5,$6,$7,$8)`,[attemptId,account.id,plan.id,interval,input.returnPath||'/onboarding',
      promotion?.code||null,promotion?'RESERVED':null,plan.active_plan_version_id||null]);
  },{isolation:'SERIALIZABLE'});
  let session;try{session=await (options.provider||stripe).createCheckout({attemptId,accountId:account.id,planId:plan.id,planVersionId:plan.active_plan_version_id,
      email:account.email,customerId:current?.stripe_customer_id || null,priceId,
      trialDays:0,
      promotionCodeId:promotion?.stripe_promotion_code_id||null,
      successUrl:`${input.origin}/billing/checkout/complete?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl:`${input.origin}/pricing?checkout=cancelled&plan=${encodeURIComponent(plan.id)}`},options.providerOptions||{});
  }catch(error){await releaseCheckoutAttempt(database,attemptId,'FAILED');throw error;}
  await database.query(`UPDATE commercial_checkout_attempts SET stripe_checkout_session_id=$2,status='OPEN',updated_at=now()
    WHERE id=$1`,[attemptId,session.id]);
  return {attemptId,url:session.url,sessionId:session.id};
}

async function completeCheckoutAttempt(database,sessionId){return database.transaction(async(client)=>{
  const attempt=(await client.query(`SELECT * FROM commercial_checkout_attempts WHERE stripe_checkout_session_id=$1 FOR UPDATE`,
    [sessionId])).rows[0];if(!attempt)return null;if(attempt.status!=='COMPLETED')await client.query(`UPDATE commercial_checkout_attempts
      SET status='COMPLETED',promo_status=CASE WHEN promo_status='RESERVED' THEN 'REDEEMED' ELSE promo_status END,updated_at=now()
      WHERE id=$1`,[attempt.id]);return attempt;},{isolation:'SERIALIZABLE'});}

async function releaseCheckoutAttempt(database,idOrSession,status='EXPIRED'){return database.transaction(async(client)=>{
  const attempt=(await client.query(`SELECT * FROM commercial_checkout_attempts
    WHERE id=$1 OR stripe_checkout_session_id=$1 FOR UPDATE`,[idOrSession])).rows[0];if(!attempt)return null;
  if(attempt.promo_code&&attempt.promo_status==='RESERVED'){await client.query(`UPDATE commercial_promo_codes
      SET redeemed_count=GREATEST(0,redeemed_count-1) WHERE code=$1`,[attempt.promo_code]);}
  await client.query(`UPDATE commercial_checkout_attempts SET status=$2,
    promo_status=CASE WHEN promo_status='RESERVED' THEN 'RELEASED' ELSE promo_status END,updated_at=now() WHERE id=$1`,
  [attempt.id,status]);return attempt;},{isolation:'SERIALIZABLE'});}

function planPriceId(plan,interval){return interval==='ANNUAL'?plan.stripe_annual_price_id:plan.stripe_monthly_price_id;}
function prorationAmount(preview){return (preview?.lines?.data||[]).filter((line)=>line.proration===true
  ||line.parent?.subscription_item_details?.proration===true).reduce((sum,line)=>sum+Number(line.amount||0),0);}

async function subscriptionChangeQuote(database,accountId,input,options={}){
  await release.assertSubscriptionCheckoutOpen(database,options);
  const provider=options.provider||stripe;const current=await entitlements.subscriptionFor(database,accountId);
  if(!current?.stripe_subscription_id||!current.stripe_customer_id)throw new ValidationError(
    'This account does not have a Stripe subscription to change.');
  const target=await getSelfServicePlan(database,input.planId);const currentPlan={...await getPlan(database,current.plan_id),
    monthly_amount_minor:current.monthly_amount_minor,annual_amount_minor:current.annual_amount_minor,public_name:current.plan_name};
  const interval=assertInterval(input.interval);const priceId=planPriceId(target,interval);
  if(!priceId)throw new ValidationError('That plan and billing interval are not configured for checkout.');
  if(target.id===current.plan_id&&interval===current.billing_interval&&target.active_plan_version_id===current.plan_version_id)throw new ValidationError('That plan is already active.');
  const providerSubscription=await provider.retrieveSubscription(current.stripe_subscription_id,options.providerOptions||{});
  const item=providerSubscription.items?.data?.[0];if(!item?.id)throw new ValidationError(
    'Stripe did not return the subscription item required to change this plan.');
  if(item.price?.id||item.plan?.id)currentPlan[current.billing_interval==='ANNUAL'?'stripe_annual_price_id':'stripe_monthly_price_id']=item.price?.id||item.plan?.id;
  const downgrade=Number(target.display_order)<Number(currentPlan.display_order)
    ||target.id===current.plan_id&&(current.billing_interval==='ANNUAL'&&interval==='MONTHLY'
      ||Number(target.monthly_amount_minor)<Number(current.monthly_amount_minor));
  const excess=downgrade?await control.resourceExcess(database,{accountId,workspaceId:null},target.id):{};
  const prorationDate=Math.floor(Date.now()/1000);let preview=null;
  // A downgrade starts at the paid-period boundary; there is no immediate
  // invoice to preview, particularly for a subscription ending at renewal.
  if(!downgrade&&options.preview!==false&&provider.previewSubscriptionChange)preview=await provider.previewSubscriptionChange({
    customerId:current.stripe_customer_id,subscriptionId:current.stripe_subscription_id,itemId:item.id,priceId,
    prorationBehavior:downgrade?'none':'always_invoice',billingCycleAnchor:downgrade?undefined:'now',prorationDate},options.providerOptions||{});
  return {current,currentPlan,target,interval,priceId,itemId:item.id,downgrade,excess,preview,prorationDate,
    amountDueMinor:preview?.amount_due??null,prorationAmountMinor:prorationAmount(preview),effectiveAt:downgrade?current.current_period_end:new Date().toISOString()};
}

async function requestSubscriptionChange(database,accountId,input,options={}){
  const provider=options.provider||stripe;const quote=await subscriptionChangeQuote(database,accountId,input,options);
  if(quote.downgrade&&Object.keys(quote.excess).length)throw new ValidationError(
    'Current usage exceeds the lower plan. Reduce the listed resources before scheduling this downgrade.');
  const requestKey=input.idempotencyKey||`${quote.current.stripe_subscription_id}:${quote.current.current_period_end}:${quote.target.id}:${quote.interval}`;
  const changeId=newId('subchange');const inserted=await database.query(`INSERT INTO commercial_subscription_changes
    (id,account_id,subscription_id,from_plan_id,to_plan_id,status,effective_at,resource_excess,requested_by_account_id,request_key,request_quote,target_plan_version_id)
    VALUES($1,$2,$3,$4,$5,'PENDING',$6,$7::jsonb,$8,$9,$10::jsonb,$11)
    ON CONFLICT(account_id,request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING id`,
    [changeId,accountId,quote.current.id,quote.current.plan_id,quote.target.id,quote.effectiveAt,JSON.stringify(quote.excess),
      input.requestedByAccountId||accountId,requestKey,JSON.stringify(quote),quote.target.active_plan_version_id||null]);
  if(!inserted.rows.length){const prior=(await database.query(`SELECT * FROM commercial_subscription_changes
    WHERE account_id=$1 AND request_key=$2`,[accountId,requestKey])).rows[0];
    if(prior.to_plan_id!==quote.target.id||prior.request_quote?.interval!==quote.interval)
      throw new ValidationError('That plan-change key was already used for a different request.');
    if(prior.status==='BLOCKED')throw new ValidationError('This plan change needs billing reconciliation before it can be retried.');
    return {changeId:prior.id,quote:prior.request_quote,subscription:await entitlements.subscriptionFor(database,accountId),
      status:prior.status,replayed:true};}
  let updated;try{updated=quote.downgrade?await provider.scheduleDowngrade({changeId,
      subscriptionId:quote.current.stripe_subscription_id,customerId:quote.current.stripe_customer_id,currentPriceId:planPriceId(quote.currentPlan,quote.current.billing_interval),
      periodEnd:Math.floor(new Date(quote.current.current_period_end).getTime()/1000),priceId:quote.priceId,interval:quote.interval},options.providerOptions||{}):
    await provider.updateSubscription({changeId,accountId,planId:quote.target.id,
      subscriptionId:quote.current.stripe_subscription_id,customerId:quote.current.stripe_customer_id,itemId:quote.itemId,priceId:quote.priceId,
      prorationBehavior:'always_invoice',billingCycleAnchor:'now',paymentBehavior:'pending_if_incomplete',
      prorationDate:quote.downgrade?undefined:quote.prorationDate},options.providerOptions||{});
  }catch(error){await database.query(`UPDATE commercial_subscription_changes SET status='BLOCKED',updated_at=now()
      WHERE id=$1`,[changeId]);
    await database.query(`INSERT INTO commercial_critical_warnings(id,account_id,fingerprint,code,detail)
      VALUES($1,$2,$3,'SUBSCRIPTION_CHANGE_RECONCILIATION_REQUIRED',$4::jsonb)
      ON CONFLICT(fingerprint) DO NOTHING`,[newId('critical'),accountId,`subscription-change:${changeId}`,
      JSON.stringify({changeId,subscriptionId:quote.current.stripe_subscription_id,error:String(error.message).slice(0,500)})]);
    throw error;}
  await database.query(`UPDATE commercial_subscription_changes SET status='CANCELLED',updated_at=now()
    WHERE account_id=$1 AND subscription_id=$2 AND id<>$3 AND status='PENDING' AND effective_at>now()`,[accountId,quote.current.id,changeId]);
  const saved=await entitlements.subscriptionFor(database,accountId);
  const applied=false; // Entitlement changes are activated only by a verified webhook.
  const change=(await database.query(`UPDATE commercial_subscription_changes
    SET status=CASE WHEN status='APPLIED' THEN status ELSE $2 END,provider_reference=$3,
    proration_amount_minor=$4,updated_at=now() WHERE id=$1 RETURNING status`,[changeId,applied?'APPLIED':'PENDING',updated.id||null,
    quote.prorationAmountMinor])).rows[0];
  return {changeId,quote,subscription:saved,status:change.status};
}

async function setSubscriptionCancellation(database,accountId,cancelAtPeriodEnd,options={}){
  const provider=options.provider||stripe;const current=await entitlements.subscriptionFor(database,accountId);
  if(!current?.stripe_subscription_id)throw new ValidationError('This account does not have an active Stripe subscription.');
  const updated=await provider.setCancellation({accountId,planId:current.plan_id,requestId:options.requestId||newId('cancellation'),
    subscriptionId:current.stripe_subscription_id,customerId:current.stripe_customer_id,cancelAtPeriodEnd:Boolean(cancelAtPeriodEnd)},options.providerOptions||{});
  const customer=typeof updated.customer==='string'?updated.customer:updated.customer?.id;
  if(updated.id!==current.stripe_subscription_id||customer!==current.stripe_customer_id)
    throw new ValidationError('Stripe cancellation response does not match this billing account.');
  // This response updates only the cancellation flag, never commercial access.
  // Plan, status and period entitlement changes require a signed webhook.
  const result=(await database.query(`UPDATE account_subscriptions SET cancel_at_period_end=$2,updated_at=now()
    WHERE account_id=$1 AND stripe_subscription_id=$3 RETURNING *`,
    [accountId,updated.cancel_at_period_end?1:0,current.stripe_subscription_id])).rows[0];
  if(updated.cancel_at_period_end){await database.query(`UPDATE commercial_subscription_changes SET status='CANCELLED',updated_at=now()
    WHERE account_id=$1 AND subscription_id=$2 AND status='PENDING' AND effective_at>now()`,[accountId,current.id]);await require('../operations/postgres-job-queue').enqueue(database,{kind:'commercial.capacity-reconcile',idempotencyKey:'capacity-cancel:'+current.stripe_subscription_id+':'+String(current.current_period_end),payload:{accountId},maxAttempts:12});try{await require('./capacity-addons').cancelAll(database,accountId,options);}catch{/* The durable job retries without charging or losing the confirmed cancellation. */}}return result;
}

function statusFromStripe(subscription) {
  if(subscription.status==='trialing')return 'TRIALING';
  if(subscription.status==='active')return 'ACTIVE';
  if(subscription.status==='past_due'||subscription.status==='unpaid')return 'GRACE';
  if(subscription.status==='canceled'||subscription.status==='incomplete_expired')return 'CANCELLED';
  return 'PENDING';
}

async function upsertSubscription(client, data, options={}) {
  const item=data.items?.data?.[0]||{};const priceId=item.price?.id||item.plan?.id||null;
  const pricePlan=priceId?(await client.query(`SELECT plan_id AS id,plan_version_id FROM commercial_plan_price_bindings WHERE stripe_price_id=$1
    UNION ALL SELECT id,NULL::text FROM commercial_plans WHERE (stripe_monthly_price_id=$1 OR stripe_annual_price_id=$1)
      AND NOT EXISTS(SELECT 1 FROM commercial_plan_price_bindings WHERE stripe_price_id=$1)`,[priceId])).rows[0]:null;
  const requestedPlanId=pricePlan?.id;
  const accountId=data.metadata?.stockchief_account_id || data.accountId;
  if(!requestedPlanId||!accountId)return null;
  const providerCreatedAt=options.providerCreatedAt||null;
  const existing=(await client.query('SELECT * FROM account_subscriptions WHERE account_id=$1 FOR UPDATE',[accountId])).rows[0];
  if(existing?.source==='SHOPIFY')throw new ValidationError('This account is billed through Shopify. The Stripe event cannot replace its verified subscription.');
  const customerId=typeof data.customer==='string'?data.customer:data.customer?.id;
  if(existing?.stripe_customer_id&&existing.stripe_customer_id!==customerId)
    throw new ValidationError('Stripe customer does not match the subscription owner.');
  if(existing?.stripe_subscription_id&&existing.stripe_subscription_id!==data.id
      &&!['PENDING','CANCELLED','SUSPENDED'].includes(existing.status))
    throw new ValidationError('An existing operational subscription cannot be replaced by another subscription.');
  if(!options.authoritative&&providerCreatedAt&&existing?.last_provider_event_created_at
      &&new Date(existing.last_provider_event_created_at)>new Date(providerCreatedAt))return {...existing,ignoredStaleEvent:true};
  const pending=existing?(await client.query(`SELECT change.*,
    (target.display_order<source.display_order OR COALESCE((change.request_quote->>'downgrade')::boolean,false)) AS is_downgrade FROM commercial_subscription_changes change
    JOIN commercial_plans source ON source.id=change.from_plan_id JOIN commercial_plans target ON target.id=change.to_plan_id
    WHERE change.account_id=$1 AND change.to_plan_id=$2 AND change.status='PENDING'
    ORDER BY change.created_at DESC LIMIT 1 FOR UPDATE`,[accountId,requestedPlanId])).rows[0]:null;
  const periodStart=item.current_period_start||data.current_period_start;
  const periodEnd=item.current_period_end||data.current_period_end;
  const eventPeriodStart=periodStart?new Date(Number(periodStart)*1000):new Date();
  const deferPlan=Boolean(pending?.is_downgrade&&pending.effective_at&&eventPeriodStart<new Date(pending.effective_at));
  const planId=deferPlan?existing.plan_id:requestedPlanId;
  const attemptId=data.metadata?.stockchief_checkout_attempt_id;
  const accepted=attemptId?(await client.query('SELECT * FROM commercial_checkout_attempts WHERE id=$1 AND account_id=$2',[attemptId,accountId])).rows[0]:null;
  if(attemptId&&!accepted)throw new ValidationError('The subscription does not match its saved checkout terms.');
  if(accepted&&(accepted.plan_id!==requestedPlanId||pricePlan.plan_version_id?.startsWith('wholesale-launch-')&&accepted.plan_version_id!==pricePlan.plan_version_id))
    throw new ValidationError('The Stripe price does not match the accepted plan version.');
  if(existing?.source==='WHOLESALE_TRIAL'&&!(accepted?.status==='COMPLETED'&&accepted.paid_at&&accepted.paid_subscription_id===data.id)){
    // A trial already has a workspace. Stripe ACTIVE alone must not unlock the
    // paid allowance before the matching, positive paid Checkout receipt.
    if(!accepted)throw new ValidationError('A trial conversion requires its saved checkout.');
    if(['canceled','incomplete_expired'].includes(data.status)){
      await client.query("UPDATE commercial_checkout_attempts SET status='EXPIRED',updated_at=now() WHERE id=$1 AND paid_at IS NULL",[accepted.id]);
      return (await client.query(`UPDATE account_subscriptions SET stripe_subscription_id=NULL,
       provider_state=provider_state-'pendingWholesaleSubscription',updated_at=now() WHERE account_id=$1 RETURNING *`,[accountId])).rows[0];
    }
    return (await client.query(`UPDATE account_subscriptions SET stripe_customer_id=$2,stripe_subscription_id=$3,
      provider_state=provider_state||$4::jsonb,updated_at=now() WHERE account_id=$1 RETURNING *`,
    [accountId,customerId,data.id,JSON.stringify({pendingWholesaleSubscription:data})])).rows[0];
  }
  const versionId=deferPlan?existing.plan_version_id:pending?.target_plan_version_id||(accepted?.plan_id===planId?accepted.plan_version_id:null)||pricePlan.plan_version_id||null;
  const plan=(await client.query('SELECT grace_days FROM commercial_plans WHERE id=$1',[planId])).rows[0];
  if(!plan)return null;
  const status=statusFromStripe(data);const now=new Date();
  const graceEnds=status==='GRACE'?new Date(now.getTime()+Number(plan.grace_days||7)*86400000).toISOString():null;
  const result=await client.query(`INSERT INTO account_subscriptions
    (id,account_id,plan_id,plan_version_id,status,billing_interval,stripe_customer_id,stripe_subscription_id,current_period_start,
     current_period_end,trial_ends_at,grace_ends_at,cancel_at_period_end,cancelled_at,source,provider_state,
     last_provider_event_created_at,updated_at)
    VALUES($1,$2,$3,COALESCE($16::text,(SELECT id FROM commercial_plan_versions WHERE plan_id=$3 AND status='ACTIVE' ORDER BY version_number DESC LIMIT 1)),
      $4,$5,$6,$7,to_timestamp($8),to_timestamp($9),to_timestamp($10),$11,$12,to_timestamp($13),
      'SELF_SERVICE',$14::jsonb,$15::timestamptz,now())
    ON CONFLICT(account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,status=EXCLUDED.status,source=EXCLUDED.source,
      plan_version_id=CASE WHEN account_subscriptions.plan_id=EXCLUDED.plan_id AND $17::boolean=false
        THEN COALESCE(account_subscriptions.plan_version_id,EXCLUDED.plan_version_id) ELSE EXCLUDED.plan_version_id END,
      billing_interval=EXCLUDED.billing_interval,stripe_customer_id=EXCLUDED.stripe_customer_id,
      stripe_subscription_id=EXCLUDED.stripe_subscription_id,current_period_start=EXCLUDED.current_period_start,
      current_period_end=EXCLUDED.current_period_end,trial_ends_at=EXCLUDED.trial_ends_at,
      grace_ends_at=CASE WHEN EXCLUDED.status='GRACE' THEN COALESCE(account_subscriptions.grace_ends_at,EXCLUDED.grace_ends_at)
        ELSE EXCLUDED.grace_ends_at END,cancel_at_period_end=EXCLUDED.cancel_at_period_end,
      cancelled_at=EXCLUDED.cancelled_at,provider_state=EXCLUDED.provider_state,
      last_provider_event_created_at=COALESCE(EXCLUDED.last_provider_event_created_at,account_subscriptions.last_provider_event_created_at),
      updated_at=now() RETURNING *`,
  [newId('sub'),accountId,planId,status,deferPlan?existing.billing_interval:
    (item.price?.recurring?.interval||item.plan?.interval)==='year'?'ANNUAL':'MONTHLY',
    typeof data.customer==='string'?data.customer:data.customer?.id, data.id,
    periodStart || null,periodEnd || null,data.trial_end || null,graceEnds,
    data.cancel_at_period_end?1:0,data.canceled_at || null,JSON.stringify({stripeStatus:data.status,stripePlanId:requestedPlanId,
      scheduledPlanId:deferPlan?requestedPlanId:null,scheduleId:typeof data.schedule==='string'?data.schedule:data.schedule?.id||null}),providerCreatedAt,versionId,
    existing?.source==='WHOLESALE_TRIAL'||Boolean(pending?.target_plan_version_id&&!deferPlan)
      ||Boolean(accepted?.plan_version_id&&existing&&existing.stripe_subscription_id!==data.id)]);
  let saved={...result.rows[0],scheduledChange:deferPlan?pending:null};
  if(existing?.source==='WHOLESALE_TRIAL')await client.query('UPDATE commercial_wholesale_trials SET converted_at=coalesce(converted_at,now()) WHERE account_id=$1',[accountId]);
  if(pending&&!deferPlan&&existing?.plan_id===saved.plan_id&&saved.plan_id===pending.to_plan_id&&saved.billing_interval===pending.request_quote?.interval){
    await client.query("UPDATE commercial_subscription_changes SET status='APPLIED',provider_reference=COALESCE(provider_reference,$2),updated_at=now() WHERE id=$1",[pending.id,data.id]);
  }
  if(saved.refunded_at&&status==='ACTIVE'){
   const prior=(await client.query('SELECT status,stripe_subscription_id FROM commercial_subscription_refund_retention WHERE account_id=$1',[accountId])).rows;
   if(prior.length&&prior.every(r=>r.status==='PURGED'&&r.stripe_subscription_id!==data.id))saved={...saved,...(await client.query('UPDATE account_subscriptions SET refunded_at=NULL,refund_deletion_at=NULL WHERE account_id=$1 RETURNING *',[accountId])).rows[0]};
  }
  if(existing&&existing.plan_id!==saved.plan_id){const applied=await client.query(`UPDATE commercial_subscription_changes
      SET status='APPLIED',effective_at=COALESCE(effective_at,now()),provider_reference=COALESCE(provider_reference,$4),updated_at=now()
      WHERE account_id=$1 AND from_plan_id=$2 AND to_plan_id=$3 AND status='PENDING' RETURNING id`,
    [saved.account_id,existing.plan_id,saved.plan_id,data.id]);if(!applied.rows.length)await client.query(`INSERT INTO commercial_subscription_changes
    (id,account_id,subscription_id,from_plan_id,to_plan_id,status,effective_at,provider_reference,resource_excess)
    VALUES($1,$2,$3,$4,$5,'APPLIED',now(),$6,'{}'::jsonb)`,[newId('subchange'),saved.account_id,saved.id,
    existing.plan_id,saved.plan_id,data.id]);}
  if(saved.cancel_at_period_end||saved.status==='CANCELLED'||saved.refunded_at)await require('../operations/postgres-job-queue').enqueue({query:client.query.bind(client),transaction:f=>f(client)},{kind:'commercial.capacity-reconcile',idempotencyKey:'capacity-stop:'+newId('cancel'),payload:{accountId:saved.account_id},maxAttempts:12});
  return saved;
}

async function handleBillingEvent(database,event) {
  try{return await database.transaction(async(client)=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`commercial-billing:${event.id}`]);
    const existing=(await client.query('SELECT status FROM commercial_billing_events WHERE provider_event_id=$1',[event.id])).rows[0];
    if(existing&&['PROCESSED','IGNORED'].includes(existing.status))return {duplicate:true};
    if(existing)await client.query(`UPDATE commercial_billing_events SET event_type=$2,status='RECEIVED',payload=$3::jsonb,
      error_message=NULL,processed_at=NULL WHERE provider_event_id=$1`,[event.id,event.type,JSON.stringify(event)]);
    else await client.query(`INSERT INTO commercial_billing_events(provider_event_id,event_type,status,payload)
      VALUES($1,$2,'RECEIVED',$3::jsonb)`,[event.id,event.type,JSON.stringify(event)]);
      const object=event.data?.object || {};let subscription=null;
      const capacityHandled=await require('./capacity-addons').receive(client,event);
      const addonHandled=object.metadata?.stockchief_purchase_id&&
        ['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed',
         'payment_intent.succeeded','payment_intent.payment_failed'].includes(event.type)
        ?await addons.receivePayment(client,event):false;
      if(['refund.created','refund.updated','refund.failed','charge.succeeded','charge.updated','charge.dispute.created','charge.dispute.updated','charge.dispute.closed'].includes(event.type))
        await require('./stripe-financials').handle(client,event);
      if(capacityHandled||addonHandled){} else if(event.type==='checkout.session.completed'){
        const attempt=(await client.query(`SELECT * FROM commercial_checkout_attempts WHERE stripe_checkout_session_id=$1 FOR UPDATE`,[object.id])).rows[0];
        if(attempt&&(object.metadata?.stockchief_account_id!==attempt.account_id||object.metadata?.stockchief_plan_id!==attempt.plan_id||attempt.paid_subscription_id&&attempt.paid_subscription_id!==(typeof object.subscription==='string'?object.subscription:object.subscription?.id)))throw new ValidationError('This paid checkout does not match its saved account, plan or subscription.');
        if(attempt&&object.payment_status==='paid'&&Number(object.amount_total)>0)await client.query(`UPDATE commercial_checkout_attempts SET status='COMPLETED',paid_at=coalesce(paid_at,to_timestamp($2)),paid_provider_event_id=coalesce(paid_provider_event_id,$3),paid_subscription_id=coalesce(paid_subscription_id,$4),
          promo_status=CASE WHEN promo_status='RESERVED' THEN 'REDEEMED' ELSE promo_status END,updated_at=now() WHERE id=$1`,[attempt.id,event.created,event.id,typeof object.subscription==='string'?object.subscription:object.subscription?.id]);
        if(attempt&&object.payment_status==='paid'&&Number(object.amount_total)>0){
          const trial=(await client.query("SELECT * FROM account_subscriptions WHERE account_id=$1 AND source='WHOLESALE_TRIAL' FOR UPDATE",[attempt.account_id])).rows[0];
          const pending=trial?.provider_state?.pendingWholesaleSubscription;
          if(pending?.id===(typeof object.subscription==='string'?object.subscription:object.subscription?.id))subscription=await upsertSubscription(client,pending,{authoritative:true,providerCreatedAt:event.created?new Date(Number(event.created)*1000).toISOString():null});
        }
      } else if(event.type==='checkout.session.expired'){
        const attempt=(await client.query(`SELECT * FROM commercial_checkout_attempts WHERE stripe_checkout_session_id=$1 FOR UPDATE`,[object.id])).rows[0];
        if(attempt){if(attempt.promo_code&&attempt.promo_status==='RESERVED')await client.query(`UPDATE commercial_promo_codes
            SET redeemed_count=GREATEST(0,redeemed_count-1) WHERE code=$1`,[attempt.promo_code]);
          await client.query(`UPDATE commercial_checkout_attempts SET status='EXPIRED',
            promo_status=CASE WHEN promo_status='RESERVED' THEN 'RELEASED' ELSE promo_status END,updated_at=now() WHERE id=$1`,[attempt.id]);}
      } else if(event.type.startsWith('customer.subscription.')){const accountId=object.metadata?.stockchief_account_id;
        const previous=accountId?(await client.query('SELECT * FROM account_subscriptions WHERE account_id=$1',[accountId])).rows[0]:null;
        subscription=await upsertSubscription(client,object,{providerCreatedAt:event.created
          ?new Date(Number(event.created)*1000).toISOString():null});
        if(subscription&&!subscription.ignoredStaleEvent&&!previous&&entitlements.operationalAccess(subscription).canOperate)await client.query(`INSERT INTO commercial_funnel_events
          (id,event_name,account_id,plan_id,source_path,detail) VALUES($1,'subscription_activated',$2,$3,'stripe_webhook',$4::jsonb)
          ON CONFLICT DO NOTHING`,[newId('funnel'),subscription.account_id,subscription.plan_id,
          JSON.stringify({stripeSubscriptionId:subscription.stripe_subscription_id})]);
        if(subscription&&!subscription.ignoredStaleEvent&&previous&&previous.plan_id!==subscription.plan_id)await client.query(`INSERT INTO commercial_funnel_events
          (id,event_name,account_id,plan_id,source_path,detail) VALUES($1,'upgrade_completed',$2,$3,'stripe_webhook',$4::jsonb)`,
        [newId('funnel'),subscription.account_id,subscription.plan_id,JSON.stringify({fromPlan:previous.plan_id,toPlan:subscription.plan_id})]);
        if(subscription&&!subscription.ignoredStaleEvent&&object.cancel_at_period_end&&!Number(previous?.cancel_at_period_end||0))await client.query(`INSERT INTO commercial_funnel_events
          (id,event_name,account_id,plan_id,source_path,detail) VALUES($1,'cancellation',$2,$3,'stripe_webhook',$4::jsonb)`,
        [newId('funnel'),subscription.account_id,subscription.plan_id,JSON.stringify({atPeriodEnd:true})]);
      }
      else if(event.type==='invoice.payment_failed'){
        const invoiceSubscription=typeof object.subscription==='string'?object.subscription:object.subscription?.id||object.parent?.subscription_details?.subscription;
        const existing=(await client.query('SELECT * FROM account_subscriptions WHERE stripe_subscription_id=$1 FOR UPDATE',
          [invoiceSubscription||null])).rows[0];
        const invoiceCustomer=typeof object.customer==='string'?object.customer:object.customer?.id;
        if(existing&&existing.stripe_customer_id===invoiceCustomer&&existing.status!=='CANCELLED'&&existing.source!=='WHOLESALE_TRIAL'){
          if(object.billing_reason==='subscription_update'){
            // A declined upgrade does not revoke the customer's already-paid tier.
            // Stripe's pending update and subsequent subscription webhook decide the upgrade.
            await client.query('UPDATE account_subscriptions SET provider_state=provider_state||$2::jsonb WHERE id=$1',
              [existing.id,JSON.stringify({latestFailedUpgradeInvoice:object.id})]);
          }else{
          const plan=(await client.query('SELECT grace_days FROM commercial_plans WHERE id=$1',[existing.plan_id])).rows[0];
          const providerCreatedAt=event.created?new Date(Number(event.created)*1000).toISOString():null;
          const failed=(await client.query(`UPDATE account_subscriptions SET status='GRACE',
            grace_ends_at=COALESCE(grace_ends_at,now()+($2||' days')::interval),
            provider_state=provider_state||$3::jsonb,last_provider_event_created_at=COALESCE($4::timestamptz,last_provider_event_created_at),
            updated_at=now() WHERE id=$1 AND ($4::timestamptz IS NULL OR last_provider_event_created_at IS NULL
              OR last_provider_event_created_at<=$4::timestamptz) RETURNING account_id,grace_ends_at`,
          [existing.id,String(Number(plan?.grace_days||7)),JSON.stringify({latestFailedInvoice:object.id}),providerCreatedAt])).rows[0];
          if(failed)await notifications.queuePaymentFailed(client,{eventId:event.id,accountId:failed.account_id,
            graceEnds:failed.grace_ends_at});}}
      } else if(event.type==='invoice.paid'){
        const customer=typeof object.customer==='string'?object.customer:object.customer?.id;
        const invoiceSubscription=typeof object.subscription==='string'?object.subscription:object.subscription?.id||object.parent?.subscription_details?.subscription;
        const providerCreatedAt=event.created?new Date(Number(event.created)*1000).toISOString():null;
        await client.query(`UPDATE account_subscriptions SET status=CASE WHEN status='CANCELLED' THEN status ELSE 'ACTIVE' END,grace_ends_at=NULL,
          provider_state=provider_state||$2::jsonb,last_provider_event_created_at=COALESCE($3::timestamptz,last_provider_event_created_at),
          updated_at=now() WHERE stripe_subscription_id=$1 AND stripe_customer_id=$4 AND source<>'WHOLESALE_TRIAL'
            AND (status<>'GRACE' OR provider_state->>'latestFailedInvoice'=$5)
            AND ($3::timestamptz IS NULL OR last_provider_event_created_at IS NULL
            OR last_provider_event_created_at<=$3::timestamptz)`,
        [invoiceSubscription||null,JSON.stringify({latestPaidInvoice:object.id}),providerCreatedAt,customer,object.id]);
        const owner=(await client.query('SELECT account_id FROM account_subscriptions WHERE stripe_subscription_id=$1 AND stripe_customer_id=$2',
          [invoiceSubscription||null,customer])).rows[0];
        const legacyIntent=typeof object.payment_intent==='string'?object.payment_intent:object.payment_intent?.id;
        const paymentIntentIds=[...new Set([legacyIntent,...(object.payments?.data||[])
          .filter(payment=>payment.status==='paid'&&payment.payment?.type==='payment_intent')
          .map(payment=>typeof payment.payment.payment_intent==='string'?payment.payment.payment_intent:payment.payment.payment_intent?.id)].filter(Boolean))];
        if(!owner&&(invoiceSubscription||Number(object.amount_paid||0)>0))
          throw new ValidationError('This paid Stripe invoice is awaiting authoritative subscription ownership. Retry reconciliation after its subscription webhook.');
        if(owner)await client.query(`INSERT INTO commercial_revenue_events(id,account_id,source_id,kind,amount_minor,currency,period_start,period_end,occurred_at,detail)
          VALUES($1,$2,$3,'SUBSCRIPTION',$4,$5,to_timestamp($6),to_timestamp($7),to_timestamp($8),$9::jsonb) ON CONFLICT(source_id) DO NOTHING`,
          // The signed webhook establishes ownership and paid status, not verified
          // cash revenue. A separate invoice/payment read must establish the
          // actual amount before this receipt contributes to margin reporting.
          [newId('revenue'),owner.account_id,`invoice:${object.id}`,0,
            String(object.currency||'usd').toUpperCase(),object.period_start||null,object.period_end||null,event.created||Math.floor(Date.now()/1000),
            JSON.stringify({invoiceId:object.id,stripeSubscriptionId:invoiceSubscription,paymentIntentId:paymentIntentIds[0]||null,paymentIntentIds,
              unverifiedAmountPaid:object.amount_paid,taxes:object.total_taxes||null,discounts:object.total_discount_amounts||[],
              stripeCashVerified:false})]);
        if(owner){
          const durable={query:client.query.bind(client),transaction:fn=>fn(client)};
          await require('../operations/postgres-job-queue').enqueue(durable,{kind:'commercial.stripe-invoice-sync',
            idempotencyKey:`stripe-invoice:${object.id}`,payload:{accountId:owner.account_id,invoiceId:object.id},maxAttempts:8});
          const receipt=(await client.query('SELECT detail FROM commercial_revenue_events WHERE source_id=$1 AND account_id=$2',
            [`invoice:${object.id}`,owner.account_id])).rows[0];
          if(receipt?.detail?.stripeCashVerified!==true)await client.query(`INSERT INTO commercial_critical_warnings
            (id,account_id,fingerprint,code,detail) VALUES($1,$2,$3,'UNVERIFIED_STRIPE_INVOICE_CASH',$4::jsonb)
            ON CONFLICT(fingerprint) DO UPDATE SET status='OPEN',code=EXCLUDED.code,detail=EXCLUDED.detail`,
            [newId('critical'),owner.account_id,`invoice-payments:${object.id}`,
              JSON.stringify({invoiceId:object.id,paidInvoiceAmount:object.amount_paid,notVerifiedAsStripeCash:true})]);
          for(const intent of paymentIntentIds){await client.query(`INSERT INTO commercial_critical_warnings(id,account_id,fingerprint,code,detail)
            VALUES($1,$2,$3,'MISSING_STRIPE_FEE',$4::jsonb) ON CONFLICT(fingerprint) DO UPDATE SET status='OPEN'`,
            [newId('critical'),owner.account_id,`stripe-payment-fee:${intent}`,JSON.stringify({paymentIntentId:intent,invoiceId:object.id})]);
            await require('./stripe-financials').reconcileForPayment(client,intent);}
        }
      }
      // A signed paid Checkout and an active subscription may arrive in either
      // order. Provision once even if the customer closes the return window.
      const activationAccountId=object.metadata?.stockchief_account_id||subscription?.account_id||((typeof object.customer==='string'?object.customer:object.customer?.id)?(await client.query('SELECT account_id FROM account_subscriptions WHERE stripe_customer_id=$1',[typeof object.customer==='string'?object.customer:object.customer.id])).rows[0]?.account_id:null);
      if(activationAccountId){
       const ready=(await client.query(`SELECT a.id FROM accounts a JOIN account_subscriptions s ON s.account_id=a.id JOIN commercial_checkout_attempts t ON t.account_id=a.id AND t.plan_id=s.plan_id WHERE a.id=$1 AND a.plan='commercial_pending' AND a.email_verified_at IS NOT NULL AND s.status='ACTIVE' AND s.refunded_at IS NULL AND t.status='COMPLETED' AND t.paid_at IS NOT NULL AND t.paid_subscription_id=s.stripe_subscription_id LIMIT 1`,[activationAccountId])).rows[0];
       if(ready){const scoped={query:client.query.bind(client),transaction:fn=>fn(client)};await require('./context').run({database:scoped,scope:{accountId:ready.id,workspaceId:null}},()=>require('../domain/postgres-auth-service').provisionFirstWorkspace(scoped,ready.id));}
      }
      await client.query(`UPDATE commercial_billing_events SET status=$2,processed_at=now() WHERE provider_event_id=$1`,
        [event.id,subscription||addonHandled||event.type.startsWith('checkout.')||event.type.startsWith('invoice.')
          ||event.type.startsWith('refund.')||event.type.startsWith('charge.')?'PROCESSED':'IGNORED']);
      await client.query("UPDATE commercial_critical_warnings SET status='RESOLVED' WHERE fingerprint=$1",[`billing-event:${event.id}`]);
      return {duplicate:false,subscription};
  },{isolation:'SERIALIZABLE',retrySafe:true});}catch(error){await database.query(`INSERT INTO commercial_billing_events
    (provider_event_id,event_type,status,payload,error_message,processed_at) VALUES($1,$2,'FAILED',$3::jsonb,$4,now())
    ON CONFLICT(provider_event_id) DO UPDATE SET status='FAILED',payload=EXCLUDED.payload,error_message=EXCLUDED.error_message,
      processed_at=now() WHERE commercial_billing_events.status NOT IN ('PROCESSED','IGNORED')`,
  [event.id,event.type,JSON.stringify(event),String(error.message||error).slice(0,1000)]);
    await database.query(`INSERT INTO commercial_critical_warnings(id,fingerprint,code,detail)
      VALUES($1,$2,'BILLING_EVENT_RECONCILIATION_REQUIRED',$3::jsonb)
      ON CONFLICT(fingerprint) DO UPDATE SET status='OPEN',detail=EXCLUDED.detail`,[newId('critical'),`billing-event:${event.id}`,
        JSON.stringify({eventId:event.id,eventType:event.type,error:String(error.message||error).slice(0,500)})]);
    throw error;}
}

async function track(database,input={}) {
  if(!config.commercial.analyticsEnabled)return {recorded:false};
  await database.query(`INSERT INTO commercial_funnel_events(id,event_name,anonymous_id,account_id,plan_id,source_path,detail)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,[newId('funnel'),input.eventName,input.anonymousId||null,input.accountId||null,
    input.planId||null,input.sourcePath||null,JSON.stringify(input.detail||{})]);
  return {recorded:true};
}

async function trackOnce(database,input={}){
  if(!config.commercial.analyticsEnabled)return {recorded:false};
  const result=await database.query(`INSERT INTO commercial_funnel_events
    (id,event_name,anonymous_id,account_id,plan_id,source_path,detail) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
    ON CONFLICT DO NOTHING RETURNING id`,[newId('funnel'),input.eventName,input.anonymousId||null,input.accountId||null,
    input.planId||null,input.sourcePath||null,JSON.stringify(input.detail||{})]);
  return {recorded:Boolean(result.rows.length)};
}

async function prepareOverageCharges(database,customerId){
  return []; // Compatibility only: implicit overage charging has been retired.
}

async function deliverOverageCharges(database,customerId,provider=stripe,providerOptions={}){
  return []; // Existing ledger history is retained, but must never initiate new charges.
}

module.exports={listPlans,getPlan,getSelfServicePlan,validatePromotion,beginCheckout,completeCheckoutAttempt,releaseCheckoutAttempt,
  subscriptionChangeQuote,requestSubscriptionChange,setSubscriptionCancellation,statusFromStripe,upsertSubscription,
  handleBillingEvent,track,trackOnce,prepareOverageCharges,deliverOverageCharges};
