'use strict';

const { DomainError } = require('../domain/errors');
const config = require('../config');
const catalog = require('./catalog');
const notifications = require('./notifications');
const { newId } = require('../lib/util');
const wallet=require('./wallet');

class EntitlementError extends DomainError {
  constructor(message, details = {}) {
    super(message, { code:'entitlement_required', status:402 });
    this.details = details;
  }
}

const ACCESSIBLE = new Set(['ACTIVE','TRIALING','GRACE','COMP']);

async function subscriptionFor(database, accountId) {
  if (!accountId) return null;
  const subscription = (await database.query(`SELECT subscription.*,access.disabled_at AS platform_access_disabled_at,version.plan_id AS version_plan_id,
      COALESCE(version.configuration->>'publicName',CASE WHEN version.plan_id='pro' THEN 'Pro' ELSE plan.public_name END) AS plan_name,plan.outcome AS plan_outcome,
      plan.grace_days,COALESCE(version.currency,plan.currency) AS currency,
      COALESCE(version.monthly_amount_minor,plan.monthly_amount_minor) AS monthly_amount_minor,
      COALESCE(version.annual_amount_minor,plan.annual_amount_minor) AS annual_amount_minor,version.configuration AS plan_configuration
      FROM account_subscriptions subscription JOIN commercial_plans plan ON plan.id=subscription.plan_id LEFT JOIN platform_account_access access ON access.account_id=subscription.account_id
      LEFT JOIN commercial_plan_versions version ON version.id=subscription.plan_version_id
      WHERE subscription.account_id=$1`, [accountId])).rows[0] || null;
  if(!subscription)return null;
  if(subscription.plan_version_id&&subscription.version_plan_id!==subscription.plan_id){subscription.plan_version_id=null;subscription.plan_configuration={};}
  return {...subscription,cancel_at_period_end:Boolean(Number(subscription.cancel_at_period_end))};
}

function operationalAccess(subscription, now = new Date()) {
  if (!subscription) return {mode:'UNSUBSCRIBED',canOperate:false,canRead:true};
  if(subscription.platform_access_disabled_at)return {mode:'ACCESS_DISABLED',canOperate:false,canRead:false};
  if(subscription.refunded_at)return {mode:'REFUNDED_READ_ONLY',canOperate:false,canRead:true,deleteAfter:subscription.refund_deletion_at};
  if(subscription.source==='SELF_SERVICE_TRIAL')return {mode:'PAID_ACTIVATION_REQUIRED',canOperate:false,canRead:true};
  if(subscription.source==='WHOLESALE_TRIAL'&&(!subscription.trial_ends_at||subscription.status!=='TRIALING'||new Date(subscription.trial_ends_at)<=now))
    return {mode:'TRIAL_EXPIRED',canOperate:false,canRead:true};
  if(subscription.source==='SHOPIFY'&&subscription.status==='ACTIVE'&&(!subscription.current_period_end||new Date(subscription.current_period_end)<=now))
    return {mode:'SUSPENDED',canOperate:false,canRead:true};
  if(subscription.status==='GRACE'&&subscription.grace_ends_at&&new Date(subscription.grace_ends_at)<=now)
    return {mode:'SUSPENDED',canOperate:false,canRead:true};
  if(subscription.status==='TRIALING'&&subscription.trial_ends_at&&new Date(subscription.trial_ends_at)<=now)
    return {mode:'SUSPENDED',canOperate:false,canRead:true};
  if (ACCESSIBLE.has(subscription.status)) return {mode:subscription.status,canOperate:true,canRead:true};
  if (subscription.status === 'CANCELLED' && subscription.current_period_end
      && new Date(subscription.current_period_end) > now) return {mode:'CANCELLED_TERM',canOperate:true,canRead:true};
  return {mode:subscription.status,canOperate:false,canRead:true};
}

async function capabilityState(database, scope, capability, options = {}) {
  capability=catalog.canonicalCapability(capability);
  return (await capabilityStates(database,scope,[capability],options)).get(capability);
}

