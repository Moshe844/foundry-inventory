'use strict';

const crypto=require('node:crypto');
const config=require('../config');
const { AuthenticationError,AuthorizationError,NotFoundError,ValidationError }=require('../domain/errors');
const { newId,nowIso,requireText }=require('../lib/util');
const credentials=require('./postgres-credential-store');
const connections=require('./postgres-service');
const defaultProviders=require('./providers/registry');
const launchPolicy=require('./launch-policy');
const jobs=require('../operations/postgres-job-queue');
const entitlements=require('../entitlements/postgres-service');
const commercial=require('../commercial/service');
const intents=require('./authorization-intent');
const xeroCustomers=require('./xero-customer-rollout');

const stateHash=(value)=>crypto.createHash('sha256').update(String(value)).digest('hex');
const parseJson=(value)=>connections.parseJson(value,{});
const providerOrigin=(requestOrigin)=>config.connections.publicOrigin||requestOrigin;

async function beginAuthorization(database,ctx,input,requestOrigin,options={}){
  const registry=options.providers||defaultProviders;
  const providerType=requireText(input.providerType,'Provider',{max:40}).toLowerCase();
  if(registry===defaultProviders)await launchPolicy.assertWorkspaceConnection(database,providerType,ctx,input);
  const adapter=registry.get(providerType);
  if(!adapter)throw new ValidationError('Choose a supported connection provider.');
  const meta=adapter.metadata({oauthOnly:true});
  const commercialScope=await entitlements.ownerScopeForWorkspace(database,ctx.workspaceId);
  await entitlements.assertCapability(database,commercialScope,['gmail','microsoft365'].includes(providerType)?'communications.email_ingestion':
    adapter.integrationClass==='accounting'?'connections.accounting':'connections.commerce',{providerType});
  const customerPosting=providerType==='xero'&&xeroCustomers.enabled()&&!launchPolicy.pilotAllowed('xero',ctx)&&String(input.requestedAuthority||'').toUpperCase()==='POST';
  if(customerPosting&&!xeroCustomers.writesEnabled())
    throw new ValidationError('Xero customer connections are read-only. No posting access was requested.');
  if(!meta.available)throw new ValidationError(meta.unavailableReason||`${meta.name} is not configured.`);
  if(adapter.validateInput)adapter.validateInput(input);
  const pending=intents.draft(ctx.workspaceId,ctx.actorId,providerType,{name:input.displayName||meta.name,
    provides:meta.provides,config:{autoImportCatalog:Boolean(adapter.catalogueCapabilities?.length)&&adapter.integrationClass!=='accounting',
      autoImportOpeningStock:Boolean(adapter.catalogueCapabilities?.length)&&adapter.integrationClass!=='accounting'}});
  let connectorId=input.connectorId||null;
  const state=crypto.randomBytes(32).toString('base64url');
  const now=nowIso();
  const origin=options.publicOrigin||providerOrigin(requestOrigin);
  let auth;
  await database.transaction(async(client)=>{
    if(providerType==='shopify'&&typeof adapter.normalizeShop==='function'&&require('./shopify-app-profile').initialProfile()==='public'&&!connectorId){
      const active=(await client.query("SELECT id,workspace_id FROM workspace_connectors WHERE provider_type='shopify' AND provider_account_id=$1 AND status='connected' FOR SHARE",[adapter.normalizeShop(input.shop)])).rows;
      if(active.some(row=>row.workspace_id!==ctx.workspaceId))throw new AuthorizationError('This Shopify store is already connected to a different inventory. Its working connection has been preserved.');
      connectorId=active[0]?.id||null;
    }
    let existingConnection=null;
    if(connectorId){
      const existing=await client.query(`SELECT * FROM workspace_connectors
        WHERE workspace_id=$1 AND id=$2 AND provider_type=$3`,[ctx.workspaceId,connectorId,providerType]);
      if(!existing.rows.length)throw new NotFoundError('Connection not found.');
      existingConnection=existing.rows[0];
    }else{
      const commercialScope=await entitlements.ownerScopeForWorkspace(client,ctx.workspaceId);
      await entitlements.assertMeterCapacity(client,commercialScope,'connections',1);
    }
    if(customerPosting){
      if(!existingConnection||!xeroCustomers.certified(existingConnection))throw new ValidationError('Connect and verify your Xero company with read-only access before requesting posting permission.');
      await entitlements.assertCapability(client,commercialScope,'accounting.post_connected');
      const owner=(await client.query("SELECT 1 FROM users WHERE workspace_id=$1 AND id=$2 AND role='owner' AND revoked_at IS NULL",[ctx.workspaceId,ctx.actorId])).rowCount;
      if(!owner)throw new AuthorizationError('Only the inventory owner can grant Xero posting permission.');
    }
    // Reauthorization uses the application that owns the existing grant.
    // A caller-supplied profile must never migrate an established connection.
    let shopifyProfile=providerType==='shopify'?require('./shopify-app-profile').initialProfile():null;
    if(providerType==='shopify'&&connectorId){
      const saved=(await client.query('SELECT config FROM workspace_connectors WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,connectorId])).rows[0];
      shopifyProfile=parseJson(saved.config).shopifyProfile||'legacy';
    }
    const xeroSlot=providerType==='xero'?await xeroCustomers.reserve(client,existingConnection||pending):{};
    auth=adapter.authorizationUrl({state,input:{...input,
      ...(providerType==='clover'&&registry===defaultProviders&&process.env.STOCKCHIEF_RUNTIME_ENV==='production'
        ?{cloverTestMerchantId:require('./clover-review-pilot').expected(ctx.workspaceId,input),
          cloverTestMerchantPermit:require('./clover-review-pilot').ownerPermit(ctx.workspaceId,ctx.actorId,input)}:{}),
      ...(providerType==='shopify'?{shopifyProfile:shopifyProfile||'legacy'}:{}),
      redirectUri:`${origin}/settings/connections/${providerType}/callback`,
      returnUri:`${origin}/settings/connections/woocommerce/return?state=${encodeURIComponent(state)}`,
      callbackUri:`${origin}/api/v1/connections/woocommerce/callback`}});
    await client.query(`INSERT INTO connection_authorization_states
      (id,state_hash,workspace_id,connector_id,provider_type,actor_id,metadata,expires_at,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[newId('cauth'),stateHash(state),ctx.workspaceId,connectorId,
      providerType,ctx.actorId,JSON.stringify({...auth.metadata,...xeroSlot,
        ...(providerType==='xero'&&existingConnection?.provider_account_id?{xeroTenantId:existingConnection.provider_account_id}:{}),returnOrigin:requestOrigin,
        popup:String(input.popup||'')==='1',...(!connectorId?{pendingConnection:pending}:{})}),new Date(Date.parse(now)+(xeroSlot.xeroStarterClientId?xeroCustomers.HOLD_MS:intents.TTL_MS)).toISOString(),now]);
  },{isolation:'SERIALIZABLE',retrySafe:true});
  return {connectorId,redirectUrl:auth.url,...(adapter.oauthSessionBound?{authorizationState:state}:{})};
}

async function readState(database,state,providerType,{consume=false}={}){
  const operation=async(queryable)=>{
    const result=consume
      ? await queryable.query(`UPDATE connection_authorization_states SET used_at=$3
          WHERE state_hash=$1 AND provider_type=$2 AND used_at IS NULL AND expires_at>$3 RETURNING *`,
        [stateHash(state),providerType,nowIso()])
      : await queryable.query(`SELECT * FROM connection_authorization_states
          WHERE state_hash=$1 AND provider_type=$2 AND used_at IS NULL AND expires_at>$3`,
        [stateHash(state),providerType,nowIso()]);
    if(!result.rows.length)throw new AuthenticationError('This connection request has expired or was already used. Please start again.');
    return {...result.rows[0],metadata:parseJson(result.rows[0].metadata)};
  };
  return consume?database.transaction(operation,{isolation:'SERIALIZABLE',retrySafe:true}):operation(database);
}

async function callbackContext(database,stateValue,providerType){
  const state=await readState(database,stateValue,providerType);
  return {connection:state.connector_id?await connections.get(database,state.workspace_id,state.connector_id):null,
    workspaceId:state.workspace_id,
    returnOrigin:state.metadata.returnOrigin||null,popup:Boolean(state.metadata.popup)};
}

async function finishAuthorization(database,connection,actorId,result,authorizationStateId=null,options={}){
  return database.transaction(async(client)=>{
    const authorizer=(await client.query("SELECT role FROM users WHERE workspace_id=$1 AND id=$2 AND revoked_at IS NULL FOR UPDATE",[connection.workspace_id,actorId])).rows[0];
    if(authorizer?.role!=='owner')throw new AuthenticationError('The owner who started this connection no longer has permission to authorize it. Start again with a current owner.');
    let accountingPilotEvidence=null,xeroCustomerEvidence=null,quickbooksCustomerEvidence=null,bigcommerceTestEvidence=null,bigcommerceCustomerEvidence=null;
    if(options.enforceLaunchPolicy&&connection.provider_type==='bigcommerce'&&process.env.STOCKCHIEF_RUNTIME_ENV==='production'){
      await launchPolicy.assertWorkspaceConnection(client,'bigcommerce',{workspaceId:connection.workspace_id},{storeHash:result.accountId});
      const customers=require('./bigcommerce-customer-rollout');
      if(customers.allowed(connection.workspace_id))bigcommerceCustomerEvidence=customers.evidence(result,connection.workspace_id,actorId);
      else bigcommerceTestEvidence=require('./bigcommerce-review-pilot').evidence(result,connection.workspace_id,actorId);
    }
    if(options.enforceLaunchPolicy&&['xero','quickbooks'].includes(connection.provider_type)&&process.env.STOCKCHIEF_RUNTIME_ENV==='production'){
      // Recheck after provider traffic: a revoked inventory grant must not
      // commit credentials even if it was valid when consent began.
      await launchPolicy.assertWorkspaceConnection(client,connection.provider_type,{workspaceId:connection.workspace_id});
      if(connection.provider_type==='xero'&&!launchPolicy.pilotAllowed('xero',{workspaceId:connection.workspace_id}))
        xeroCustomerEvidence=xeroCustomers.evidence(connection,actorId,result);
      else if(connection.provider_type==='quickbooks'&&!launchPolicy.pilotAllowed('quickbooks',{workspaceId:connection.workspace_id}))
        quickbooksCustomerEvidence=require('./quickbooks-customer-rollout').evidence(connection,actorId,result);
      else accountingPilotEvidence=require('./accounting-review-pilot').evidence(connection,actorId,result);
    }
    if(options.enforceLaunchPolicy&&connection.provider_type==='shopify'){
      if(result.credentials?.shop!==result.accountId)throw new AuthenticationError('The Shopify credential does not match the approved store.');
      await launchPolicy.assertWorkspaceConnection(client,'shopify',{workspaceId:connection.workspace_id},{shop:result.accountId});
    }
    if(options.enforceLaunchPolicy&&connection.provider_type==='clover'&&process.env.STOCKCHIEF_RUNTIME_ENV==='production'){
      const ownerApprovedTest=result.credentials?.isBillable==null&&result.credentials?.billingEvidence?.isBillable===null&&
        result.credentials?.providerBillingFieldsOmitted===true&&
        require('./clover-review-pilot').ownerPermitMatches(result.credentials?.testMerchantPermit,connection.workspace_id,result.accountId,actorId);
      if(result.credentials?.merchantId!==result.accountId||(result.credentials?.isBillable!==false&&!ownerApprovedTest)||result.credentials?.clientId!==config.connections.clover.clientId)
        throw new AuthenticationError('Clover did not confirm the approved non-billable test merchant.');
      await launchPolicy.assertWorkspaceConnection(client,'clover',{workspaceId:connection.workspace_id},{merchantId:result.accountId});
    }
    const scope=await entitlements.ownerScopeForWorkspace(client,connection.workspace_id);
    if(connection.provider_type==='xero'&&xeroCustomerEvidence?.readOnly===false){
      await entitlements.assertCapability(client,scope,'accounting.post_connected');
      if(!(await client.query("SELECT 1 FROM users WHERE workspace_id=$1 AND id=$2 AND role='owner' AND revoked_at IS NULL",[connection.workspace_id,actorId])).rowCount)
        throw new AuthorizationError('Only the inventory owner can grant Xero posting permission.');
    }
    await entitlements.assertCapability(client,scope,['gmail','microsoft365'].includes(connection.provider_type)?'communications.email_ingestion':
      ['quickbooks','xero'].includes(connection.provider_type)?'connections.accounting':'connections.commerce',{providerType:connection.provider_type});
    if(connection.provider_type==='xero')await xeroCustomers.admit(client,connection,result,authorizationStateId);
    let target=connection;
    if(result.accountId){
      if(connection.provider_type==='bigcommerce'){
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['bigcommerce-store:'+result.accountId]);
        const foreign=await client.query("SELECT 1 FROM workspace_connectors WHERE provider_type='bigcommerce' AND provider_account_id=$1 AND workspace_id<>$2 AND status<>'disconnected' LIMIT 1",[result.accountId,connection.workspace_id]);
        if(foreign.rows.length)throw new AuthorizationError('This BigCommerce store is already connected to another inventory. Disconnect it there before assigning a new inventory.');
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`connection:${connection.workspace_id}:${connection.provider_type}:${result.accountId}`]);
      const established=await client.query(`SELECT * FROM workspace_connectors
        WHERE workspace_id=$1 AND provider_type=$2 AND provider_account_id=$3 AND id<>$4
          AND status='connected' ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
      [connection.workspace_id,connection.provider_type,result.accountId,connection.id]);
      if(established.rows.length&&connection._pending){
        await client.query('UPDATE connection_authorization_states SET connector_id=$3 WHERE workspace_id=$1 AND connector_id=$2',
          [connection.workspace_id,connection.id,established.rows[0].id]);
        target=established.rows[0];
      }
    }
    // A callback has consumed its temporary consent reservation. Re-admit the
    // actual target atomically; another connection may have taken the slot.
    const delta=await require('../commercial/connection-capacity').activationDelta(client,target.workspace_id,target.id);
    await require('../commercial/connection-capacity').assertActivation(client,scope,target.provider_type,delta);
    if(target._pending)await intents.insert(client,target);
    let providerCredentials=result.credentials,currentConfig=parseJson(target.config);
    if(target.provider_type==='shopify'){
      // Reconnect exchanges fresh tokens without another identity read. Carry
      // only the verified Shop ID, and only for this exact persisted app/store.
      // Read under this transaction rather than trusting an earlier UI row.
      const saved=(await client.query('SELECT provider_account_id,config FROM workspace_connectors WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[target.workspace_id,target.id])).rows[0];
      currentConfig=parseJson(saved?.config);
      if(providerCredentials?.shopifyProfile==='public'&&!providerCredentials.shopifyShopId&&
        saved?.provider_account_id===result.accountId&&providerCredentials.shop===result.accountId&&
        (!currentConfig.shop||currentConfig.shop===result.accountId)&&currentConfig.shopifyProfile==='public'&&
        currentConfig.shopifyClientId&&currentConfig.shopifyClientId===providerCredentials.shopifyClientId){
        const previous=await credentials.get(client,target.workspace_id,target.id,'provider');
        const sameGrant=!previous||(previous.shop===result.accountId&&previous.shopifyProfile==='public'&&previous.shopifyClientId===providerCredentials.shopifyClientId);
        const remembered=previous?.shopifyShopId||currentConfig.shopifyShopId;
        if(sameGrant&&/^(?:gid:\/\/shopify\/Shop\/)?\d{1,30}$/.test(String(remembered||'')))providerCredentials={...providerCredentials,shopifyShopId:remembered};
      }
    }
    await credentials.put(client,target.workspace_id,target.id,'provider',providerCredentials,result.expiresAt||null);
    const safeConfig={...currentConfig};
    if(bigcommerceTestEvidence){safeConfig.bigcommerceTestEvidence=bigcommerceTestEvidence;delete safeConfig.bigcommerceCustomerEvidence;}
    if(bigcommerceCustomerEvidence){safeConfig.bigcommerceCustomerEvidence=bigcommerceCustomerEvidence;delete safeConfig.bigcommerceTestEvidence;}
    if(accountingPilotEvidence)safeConfig.accountingPilotEvidence=accountingPilotEvidence;
    if(quickbooksCustomerEvidence){safeConfig.quickbooksCustomerEvidence=quickbooksCustomerEvidence;delete safeConfig.accountingPilotEvidence;}
    if(xeroCustomerEvidence){safeConfig.xeroCustomerEvidence=xeroCustomerEvidence;delete safeConfig.accountingPilotEvidence;}
    if(connection.provider_type==='clover'&&result.credentials?.environment==='production'&&
      (result.credentials?.isBillable===false||result.credentials?.providerBillingFieldsOmitted===true))
      safeConfig.cloverTestEvidence=require('./clover-review-pilot').evidence(result,connection.workspace_id,actorId);
    if(result.credentials?.shop)safeConfig.shop=result.credentials.shop;
    if(connection.provider_type==='shopify'){
      safeConfig.shopifyClientId=result.credentials?.shopifyClientId||require('../config').connections.shopify.clientId;
      if(result.credentials?.shopifyProfile)safeConfig.shopifyProfile=result.credentials.shopifyProfile;
      delete safeConfig.shopifyShopId;
      if(providerCredentials?.shopifyShopId)safeConfig.shopifyShopId=providerCredentials.shopifyShopId;
    }
    if(result.credentials?.storeUrl)safeConfig.storeUrl=result.credentials.storeUrl;
    if(result.verifiedFact)safeConfig.verifiedFact=result.verifiedFact;
    const now=nowIso();
    await client.query(`UPDATE workspace_connectors SET status='connected',setup_status='CONNECTED',
      capabilities=$3,config=$4,credential_ref=$5,provider_account_id=$6,provider_account_name=$7,
      authorized_by_user_id=$8,last_error=NULL,paused_at=NULL,last_activity_at=$9,updated_at=$9
      WHERE workspace_id=$1 AND id=$2`,[target.workspace_id,target.id,JSON.stringify(result.capabilities||[]),
      JSON.stringify(safeConfig),`connection_credentials:${target.id}`,result.accountId||null,
      result.accountName||null,actorId,now]);
    if(result.accountId){
      await client.query(`UPDATE workspace_connectors SET status='disconnected',setup_status='DUPLICATE_CONNECTION',
        paused_at=$5,last_error='Another connection to this provider account is active. Mapping and audit history are preserved.',updated_at=$5
        WHERE workspace_id=$1 AND provider_type=$2 AND provider_account_id=$3 AND id<>$4
          AND status<>'disconnected'`,[target.workspace_id,target.provider_type,result.accountId,target.id,now]);
    }
    if(authorizationStateId)await client.query('UPDATE connection_authorization_states SET connector_id=$2 WHERE id=$1 AND workspace_id=$3 AND actor_id=$4',
      [authorizationStateId,target.id,target.workspace_id,actorId]);
    const owner=(await client.query('SELECT owner_account_id FROM workspaces WHERE id=$1',[target.workspace_id])).rows[0];
    if(owner?.owner_account_id)await commercial.trackOnce(client,{eventName:'first_integration_connected',
      accountId:owner.owner_account_id,sourcePath:'provider_authorization',detail:{providerType:target.provider_type}});
    return target.id;
  },{isolation:'SERIALIZABLE',retrySafe:true});
}

async function setupWebhookDelivery(database,ctx,connectorId,requestOrigin,options={}){
  const role=(await database.query('SELECT role FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
  if(role?.role!=='owner')throw new (require('../domain/errors').AuthorizationError)('Only an owner can configure provider event delivery.');
  let connection=await connections.get(database,ctx.workspaceId,connectorId);
  if(connection.status!=='connected'||connection.paused_at)throw new ValidationError('Reconnect or resume this provider before configuring event delivery.');
  const providerType=connection.provider_type,adapter=(options.providers||defaultProviders).get(providerType);
  const mailbox=['gmail','microsoft365'].includes(providerType);
    if(adapter?.registerWebhooks){
      const origin=options.publicOrigin||providerOrigin(requestOrigin);
      const webhookUrl=providerType==='gmail'?`${origin}/api/v1/connections/gmail/webhooks`
        :providerType==='square'?`${origin}/api/v1/connections/square/webhooks`
        :`${origin}/api/v1/connections/${providerType}/webhooks/${encodeURIComponent(connectorId)}`;
      try{
        const current=await loadProviderCredentials(database,connection,adapter);
        const registered=await require('../commercial/operations').run(database,connection.workspace_id,{capability:
          ['gmail','microsoft365'].includes(providerType)?'communications.email_ingestion':'connections.commerce',key:options.operationKey||`webhook-setup:${newId('attempt')}`,
          provider:providerType,operation:'webhook_registration'},()=>adapter.registerWebhooks({credentials:current,webhookUrl,connection:connection}));
        if(registered?.credentials)await credentials.put(database,connection.workspace_id,connection.id,'provider',
          registered.credentials,registered.expiresAt||current.expiresAt||null);
        const at=nowIso();
        await database.query(`UPDATE workspace_connectors SET last_error=NULL,updated_at=$3 WHERE workspace_id=$1 AND id=$2`,
          [connection.workspace_id,connection.id,at]);
        await database.query(`UPDATE connection_issues SET status='RESOLVED',resolved_at=$3,updated_at=$3
          WHERE workspace_id=$1 AND fingerprint=$2 AND status='OPEN'`,
        [connection.workspace_id,`push-setup:${connection.id}`,at]);
      }catch(error){
        const at=nowIso();const detail=String(error.message||'Push delivery setup failed.').slice(0,500);
        await database.query(`UPDATE workspace_connectors SET last_error=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2`,
          [connection.workspace_id,connection.id,
            mailbox?'Push notifications could not be enabled. Scheduled mailbox checks remain active; retry event setup.':'Automatic provider events could not be enabled. Retry event setup before relying on ongoing updates.',at]);
        await database.query(`INSERT INTO connection_issues
          (id,workspace_id,connector_id,issue_type,fingerprint,title,detail,resolution_hint,status,created_at,updated_at)
          VALUES($1,$2,$3,'PUSH_SETUP_FAILED',$4,$5,$6,$7,'OPEN',$8,$8)
          ON CONFLICT(workspace_id,fingerprint) DO UPDATE SET status='OPEN',resolved_at=NULL,detail=EXCLUDED.detail,
            resolution_hint=EXCLUDED.resolution_hint,updated_at=EXCLUDED.updated_at`,
        [newId('conissue'),connection.workspace_id,connection.id,`push-setup:${connection.id}`,
          mailbox?'Mailbox push notifications need attention':'Automatic provider events need attention',detail,
          mailbox?'Scheduled mailbox checks remain active. Retry push setup.':'Retry event setup. Do not rely on automatic updates until delivery is verified.',at]);
      }
      connection=await connections.get(database,ctx.workspaceId,connectorId);
    }
  return connection;
}

async function completeOAuth(database,providerType,query,requestOrigin,options={}){
  const registry=options.providers||defaultProviders;
  if(!registry.get(providerType))throw new NotFoundError('Provider not found.');
  if(registry===defaultProviders)launchPolicy.assertCallbackProvider(providerType);
  if(providerType==='quickbooks'&&registry.get(providerType)?.serializeAuthorization&&query.code&&!query.error&&typeof query.realmId==='string')
    return require('./quickbooks-token-lifecycle').run(database,config.connections.quickbooks.clientId||'unconfigured',query.realmId,
      db=>completeOAuthLocked(db,providerType,query,requestOrigin,options));
  if(providerType==='xero'&&registry.get(providerType)?.serializeAuthorization&&query.code&&!query.error)
    return require('./xero-token-lifecycle').run(database,config.connections.xero.clientId||'unconfigured',
      db=>completeOAuthLocked(db,providerType,query,requestOrigin,options));
  if(providerType==='shopify'){
    const preview=await readState(database,query.state,providerType);
    if(preview.metadata.shopifyProfile==='public'){
      const adapter=(options.providers||defaultProviders).get(providerType);
      adapter.verifyOAuthQuery(query,'public',{fresh:true});
      if(query.shop!==preview.metadata.shop)throw new AuthenticationError('This Shopify response belongs to a different store.');
      if(query.code&&!query.error)return require('./shopify-token-lifecycle').run(database,preview.metadata.shopifyClientId,preview.metadata.shop,async db=>{
        await db.query("UPDATE shopify_public_installs SET status='FAILED',ciphertext=NULL,iv=NULL,auth_tag=NULL WHERE client_id=$1 AND shop=$2 AND status IN('AUTHORIZING','AUTHORIZED')",[preview.metadata.shopifyClientId,preview.metadata.shop]);
        return completeOAuthLocked(db,providerType,query,requestOrigin,options);
      });
    }
  }
  return completeOAuthLocked(database,providerType,query,requestOrigin,options);
}
async function completeOAuthLocked(database,providerType,query,requestOrigin,options={}){
  const registry=options.providers||defaultProviders;
  const adapter=registry.get(providerType);
  if(!adapter)throw new NotFoundError('Provider not found.');
  if(registry===defaultProviders)launchPolicy.assertCallbackProvider(providerType);
  const state=await readState(database,query.state,providerType,{consume:true});
  let authorized=false;
  try{
    if(registry===defaultProviders)await launchPolicy.assertWorkspaceConnection(database,providerType,{workspaceId:state.workspace_id},state.metadata);
    const connection=await intents.connectionForState(database,state);
    if(providerType==='xero'&&state.metadata.xeroTenantId&&state.metadata.xeroTenantId!==connection.provider_account_id)
      throw new ValidationError('This Xero connection changed while authorization was open. Start again from its current connection page.');
    const result=await require('../commercial/operations').run(database,connection.workspace_id,{capability:
      ['gmail','microsoft365'].includes(providerType)?'communications.email_ingestion':adapter.integrationClass==='accounting'?'connections.accounting':'connections.commerce',
      key:`oauth:${state.id}`,provider:providerType,operation:'authorization_exchange'},()=>adapter.exchangeAuthorization({query,
        metadata:providerType==='clover'?{...state.metadata,authorizationWorkspaceId:state.workspace_id,authorizationActorId:state.actor_id}:state.metadata}));
    if(adapter.verifyReadOnly&&!result.verifiedFact&&adapter.integrationClass==='accounting'){
      result.verifiedFact=await require('../commercial/operations').run(database,connection.workspace_id,{capability:'connections.accounting',
        key:`oauth-verify:${state.id}`,provider:providerType,operation:'accounting_verify'},()=>adapter.verifyReadOnly({credentials:result.credentials,connection}));
    }
    const connectorId=await finishAuthorization(database,connection,state.actor_id,result,state.id,{enforceLaunchPolicy:registry===defaultProviders});
    authorized=true;
    let connected=await connections.get(database,state.workspace_id,connectorId);
    if(adapter.integrationClass==='accounting'&&result.verifiedFact){
      const accountingSync=require('../accounting/postgres-integration-sync');
      await accountingSync.initialize(database,connected,state.actor_id,result.verifiedFact);
      if(providerType==='xero'&&state.metadata.requestedPosting&&result.capabilities.includes('accounting:post'))
        await accountingSync.chooseAuthority(database,{workspaceId:state.workspace_id,actorId:state.actor_id},connectorId,'POST');
      connected=await connections.get(database,state.workspace_id,connectorId);
    }
    if(adapter.registerWebhooks)connected=await setupWebhookDelivery(database,{workspaceId:state.workspace_id,actorId:state.actor_id},connectorId,requestOrigin,{...options,operationKey:`oauth-webhooks:${state.id}`});
    if(adapter.discover)await jobs.enqueue(database,{workspaceId:connected.workspace_id,kind:'provider.catalog-sync',
      idempotencyKey:`provider-catalog-sync:${connected.id}:authorization:${connected.updated_at}`,
      payload:{connectorId:connected.id,source:'authorization'},priority:25,maxAttempts:5});
    return connected;
  }catch(error){
    // Denied or abandoned replacement consent never destroys a working grant.
    // Post-authorization setup has its own durable jobs/issues and may retry.
    if(!authorized){
      if(providerType==='xero')await xeroCustomers.release(database,state.id);
      const verification=providerType==='clover'&&error.details?.kind==='clover_billing_verification'?error.details:null;
      await database.query(`UPDATE connection_authorization_states
        SET metadata=(metadata::jsonb||$2::jsonb)::text WHERE id=$1`,[state.id,JSON.stringify({authorizationFailed:true,
          ...(verification?{cloverBillingVerification:verification}:{})})]);
    }
    throw error;
  }
}

async function loadProviderCredentials(database,connection,adapter){
  const saved=parseJson(connection.config);
  if(connection.provider_type==='xero'&&adapter?.serializeAuthorization)
    return require('./xero-token-lifecycle').run(database,config.connections.xero.clientId||'unconfigured',
      db=>loadProviderCredentialsLocked(db,connection,adapter));
  if(connection.provider_type==='quickbooks'&&adapter?.serializeAuthorization&&connection.provider_account_id)
    return require('./quickbooks-token-lifecycle').run(database,config.connections.quickbooks.clientId||'unconfigured',connection.provider_account_id,
      db=>loadProviderCredentialsLocked(db,connection,adapter));
  if(connection.provider_type==='shopify'&&saved.shopifyProfile==='public')return require('./shopify-token-lifecycle').run(database,saved.shopifyClientId||require('./shopify-app-profile').profile('public').clientId,saved.shop||connection.provider_account_id,db=>loadProviderCredentialsLocked(db,connection,adapter));
  return loadProviderCredentialsLocked(database,connection,adapter);
}
async function loadProviderCredentialsLocked(database,connection,adapter){
  if(connection.setup_status==='REAUTHORIZATION_REQUIRED')throw new AuthenticationError('Reconnect this provider before using its authorization again.');
  const refresh=async queryable=>{
  if(adapter?.refreshCredentials){
    // Refresh tokens can be single use. Serialize readers of the same grant
    // and read the current ciphertext after the lock, never an earlier token.
    await queryable.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
      [`provider-credentials:${connection.workspace_id}:${connection.id}`]);
  }
  const current=(await queryable.query('SELECT status,setup_status FROM workspace_connectors WHERE workspace_id=$1 AND id=$2',
    [connection.workspace_id,connection.id])).rows[0];
  if(!current||current.status==='disconnected'||current.setup_status==='REAUTHORIZATION_REQUIRED')
    throw new AuthenticationError('Reconnect this provider before using its authorization again.');
  let providerCredentials=await credentials.get(queryable,connection.workspace_id,connection.id,'provider');
  if(!providerCredentials)throw new AuthenticationError('Reconnect this provider before syncing.');
  if(adapter?.refreshCredentials){
    if(adapter.metadata?.().available===false)throw Object.assign(new Error(
      'This connection is waiting for StockChief’s provider configuration. Its saved authorization is preserved.'),
    {code:'PROVIDER_CONFIGURATION_REQUIRED',status:503,transient:true,retryable:true});
    const refreshed=await adapter.refreshCredentials(providerCredentials);
    if(!refreshed?.credentials)throw Object.assign(new Error('The provider did not confirm refreshed authorization.'),
      {code:'PROVIDER_REFRESH_UNCONFIRMED',status:503,transient:true});
    providerCredentials=refreshed.credentials;
    if(refreshed.refreshed)await credentials.put(queryable,connection.workspace_id,connection.id,'provider',
      providerCredentials,refreshed.expiresAt||null);
  }
  return providerCredentials;
  };
    try{
      return typeof database.transaction==='function'?await database.transaction(refresh,
        {isolation:'READ COMMITTED',retrySafe:false}):await refresh(database);
    }catch(error){
      if(error.code==='entitlement_required'||error.status===402)throw error;
      const invalidClient=/invalid_client|unauthorized_client/.test(String(error.providerBody?.error||''));
      const rejectedGrant=error instanceof AuthenticationError||error.status===401||error.status===403||
        String(error.providerBody?.error||'')==='invalid_grant';
      if(!rejectedGrant||invalidClient||error.transient||error.status===429||error.status>=500){
        await database.query("UPDATE workspace_connectors SET last_error=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2 AND status<>'disconnected'",
          [connection.workspace_id,connection.id,error.code==='PROVIDER_CONFIGURATION_REQUIRED'||invalidClient?
            'StockChief’s provider configuration needs attention. Your authorization is preserved; signing in again is not required.':
            'The provider check could not finish. StockChief will retry safely; authorization was preserved.',nowIso()]);
      }else{
        await database.query(`UPDATE workspace_connectors SET status='error',setup_status='REAUTHORIZATION_REQUIRED',
          last_error=$3,updated_at=$4 WHERE workspace_id=$1 AND id=$2 AND status<>'disconnected'`,[connection.workspace_id,connection.id,
          'The provider could not renew this authorization. Sign in again to restore updates; your records are preserved.',nowIso()]);
      }
      throw error;
    }
}

module.exports={stateHash,providerOrigin,beginAuthorization,readState,callbackContext,finishAuthorization,
  completeOAuth,loadProviderCredentials,setupWebhookDelivery};
require('../commercial/enforcement').guardExports(module.exports,0,1,{loadProviderCredentials:'workspace.core',setupWebhookDelivery:'workspace.core'});
