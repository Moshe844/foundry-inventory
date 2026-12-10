'use strict';

const crypto=require('node:crypto');
const express=require('express');
const { requireAuth,requireOwner,asyncRoute }=require('../middleware');
const connections=require('../../connections/postgres-service');
const providerService=require('../../connections/postgres-provider-service');
const catalogue=require('../../connections/postgres-catalog-import');
const catalogueIssues=require('../../connections/catalogue-issues');
const defaultProviders=require('../../connections/providers/registry');
const jobs=require('../../operations/postgres-job-queue');
const accountingSync=require('../../accounting/postgres-integration-sync');
const publicApi=require('../../connections/postgres-public-api');
const paymentConnect=require('../../payments/postgres-connect');
const shippingAccounts=require('../../shipping/postgres-accounts');
const {ValidationError}=require('../../domain/errors');
const entitlements=require('../../entitlements/postgres-service');
const {commercialScope}=require('../commercial-middleware');

function safeOrigin(value,fallback){
  try{return new URL(value).origin;}catch{return fallback;}
}

function oauthReturnPage(res,input){
  const returnOrigin=safeOrigin(input.returnOrigin,input.requestOrigin);
  const returnPath=input.returnPath||(input.connection?.id
    ? `/settings/connections/${encodeURIComponent(input.connection.id)}`:'/settings/connections');
  return res.status(input.connected?200:input.pending?202:400).page('connections/oauth-return',{
    title:`${input.providerName||'Connection'} · StockChief`,layout:false,outcome:{
      connected:Boolean(input.connected),pending:Boolean(input.pending),pollPath:input.pollPath||'',providerName:input.providerName||'Connection',message:input.message,
      workspaceId:input.workspaceId||input.connection?.workspace_id||null,returnUrl:`${returnOrigin}${returnPath}`,
      returnOrigin,returnPath,popup:Boolean(input.popup),
    },
  });
}