// A fresh authorization snapshot, not a cache or a spending permit. Keep native
// PostgreSQL types for subscription fields; override bigint text and timestamps
// are restored losslessly to the same pg result shape as the individual reads.
async function capabilitySnapshot(database,scope,keys,now){
 wallet.assertScopeMatch(scope,true);
 const found=(await database.query(`WITH base AS (
  SELECT ($2::text IS NULL OR EXISTS(SELECT 1 FROM workspaces WHERE id=$2 AND owner_account_id=$1)) AS scope_valid,
   subscription.*,access.disabled_at AS platform_access_disabled_at,version.plan_id AS version_plan_id,version.entitlements AS version_entitlements,version.configuration AS plan_configuration,
   COALESCE(version.configuration->>'publicName',CASE WHEN version.plan_id='pro' THEN 'Pro' ELSE plan.public_name END) AS plan_name,plan.outcome AS plan_outcome,plan.grace_days,
   COALESCE(version.currency,plan.currency) AS currency,COALESCE(version.monthly_amount_minor,plan.monthly_amount_minor) AS monthly_amount_minor,
   COALESCE(version.annual_amount_minor,plan.annual_amount_minor) AS annual_amount_minor
  FROM (SELECT 1) anchor LEFT JOIN account_subscriptions subscription ON subscription.account_id=$1
  LEFT JOIN platform_account_access access ON access.account_id=$1
  LEFT JOIN commercial_plans plan ON plan.id=subscription.plan_id
  LEFT JOIN commercial_plan_versions version ON version.id=subscription.plan_version_id)
 SELECT base.*,keys.capability AS snapshot_capability,
  CASE WHEN o.id IS NULL THEN NULL ELSE to_jsonb(o)||jsonb_build_object('enabled',o.enabled::text,'limit_units',o.limit_units::text) END AS snapshot_override,
  CASE WHEN base.plan_version_id IS NOT NULL AND base.version_plan_id=base.plan_id THEN
   (SELECT jsonb_build_object('enabled',entry->>'enabled','configuration',COALESCE(entry->'configuration','{}'::jsonb))
    FROM jsonb_array_elements(base.version_entitlements) entry WHERE entry->>'capability'=keys.capability LIMIT 1)
  WHEN pe.capability IS NOT NULL THEN jsonb_build_object('enabled',pe.enabled::text,'configuration',pe.configuration) ELSE NULL END AS snapshot_plan
 FROM base CROSS JOIN unnest($3::text[]) AS keys(capability)
 LEFT JOIN LATERAL (SELECT * FROM commercial_entitlement_overrides
  WHERE (account_id=$1 OR workspace_id=$2) AND capability=keys.capability AND starts_at<=COALESCE($4::timestamptz,now())
   AND (ends_at IS NULL OR ends_at>COALESCE($4::timestamptz,now()))
  ORDER BY CASE WHEN workspace_id IS NOT NULL THEN 0 ELSE 1 END,created_at DESC LIMIT 1) o ON true
 LEFT JOIN commercial_plan_entitlements pe ON pe.plan_id=base.plan_id AND pe.capability=keys.capability`,
 [scope.accountId,scope.workspaceId||null,keys.length?keys:[null],now||null])).rows;
 wallet.assertScopeMatch(scope,found[0]?.scope_valid===true);
 const {scope_valid,version_entitlements,snapshot_capability,snapshot_override,snapshot_plan,...value}=found[0];
 let subscription=value.id?value:null;
 if(subscription){if(subscription.plan_version_id&&subscription.version_plan_id!==subscription.plan_id){subscription.plan_version_id=null;subscription.plan_configuration={};}
  subscription.cancel_at_period_end=Boolean(Number(subscription.cancel_at_period_end));}
 const overrides=found.filter(r=>r.snapshot_override).map(r=>{const o=r.snapshot_override;
  for(const k of ['starts_at','ends_at','created_at'])if(o[k]!==null&&o[k]!==undefined)o[k]=new Date(o[k]);return o;});
 return {subscription,accessDisabled:Boolean(value.platform_access_disabled_at),overrides,rows:found.filter(r=>r.snapshot_plan).map(r=>({capability:r.snapshot_capability,...r.snapshot_plan}))};
}
// One fresh snapshot for one catalogue construction, never a cache or an
// execution permit. Canonical operations still recheck their own entitlement.
async function capabilityStates(database,scope,capabilities,options={}){
  const keys=[...new Set(capabilities.map(key=>catalog.canonicalCapability(key)))];
  const definitions=new Map(keys.map(key=>[key,catalog.assertCapabilityKey(key)]));
  let snapshot;
  if(!options.subscription)snapshot=await capabilitySnapshot(database,scope,keys,options.now);
  else await wallet.assertScope(database,scope);
  const subscription=options.subscription||snapshot.subscription;
  const explicitDisabled=options.subscription?await require('../domain/postgres-account-access').disabled(database,scope.accountId):snapshot?.accessDisabled;
  const access=explicitDisabled?{mode:'ACCESS_DISABLED',canOperate:false,canRead:false}:operationalAccess(subscription,options.now);
  if(!subscription&&!snapshot?.accessDisabled&&!config.commercial.requirePaidWorkspace)return new Map(keys.map(capability=>[capability,{
    capability,definition:definitions.get(capability),enabled:definitions.get(capability).readiness!=='DISABLED',source:'development',
    subscription:null,access:{mode:'DEVELOPMENT',canOperate:true,canRead:true}}]));
  if(!access.canOperate&&!(options.allowReadOnly&&access.canRead&&subscription))return new Map(keys.map(capability=>[capability,{
    capability,definition:definitions.get(capability),enabled:false,source:'subscription',subscription,access}]));
  const overrides=snapshot?.overrides||(await database.query(`SELECT DISTINCT ON (capability) * FROM commercial_entitlement_overrides
    WHERE (account_id=$1 OR workspace_id=$2) AND capability=ANY($3::text[]) AND starts_at<=COALESCE($4::timestamptz,now())
      AND (ends_at IS NULL OR ends_at>COALESCE($4::timestamptz,now()))
    ORDER BY capability,CASE WHEN workspace_id IS NOT NULL THEN 0 ELSE 1 END,created_at DESC`,
    [scope.accountId,scope.workspaceId||null,keys,options.now||null])).rows;
  const rows=snapshot?.rows||(subscription.plan_version_id
    ?(await database.query(`SELECT entry->>'capability' AS capability,(entry->>'enabled')::bigint AS enabled,
      COALESCE(entry->'configuration','{}'::jsonb) AS configuration FROM commercial_plan_versions version
      CROSS JOIN LATERAL jsonb_array_elements(version.entitlements) entry
      WHERE version.id=$1 AND entry->>'capability'=ANY($2::text[])`,[subscription.plan_version_id,keys])).rows
    :(await database.query('SELECT capability,enabled,configuration FROM commercial_plan_entitlements WHERE plan_id=$1 AND capability=ANY($2::text[])',
      [subscription.plan_id,keys])).rows);
  const xero=require('../connections/xero-customer-rollout');
  const xeroRead=options.providerType==='xero'&&access.canOperate&&await xero.permitsCapability(database,scope,subscription,'connections.accounting');
  const quickbooks=require('../connections/quickbooks-customer-rollout'),quickbooksRead=options.providerType==='quickbooks'&&access.canOperate&&await quickbooks.permitsCapability(database,scope,subscription,'connections.accounting');
  return new Map(keys.map(capability=>{const definition=definitions.get(capability),override=overrides.find(row=>row.capability===capability),row=rows.find(row=>row.capability===capability);
    const state=override?{capability,definition,enabled:definition.readiness!=='DISABLED'&&Boolean(Number(override.enabled)),
      source:'override',override,subscription,access}:{capability,definition,enabled:definition.readiness!=='DISABLED'&&Boolean(row&&Number(row.enabled)),
      configuration:row?.configuration||{},source:'plan',subscription,access};
    if(xeroRead&&!override&&xero.READ_CAPABILITIES.has(capability)&&definition.readiness!=='DISABLED')Object.assign(state,{enabled:true,source:'xero_starter_customer'});
    if(quickbooksRead&&!override&&quickbooks.READ_CAPABILITIES.has(capability)&&definition.readiness!=='DISABLED')Object.assign(state,{enabled:true,source:'quickbooks_self_service_customer'});
    return [capability,state];}));
}

