'use strict';
const offer=require('./offers/wholesale-launch-2026-12-07');
const {ValidationError}=require('../domain/errors');
const versionId=id=>offer.id+':'+id;
async function bind(client,priceId,version,interval){
 if(!priceId)return;
 const amount=Number(interval==='ANNUAL'?version.annual_amount_minor:version.monthly_amount_minor);
 const saved=(await client.query(`INSERT INTO commercial_plan_price_bindings
  (stripe_price_id,plan_id,plan_version_id,billing_interval,amount_minor,currency) VALUES($1,$2,$3,$4,$5,$6)
  ON CONFLICT(stripe_price_id) DO UPDATE SET stripe_price_id=EXCLUDED.stripe_price_id RETURNING *`,
 [priceId,version.plan_id,version.id,interval,amount,version.currency])).rows[0];
 if(saved.plan_id!==version.plan_id||saved.plan_version_id!==version.id||saved.billing_interval!==interval||Number(saved.amount_minor)!==amount||saved.currency!==version.currency)
  throw new ValidationError('This Stripe price is already bound to different purchased terms.');
}
// Called explicitly after the offer's regression and capacity checks. All six
// immutable Stripe prices are verified before the atomic catalog publication.
async function publish(database,{prices,provider,providerOptions={},qualification}={}){
 if(qualification?.offerId!==offer.id||qualification.costReview!==true||qualification.capacityReview!==true)
  throw new ValidationError('The approved offer requires its cost and capacity review before publication.');
 const seen=new Set();
 for(const [id,plan] of Object.entries(offer.plans))for(const [interval,amount] of [['MONTHLY',plan.monthlyMinor],['ANNUAL',plan.annualMinor]]){
  const priceId=prices?.[id]?.[interval],price=priceId&&await provider.retrievePrice(priceId,providerOptions);
  if(!price||qualification.livePrices===true&&price.livemode!==true||seen.has(priceId)||price.id!==priceId||price.active!==true||price.type!=='recurring'||String(price.currency).toUpperCase()!=='USD'||
    Number(price.unit_amount)!==amount||price.recurring?.interval!==(interval==='ANNUAL'?'year':'month')||Number(price.recurring.interval_count||1)!==1)
   throw new ValidationError('A new Stripe price does not match the approved wholesale offer.');
  seen.add(priceId);
 }
 // Renewals can use an older Stripe price no longer stored in today's catalog.
 // Read and bind those exact purchased prices before changing the catalog.
 const legacy=[];
 for(const sub of (await database.query(`SELECT s.*,v.currency,v.monthly_amount_minor,v.annual_amount_minor FROM account_subscriptions s
  LEFT JOIN commercial_plan_versions v ON v.id=s.plan_version_id WHERE s.plan_id=ANY($1::text[]) AND s.stripe_subscription_id IS NOT NULL`,[Object.keys(offer.plans)])).rows){
  if(typeof provider.retrieveSubscription!=='function')throw new ValidationError('Existing Stripe subscription prices must be verified before publication.');
  const remote=await provider.retrieveSubscription(sub.stripe_subscription_id,providerOptions),item=remote.items?.data?.[0],price=item?.price||item?.plan;
  const customer=typeof remote.customer==='string'?remote.customer:remote.customer?.id;
  const interval=(price?.recurring?.interval||price?.interval)==='year'?'ANNUAL':'MONTHLY';
  const version=sub.plan_version_id?sub:(await require('./published-plans').active(database,sub.plan_id));
  if(remote.id!==sub.stripe_subscription_id||customer!==sub.stripe_customer_id||!price?.id||!version||
    Number(price.unit_amount??price.amount)!==Number(interval==='ANNUAL'?version.annual_amount_minor:version.monthly_amount_minor)||
    String(price.currency).toUpperCase()!==version.currency)
   throw new ValidationError('An existing Stripe subscription does not match its purchased price snapshot. No catalog terms changed.');
  legacy.push({sub,priceId:price.id,interval,version});
 }
 return database.transaction(async client=>{
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('commercial-wholesale-publication',0))");
  for(const entry of legacy){
   const locked=(await client.query('SELECT * FROM account_subscriptions WHERE account_id=$1 FOR UPDATE',[entry.sub.account_id])).rows[0];
   if(locked.plan_version_id!==entry.sub.plan_version_id||locked.plan_id!==entry.sub.plan_id||locked.stripe_subscription_id!==entry.sub.stripe_subscription_id)
    throw new ValidationError('An existing subscription changed during publication. Retry with fresh provider evidence.');
   await bind(client,entry.priceId,{...entry.version,id:entry.sub.plan_version_id||entry.version.id},entry.interval);
  }
  let changed=false;
  for(const [id,plan] of Object.entries(offer.plans)){
   const old=(await client.query("SELECT * FROM commercial_plan_versions WHERE plan_id=$1 AND status='ACTIVE' ORDER BY version_number DESC LIMIT 1 FOR UPDATE",[id])).rows[0];
   if(!old)throw new ValidationError('The existing plan snapshot is missing.');
   const global=(await client.query('SELECT * FROM commercial_plans WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(old.id===versionId(id)){
    if(global.stripe_monthly_price_id!==prices[id].MONTHLY||global.stripe_annual_price_id!==prices[id].ANNUAL)
     throw new ValidationError('The approved offer is already published with different prices.');
    continue;
   }
   changed=true;
   await bind(client,global.stripe_monthly_price_id,old,'MONTHLY');await bind(client,global.stripe_annual_price_id,old,'ANNUAL');
   await client.query('UPDATE account_subscriptions SET plan_version_id=$2 WHERE plan_id=$1 AND plan_version_id IS NULL',[id,old.id]);
   const meters=old.meters.map(m=>Object.hasOwn(plan.limits,m.meter)?{...m,included_units:plan.limits[m.meter],hard_limit:plan.limits[m.meter]}:m);
   const byMeter=new Set(meters.map(m=>m.meter));
   for(const m of require('./offers/approved-2026-11-02').meters(id))if(!byMeter.has(m.meter))meters.push({...m,included_units:plan.limits[m.meter],hard_limit:plan.limits[m.meter]});
   const entitlements=old.entitlements.map(e=>offer.essential.includes(e.capability)?{...e,enabled:1}:e);
   for(const capability of offer.essential)if(!entitlements.some(e=>e.capability===capability))entitlements.push({capability,enabled:1,configuration:{}});
   const configuration=offer.configuration(id,old.configuration);
   await client.query("UPDATE commercial_plan_versions SET status='RETIRED',effective_until=now() WHERE plan_id=$1 AND status='ACTIVE'",[id]);
   await client.query(`INSERT INTO commercial_plan_versions(id,plan_id,version_number,status,currency,monthly_amount_minor,annual_amount_minor,entitlements,meters,configuration)
    VALUES($1,$2,$3,'ACTIVE','USD',$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)`,
   [versionId(id),id,Number(old.version_number)+1,plan.monthlyMinor,plan.annualMinor,JSON.stringify(entitlements),JSON.stringify(meters),JSON.stringify(configuration)]);
   const current={id:versionId(id),plan_id:id,currency:'USD',monthly_amount_minor:plan.monthlyMinor,annual_amount_minor:plan.annualMinor};
   await bind(client,prices[id].MONTHLY,current,'MONTHLY');await bind(client,prices[id].ANNUAL,current,'ANNUAL');
   await client.query(`UPDATE commercial_plans SET public_name=$2,monthly_amount_minor=$3,annual_amount_minor=$4,
    stripe_monthly_price_id=$5,stripe_annual_price_id=$6,outcome=$7,audience='Nonperishable B2B wholesalers and distributors',trial_days=14,packaging_status='APPROVED',updated_at=now() WHERE id=$1`,
   [id,plan.name,plan.monthlyMinor,plan.annualMinor,prices[id].MONTHLY,prices[id].ANNUAL,plan.outcome]);
   // Fallback for administrator controls; purchased subscriptions use snapshots.
   for(const m of meters)await client.query(`UPDATE commercial_plan_meters SET included_units=$3,hard_limit=$4 WHERE plan_id=$1 AND meter=$2`,[id,m.meter,m.included_units,m.hard_limit]);
   for(const capability of offer.essential)await client.query(`INSERT INTO commercial_plan_entitlements(plan_id,capability,enabled,configuration) VALUES($1,$2,1,'{}') ON CONFLICT(plan_id,capability) DO UPDATE SET enabled=1`,[id,capability]);
  }
  if(changed)await require('./control-service').audit(client,{subjectType:'commercial_offer',subjectId:offer.id,action:'published',
   afterState:{prices,monthlyMinor:[9900,24900,49900],annualMinor:[99000,249000,499000],trialDays:14,trialAiCredits:500},
   reason:'December 7 prospective AI allowance reduction; prices, essential workflows, existing subscriptions and grants preserved.'});
  return {offerId:offer.id,status:'PUBLISHED',existingSubscriptionsMigrated:0};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
module.exports={publish,versionId};
