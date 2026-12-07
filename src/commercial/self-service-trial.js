'use strict';
const {ValidationError,AuthorizationError}=require('../domain/errors');
// New accounts pay at checkout. Historical trial rows and their purchased
// allowance snapshots remain authoritative for accounts already activated.
function policy(){return {enabled:false,days:0,planId:null,aiCredits:0};}
async function activate(database,accountId,input={},options={}){
 return database.transaction(async client=>{
  const account=(await client.query('SELECT * FROM accounts WHERE id=$1 FOR UPDATE',[accountId])).rows[0];
  if(!account?.email_verified_at)throw new AuthorizationError('Verify your email before activating your inventory.');
  const scoped={query:client.query.bind(client),transaction:fn=>fn(client)};
  if(await require('../domain/postgres-account-access').disabled(scoped,accountId))throw new AuthorizationError('This account is disabled. Contact support.');
  await require('./postgres-shopify-billing').assertNoShopify(client,accountId);
  const prior=(await client.query('SELECT * FROM commercial_wholesale_trials WHERE account_id=$1',[accountId])).rows[0];
  const existing=(await client.query('SELECT * FROM account_subscriptions WHERE account_id=$1 FOR UPDATE',[accountId])).rows[0];
  if(prior){if(existing?.source==='WHOLESALE_TRIAL'&&existing.status==='TRIALING'&&existing.plan_id===prior.plan_id&&existing.plan_version_id===prior.plan_version_id&&prior.workspace_id&&new Date(prior.ends_at)>new Date()&&new Date(existing.trial_ends_at)>new Date()&&(await client.query('SELECT 1 FROM workspaces WHERE id=$1 AND owner_account_id=$2',[prior.workspace_id,accountId])).rows.length)return {workspaceId:prior.workspace_id,replayed:true};
   throw new ValidationError('This account has already used its free trial. Subscribe to continue with your saved records.');}
  throw new ValidationError('New subscriptions require payment at secure checkout and include a 14-day money-back guarantee. Existing active trials keep their promised terms.');
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
module.exports={policy,activate};