async function assertCapability(database, scope, capability, options = {}) {
  capability=catalog.canonicalCapability(capability);
  const state = await capabilityState(database, scope, capability, options);
  if (state.enabled) return state;
  const minimum = (await database.query(`SELECT plan.public_name,plan.id FROM commercial_plan_versions version
    JOIN commercial_plans plan ON plan.id=version.plan_id CROSS JOIN LATERAL jsonb_array_elements(version.entitlements) entitlement
    WHERE version.status='ACTIVE' AND entitlement->>'capability'=$1 AND (entitlement->>'enabled')::bigint=1 AND plan.is_public=1 AND plan.status='ACTIVE'
    ORDER BY plan.display_order LIMIT 1`, [capability])).rows[0];
  throw new EntitlementError(options.message || (minimum ? `${state.definition.label||'This feature'} requires the ${minimum.id==='enterprise'?'Custom':minimum.public_name||minimum.name||minimum.id} plan. Upgrade to unlock it.` : 'This feature is unavailable on your current plan. Contact support for access.'), {
    capability,currentPlan:state.subscription?.plan_id || null,recommendedPlan:minimum || null,
  });
}

function periodBounds(subscription, now = new Date()) {
  const start = subscription?.current_period_start ? new Date(subscription.current_period_start) : new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1));
  const end = subscription?.current_period_end ? new Date(subscription.current_period_end) : new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,1));
  if(subscription?.billing_interval==='ANNUAL'){
    // Stripe test clocks and delayed renewals can put wall time outside the
    // paid term. Select a real monthly bucket within that term, never an empty
    // or reversed period that would break every authenticated page.
    const reference=new Date(Math.max(start.getTime(),Math.min(now.getTime(),end.getTime()-1)));
    const anchor=start.getUTCDate();let monthly=new Date(Date.UTC(reference.getUTCFullYear(),reference.getUTCMonth(),1));
    monthly.setUTCDate(Math.min(anchor,new Date(Date.UTC(reference.getUTCFullYear(),reference.getUTCMonth()+1,0)).getUTCDate()));
    monthly.setUTCHours(start.getUTCHours(),start.getUTCMinutes(),start.getUTCSeconds(),start.getUTCMilliseconds());
    if(monthly>reference){monthly=new Date(Date.UTC(reference.getUTCFullYear(),reference.getUTCMonth()-1,1));
      monthly.setUTCDate(Math.min(anchor,new Date(Date.UTC(monthly.getUTCFullYear(),monthly.getUTCMonth()+1,0)).getUTCDate()));
      monthly.setUTCHours(start.getUTCHours(),start.getUTCMinutes(),start.getUTCSeconds(),start.getUTCMilliseconds());}
    const next=new Date(Date.UTC(monthly.getUTCFullYear(),monthly.getUTCMonth()+1,1));
    next.setUTCDate(Math.min(anchor,new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate()));
    next.setUTCHours(start.getUTCHours(),start.getUTCMinutes(),start.getUTCSeconds(),start.getUTCMilliseconds());
    return {start:monthly<start?start:monthly,end:next>end?end:next};
  }
  return {start,end};
}