function createPostgresConnectionsRouter(database,options={}){
  const router=express.Router();
  const registry=options.providers||defaultProviders;
  const callbackProviders=new Set((registry.catalog?registry.catalog():[]).map((provider)=>provider.type));
  async function connectionAllowed(req,res,providerType){
    const type=String(providerType||'').toLowerCase();
    if(!require('../presentation/connections').availableForCustomer(registry.get(type)?.metadata?.()||{},process.env.STOCKCHIEF_RUNTIME_ENV||process.env.NODE_ENV)){
      oauthReturnPage(res,{connected:false,providerName:registry.get(type)?.metadata?.()?.name||'Connection',workspaceId:req.ctx.workspaceId,requestOrigin:`${req.protocol}://${req.get('host')}`,popup:req.query.popup==='1',message:'This test application cannot connect to a live business. Use the live application.'});return false;
    }
    const capability={gmail:'connection.email',microsoft365:'connection.email',
      shopify:'connection.commerce',square:'connection.commerce',clover:'connection.commerce',woocommerce:'connection.commerce',bigcommerce:'connection.commerce',
      quickbooks:'connection.accounting',xero:'connection.accounting',stripe:'payments.customer'}[type]
      ||(registry.get(type)?.metadata?.().category?require('../presentation/connections').access({type,...registry.get(type).metadata()}).commercial:null);
    if(!capability)return true;
    const state=await entitlements.capabilityState(database,commercialScope(req),capability,{providerType:type});
    if(state.enabled)return true;
    if(req.query.popup==='1'||req.body?.popup==='1'){
      oauthReturnPage(res,{connected:false,providerName:registry.get(type)?.metadata()?.name||'Connection',workspaceId:req.ctx.workspaceId,
        requestOrigin:`${req.protocol}://${req.get('host')}`,popup:true,message:'This connection is not included in the current plan. Return to StockChief to review the available plan options.'});return false;
    }
    res.redirect(303,`/upgrade?capability=${encodeURIComponent(capability)}&return=${encodeURIComponent('/settings/connections')}`);return false;
  }

  async function assertAccountingAccess(req){
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    return entitlements.assertCapability(database,commercialScope(req),'connection.accounting',{providerType:connection.provider_type});
  }
  async function renderConnections(req,res,apiToken=null,webhookSecret=null){
    const inventorySetup=req.query.setup==='inventory';
    const providerContext=await require('../../connections/launch-policy').resolveWorkspaceContext(database,req.ctx);
    const connectionRuntime=process.env.STOCKCHIEF_RUNTIME_ENV||process.env.NODE_ENV;
    const providerCatalog=(inventorySetup?registry.inventorySources(providerContext,{oauthOnly:true}):registry.catalog(providerContext,{oauthOnly:true})).filter(p=>require('../presentation/connections').availableForCustomer(p,connectionRuntime));
    const qualifiedTestConnect=require('../../payments/connect-availability').qualified(options,req.ctx);
    const launchTicket=crypto.randomBytes(24).toString('base64url');
    req.session.connectionLaunch={ticket:launchTicket,workspaceId:req.ctx.workspaceId,expiresAt:Date.now()+30*60000};
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const requestPublicOrigin=options.publicOrigin==='request'?requestOrigin:(options.publicOrigin||requestOrigin);
    const connectionCapabilities=[['connection.email','communications.email_ingestion'],
      ['connection.commerce','connections.commerce'],['connection.accounting','connections.accounting'],['payments.customer','payments.customer']];
    const [connectionRows,clients,payment,shipping,capabilityStates,connectionCapacity]=await Promise.all([
      connections.list(database,req.ctx.workspaceId),publicApi.list(database,req.ctx.workspaceId),
      paymentConnect.describe(database,req.ctx.workspaceId),shippingAccounts.describe(database,req.ctx.workspaceId),
      entitlements.capabilityStates(database,commercialScope(req),connectionCapabilities.map(([,key])=>key)),entitlements.meterState(database,commercialScope(req),'connections'),
    ]);
    const xeroCustomerAccess=await entitlements.capabilityState(database,commercialScope(req),'connections.accounting',{providerType:'xero'});
    const xeroAvailability=await require('../../connections/xero-customer-rollout').availability(database);
    const mailPreparationStates=Object.fromEntries(await Promise.all(connectionRows.filter(c=>['gmail','microsoft365'].includes(c.provider_type)&&c.status!=='disconnected').map(async c=>[c.id,await require('../../connections/postgres-mail-preparation').state(database,req.ctx,c.id,{providerConfigured:Boolean(options.draftProviderConfigured)})])));
    const developerAccounts=req.query.section==='developers'&&process.env.STOCKCHIEF_RUNTIME_ENV==='staging'&&Boolean((await database.query('SELECT 1 FROM developer_account_administrators WHERE account_id=$1',[req.account?.id])).rows.length);
    // ?only=payments shows just the payment gateways, for links from an order.
    const paymentsFocus=req.query.only==='payments',paymentsReturn=/^\/orders\/[A-Za-z0-9_-]+$/.test(String(req.query.return||''))?String(req.query.return):null;
    return res.page('connections/index',{searchableSettingsSections:require('../presentation/search-pages').settingsSections,paymentsFocus,paymentsReturn,connectionCapacity,mailPreparationStates,developerAccounts,connectionSection:req.query.section==='developers'||apiToken||webhookSecret?'developers':'connections',
      connectionRuntime,title:paymentsFocus?'Payment gateways':inventorySetup?'Connect a platform':'Connections',nav:'connections',room:true,backTo:paymentsFocus&&paymentsReturn?{href:paymentsReturn,label:'the order'}:inventorySetup?{href:'/onboarding',label:'Inventory setup'}:{href:'/settings',label:'Settings'},launchTicket,
      postgresMode:true,inventorySetup,connections:connectionRows.filter(c=>require('../presentation/connections').availableForCustomer(registry.get(c.provider_type)?.metadata?.()||{},connectionRuntime)&&(!inventorySetup||providerCatalog.some(p=>p.type===c.provider_type))),
      providerCatalog,providerCommercialCapabilities:{xero:xeroCustomerAccess.enabled},xeroAvailability,
      apiToken,apiClients:clients,
      agentApiAvailable:await require('../../connections/agent-review-api').available(database,req.ctx.workspaceId),
      // Preserve existing merchant account details, but do not advertise new
      // self-service Connect or StockChief-funded guided shipping at launch.
      paymentAccount:inventorySetup?null:{...payment,source:'connect',
        because:!payment.connected&&!qualifiedTestConnect
          ?'No Stripe account is connected to this inventory.'
          :payment.because},
      paymentConnect:{...payment,flow:'oauth',testMode:!payment.liveMode,
        available:payment.available&&(payment.connected||qualifiedTestConnect)},
      cardknoxAccount:inventorySetup?null:await require('../../payments/postgres-cardknox').describe(database,req.ctx.workspaceId),
      shippingAccount:inventorySetup?null:{...shipping,billingReady:shipping.connected},shippingPlatform:{available:false},
      connectionPublicOrigin:requestPublicOrigin,xeroRedirectOrigin:requestPublicOrigin,
      paymentReturnOrigin:requestOrigin,currentWorkspaceId:req.ctx.workspaceId,
      workspaceName:req.workspace?.name||'',webhookSecret,outboundWebhooks:await require('../../connections/postgres-outbound-webhooks').list(database,req.ctx.workspaceId),
      paymentWebhookUrl:`${requestOrigin}/webhooks/payments/stripe`,
      // Render the same current entitlement decision used by authorization,
      // including scoped overrides, rather than the plan's static summary.
      commercialCapabilities:connectionCapabilities.filter(([,key])=>capabilityStates.get(key)?.enabled).map(([name])=>name),
      commercialDevelopment:false,
    });
  }

  router.get('/settings/connections/payments/return',asyncRoute(async(req,res)=>{
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    let context=null;
    try{
      context=await providerService.readState(database,req.query.state,paymentConnect.STATE_PROVIDER);
      const result=await paymentConnect.complete(database,req.query,options.paymentConnectOptions||{});
      return oauthReturnPage(res,{connected:result.connected,providerName:'Stripe',returnPath:'/settings/connections#payments',
        returnOrigin:result.returnOrigin,requestOrigin,workspaceId:result.workspaceId,popup:context?.metadata?.popup===true,
        message:result.connected?'This inventory now uses its own Stripe account for customer payments.':result.message});
    }catch(error){
      return oauthReturnPage(res,{connected:false,providerName:'Stripe',returnPath:'/settings/connections#payments',
        returnOrigin:context?.metadata?.returnOrigin,requestOrigin,workspaceId:context?.workspace_id,popup:context?.metadata?.popup===true,
        message:error.message||'The Stripe connection was not completed.'});
    }
  }));

  router.get('/settings/connections/:provider/callback',asyncRoute(async(req,res)=>{
    const providerType=String(req.params.provider||'').toLowerCase();
    const quickbooks=providerType==='quickbooks';
    if(quickbooks){res.set('Cache-Control','no-cache, no-store');res.set('Referrer-Policy','no-referrer');}
    if(!callbackProviders.has(providerType))return res.status(404).send('Connection provider not found.');
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    let context=null;
    let metadata=null;
    try{
      const sessionBound=registry.get(providerType)?.oauthSessionBound===true;
      if(sessionBound&&(req.query.handoff!=='1'||req.get('sec-fetch-dest')==='iframe')){
        // Installation callbacks may arrive in a third-party frame without
        // cookies or Fetch Metadata headers. Navigate to our own top-level
        // callback before resolving its original, session-bound tenant intent.
        const query=new URLSearchParams({handoff:'1'});for(const key of ['code','context','scope','account_uuid','external_install','error'])if(typeof req.query[key]==='string'&&req.query[key].length<=4096)query.set(key,req.query[key]);
        res.removeHeader('X-Frame-Options');res.set('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors https://*.mybigcommerce.com https://login.bigcommerce.com");res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
        return res.page('connections/provider-handoff',{title:'Continue to StockChief',layout:false,continueUrl:'/settings/connections/'+encodeURIComponent(providerType)+'/callback?'+query});
      }
      const state=sessionBound?require('../../connections/oauth-session-intent').resolve(req.session,providerType):req.query.state;
      context=await providerService.callbackContext(database,state,providerType);
      metadata=registry.get(providerType)?.metadata();
      if(sessionBound)require('../../connections/oauth-session-intent').forget(req.session,providerType);
      const connection=await providerService.completeOAuth(database,providerType,{...req.query,state},requestOrigin,{providers:registry,
        publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin});
      // Finish on an authenticated, repeatable page backed by the saved
      // connection. Reloading completion must never reuse an OAuth code.
      const destination=`${safeOrigin(context.returnOrigin,requestOrigin)}/settings/connections/${encodeURIComponent(connection.id)}/complete${context.popup?'?popup=1':''}`;
      // Intuit callbacks carry codes and company identifiers. Even Express's
      // redirect helper writes HTML, so end the redirect without a body.
      if(quickbooks)return res.status(302).location(destination).end();
      return res.redirect(303,destination);
    }catch(error){
      if(quickbooks)return res.status(302).location('/settings/connections/quickbooks/authorization-result').end();
      return oauthReturnPage(res,{connected:false,providerName:metadata?.name||'Connection',
        connection:context?.connection,returnOrigin:context?.returnOrigin,requestOrigin,popup:context?.popup,workspaceId:context?.workspaceId,
        message:error.message||'The connection was not completed.'});
    }
  }));

  router.get('/settings/connections/quickbooks/authorization-result',(req,res)=>{
    res.set('Cache-Control','no-cache, no-store');res.set('Referrer-Policy','no-referrer');
    // This clean URL contains no provider query values or reflected error text.
    return oauthReturnPage(res,{connected:false,providerName:'QuickBooks',requestOrigin:`${req.protocol}://${req.get('host')}`,
      message:'QuickBooks authorization was not completed. Return to StockChief to check the connection, then start the connection again if needed.'});
  });

  router.get('/settings/connections/bigcommerce/:callback(load|uninstall|remove_user)',asyncRoute(async(req,res)=>{
    const claims=registry.get('bigcommerce').verifySignedCallback(req.query.signed_payload_jwt);res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
    if(req.params.callback!=='load')return res.json(await require('../../connections/postgres-install-callbacks').revokeBigCommerce(database,claims,req.params.callback));
    res.removeHeader('X-Frame-Options');res.set('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors https://*.mybigcommerce.com https://login.bigcommerce.com");
    return res.page('connections/provider-handoff',{title:'Open StockChief',layout:false,installed:true,continueUrl:'/settings/connections'});
  }));

  router.get('/connections',requireAuth,(req,res)=>res.redirect(303,'/settings/connections'));
  router.use('/settings/connections',requireAuth);
  async function activeCloverLaunch(req,merchantId){
    const {rows}=await database.query(`SELECT id FROM workspace_connectors
      WHERE workspace_id=$1 AND provider_type='clover' AND provider_account_id=$2
        AND status='connected' AND paused_at IS NULL AND setup_status IN ('CONNECTED','MAPPING')
        AND credential_ref IS NOT NULL
        AND ($3::boolean=false OR config::jsonb->'cloverTestEvidence'->>'appId'=$4)
      ORDER BY updated_at DESC LIMIT 1`,[req.ctx.workspaceId,merchantId,
      process.env.STOCKCHIEF_RUNTIME_ENV==='production',require('../../config').connections.clover.clientId]);
    return rows[0]?.id||null;
  }
  router.get('/settings/connections',asyncRoute(async(req,res)=>{
    const cloverMerchant=req.query.merchantId||req.query.merchant_id;
    if(cloverMerchant){
      if(req.user?.role!=='owner')throw new (require('../../domain/errors').AuthorizationError)('Only an owner can connect Clover.');
      if(typeof cloverMerchant!=='string'||!require('../../connections/clover-review-pilot').merchantId(cloverMerchant))
        throw new ValidationError('Clover did not supply a valid merchant identifier.');
      await require('../../connections/launch-policy').assertWorkspaceConnection(database,'clover',req.ctx,{merchantId:cloverMerchant});
      res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
      // Clover sends the same merchant launch link after installation and on
      // every later Open. A saved grant must open the connection, not restart
      // setup or exchange any code appended to that ordinary launch link.
      const connectedId=await activeCloverLaunch(req,cloverMerchant);
      if(connectedId)return res.redirect(303,'/settings/connections/'+encodeURIComponent(connectedId));
      return res.page('connections/clover-install',{title:'Connect Clover',merchantId:cloverMerchant});
    }
    const apiToken=req.session.newPublicApiToken||null;
    delete req.session.newPublicApiToken;
    return renderConnections(req,res,apiToken);
  }));
  router.post('/settings/connections/clover/install',requireOwner,asyncRoute(async(req,res)=>{
    if(!await connectionAllowed(req,res,'clover'))return;
    await require('../../connections/launch-policy').assertWorkspaceConnection(database,'clover',req.ctx,{merchantId:req.body.merchantId});
    res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
    // An old setup tab can still submit after a different tab finishes OAuth.
    // Reopening that tab is navigation; explicit reconnect actions use their
    // existing connector-scoped authorization path.
    const connectedId=await activeCloverLaunch(req,req.body.merchantId);
    if(connectedId)return res.redirect(303,'/settings/connections/'+encodeURIComponent(connectedId));
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const started=await providerService.beginAuthorization(database,req.ctx,{providerType:'clover',merchantId:req.body.merchantId},requestOrigin,
      {providers:registry,publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin});
    return res.redirect(303,started.redirectUrl);
  }));
  router.post('/settings/connections/:provider/cancel-attempt',requireOwner,asyncRoute(async(req,res)=>{
    const type=String(req.params.provider),saved=req.session.providerInstallIntents?.[type];
    if(saved?.state){await database.query('DELETE FROM connection_authorization_states WHERE workspace_id=$1 AND actor_id=$2 AND provider_type=$3 AND state_hash=$4 AND used_at IS NULL',
      [req.ctx.workspaceId,req.ctx.actorId,type,providerService.stateHash(saved.state)]);
      require('../../connections/oauth-session-intent').forget(req.session,type);}
    res.set('Cache-Control','no-store');return res.json({cancelled:true});
  }));
  router.get('/settings/connections/woocommerce/return',requireOwner,asyncRoute(async(req,res)=>{
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    try{
      const value=req.query.state||req.query.user_id;
      const result=await require('../../connections/postgres-application-authorization').returning(database,req.ctx,value,'woocommerce',req.query.success);
      const path=result.connected?`/settings/connections/${encodeURIComponent(result.connection.id)}/complete${result.state.metadata.popup?'?popup=1':''}`:'/settings/connections';
      if(req.accepts(['html','json'])==='json')return res.json({status:result.connected?'connected':result.pending?'pending':'declined',path:result.connected?path:null});
      if(result.connected)return res.redirect(303,path);
      return oauthReturnPage(res,{connected:false,pending:result.pending,providerName:'WooCommerce',connection:result.connection,
        requestOrigin,returnOrigin:result.state.metadata.returnOrigin,popup:result.state.metadata.popup,
        pollPath:'/settings/connections/woocommerce/return?'+new URLSearchParams({state:String(value),success:'1'}),
        message:result.pending?'Waiting for the store to deliver its secure authorization. This page will return automatically.':'WooCommerce authorization was not approved. You can try again or use API keys.'});
    }catch(error){if(req.accepts(['html','json'])==='json')return res.status(error.status||400).json({status:'unavailable'});return oauthReturnPage(res,{connected:false,providerName:'WooCommerce',requestOrigin,message:'This authorization is unavailable in the selected business. Return to the business that started the connection, or try again.'});}
  }));
  router.post('/settings/connections/woocommerce/api-keys',requireOwner,asyncRoute(async(req,res)=>{
    if(!await connectionAllowed(req,res,'woocommerce'))return;
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const connection=await require('../../connections/postgres-application-authorization').manual(database,req.ctx,
      {...req.body,providerType:'woocommerce'},requestOrigin,{providers:registry,publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin});
    req.flash('success','WooCommerce credentials verified and saved securely. Catalogue discovery and event setup are queued. Review matches before importing stock.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(connection.id)}`);
  }));
  router.post('/settings/connections/cardknox',requireOwner,asyncRoute(async(req,res)=>{
    await entitlements.assertCapability(database,commercialScope(req),'merchant_payments');
    await require('../../payments/postgres-cardknox').connect(database,req.ctx,req.body,options.cardknoxOptions||{});
    req.flash('success','Sola transaction and iFields keys saved encrypted. No provider request or payment was sent. Key permissions are checked when an authorized payment is submitted; payment activation is unchanged.');
    return res.redirect(303,'/settings/connections');
  }));
  router.post('/settings/connections/cardknox/disconnect',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../payments/postgres-cardknox').disconnect(database,req.ctx);req.flash('success','Sola disconnected. Existing payment history is preserved.');return res.redirect(303,'/settings/connections');
  }));
  router.get('/settings/connections/payments/launch',requireOwner,asyncRoute(async(req,res)=>{
    if(!await connectionAllowed(req,res,'stripe'))return;
    const current=await paymentConnect.describe(database,req.ctx.workspaceId);
    if((process.env.STOCKCHIEF_RUNTIME_ENV||process.env.NODE_ENV)==='production'&&!current.liveMode)return oauthReturnPage(res,{connected:false,providerName:'Stripe',requestOrigin:`${req.protocol}://${req.get('host')}`,popup:req.query.popup==='1',message:'Live Stripe authorization is not configured. Your existing records remain available.'});
    if(!current.connected&&!require('../../payments/connect-availability').qualified(options,req.ctx))
      return res.status(403).send('New Stripe connections are not enabled on this installation. Existing payment records remain available.');
    const launch=req.session.connectionLaunch;
    if(!launch||launch.workspaceId!==req.ctx.workspaceId||launch.expiresAt<Date.now()
        ||typeof req.query.ticket!=='string'||req.query.ticket.length!==launch.ticket.length
        ||!crypto.timingSafeEqual(Buffer.from(req.query.ticket),Buffer.from(launch.ticket))){
      req.flash('warn','That connection link expired. Choose Connect again to start a fresh authorization.');
      return res.redirect(303,'/settings/connections');
    }
    delete req.session.connectionLaunch;
    await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const started=await paymentConnect.begin(database,req.ctx,{requestOrigin,popup:req.query.popup==='1',
      publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin,
      businessName:req.workspace?.name,email:req.account?.email,
      authorizeEndpoint:options.paymentConnectOptions?.authorizeEndpoint});
    return res.redirect(303,started.redirectUrl);
  }));
  router.post('/settings/connections/payments/refresh',requireOwner,asyncRoute(async(req,res)=>{
    const current=await paymentConnect.refresh(database,req.ctx.workspaceId,options.paymentConnectOptions||{});
    req.flash(current.chargesEnabled?'success':'warn',current.chargesEnabled
      ?'Stripe confirmed that this business can accept customer payments.'
      :'Stripe is connected, but it has not approved this business to accept charges yet.');
    return res.redirect(303,'/settings/connections#payments');
  }));
  router.post('/settings/connections/payments/disconnect',requireOwner,asyncRoute(async(req,res)=>{
    const result=await paymentConnect.disconnect(database,req.ctx,options.paymentConnectOptions||{});
    req.flash('success',result.releasedAtStripe
      ?'Stripe was disconnected here and the platform grant was released at Stripe.'
      :'Stripe was disconnected from this inventory. No payment credential remains in StockChief.');
    return res.redirect(303,'/settings/connections#payments');
  }));
  router.get('/settings/connections/:provider/launch',requireOwner,asyncRoute(async(req,res)=>{
    const launch=req.session.connectionLaunch;
    if(!launch||launch.workspaceId!==req.ctx.workspaceId||launch.expiresAt<Date.now()
        ||typeof req.query.ticket!=='string'||req.query.ticket.length!==launch.ticket.length
        ||!crypto.timingSafeEqual(Buffer.from(req.query.ticket),Buffer.from(launch.ticket))){
      req.flash('warn','That connection link expired. Choose Connect again to start a fresh authorization.');
      return res.redirect(303,'/settings/connections');
    }
    if(!await connectionAllowed(req,res,req.params.provider))return;
    if(registry.get(req.params.provider)?.oauthSessionBound)require('../../connections/oauth-session-intent').assertCanStart(req.session,req.params.provider);
    const provider=registry.get(req.params.provider)?.metadata?.(),prerequisite=provider?.authorizationPrerequisite;
    if(prerequisite&&req.query.providerSetupReady!=='1')return res.page('connections/provider-prerequisite',{layout:false,provider,prerequisite,launchPath:req.path,ticket:req.query.ticket});
    delete req.session.connectionLaunch;
    await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const started=await providerService.beginAuthorization(database,req.ctx,{providerType:req.params.provider,
      popup:req.query.popup==='1'?'1':''},requestOrigin,{providers:registry,
      publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin});
    if(started.authorizationState)require('../../connections/oauth-session-intent').remember(req.session,req.params.provider,started.authorizationState);
    return res.redirect(303,started.redirectUrl);
  }));
  router.get('/settings/connections/:id/complete',requireOwner,asyncRoute(async(req,res)=>{
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    // OAuth success and operational readiness are distinct. Accounting still
    // requires an explicit source-of-truth decision after authorization.
    const connected=connection.status==='connected'&&!connection.paused_at;
    const setupRequired=connected&&connection.setup_status!=='CONNECTED';
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    return oauthReturnPage(res,{connected,providerName:registry.get(connection.provider_type)?.metadata()?.name||connection.display_name,
      connection,returnOrigin:requestOrigin,requestOrigin,popup:req.query.popup==='1',
      message:setupRequired?`${connection.display_name} is connected. Returning you to StockChief to finish its setup.`:connected?`${connection.display_name} is connected to this inventory.`:'This connection still needs attention. Return to its settings to review the current state.'});
  }));
  router.get('/settings/connections/:id',asyncRoute(async(req,res)=>{
    const newConnectionToken=req.session.newConnectionToken||null;
    delete req.session.newConnectionToken;
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    const adapter=registry.get(connection.provider_type);
    connection.synchronization=require('../../connections/synchronization-policy').describe(connection,adapter);
    const isMailbox=['gmail','microsoft365'].includes(connection.provider_type);
    let mailboxLastPollAt=null;
    if(isMailbox){
      const poll=(await database.query(`SELECT completed_at FROM stockchief_runtime.jobs
        WHERE workspace_id=$1 AND kind='mailbox.poll' AND payload->>'connectorId'=$2
          AND status='COMPLETED' ORDER BY completed_at DESC,id DESC LIMIT 1`,
      [req.ctx.workspaceId,connection.id])).rows[0];
      mailboxLastPollAt=poll?.completed_at||null;
    }
    if(adapter?.integrationClass==='accounting'){
      let current=await accountingSync.state(database,req.ctx.workspaceId,connection.id);
      if(!current&&connection.config?.verifiedFact){await accountingSync.initialize(database,connection,req.ctx.actorId,
        connection.config.verifiedFact);current=await accountingSync.state(database,req.ctx.workspaceId,connection.id);}
      connection.accounting=current;
      if(current?.policy.requested_authority==='POST'&&adapter.listPostingParties){const missingTypes=[...new Set(current.pendingEntries
        .flatMap((entry)=>entry.missingParties).flatMap((line)=>[
          line.customer_id&&!line.external_customer_id?'customer':null,
          line.supplier_id&&!line.external_supplier_id?'supplier':null]).filter(Boolean))];
        if(missingTypes.length){connection.accounting.externalParties={};
          try{const providerCredentials=await providerService.loadProviderCredentials(database,connection,adapter);
            for(const partyType of missingTypes)connection.accounting.externalParties[partyType]=
              await adapter.listPostingParties({credentials:providerCredentials,partyType});
          }catch(error){connection.accounting.externalPartiesError=error.message;}}
      }
    }
    const pendingWebhooks=(await database.query("SELECT id,status,lease_until,received_at,updated_at,result FROM connection_webhook_receipts WHERE workspace_id=$1 AND connector_id=$2 AND status<>'COMPLETED' ORDER BY received_at DESC,id DESC LIMIT 20",[req.ctx.workspaceId,connection.id])).rows;
    const issueId=typeof req.query.issue==='string'&&req.query.issue.length<=100?req.query.issue:null;
    const issuePage=Math.max(1,Math.min(1000000,Number.parseInt(req.query.issuesPage,10)||1)),issueOffset=(issuePage-1)*10;
    const connectionIssues={focused:Boolean(issueId),page:issuePage,total:connection.actionableIssues,rows:(await database.query(`
      SELECT issue.id,issue.title,issue.detail,issue.resolution_hint,issue.updated_at,(${catalogueIssues.setupSql}) AS catalogue_setup,s.code,l.name AS location,p.field
      FROM connection_issues issue LEFT JOIN connection_commerce_positions p ON p.workspace_id=issue.workspace_id
        AND p.connector_id=issue.connector_id AND issue.fingerprint='commerce-position:'||p.id
      LEFT JOIN skus s ON s.workspace_id=p.workspace_id AND s.id=p.sku_id
      LEFT JOIN locations l ON l.workspace_id=p.workspace_id AND l.id=p.location_id
      WHERE issue.workspace_id=$1 AND issue.connector_id=$2 AND issue.status='OPEN' AND ($3::text IS NULL OR issue.id=$3)
        AND (NOT $5::boolean OR $3::text IS NOT NULL OR NOT (${catalogueIssues.setupSql}))
      ORDER BY issue.updated_at DESC,issue.id LIMIT 10 OFFSET $4`,[req.ctx.workspaceId,connection.id,issueId,issueId?0:issueOffset,connection.catalogueSetupOptional])).rows};
    if(connection.catalogueSetupOptional&&issueId&&connectionIssues.rows[0]?.catalogue_setup)
      return res.redirect(303,`/settings/connections/${encodeURIComponent(connection.id)}?reviewProducts=1#catalogue-review`);
    const catalogueReview=adapter?.discover&&!isMailbox
      ?await catalogue.describe(database,req.ctx,connection.id,req.query):null;
    const connectionProof=(await database.query(`SELECT
      (SELECT max(completed_at) FROM connection_sync_runs WHERE workspace_id=$1 AND connector_id=$2
        AND sync_kind='CATALOG_AND_LOCATIONS' AND status='COMPLETED') AS catalogue_at,
      (SELECT max(processed_at) FROM connector_feed_events WHERE workspace_id=$1 AND connector_id=$2
        AND status IN ('COMPLETED','IGNORED') AND error_message IS NULL) AS event_at,
      EXISTS(SELECT 1 FROM connection_issues WHERE workspace_id=$1 AND connector_id=$2
        AND issue_type='PUSH_SETUP_FAILED' AND status='OPEN') AS push_setup_failed`,
    [req.ctx.workspaceId,connection.id])).rows[0];
    return res.page('connections/postgres-detail',{
      title:'Connection',nav:'connections',room:true,backTo:{href:'/settings/connections',label:'Connections'},
      connection,newConnectionToken,provider:adapter?.metadata?.()||{name:connection.display_name},
      canManageCommerce:req.user.role==='owner',
      commercePositions:await require('../../connections/postgres-commerce-sync').list(database,req.ctx.workspaceId,connection.id),
      canDiscover:Boolean(adapter?.discover)&&!isMailbox,isMailbox,mailboxLastPollAt,pendingWebhooks,catalogueReview,connectionProof,connectionIssues,
      cardknoxProof:connection.provider_type==='cardknox'?await require('../../payments/postgres-cardknox').describe(database,req.ctx.workspaceId):null,
      catalogueExpanded:req.query.reviewProducts==='1'||req.query.refresh==='queued'||Object.keys(req.query).some(key=>key.startsWith('catalogue')||['matchQ','afterType','afterExternalId'].includes(key)),
      accountingExpanded:req.query.reviewAccounting==='1',
      mailPreparation:isMailbox?await require('../../connections/postgres-mail-preparation').state(database,req.ctx,connection.id,
        {providerConfigured:Boolean(options.draftProviderConfigured)}):null,
    });
  }));
  router.get('/settings/connections/:id/reply-preparation',asyncRoute(async(req,res)=>{
    res.set('Cache-Control','no-store');return res.json(await require('../../connections/postgres-mail-preparation').state(database,req.ctx,req.params.id,
      {providerConfigured:Boolean(options.draftProviderConfigured)}));
  }));
  router.post('/settings/connections/:id/reply-preparation',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../connections/postgres-mail-preparation').configure(database,req.ctx,req.params.id,req.body.enabled==='1');
    req.flash('success',req.body.enabled==='1'?'StockChief will prepare replies to new business emails for your review. Nothing is sent automatically.':'Automatic reply preparation is off. Saved emails and drafts are kept.');
    return res.redirect(303,(req.body.returnTo==='connections'?'/settings/connections':'/settings/connections/'+encodeURIComponent(req.params.id))+'#reply-preparation-'+encodeURIComponent(req.params.id));
  }));
  router.post('/settings/connections/:id/retry-events',requireOwner,asyncRoute(async(req,res)=>{
    const connection=await providerService.setupWebhookDelivery(database,req.ctx,req.params.id,
      `${req.protocol}://${req.get('host')}`,{providers:registry,publicOrigin:options.publicOrigin==='request'?`${req.protocol}://${req.get('host')}`:options.publicOrigin});
    req.flash(connection.last_error?'warning':'success',connection.last_error||'Provider event delivery is configured. Business workflows are verified separately.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(connection.id)}`);
  }));
  router.post('/settings/connections/:id/map',requireOwner,asyncRoute(async(req,res)=>{
    await catalogue.mapExternal(database,req.ctx,req.params.id,req.body);
    req.flash('success','Match saved. Existing stock and prices were preserved. Retained provider events can now resume safely.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(req.params.id)}`);
  }));
  router.post('/settings/connections/:id/create-location-map',requireOwner,asyncRoute(async(req,res)=>{
    await catalogue.createLocation(database,req.ctx,req.params.id,req.body);
    req.flash('success','Provider location created and matched. No stock was moved.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(req.params.id)}`);
  }));
  router.post('/settings/connections/:id/create-products-map',requireOwner,asyncRoute(async(req,res)=>{
    const result=await catalogue.importProducts(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.replayed?'These products were already imported. Nothing was duplicated.':
      `Imported ${result.mapped} variants with ${result.prices} prices and ${result.openingUnits} physical units. Inventory cost and supplier liabilities were not inferred.`);
    return res.redirect(303,`/settings/connections/${encodeURIComponent(req.params.id)}`);
  }));
  router.post('/settings/connections/:id/exclude-record',requireOwner,asyncRoute(async(req,res)=>{
    const result=await catalogue.ignore(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.reason+' It remains visible as excluded.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(req.params.id)}`);
  }));
  router.post('/settings/connections/:id/receipts/:receiptId/resume',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../connections/postgres-webhook-inbox').resume(database,req.ctx,req.params.id,req.params.receiptId);
    req.flash('success','The retained provider event is queued. Completed operations will not be repeated; remaining operations keep their existing permission and safety checks.');
    return res.redirect(303,`/settings/connections/${encodeURIComponent(req.params.id)}`);
  }));
  router.post('/settings/connections/:id/check-mail',requireOwner,asyncRoute(async(req,res)=>{
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    if(!['gmail','microsoft365'].includes(connection.provider_type)||connection.status!=='connected'||connection.paused_at)
      throw new ValidationError('Connect and resume this mailbox before checking it.');
    await entitlements.assertCapability(database,commercialScope(req),'connection.email');
    const bucket=Math.floor(Date.now()/60000);
    await jobs.enqueue(database,{workspaceId:req.ctx.workspaceId,kind:'mailbox.poll',
      idempotencyKey:`mailbox-poll:${connection.id}:manual:${bucket}`,payload:{connectorId:connection.id},
      priority:20,maxAttempts:5});
    req.flash('success','Mailbox check queued. Open Mail to see messages after the check completes.');
    return res.redirect(303,`/settings/connections/${connection.id}`);
  }));
  router.post('/settings/connections/:id/mailbox-cadence',requireOwner,asyncRoute(async(req,res)=>{
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    if(!['gmail','microsoft365'].includes(connection.provider_type))
      throw new ValidationError('This connection is not a mailbox.');
    const {minutes}=await require('../../connections/postgres-synchronization').configure(database,req.ctx,connection.id,
      {minutes:req.body.minutes},{providers:registry});
    req.flash('success',`Mailbox checks now run every ${minutes} minute${minutes===1?'':'s'}.`);
    return res.redirect(303,`/settings/connections/${connection.id}`);
  }));
  router.post('/settings/connections/:id/commerce-synchronization',requireOwner,asyncRoute(async(req,res)=>{
    // Use the canonical proposal/approval path. This form does not authorize
    // provider writes, and ignores client-supplied connection/workspace IDs.
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    if(!['shopify','square','clover','woocommerce','bigcommerce'].includes(connection.provider_type))throw new ValidationError('Choose a commerce connection.');
    const args={recordReference:connection.id,sku:req.body.sku,location:req.body.location,initialSyncSource:req.body.initialSyncSource};
    for(const key of ['quantitySyncMode','priceSyncMode'])if(req.body[key])args[key]=req.body[key];
    const result=await require('../../assistant/postgres-workflow-capabilities').prepare(database,req.ctx,
      'Review stock and price synchronization for '+connection.display_name,'connection.commerce_sync',args,
      require('../../assistant/postgres-service').createProposal);
    if(!result?.proposal?.id)throw new ValidationError(result?.answer||'Choose one exact mapped product and location.');
    return res.redirect(303,'/actions/'+result.proposal.id);
  }));
  router.post('/settings/connections/:id/synchronization',requireOwner,asyncRoute(async(req,res)=>{
    const changed=await require('../../connections/postgres-synchronization').configure(database,req.ctx,req.params.id,
      {minutes:req.body.minutes,disabled:req.body.mode==='off',autoImportCatalog:req.body.autoImportCatalog==='1'},{providers:registry});
    req.flash('success',changed.disabled?'Automatic synchronization is off. Credentials and history are kept.':
      `Check timing saved: every ${changed.minutes} minute${changed.minutes===1?'':'s'}. Provider limits and any temporary pause still apply.`);
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.get('/settings/connections/:id/synchronization-state',asyncRoute(async(req,res)=>{
    res.set('Cache-Control','no-store');return res.json(await require('../../connections/postgres-synchronization')
      .state(database,req.ctx.workspaceId,req.params.id,{providers:registry}));
  }));
  router.post('/settings/connections/:id/accounting/authority',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    await accountingSync.chooseAuthority(database,req.ctx,req.params.id,req.body.authority);
    req.flash('success',req.body.authority==='POST'
      ?'Posting requested. Exact account mapping and a matching shadow comparison are still required.'
      :'This connection remains read-only.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/map-account',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    await accountingSync.mapAccount(database,req.ctx,req.params.id,req.body);
    req.flash('success','Exact posting account mapping saved. No journal was exported.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/map-party',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    const adapter=registry.get(connection.provider_type);const partyType=String(req.body.partyType||'').toLowerCase();
    if(!adapter?.listPostingParties)throw new Error('This accounting provider does not require posting-party mappings.');
    const providerCredentials=await providerService.loadProviderCredentials(database,connection,adapter);
    const choices=await adapter.listPostingParties({credentials:providerCredentials,partyType});
    const external=choices.find((row)=>String(row.externalId)===String(req.body.externalId));
    if(!external)throw new Error(`That ${partyType} is not present in the provider’s current list.`);
    await accountingSync.mapParty(database,req.ctx,req.params.id,{...req.body,partyType,external,
      version:external.version});
    req.flash('success',`Exact ${partyType} posting identity saved. No journal was exported.`);
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/shadow',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    const adapter=registry.get(connection.provider_type);
    const providerCredentials=await providerService.loadProviderCredentials(database,connection,adapter);
    const result=await accountingSync.shadow(database,req.ctx,req.params.id,adapter,providerCredentials,{asOf:req.body.asOf});
    req.flash(result.status==='MATCHED'?'success':'warn',result.status==='MATCHED'
      ?'Shadow comparison matched exactly. Posting still requires one explicit enable step.'
      :`${result.differences.length} accounting difference(s) remain. Nothing was exported.`);
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/enable',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    await accountingSync.enableWrites(database,req.ctx,req.params.id);
    req.flash('success','Governed journal posting enabled for this inventory and this provider account.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/import-opening',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    const result=await accountingSync.importOpeningBooks(database,req.ctx,req.params.id,{runId:req.body.runId,scopeHash:req.body.scopeHash});
    req.flash('success',result.replayed?'These starting balances were already recorded. No duplicate entry was created.':
      'The approved starting balances are recorded in StockChief. QuickBooks was not changed. Posting remains disabled; run a fresh comparison.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/accounting/export',requireOwner,asyncRoute(async(req,res)=>{
    await assertAccountingAccess(req);
    const result=await accountingSync.queuePending(database,req.ctx,req.params.id,{});
    req.flash('success',result.queued
      ?`${result.queued} journal export${result.queued===1?'':'s'} queued. The worker—not this browser—will call the provider.`
      :'No ready journal needed export.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:provider/authorize',requireOwner,asyncRoute(async(req,res)=>{
    if(!await connectionAllowed(req,res,req.params.provider))return;
    if(registry.get(req.params.provider)?.oauthSessionBound)require('../../connections/oauth-session-intent').assertCanStart(req.session,req.params.provider);
    const requestOrigin=`${req.protocol}://${req.get('host')}`;
    const started=await providerService.beginAuthorization(database,req.ctx,{...req.body,
      providerType:req.params.provider},requestOrigin,{providers:registry,
      publicOrigin:options.publicOrigin==='request'?requestOrigin:options.publicOrigin});
    if(started.authorizationState)require('../../connections/oauth-session-intent').remember(req.session,req.params.provider,started.authorizationState);
    return res.redirect(303,started.redirectUrl);
  }));
  router.post('/settings/connections/custom',requireOwner,asyncRoute(async(req,res)=>{
    await entitlements.assertCapability(database,commercialScope(req),'integrations.custom');
    const created=await connections.createFeed(database,req.ctx,req.body);
    req.session.newConnectionToken=created.token;
    req.flash('success','Connection created. Copy its token now; StockChief will not show it again.');
    return res.redirect(303,`/settings/connections/${created.connection.id}`);
  }));
  router.post('/settings/connections/outbound-webhooks',requireOwner,asyncRoute(async(req,res)=>{
    const secret=await require('../../connections/postgres-outbound-webhooks').create(database,req.ctx,req.body);
    res.set('Cache-Control','no-store');return renderConnections(req,res,null,secret);
  }));
  router.post('/settings/connections/outbound-webhooks/:id/revoke',requireOwner,asyncRoute(async(req,res)=>{
    await require('../../connections/postgres-outbound-webhooks').revoke(database,req.ctx.workspaceId,req.params.id);
    req.flash('success','Webhook revoked. Queued deliveries will be skipped.');return res.redirect(303,'/settings/connections?section=developers#developer-api');
  }));
  router.post('/settings/connections/api-clients',requireOwner,asyncRoute(async(req,res)=>{
    await entitlements.assertCapability(database,commercialScope(req),'api.public');
    const apiToken=await publicApi.create(database,req.ctx,{name:req.body.name,scopes:req.body.scopes});
    res.locals.flash.push({type:'success',message:'API client created. Copy its token now; StockChief will not show it again.'});
    return renderConnections(req,res,apiToken);
  }));
  router.post('/settings/connections/api-clients/:id/revoke',requireOwner,asyncRoute(async(req,res)=>{
    await publicApi.revoke(database,req.ctx.workspaceId,req.params.id,req.ctx.actorId);
    req.flash('success','API client revoked immediately. Its token no longer works.');
    return res.redirect(303,'/settings/connections?section=developers#developer-api');
  }));
  router.post('/settings/connections/:id/pause',requireOwner,asyncRoute(async(req,res)=>{
    await connections.pause(database,req.ctx.workspaceId,req.params.id);
    req.flash('success','Connection paused. StockChief will not process new work from it.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/resume',requireOwner,asyncRoute(async(req,res)=>{
    await connections.resume(database,req.ctx.workspaceId,req.params.id);
    req.flash('success','Connection resumed.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.post('/settings/connections/:id/refresh',requireOwner,asyncRoute(async(req,res)=>{
    const connection=await connections.get(database,req.ctx.workspaceId,req.params.id);
    if(!registry.get(connection.provider_type)?.discover)throw new Error('This connection does not expose provider catalogue discovery.');
    const bucket=Math.floor(Date.now()/60000);
    await jobs.enqueue(database,{workspaceId:req.ctx.workspaceId,kind:'provider.catalog-sync',
      idempotencyKey:`provider-catalog-sync:${connection.id}:manual:${bucket}`,
      payload:{connectorId:connection.id,source:'manual'},priority:25,maxAttempts:5});
    return res.redirect(303,`/settings/connections/${connection.id}?refresh=queued`);
  }));
  router.post('/settings/connections/:id/disconnect',requireOwner,asyncRoute(async(req,res)=>{
    const disconnected=await connections.disconnect(database,req.ctx.workspaceId,req.params.id);
    if(disconnected.providerAuthorizationRevoked===false){
      const name=disconnected.provider_type==='xero'?'Xero':'QuickBooks';
      req.flash('warn',`Connection disconnected from StockChief and saved credentials were removed. ${name} access could not be confirmed as revoked. To remove app access entirely, remove StockChief from the connected apps in ${name}. Mappings and audit history remain.`);
    }
    else req.flash('success','Connection disconnected. Credentials were removed; mappings and audit history remain.');
    return res.redirect(303,`/settings/connections/${req.params.id}`);
  }));
  router.use((error,req,res,next)=>{
    if(!res.headersSent&&(req.query.popup==='1'||req.body?.popup==='1')&&/(?:\/launch|\/authorize)$/.test(req.path)&&['validation_error','entitlement_required','rate_limited'].includes(error.code))
      return oauthReturnPage(res,{connected:false,providerName:registry.get(req.params.provider)?.metadata()?.name||'Connection',workspaceId:req.ctx?.workspaceId,
        requestOrigin:`${req.protocol}://${req.get('host')}`,popup:true,message:error.message});
    return next(error);
  });
  return router;
}

module.exports={createPostgresConnectionsRouter};
