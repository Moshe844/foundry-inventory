'use strict';
const {ValidationError,AuthorizationError}=require('../domain/errors');
const offer=require('./offers/wholesale-launch-2026-12-07'),{newId}=require('../lib/util');
// A published, qualified offer enables a bounded trial. Environment flags and
// historical disabled SELF_SERVICE_TRIAL rows cannot grant free access.
function policy(plan){const enabled=plan?.configuration?.wholesaleOfferId===offer.id;
 return {enabled,days:enabled?offer.trial.days:0,planId:enabled?plan.id:null,aiCredits:enabled?offer.trial.aiCredits:0};}
async function activate(database,accountId,input={},options={}){
 const plan=await require('./service').getSelfServicePlan(database,input.planId);
 if(!policy(plan).enabled)throw new ValidationError('A free trial is not available for this plan. Choose a paid plan and complete secure checkout to activate your inventory.');
 await require('./release').assertSubscriptionCheckoutOpen(database,options);
 return database.transaction(async client=>{
  const account=(await client.query('SELECT * FROM accounts WHERE id=$1 FOR UPDATE',[accountId])).rows[0];
  if(!account?.email_verified_at)throw new AuthorizationError('Verify your email before starting a trial.');
  const scoped={query:client.query.bind(client),transaction:fn=>fn(client)};
  if(await require('../domain/postgres-account-access').disabled(scoped,accountId))throw new AuthorizationError('This account is disabled. Contact support.');
  await require('./postgres-shopify-billing').assertNoShopify(client,accountId);
  const prior=(await client.query('SELECT * FROM commercial_wholesale_trials WHERE account_id=$1',[accountId])).rows[0];
  const existing=(await client.query('SELECT * FROM account_subscriptions WHERE account_id=$1 FOR UPDATE',[accountId])).rows[0];
  if(prior){if(existing?.source==='WHOLESALE_TRIAL'&&prior.workspace_id&&new Date(prior.ends_at)>new Date())return {workspaceId:prior.workspace_id,replayed:true};
   throw new ValidationError('This account has already used its free trial. Subscribe to continue with your saved records.');}
  if(existing||account.plan!=='commercial_pending'||(await client.query('SELECT 1 FROM workspaces WHERE owner_account_id=$1 LIMIT 1',[accountId])).rows.length)
   throw new ValidationError('The free trial is for a new StockChief business. Your existing purchased terms remain in place.');
  const dates=(await client.query("SELECT now() AS start,now()+interval '336 hours' AS finish")).rows[0];
  await client.query(`INSERT INTO account_subscriptions(id,account_id,plan_id,plan_version_id,status,billing_interval,source,current_period_start,current_period_end,trial_ends_at)
   VALUES($1,$2,$3,$4,'TRIALING','CUSTOM','WHOLESALE_TRIAL',$5,$6,$6)`,[newId('sub'),accountId,plan.id,plan.active_plan_version_id,dates.start,dates.finish]);
  const workspace=await require('./context').run({database:scoped,scope:{accountId,workspaceId:null}},()=>require('../domain/postgres-auth-service').provisionFirstWorkspace(scoped,accountId));
  await client.query(`INSERT INTO commercial_wholesale_trials(account_id,plan_id,plan_version_id,workspace_id,started_at,ends_at,initial_ai_credits)
   VALUES($1,$2,$3,$4,$5,$6,$7)`,[accountId,plan.id,plan.active_plan_version_id,workspace.workspaceId,dates.start,dates.finish,offer.trial.aiCredits]);
  await require('./control-service').audit(client,{actorAccountId:accountId,subjectType:'wholesale_trial',subjectId:accountId,action:'started',afterState:{planId:plan.id,endsAt:dates.finish,aiCredits:offer.trial.aiCredits},reason:'Owner started the approved 14-day trial; no card or automatic billing.'});
  return {...workspace,endsAt:dates.finish};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
module.exports={policy,activate};