async function meterState(database, scope, meter, options = {}) {
  meter=wallet.CATEGORY_FOR[meter]||meter;
  await wallet.assertScope(database,scope);
  const definition=catalog.assertMeterKey(meter);
  const subscription = options.subscription || await subscriptionFor(database,scope.accountId);
  if(!scope.workspaceId&&subscription?.plan_configuration?.locationAccounting==='sites_and_sublocations'&&['locations','sublocations','custom_roles'].includes(meter)){
    const inventories=(await database.query('SELECT id,name FROM workspaces WHERE owner_account_id=$1 AND deletion_requested_at IS NULL',[scope.accountId])).rows;
    let highest=null;for(const inventory of inventories){const state=await meterState(database,{...scope,workspaceId:inventory.id},meter,{...options,subscription});const ratio=state.hardLimit===null?0:state.used/Math.max(1,state.hardLimit);
      if(!highest||ratio>highest.ratio||(ratio===highest.ratio&&state.used>highest.used))highest={...state,inventoryName:inventory.name,workspaceId:inventory.id,ratio};}
    if(highest){delete highest.ratio;return highest;}
  }
  if (!subscription && !config.commercial.requirePaidWorkspace) return {meter,label:definition.label,definition,used:0,reserved:0,
    capacityUsed:0,included:null,hardLimit:null,remaining:null,overageUnits:0,overageAmountMinor:0,periodStart:null,periodEnd:null};
  if (!subscription) return {meter,used:0,included:0,hardLimit:0,remaining:0,overageUnits:0,overageAmountMinor:0};
  let policy = subscription.plan_version_id
    ?((await database.query(`SELECT entry AS policy FROM commercial_plan_versions version
      CROSS JOIN LATERAL jsonb_array_elements(version.meters) entry WHERE version.id=$1 AND entry->>'meter'=$2`,
    [subscription.plan_version_id,meter])).rows[0]?.policy||{})
    :((await database.query(`SELECT * FROM commercial_plan_meters WHERE plan_id=$1 AND meter=$2`,
    [subscription.plan_id,meter])).rows[0] || {});
  const trialAi=subscription.source==='WHOLESALE_TRIAL'&&meter==='ai_work_credits';
  if(trialAi)policy={...policy,included_units:500,hard_limit:500,rollover_months:0};
  const override = (await database.query(`SELECT * FROM commercial_entitlement_overrides
    WHERE (account_id=$1 OR workspace_id=$2) AND meter=$3 AND starts_at<=COALESCE($4::timestamptz,now())
      AND (ends_at IS NULL OR ends_at>COALESCE($4::timestamptz,now()))
    ORDER BY CASE WHEN workspace_id IS NOT NULL THEN 0 ELSE 1 END,created_at DESC LIMIT 1`,
  [scope.accountId,scope.workspaceId || null,meter,options.now || null])).rows[0];
  const {start,end} = periodBounds(subscription,options.now ? new Date(options.now) : new Date());
  const separateSites=subscription?.plan_configuration?.locationAccounting==='sites_and_sublocations';
  const sublocationPredicate=require('./location-capacity').sublocationPredicate();
  const liveQueries={
    active_skus:`SELECT COALESCE(SUM(capacity.active_skus),0) AS used FROM stockchief_runtime.inventory_capacity capacity
      JOIN workspaces workspace ON workspace.id=capacity.workspace_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL`,
    workspaces:`SELECT COUNT(*) AS used FROM workspaces WHERE owner_account_id=$1 AND deletion_requested_at IS NULL`,
    members:`SELECT COUNT(*) AS used FROM (
      SELECT COALESCE(lower(account.email),'user:'||member.id) AS person FROM users member
      JOIN workspaces workspace ON workspace.id=member.workspace_id LEFT JOIN accounts account ON account.id=member.account_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND member.revoked_at IS NULL
      UNION SELECT lower(invitation.email) FROM workspace_invitations invitation JOIN workspaces workspace ON workspace.id=invitation.workspace_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND invitation.status='PENDING' AND invitation.expires_at>now()
    ) people`,
    locations:`SELECT COALESCE(MAX(per_inventory.used),0) AS used FROM (SELECT COUNT(*) AS used FROM locations location JOIN workspaces workspace ON workspace.id=location.workspace_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND location.is_active=1 AND ($2::text IS NULL OR location.workspace_id=$2) ${separateSites?'AND NOT '+sublocationPredicate:''} GROUP BY location.workspace_id) per_inventory`,
    sublocations:`SELECT COALESCE(MAX(per_inventory.used),0) AS used FROM (SELECT COUNT(*) AS used FROM locations location JOIN workspaces workspace ON workspace.id=location.workspace_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND location.is_active=1 AND ($2::text IS NULL OR location.workspace_id=$2) AND ${sublocationPredicate} GROUP BY location.workspace_id) per_inventory`,
    products:`SELECT COALESCE(SUM(capacity.active_products),0) AS used FROM stockchief_runtime.inventory_capacity capacity JOIN workspaces workspace ON workspace.id=capacity.workspace_id WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL`,
    scheduled_reports:`SELECT COUNT(*) AS used FROM stockchief_runtime.report_templates report JOIN workspaces workspace ON workspace.id=report.workspace_id WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND report.deleted_at IS NULL AND report.schedule_frequency<>'none'`,
    saved_reports:`SELECT COUNT(*) AS used FROM stockchief_runtime.report_templates report JOIN workspaces workspace ON workspace.id=report.workspace_id WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND report.deleted_at IS NULL`,
    api_keys:`SELECT COUNT(*) AS used FROM public_api_clients token JOIN workspaces workspace ON workspace.id=token.workspace_id WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND token.revoked_at IS NULL`,
    custom_roles:`SELECT COALESCE(MAX(per_inventory.used),0) AS used FROM (SELECT COUNT(*) AS used FROM workspace_custom_roles role JOIN workspaces workspace ON workspace.id=role.workspace_id WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL AND ($2::text IS NULL OR role.workspace_id=$2) GROUP BY role.workspace_id) per_inventory`,
    sales_channels:require('./connection-capacity').countQuery('sales_channels'),
    shipping_accounts:require('./connection-capacity').countQuery('shipping_accounts'),
    connections:`SELECT COUNT(*) AS used FROM workspace_connectors connector JOIN workspaces workspace ON workspace.id=connector.workspace_id
      WHERE workspace.owner_account_id=$1 AND workspace.deletion_requested_at IS NULL
        AND ${require('./connection-capacity').predicate}`,
  };
  let used;let reserved=0;
  if(meter==='storage_bytes'){const storage=require('./storage-capacity');used=await storage.state(database,scope.accountId);reserved=await storage.reserved(database,scope.accountId);}
  else if(['agent_jobs','active_imports'].includes(meter))used=Number((await database.query(`SELECT count(*) AS used FROM stockchief_runtime.jobs j JOIN workspaces w ON w.id=j.workspace_id WHERE w.owner_account_id=$1 AND j.status='RUNNING' AND (($2::boolean AND j.kind=ANY($3::text[])) OR (NOT $2::boolean AND j.kind LIKE 'import.%'))`,[scope.accountId,meter==='agent_jobs',['assistant.run-goal','assistant.run-codex-goal','assistant.run-codex-read']])).rows[0].used);
  else if(definition.kind==='PER_OPERATION')used=0;
  else if(liveQueries[meter])used=Number((await database.query(liveQueries[meter],['locations','sublocations','custom_roles'].includes(meter)?[scope.accountId,scope.workspaceId||null]:[scope.accountId])).rows[0].used);
  else if(definition.kind==='STRUCTURAL')throw new (require('../domain/errors').ValidationError)('This capacity counter is not configured. New capacity was not granted.');
  else {const usage=(await database.query(`SELECT
      COALESCE(SUM(units) FILTER(WHERE status='COMMITTED'),0) AS used,
      COALESCE(SUM(units) FILTER(WHERE status='RESERVED'),0) AS reserved
      FROM commercial_usage_events WHERE account_id=$1 AND meter=$2 AND occurred_at>=$3 AND occurred_at<$4`,
    [scope.accountId,meter,start.toISOString(),end.toISOString()])).rows[0];used=Number(usage.used);reserved=Number(usage.reserved);}
  let included = override?.limit_units === null || override?.limit_units === undefined
    ? (policy.included_units === null || policy.included_units === undefined ? null : Number(policy.included_units))
    : Number(override.limit_units);
  const structural=new Set(catalog.METERS.filter(row=>['STRUCTURAL','PER_OPERATION'].includes(row[2])).map(row=>row[0]));
  let hardLimit = override&&structural.has(meter)?(override.limit_units===null?null:Number(override.limit_units)):
    policy.hard_limit === null || policy.hard_limit === undefined ? null : Number(policy.hard_limit);
  if(trialAi){included=500;hardLimit=500;}
  if(structural.has(meter)&&hardLimit!==null&&!override){const extras=Number((await database.query(`SELECT coalesce(sum(CASE WHEN o.entitlements ? $2 THEN (o.entitlements->>$2)::bigint*o.quantity WHEN p.meter=$2 OR ($2='active_skus' AND p.meter='products' AND o.entitlements='{}'::jsonb) THEN o.units ELSE 0 END),0) units FROM commercial_capacity_orders o JOIN commercial_capacity_products p ON p.id=o.product_id WHERE o.account_id=$1 AND (o.workspace_id IS NULL OR o.workspace_id=$4 OR ($2='workspaces' AND o.product_id='agent-location-inventory')) AND (p.eligible_plans IS NULL OR $5=ANY(p.eligible_plans)) AND o.status='ACTIVE' AND o.paid_through>coalesce($3::timestamptz,now())`,[scope.accountId,meter,options.now||null,scope.workspaceId||null,subscription.plan_id])).rows[0].units);hardLimit+=extras;if(included!==null)included+=extras;}
  const overageMode=policy.overage_mode||'PAUSE';
  if(!structural.has(meter)&&hardLimit===null&&included!==null&&['PAUSE','PURCHASE'].includes(overageMode))hardLimit=included;
  const overageUnits = included === null ? 0 : Math.max(0,used-included);
  const block = Number(policy.overage_block_units || 0);const blockCost = Number(policy.overage_amount_minor || 0);
  const capacityUsed=used+reserved;
  if(wallet.CATEGORIES.has(meter)){
    const balances=await wallet.balances(database,scope,meter,{start,end},options.now?new Date(options.now):new Date());
    if(included===null)return {meter,label:definition.label,definition,used,reserved,capacityUsed,included:null,hardLimit:null,
      includedUsed:balances.includedUsed,includedReserved:balances.includedReserved,includedRemaining:Number.MAX_SAFE_INTEGER,
      purchasedRemaining:balances.purchasedRemaining,grants:balances.grants,remaining:null,overageUnits:0,overageAmountMinor:0,periodStart:start,periodEnd:end};
    const rollover=await require('./rollover').balance(database,scope,meter,{start,end},policy,policy.included_units==null?null:Number(policy.included_units));
    const allowance=included??0;
    const includedRemaining=Math.max(0,allowance-balances.includedUsed-balances.includedReserved);
    return {meter,label:definition.label,definition,used,reserved,capacityUsed,included:allowance,hardLimit:allowance+balances.purchasedRemaining+(rollover?.remaining||0),rollover,
      includedUsed:balances.includedUsed,includedReserved:balances.includedReserved,includedRemaining,
      purchasedRemaining:balances.purchasedRemaining,grants:balances.grants,remaining:includedRemaining+balances.purchasedRemaining+(rollover?.remaining||0),
      overageUnits:0,overageAmountMinor:0,overageMode:'PURCHASE',warningThresholds:[80,95,100],periodStart:start,periodEnd:end};
  }
  return {meter,label:policy.label || definition.label,definition,used,reserved,capacityUsed,included,hardLimit,
    remaining:hardLimit===null?null:Math.max(0,hardLimit-capacityUsed),overageUnits,
    overageAmountMinor:block&&blockCost?Math.ceil(overageUnits/block)*blockCost:0,
    overageMode,warningThresholds:policy.warning_thresholds||[80,95,100],periodStart:start,periodEnd:end};
}

async function ownerScopeForWorkspace(database,workspaceId){
  const workspace=(await database.query('SELECT owner_account_id FROM workspaces WHERE id=$1',[workspaceId])).rows[0];
  if(!workspace)throw new EntitlementError('This inventory does not have a commercial owner.',{workspaceId});
  return {accountId:workspace.owner_account_id,workspaceId};
}

async function operationalAccessForWorkspace(database,workspaceId,options={}){
  const scope=await ownerScopeForWorkspace(database,workspaceId);
  const subscription=await subscriptionFor(database,scope.accountId);
  const disabled=await require('../domain/postgres-account-access').disabled(database,scope.accountId);
  const access=disabled?{mode:'ACCESS_DISABLED',canOperate:false,canRead:false}:!subscription&&!config.commercial.requirePaidWorkspace
    ?{mode:'DEVELOPMENT',canOperate:true,canRead:true}
    :operationalAccess(subscription,options.now ? new Date(options.now) : new Date());
  return {scope,subscription,access};
}

async function assertWorkspaceOperational(database,workspaceId,options={}){
  const state=await operationalAccessForWorkspace(database,workspaceId,options);
  if(state.access.canOperate)return state;
  throw new EntitlementError('This StockChief subscription is read-only. Update billing or restore the plan before changing business records.',
    {workspaceId,subscriptionStatus:state.subscription?.status||'UNSUBSCRIBED',accessMode:state.access.mode});
}

async function assertMeterCapacity(database,scope,meter,additional=1,options={}){
  await wallet.assertScope(database,scope);await wallet.lock(database,scope,meter);
  const state=await meterState(database,scope,meter,options);const amount=Math.max(0,Math.round(Number(additional||0)));
  if(state.hardLimit!==null&&state.capacityUsed+amount>state.hardLimit)throw new EntitlementError(
    `${state.label} has reached the current plan limit. Upgrade before adding another.`,{meter,...state,additional:amount});
  return state;
}

async function reserveUsageWithClient(client,scope,input){
  input=wallet.normalize(input);
  await wallet.assertScope(client,scope);
  await wallet.lock(client,scope,input.meter);
  const subscription=await subscriptionFor(client,scope.accountId);
  const access=operationalAccess(subscription,input.occurredAt?new Date(input.occurredAt):new Date());
  if(!access.canOperate&&(subscription||config.commercial.requirePaidWorkspace))throw new EntitlementError('This subscription is currently read-only. No billable processing was performed.',
    {meter:input.meter,subscriptionStatus:subscription?.status||'UNSUBSCRIBED'});
  catalog.assertMeterKey(input.meter);
  const processingTime=input.occurredAt?new Date(input.occurredAt):new Date();
  const bounds=periodBounds(subscription,processingTime);
  if(wallet.CATEGORIES.has(input.meter)&&subscription&&(processingTime<bounds.start||processingTime>=bounds.end))
    throw new EntitlementError('Usage renewal has not been confirmed. No billable processing was performed.',{meter:input.meter});
  const units = Math.max(1,Math.round(Number(input.units || 1)));
  const replay=(await client.query(`SELECT * FROM commercial_usage_events
    WHERE account_id=$1 AND meter=$2 AND idempotency_key=$3 FOR UPDATE`,
  [scope.accountId,input.meter,input.idempotencyKey])).rows[0];
  if(replay){if(replay.workspace_id!==(scope.workspaceId||null)||Number(replay.units)!==input.units)
    throw new EntitlementError('The usage key was already used with different operation parameters.');
    if(replay.status!=='REVERSED'||input.retryReversed!==true)return {created:false,event:replay,replayed:true};
    const state=await meterState(client,scope,input.meter,{subscription});
    if(state.remaining!==null&&units>state.remaining)throw new EntitlementError(`${state.label} has reached the current plan limit.`);
    const previous=(await client.query('SELECT * FROM commercial_usage_allocations WHERE event_id=$1',[replay.id])).rows;
    await require('./control-service').audit(client,{subjectType:'usage_reservation',subjectId:replay.id,action:'retry_reversed',
      beforeState:{event:replay,allocations:previous},reason:'Explicit retry of a failed reversible operation'});
    await client.query('DELETE FROM commercial_usage_allocations WHERE event_id=$1',[replay.id]);
    const event=(await client.query(`UPDATE commercial_usage_events SET status='RESERVED',reserved_at=now(),reversed_at=NULL,
      occurred_at=now(),detail=detail||jsonb_build_object('retryCount',COALESCE((detail->>'retryCount')::int,0)+1) WHERE id=$1 RETURNING *`,[replay.id])).rows[0];
    if(wallet.CATEGORIES.has(input.meter)&&subscription)await wallet.allocate(client,event,state);
    return {created:true,event,replayed:false,retried:true};}
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [`commercial-usage:${scope.accountId}:${input.meter}:${bounds.start.toISOString()}`]);
  const state = await meterState(client,scope,input.meter,{now:input.occurredAt,subscription});
  if (wallet.CATEGORIES.has(input.meter)?state.remaining!==null&&units>state.remaining:
      state.hardLimit !== null && state.capacityUsed + units > state.hardLimit) {
    throw new EntitlementError(`${state.label} has reached the current plan limit.`, {meter:input.meter,...state});
  }
  const result = await client.query(`INSERT INTO commercial_usage_events
    (id,account_id,workspace_id,meter,units,idempotency_key,occurred_at,detail,status,reserved_at)
    VALUES($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz,now()),$8::jsonb,'RESERVED',now())
    ON CONFLICT(account_id,meter,idempotency_key) DO NOTHING RETURNING *`,
  [input.id,scope.accountId,scope.workspaceId || null,input.meter,units,input.idempotencyKey,input.occurredAt || null,
    JSON.stringify(input.detail || {})]);
  const event=result.rows[0]||(await client.query(`SELECT * FROM commercial_usage_events
    WHERE account_id=$1 AND meter=$2 AND idempotency_key=$3`,[scope.accountId,input.meter,input.idempotencyKey])).rows[0];
  if(result.rows.length&&wallet.CATEGORIES.has(input.meter)&&subscription)await wallet.allocate(client,event,state);
  return {created:Boolean(result.rows.length),event,replayed:!result.rows.length};
}

function inTransaction(database,operation){
  return typeof database.transaction==='function'
    ?database.transaction(operation,{isolation:'SERIALIZABLE',retrySafe:true})
    :operation(database);
}

async function reserveUsage(database,scope,input){
  return inTransaction(database,(client)=>reserveUsageWithClient(client,scope,input));
}

async function commitUsageWithClient(client,scope,input){
  const committedDetail=input.detail||{};
  input=wallet.normalize(input);await wallet.assertScope(client,scope);await wallet.lock(client,scope,input.meter);
  const event=(await client.query(`SELECT * FROM commercial_usage_events
    WHERE account_id=$1 AND meter=$2 AND idempotency_key=$3 FOR UPDATE`,
  [scope.accountId,input.meter,input.idempotencyKey])).rows[0];
  if(!event)throw new EntitlementError('The usage reservation does not exist.',{meter:input.meter});
  if(event.workspace_id!==(scope.workspaceId||null))throw new EntitlementError('This usage reservation belongs to another inventory.');
  if(event.status==='REVERSED')throw new EntitlementError('The usage reservation was already reversed.',{meter:input.meter});
  if(event.status==='COMMITTED')return {committed:false,event,replayed:true};
  const result=await client.query(`UPDATE commercial_usage_events SET status='COMMITTED',committed_at=now(),
    estimated_variable_cost_minor=$4,cost_rate_version=$5,detail=detail||$6::jsonb WHERE account_id=$1 AND meter=$2
    AND idempotency_key=$3 RETURNING *`,[scope.accountId,input.meter,input.idempotencyKey,
    input.estimatedVariableCostMinor==null?null:Math.max(0,Number(input.estimatedVariableCostMinor)),input.costRateVersion||null,JSON.stringify(committedDetail)]);
  const state=await meterState(client,scope,input.meter,{now:result.rows[0].occurred_at});
  await client.query("UPDATE commercial_critical_warnings SET status='RESOLVED' WHERE fingerprint=$1",[`stale-reservation:${result.rows[0].id}`]);
  if(state.included!==null&&state.included>0&&state.periodStart){const percent=Math.floor((state.includedUsed??state.used)/state.included*100);
    for(const threshold of [80,95,100]){if(percent<threshold)continue;
      const inserted=await client.query(`INSERT INTO commercial_usage_notifications
        (id,account_id,meter,period_start,threshold) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(account_id,meter,period_start,threshold) DO NOTHING RETURNING id`,[newId('usagewarn'),scope.accountId,
        input.meter,state.periodStart.toISOString(),threshold]);
      if(inserted.rows.length)await notifications.queueUsageWarning(client,{accountId:scope.accountId,meter:input.meter,
        label:state.label,periodStart:state.periodStart.toISOString(),threshold,used:state.includedUsed??state.used,included:state.included,
        overageMode:state.overageMode});}}
  if(wallet.CATEGORIES.has(input.meter)&&state.included>0&&state.remaining<state.included*.1&&scope.workspaceId){
    const release=(await client.query('SELECT checkout_enabled FROM commercial_release_control WHERE singleton=true')).rows[0];
    if(release?.checkout_enabled&&config.commercial.checkoutEnabled||require('./release').stagingTestCheckout()){const durable={query:client.query.bind(client),transaction:(operation)=>operation(client)};
      await require('../operations/postgres-job-queue').enqueue(durable,{workspaceId:scope.workspaceId,kind:'commercial.auto-top-up',
        idempotencyKey:`topup-check:${scope.accountId}:${scope.workspaceId}:${input.meter}:${Math.floor(Date.now()/60000)}`,
        payload:{accountId:scope.accountId,category:input.meter},maxAttempts:3});}}
  return {committed:true,event:result.rows[0],replayed:false,state};
}

async function commitUsage(database,scope,input){
  return inTransaction(database,(client)=>commitUsageWithClient(client,scope,input));
}

async function reverseUsage(database,scope,input){return inTransaction(database,async(client)=>{
  input=wallet.normalize(input);await wallet.assertScope(client,scope);await wallet.lock(client,scope,input.meter);
  const result=await client.query(`UPDATE commercial_usage_events SET status='REVERSED',reversed_at=now(),
    detail=detail||$4::jsonb WHERE account_id=$1 AND meter=$2 AND idempotency_key=$3 AND status='RESERVED'
    AND workspace_id IS NOT DISTINCT FROM $5 RETURNING *`,
  [scope.accountId,input.meter,input.idempotencyKey,JSON.stringify({reversalReason:input.reason||'Operation did not complete.'}),scope.workspaceId||null]);
  if(result.rows.length)await client.query("UPDATE commercial_critical_warnings SET status='RESOLVED' WHERE fingerprint=$1",[`stale-reservation:${result.rows[0].id}`]);
  return {reversed:Boolean(result.rows.length),event:result.rows[0]||null};
});}

async function recordUsage(database, scope, input) {
  return inTransaction(database,async(client)=>{
    const reserved=await reserveUsageWithClient(client,scope,input);
    const committed=await commitUsageWithClient(client,scope,input);
    return {created:reserved.created,event:committed.event,state:await meterState(client,scope,input.meter,{now:input.occurredAt})};
  });
}

async function summary(database, scope, {includePresentation=true}={}) {
  const subscription = await subscriptionFor(database,scope.accountId);
  if (!subscription) return {subscription:null,
    access:config.commercial.requirePaidWorkspace?operationalAccess(null):{mode:'DEVELOPMENT',canOperate:true,canRead:true},
    capabilities:[],meters:[]};
  if(!includePresentation)return {subscription,access:operationalAccess(subscription),capabilities:[],meters:[]};
  const capabilities = subscription.plan_version_id
    ?(await database.query(`SELECT entry->>'capability' AS capability FROM commercial_plan_versions version
      CROSS JOIN LATERAL jsonb_array_elements(version.entitlements) entry WHERE version.id=$1
      AND (entry->>'enabled')::bigint=1 ORDER BY entry->>'capability'`,[subscription.plan_version_id])).rows.map((row)=>row.capability)
    :(await database.query(`SELECT capability FROM commercial_plan_entitlements
      WHERE plan_id=$1 AND enabled=1 ORDER BY capability`,[subscription.plan_id])).rows.map((row)=>row.capability);
  const meters = subscription.plan_version_id
    ?(await database.query(`SELECT entry->>'meter' AS meter FROM commercial_plan_versions version
      CROSS JOIN LATERAL jsonb_array_elements(version.meters) entry WHERE version.id=$1 ORDER BY entry->>'meter'`,
    [subscription.plan_version_id])).rows
    :(await database.query('SELECT meter FROM commercial_plan_meters WHERE plan_id=$1 ORDER BY meter',[subscription.plan_id])).rows;
  return {subscription,access:operationalAccess(subscription),capabilities,
    meters:await Promise.all(meters.filter((row)=>!wallet.CATEGORY_FOR[row.meter]).map((row)=>meterState(database,scope,row.meter,{subscription})))};
}

module.exports = { EntitlementError,subscriptionFor,operationalAccess,capabilityState,capabilityStates,assertCapability,meterState,
  ownerScopeForWorkspace,operationalAccessForWorkspace,assertWorkspaceOperational,assertMeterCapacity,
  reserveUsage,commitUsage,reverseUsage,recordUsage,summary,periodBounds };
