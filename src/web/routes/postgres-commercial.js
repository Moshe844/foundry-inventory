'use strict';

const express=require('express');
const config=require('../../config');
const commercial=require('../../commercial/service');
const billingProvider=require('../../commercial/stripe-billing');
const entitlements=require('../../entitlements/postgres-service');
const commercialControl=require('../../commercial/control-service');
const commercialCatalog=require('../../commercial/catalog');
const addons=require('../../commercial/addons');
const release=require('../../commercial/release');
const auth=require('../../domain/postgres-auth-service');
const lifecycle=require('../../domain/postgres-account-lifecycle');
const {newId}=require('../../lib/util');
const {requireAccount,asyncRoute}=require('../middleware');
const {commercialScope}=require('../commercial-middleware');
const {AuthorizationError,ValidationError,NotFoundError}=require('../../domain/errors');

function renderPublic(req,res,view,data={}){return res.render(view,{...data,csrfToken:res.locals.csrfToken,flash:res.locals.flash,
  account:res.locals.account,origin:res.locals.origin,assetVersion:res.locals.assetVersion},(error,body)=>{
    if(error)throw error;require('../security-headers').publicPage(res);return res.render('public/layout',{nav:'',...data,body,account:res.locals.account,origin:res.locals.origin,
      assetVersion:res.locals.assetVersion,title:data.title||'StockChief',description:data.description||
      'StockChief runs inventory operations and brings owners only the exceptions that require judgement.'});});}

function commercialAdmin(req,res,next){const configured=config.commercial.adminEmails.includes(String(req.account?.email||'').toLowerCase());
  // Only the separate console supplies this freshly MFA-validated request actor.
  // A customer identity, workspace role or body/header value cannot supply it.
  if(res.locals.ownerConsole===true&&req.owner?.role==='OWNER'&&req.owner.id===req.account?.id&&req.session?.owner?.accountId===req.owner.id)return next();
  if(configured)return next();return req.db.query('SELECT 1 FROM commercial_admin_accounts WHERE account_id=$1',[req.account?.id])
    .then((result)=>result.rows.length?next():next(new AuthorizationError(
      'This commercial control is restricted to StockChief administrators.'))).catch(next);}
function requireBillingOwner(req,res,next){if(req.user&&req.user.role!=='owner')return next(new AuthorizationError(
  'Only a workspace owner can manage its StockChief subscription.'));return next();}
function requireVerifiedEmail(req,res,next){if(!req.account?.email_verified_at)return next(new AuthorizationError(
  'Verify your email before starting subscription billing.'));return next();}
function safeReturnPath(value){return typeof value==='string'&&value.startsWith('/')&&!value.startsWith('//')?value:'/';}
function saveSession(req){return new Promise((resolve,reject)=>req.session.save((error)=>error?reject(error):resolve()));}
function capabilityName(capability){return ({
  'connection.email':'connected supplier and customer email',
  'connection.commerce':'commerce connections',
  'connection.accounting':'accounting connections',
  'email.auto_extract':'automatic business-email and document processing',
  'email.response_generation':'prepared supplier and customer replies',
  'shipping.automation':'shipping automation within your rules',
  'accounting.explanations':'evidence-backed accounting explanations',
  'forecasting.basic':'demand and stockout forecasting',
  'authority.advanced':'advanced authority and automatic-work policies',
})[capability]||capability.replaceAll('.',' ').replaceAll('_',' ');}

function createPostgresCommercialRouter(database,options={}){const router=express.Router();router.use((req,res,next)=>{res.locals.trialPolicy=require('../../commercial/self-service-trial').policy();next();});const provider=options.billingProvider||billingProvider;
  router.get('/',asyncRoute(async(req,res,next)=>{if(req.account)return next();await commercial.track(database,{eventName:'landing_viewed',
    anonymousId:req.sessionID,sourcePath:'/'});return renderPublic(req,res,'public/home',{title:'Inventory management for wholesalers',nav:'home',wholesaleTrialAvailable:(await commercial.listPlans(database)).some(p=>p.configuration?.wholesaleOfferId),demo:require('../../commercial/product-demo').current(),groups:require('../presentation/public-integrations').groups(),
      description:'Intelligent inventory management for small and midsize B2B wholesalers and distributors, with packaging and hardware as our initial focus.'});}));
  for(const industry of require('../presentation/wholesale-industries').industries){
    router.get(industry.path,asyncRoute(async(req,res)=>renderPublic(req,res,'public/industry',{
      title:industry.title,description:industry.description,nav:'industries',industry})));
  }
  router.get('/sitemap.xml',(req,res)=>res.type('application/xml').send(require('../presentation/public-site').sitemap(options.publicOrigin||config.connections.publicOrigin)));
  router.get('/demo',asyncRoute(async(req,res)=>{await commercial.track(database,{eventName:'demo_opened',anonymousId:req.sessionID,
    accountId:req.account?.id||null,sourcePath:'/demo'});return renderPublic(req,res,'public/demo',{title:'See StockChief in action',nav:'demo',demo:require('../../commercial/product-demo').current(),
      description:'Follow a realistic business day from sale and shortage through supplier, receiving, fulfillment, payment and accounting.'});}));
  router.get('/how-stockchief-works',asyncRoute(async(req,res)=>renderPublic(req,res,'public/how-it-works',{
    title:'How StockChief works',nav:'how',description:'See how StockChief turns business signals into governed, verified operational work.'})));
  router.get('/capabilities',asyncRoute(async(req,res)=>renderPublic(req,res,'public/capabilities',{
    title:'Capabilities',nav:'capabilities',description:'Explore the inventory, purchasing, order, communication, shipping, payment and accounting work StockChief handles today.'})));
  router.get('/integrations/bigcommerce',asyncRoute(async(req,res)=>renderPublic(req,res,'public/bigcommerce-guide',{
    title:'BigCommerce — Coming soon',nav:'integrations',description:'The BigCommerce connection is not available for new customer installations yet.'})));
  router.get('/integrations',asyncRoute(async(req,res)=>renderPublic(req,res,'public/integrations',{
    groups:require('../presentation/public-integrations').groups(),title:'Integrations',nav:'integrations',description:'See how StockChief connects commerce, email, shipping, payments, accounting and custom systems—and the qualification status of each.'})));
  router.get('/switching',asyncRoute(async(req,res)=>renderPublic(req,res,'public/switching',{
    title:'Switching to StockChief',nav:'switching',description:'Bring inventory records into StockChief through preview, clarification, matching and controlled approval.'})));
  router.get('/pricing',asyncRoute(async(req,res)=>{res.set('Cache-Control','no-store');const plans=await commercial.listPlans(database);await commercial.track(database,{eventName:'pricing_viewed',
    anonymousId:req.sessionID,accountId:req.account?.id||null,sourcePath:'/pricing'});return renderPublic(req,res,plans.some(p=>p.configuration?.wholesaleOfferId)?'public/wholesale-pricing':'public/pricing',{
    title:'Pricing',nav:'pricing',plans,wholesaleOffer:require('../../commercial/offers/wholesale-launch-2026-12-07'),offer:require('../../commercial/public-offer'),agentPlans:require('../../commercial/agent-plan-comparison').presentation(),agentComparison:require('../../commercial/agent-plan-comparison').comparison(),billingInterval:req.query.interval==='annual'?'annual':'monthly',offerPacks:addons.currentPacks(await addons.packs(database,null,{wholesaleCatalog:true})).filter(p=>p.category==='ai_work_credits'&&Number(p.version)===5&&p.purchasable),capacityProducts:await require('../../commercial/capacity-addons').catalog(database,{agentOffer:true}),checkoutOpen:await release.isSubscriptionCheckoutOpen(database),
    checkoutCancelled:req.query.checkout==='cancelled',planNavigation:require('../../commercial/plan-navigation'),planSelection:req.session.commercialSelection||null,
    currentSubscription:req.account?await entitlements.subscriptionFor(database,req.account.id):null});}));
  router.get('/pricing/plan/:plan',asyncRoute(async(req,res)=>{
    const plans=await commercial.listPlans(database),plan=plans.find(p=>p.id===req.params.plan);
    if(!plan)throw new NotFoundError('That plan was not found. Compare the available plans.');
    res.set('Cache-Control','no-store');return renderPublic(req,res,'public/pricing-plan-page',{
      title:(plan.id==='enterprise'?'Custom':plan.public_name)+' plan details',nav:'pricing',plans,planId:plan.id,
      offer:require('../../commercial/public-offer'),agentPlans:require('../../commercial/agent-plan-comparison').presentation(),billingInterval:req.query.interval});
  }));
  router.get('/pricing/compare',asyncRoute(async(req,res)=>{
    const published=await commercial.listPlans(database),plans=published.some(p=>p.configuration?.wholesaleOfferId)?published.filter(p=>['starter','growth','pro'].includes(p.id)):published;
    res.set('Cache-Control','no-store');return renderPublic(req,res,'public/pricing-comparison-page',{
      title:'Compare all plans',nav:'pricing',plans,offer:require('../../commercial/public-offer'),
      agentPlans:require('../../commercial/agent-plan-comparison').presentation(),billingInterval:req.query.interval});
  }));
  router.get(['/control','/trust'],asyncRoute(async(req,res)=>renderPublic(req,res,'public/trust',{title:'Control and trust',nav:'control',
    description:'Understand StockChief authority, approvals, evidence, tenant isolation, credentials and operational recovery.'})));
  for(const [path,title] of [['/security','Security'],['/roadmap','Product roadmap'],['/api/docs','Public API documentation']])router.get(path,asyncRoute(async(req,res)=>renderPublic(req,res,'public/operations-information',{title,nav:'',kind:path,staging:require('../../config').operations.runtimeEnvironment==='staging'})));
  router.get('/docs',(req,res)=>res.redirect(301,'/api/docs'));
  router.get('/features',(req,res)=>res.redirect(301,'/capabilities'));
  router.get('/status',asyncRoute(async(req,res)=>{if(['stockchief-staging-web.onrender.com','qualify.stockchiefhq.com'].includes(req.hostname))return res.redirect(302,'https://moshe844.github.io/stockchief-status/');let available=false;try{await database.query('SELECT 1');available=true;}catch{}return renderPublic(req,res,'public/operations-information',{title:'Service status',nav:'',kind:'/status',available,checkedAt:new Date().toISOString()});}));
  router.get('/sms',asyncRoute(async(req,res)=>renderPublic(req,res,'public/sms',{title:'Optional SMS alerts',nav:'',description:'StockChief phone-verification and operational SMS enrollment, consent, support and cancellation.'})));
  router.get('/privacy',asyncRoute(async(req,res)=>renderPublic(req,res,'public/legal',{
    title:'Privacy',heading:'Privacy notice',kind:'privacy',supportEmail:config.supportEmail})));
  router.get('/security/data-protection',asyncRoute(async(req,res)=>renderPublic(req,res,'public/data-protection',{
    title:'Data protection',nav:''})));
  router.get('/terms',asyncRoute(async(req,res)=>renderPublic(req,res,'public/legal',{
    title:'Terms',heading:'Terms of service',kind:'terms',supportEmail:config.supportEmail})));
  const support=require('../../operations/postgres-support');
  const supportData=async req=>({supportTopic:require('../presentation/support-topics').topic(req.query),supportEmail:support.SUPPORT_EMAIL,supportRequestKey:newId('supportform'),supportContactEmail:req.account?.email||'',
    supportRequests:await support.list(database,req.account?.id),supportSourcePath:String(req.query.from||'').split('?')[0],supportAccess:await require('../../operations/postgres-support-conversations').access(database,{accountId:req.account?.id,workspaceId:req.ctx?.workspaceId})});
  router.get('/contact',asyncRoute(async(req,res)=>{
    const plan=(await commercial.listPlans(database)).find(p=>p.id===req.query.plan);
    const data=await supportData(req);
    const title=data.supportTopic.key==='pilot'?'Request pilot access':plan?'Discuss '+plan.public_name:'Contact StockChief';
    return renderPublic(req,res,'public/contact',{title,nav:'contact',inquiryPlan:plan||null,...data});
  }));
  router.get('/support',asyncRoute(async(req,res,next)=>{if(req.account)return next();return renderPublic(req,res,'public/contact',{title:'StockChief support',nav:'contact',...await supportData(req)});}));
  router.post('/support/requests',asyncRoute(async(req,res)=>{
    const data=await supportData(req);
    data.inquiryPlan=(await commercial.listPlans(database)).find(p=>p.id===req.body.planId)||null;
    try{data.supportReceipt=await support.create(database,{accountId:req.account?.id,workspaceId:req.ctx?.workspaceId,email:req.account?.email,ip:req.ip},req.body);}
    catch(error){if(!error.status||error.status>=500)throw error;res.status(error.status);data.supportError=error.message;data.supportRequestKey=req.body.requestKey||data.supportRequestKey;}
    if(data.supportTopic.key==='pilot')return renderPublic(req,res,'public/contact',{title:'Request pilot access',nav:'contact',...data});
    if(data.inquiryPlan)return renderPublic(req,res,'public/contact',{title:'Your plan enquiry',nav:'contact',...data});
    if(req.account)return res.page('support',{title:'Help and support',nav:null,...data});
    return renderPublic(req,res,'public/contact',{title:'Contact StockChief',nav:'contact',...data});
  }));
  router.post('/commercial/events',asyncRoute(async(req,res)=>{const allowed=new Set(['plan_selected','signup_started','upgrade_viewed']);
    if(!allowed.has(req.body.eventName))return res.status(204).end();await commercial.track(database,{eventName:req.body.eventName,
      anonymousId:req.sessionID,accountId:req.account?.id||null,planId:req.body.planId||null,sourcePath:req.body.sourcePath||null});
    return res.status(204).end();}));
  router.post('/commercial-admin/provider-cost-statements',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{
    let statement;try{statement=JSON.parse(req.body.statement);}catch{throw new ValidationError('Provide a valid provider cost statement JSON object.');}
    await require('../../commercial/provider-costs').ingest(database,statement,req.account.id);
    req.flash('success','Provider invoice cost recorded with its evidence and allocation. Coverage warnings remain until independently verified.');
    return res.redirect(303,'/commercial-admin');}));
  router.get('/usage',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>{const scope=commercialScope(req),summary=await entitlements.summary(database,scope);for(const meter of ['ai_work_credits','emails_sent'])if(!summary.meters.some(row=>row.meter===meter))summary.meters.push(await entitlements.meterState(database,scope,meter,{subscription:summary.subscription}));res.page('commercial/usage',{title:'Usage and add more',nav:null,room:true,summary,aiActions:(await database.query("SELECT occurred_at,units,status,detail->>'operation' operation,detail->>'failedReportBuild' failed_report FROM commercial_usage_events WHERE account_id=$1 AND workspace_id IS NOT DISTINCT FROM $2 AND meter='ai_work_credits' ORDER BY occurred_at DESC,id DESC LIMIT 50",[scope.accountId,scope.workspaceId||null])).rows,packs:addons.currentPacks(await addons.packs(database,scope)),purchaseKey:newId('purchasekey'),checkoutOpen:await release.isSubscriptionCheckoutOpen(database)});}));
  router.get('/billing',requireAccount,requireBillingOwner,(req,res)=>res.redirect(301,'/settings/billing'+(req.url.includes('?')?req.url.slice(req.url.indexOf('?')):'')));
  router.get('/settings/billing',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>{const scope=commercialScope(req);
    const shopify=require('../../commercial/postgres-shopify-billing'),existing=await entitlements.subscriptionFor(database,scope.accountId);
    if(existing?.source==='SHOPIFY'){
      let billingError=null;const binding=await shopify.get(database,scope.accountId);
      if(!binding?.verified_at||Date.now()-new Date(binding.verified_at)>60000)try{await shopify.reconcile(database,scope.accountId);}catch(error){billingError=error.message;}
      return res.page('commercial/shopify-billing',{title:'Plan & billing',nav:'settings',room:true,summary:await entitlements.summary(database,scope),binding:await shopify.get(database,scope.accountId),guarantee:await shopify.quote(database,scope.accountId),billingError});
    }
    let summary=await entitlements.summary(database,scope);let usageWarnings=await commercialControl.usageWarnings(database,scope,{summary});
    const pendingChanges=(await database.query(`SELECT change.*,plan.public_name AS target_plan_name
      FROM commercial_subscription_changes change JOIN commercial_plans plan ON plan.id=change.to_plan_id
      WHERE change.account_id=$1 AND change.status='PENDING' ORDER BY change.created_at DESC`,[scope.accountId])).rows;
    let scheduleUnavailable=false;
    if(release.stagingTestCheckout())try{
      const scheduled=await require('../../commercial/staging-plan-portal').scheduledChange(database,summary.subscription,{provider,providerOptions:options.providerOptions});
      if(scheduled?.checked){for(let i=pendingChanges.length-1;i>=0;i--)if(new Date(pendingChanges[i].effective_at)>new Date())pendingChanges.splice(i,1);if(scheduled.change)pendingChanges.push(scheduled.change);}
    }catch{scheduleUnavailable=true;}
    let invoices=[];if(summary.subscription?.stripe_customer_id&&options.loadInvoices!==false){try{
      invoices=(await provider.listInvoices(summary.subscription.stripe_customer_id,options.providerOptions||{})).data||[];}catch{invoices=[];}}
    // Stripe can confirm a payment while schedule/invoice requests are in flight.
    // Refresh the plan snapshot before rendering so limits and plan name agree.
    const latest=await entitlements.subscriptionFor(database,scope.accountId);
    if(String(latest?.updated_at)!==String(summary.subscription?.updated_at)){
      summary=await entitlements.summary(database,scope);usageWarnings=await commercialControl.usageWarnings(database,scope,{summary});
    }
    // An upgrade placed in this browser: say plainly when it was paid or declined.
    let upgradeOutcome=null;if(req.session.planChangeWatch){const watched=(await database.query(`SELECT change.status,change.proration_amount_minor,change.request_quote,plan.public_name
      FROM commercial_subscription_changes change JOIN commercial_plans plan ON plan.id=change.to_plan_id WHERE change.account_id=$1 AND change.id=$2`,
      [scope.accountId,req.session.planChangeWatch])).rows[0];
      if(!watched||watched.status!=='PENDING'){delete req.session.planChangeWatch;if(watched)upgradeOutcome={status:watched.status,plan:watched.public_name,
        amountMinor:watched.request_quote?.amountDueMinor??watched.proration_amount_minor,currency:watched.request_quote?.target?.currency||'USD'};}}
    for(const change of pendingChanges){if(change.to_plan_id)change.excess=await commercialControl.resourceExcess(database,{accountId:scope.accountId,workspaceId:null},change.to_plan_id,{planVersionId:change.target_plan_version_id||null});}
    // Billing and downgrade checks describe the whole subscription. Locations
    // are capped per inventory: show the highest use across owned inventories,
    // rather than comparing an account-wide warning to this tab's local count.
    const localLocations=summary.meters.find(m=>m.meter==='locations');
    if(localLocations&&scope.workspaceId){const accountLocations=await entitlements.meterState(database,{accountId:scope.accountId,workspaceId:null},'locations',{subscription:summary.subscription});
      summary.meters=summary.meters.map(m=>m.meter==='locations'?{...accountLocations,currentInventoryUsed:localLocations.used}:m);}
    return res.page('commercial/billing',{title:'Plan & billing',backTo:{href:'/settings',label:'Settings'},nav:'settings',room:true,searchableSettingsSections:require('../presentation/search-pages').settingsSections,summary,usageWarnings,invoices,aiCost:req.ctx?.workspaceId?await require('../../commercial/ai-spending-limits').availability(database,req.ctx.workspaceId,req.ctx.actorId):null,
      guarantee:await require('../../commercial/subscription-guarantee').quote(database,scope.accountId),
      pendingChanges,upgradeOutcome,scheduleUnavailable,managedStripe:require('../../commercial/plan-navigation').managesStripe(summary.subscription),billingConfigured:config.commercial.configured,plans:await commercial.listPlans(database),
      capacityFocus:['ai','documents','inventory'].includes(req.query.add)?req.query.add:null,capacityPaymentPending:req.query.capacity==='pending',capacityProducts:await require('../../commercial/capacity-addons').catalog(database,{subscription:summary.subscription}),capacityOrders:await require('../../commercial/capacity-addons').list(database,scope.accountId),
      packs:addons.currentPacks(await addons.packs(database,scope)),topups:await addons.topups(database,scope),purchaseKey:newId('purchasekey'),
      purchases:(await database.query('SELECT * FROM commercial_usage_purchases WHERE account_id=$1 ORDER BY created_at DESC LIMIT 50',[scope.accountId])).rows,
      planPortal:release.stagingTestCheckout()&&Boolean(process.env.STOCKCHIEF_STAGING_PORTAL_CONFIGURATION_ID),
      checkoutOpen:await release.isSubscriptionCheckoutOpen(database),usageCheckoutOpen:await release.isSubscriptionCheckoutOpen(database)});}));
  router.get('/billing/terms',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>res.page('commercial/plan-terms',{title:'Review plan terms',nav:'settings',room:true,terms:await require('../../commercial/plan-terms').review(database,req.account.id)})));
  router.post('/billing/terms',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{await require('../../commercial/plan-terms').accept(database,req.account.id,req.body);req.flash('success','Updated allowances accepted. Subscription price, billing dates, existing usage and records are unchanged.');res.redirect(303,'/billing');}));
  router.post('/billing/capacity',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{const result=await require('../../commercial/capacity-addons').begin(database,commercialScope(req),{productId:req.body.productId,quantity:req.body.quantity,idempotencyKey:req.body.purchaseKey,origin:options.publicOrigin==='request'?res.locals.origin:(options.publicOrigin||config.connections.publicOrigin||res.locals.origin)},{provider,providerOptions:options.providerOptions,testMode:options.testMode});res.redirect(303,result.url);}));
  router.post('/billing/capacity/:id/cancel',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>{await require('../../commercial/capacity-addons').cancel(database,req.account.id,req.params.id,{provider,providerOptions:options.providerOptions});req.flash('success','This add-on will stop at its next renewal. Existing records stay in place.');res.redirect(303,'/billing');}));
  router.post('/billing/buy-more',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    const result=await addons.beginPurchase(database,commercialScope(req),{packId:req.body.packId,idempotencyKey:req.body.purchaseKey,
      origin:options.publicOrigin==='request'?res.locals.origin:(options.publicOrigin||config.connections.publicOrigin||res.locals.origin)},
      {provider,providerOptions:options.providerOptions,testMode:options.testMode});return res.redirect(303,result.url);}));
  router.post('/billing/auto-top-up',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    await addons.saveTopup(database,commercialScope(req),{category:req.body.category,packId:req.body.packId,enabled:req.body.enabled==='1',
      explicitConsent:req.body.consent==='1',monthlyCapMinor:Math.round(Number(req.body.monthlyCap||0)*100)},
      {provider,providerOptions:options.providerOptions,testMode:options.testMode});
    req.flash('success','Auto-top-up preferences saved.');return res.redirect(303,'/billing');}));
  router.get('/upgrade',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>{if(!String(req.query.capability||'').trim())return res.redirect(303,'/settings/billing');const capability=commercialCatalog.canonicalCapability(String(req.query.capability||'').trim());
    const scope=commercialScope(req);const returnPath=safeReturnPath(req.query.return);const current=await entitlements.subscriptionFor(database,scope.accountId);
    const currentCapability=await entitlements.capabilityState(database,scope,capability,{subscription:current});
    if(currentCapability.enabled){req.flash('success','This capability is already active on your current plan.');await saveSession(req);
      return res.redirect(303,returnPath);}
    const plans=await commercial.listPlans(database);const currentPlan=plans.find((plan)=>plan.id===current?.plan_id);
    const candidates=plans.filter((plan)=>Number(plan.display_order)>Number(currentPlan?.display_order||0)
      &&plan.entitlements.some((entry)=>entry.capability===capability&&Number(entry.enabled)));
    await commercial.track(database,{eventName:'upgrade_viewed',accountId:req.account.id,planId:current?.plan_id||null,
      sourcePath:returnPath});return res.page('commercial/upgrade',{title:'Upgrade StockChief',nav:'settings',room:true,
      capability,capabilityLabel:capabilityName(capability),current,candidates,returnPath});}));
  router.post('/billing/checkout',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    const scope=commercialScope(req);const current=await entitlements.subscriptionFor(database,scope.accountId);
    const origin=options.publicOrigin==='request'?res.locals.origin:(options.publicOrigin||config.connections.publicOrigin||res.locals.origin);
    const interval=require('../../commercial/launch-interval').assertInterval(req.body.interval).toLowerCase();
    if(require('../../commercial/plan-navigation').managesStripe(current)&&!current.refunded_at)return res.redirect(303,
      `/billing/change?plan=${encodeURIComponent(req.body.planId||'')}&interval=${interval}`);
    await commercial.getSelfServicePlan(database,req.body.planId);req.session.commercialSelection={planId:req.body.planId,interval,promoCode:String(req.body.promoCode||'').trim().toUpperCase()};delete req.session.checkoutSelection;await saveSession(req);
    const checkout=await commercial.beginCheckout(database,req.account,{planId:req.body.planId,interval:req.body.interval,
      promoCode:req.body.promoCode,origin,returnPath:req.body.returnPath||'/onboarding'},{provider,providerOptions:options.providerOptions,testMode:options.testMode});
    await commercial.track(database,{eventName:'billing_checkout_started',accountId:req.account.id,planId:req.body.planId,
      sourcePath:req.get('referer')||'/pricing'});return res.redirect(303,checkout.url);}));
  router.get('/billing/checkout/complete',requireAccount,asyncRoute(async(req,res)=>{const session=await provider.retrieveCheckout(req.query.session_id,
    options.providerOptions||{});if(session.metadata?.stockchief_account_id!==req.account.id)throw new AuthorizationError('That checkout belongs to another account.');
    if(session.status!=='complete'||session.payment_status!=='paid')throw new ValidationError('Stripe has not confirmed payment for this subscription checkout. No workspace was created.');
    const saved=await entitlements.subscriptionFor(database,req.account.id);
    const subscriptionId=typeof session.subscription==='string'?session.subscription:session.subscription?.id;
    if(!saved||saved.stripe_subscription_id!==subscriptionId||!entitlements.operationalAccess(saved).canOperate){res.set('Refresh','2; url=/billing/checkout/complete?session_id='+encodeURIComponent(session.id));return res.status(202).render('auth/payment-confirming',{title:'Preparing your inventory',sessionId:session.id});}
    await commercial.completeCheckoutAttempt(database,session.id);
    const provisioned=await auth.provisionFirstWorkspace(database,req.account.id);req.session.workspaceId=provisioned.workspaceId;
    await commercial.trackOnce(database,{eventName:'subscription_activated',accountId:req.account.id,
      planId:session.metadata?.stockchief_plan_id||null,sourcePath:'/billing/checkout/complete'});
    await commercial.trackOnce(database,{eventName:'first_workspace_setup_completed',accountId:req.account.id,
      planId:saved.plan_id,sourcePath:'/billing/checkout/complete',detail:{workspaceId:provisioned.workspaceId}});
    req.flash('success','Your plan is active. Your first inventory is ready to set up.');return req.session.save(()=>res.redirect(303,'/onboarding'));}));
  router.get('/billing/change',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    const scope=commercialScope(req);const quote=await commercial.subscriptionChangeQuote(database,scope.accountId,{planId:req.query.plan,
      interval:req.query.interval},{provider,providerOptions:options.providerOptions,testMode:options.testMode});
    return res.page('commercial/change',{title:'Review plan change',nav:'settings',room:true,quote,changeKey:newId('planreview')});}));
  router.post('/billing/change',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    const scope=commercialScope(req);const changed=await commercial.requestSubscriptionChange(database,scope.accountId,{planId:req.body.planId,
      interval:req.body.interval,idempotencyKey:req.body.changeKey,requestedByAccountId:req.account.id},{provider,providerOptions:options.providerOptions,testMode:options.testMode});
    req.flash('success',changed.status==='APPLIED'?`${changed.quote.target.public_name} is active.`:changed.quote.downgrade?
      `${changed.quote.target.public_name} is scheduled for ${new Date(changed.quote.effectiveAt).toLocaleDateString()}. Nothing was charged.`:
      `Taking payment for ${changed.quote.target.public_name} now. This page updates by itself when it goes through.`);
    // The plan page reports the outcome of this upgrade once Stripe settles it.
    if(!changed.quote.downgrade)req.session.planChangeWatch=changed.changeId;
    return req.session.save(()=>res.redirect(303,'/billing'));}));
  router.post('/billing/refund',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    if(req.body.confirm!=='refund')throw new ValidationError('Confirm that you want to cancel now and refund your subscription payments.');
    if((await entitlements.subscriptionFor(database,commercialScope(req).accountId))?.source==='SHOPIFY'){
      await require('../../commercial/postgres-shopify-billing').requestRefund(database,commercialScope(req).accountId);
      req.flash('success','Your Shopify cancellation and 14-day refund request is saved. This page shows Shopify’s verified outcome.');return res.redirect(303,'/billing');
    }
    await require('../../commercial/subscription-guarantee').request(database,commercialScope(req).accountId);
    req.flash('success','Your cancellation and 14-day refund request is saved. This page shows the confirmed Stripe outcome.');
    return res.redirect(303,'/billing');
  }));
  router.post('/billing/cancel',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    if((await entitlements.subscriptionFor(database,commercialScope(req).accountId))?.source==='SHOPIFY'){
      await require('../../commercial/postgres-shopify-billing').cancellation(database,commercialScope(req).accountId);
      req.flash('success','Shopify confirmed cancellation at the end of the paid period.');return res.redirect(303,'/billing');
    }
    await commercial.setSubscriptionCancellation(database,commercialScope(req).accountId,true,{provider,providerOptions:options.providerOptions});
    req.flash('success','Cancellation is scheduled for the end of the paid period. Your records remain available.');
    return req.session.save(()=>res.redirect(303,'/billing'));}));
  router.post('/billing/reactivate',requireAccount,requireBillingOwner,requireVerifiedEmail,asyncRoute(async(req,res)=>{
    if((await entitlements.subscriptionFor(database,commercialScope(req).accountId))?.source==='SHOPIFY')return res.redirect(303,'/settings/billing');
    await commercial.setSubscriptionCancellation(database,commercialScope(req).accountId,false,{provider,providerOptions:options.providerOptions});
    req.flash('success','Your subscription will renew normally.');return req.session.save(()=>res.redirect(303,'/billing'));}));
  router.post('/billing/portal',requireAccount,requireBillingOwner,asyncRoute(async(req,res)=>{const scope=commercialScope(req);
    const shopify=await require('../../commercial/postgres-shopify-billing').get(database,scope.accountId);
    if(shopify&&(await entitlements.subscriptionFor(database,scope.accountId))?.source==='SHOPIFY')return res.redirect(303,require('../../commercial/shopify-billing').selectionUrl(require('../../commercial/postgres-shopify-billing').ownerFor(shopify)));
    const subscription=await entitlements.subscriptionFor(database,scope.accountId);
    if(!subscription?.stripe_customer_id)throw new ValidationError('A billing account has not been created yet.');
    const returnUrl=`${options.publicOrigin==='request'?res.locals.origin:(options.publicOrigin||config.connections.publicOrigin||res.locals.origin)}/billing`;
    const configuration=release.stagingTestCheckout()&&process.env.STOCKCHIEF_STAGING_PORTAL_CONFIGURATION_ID
      ?await require('../../commercial/staging-plan-portal').forAccount(database,subscription,{...options.providerOptions,returnUrl}):null;
    const portal=await provider.createPortal({accountId:scope.accountId,requestId:newId('portal'),customerId:subscription.stripe_customer_id,
      planConfigurationId:configuration?.id,returnUrl},options.providerOptions||{});
    return res.redirect(303,portal.url);}));
  router.use('/commercial-admin/accounts',requireAccount,asyncRoute(async(req,res,next)=>{await require('../../domain/postgres-developer-accounts').assertAdmin(database,req.account.id);next();}));
  router.get('/commercial-admin/accounts',requireAccount,asyncRoute(async(req,res)=>{let review=null;if(req.query.email)review=await require('../../domain/postgres-developer-accounts').review(database,req.account.id,req.query.email);return res.page('commercial/developer-accounts',{title:'Developer test accounts',nav:'settings',review,searchEmail:String(req.query.email||'').slice(0,254)});}));
  router.post('/commercial-admin/accounts/remove',requireAccount,asyncRoute(async(req,res)=>{const result=await require('../../domain/postgres-developer-accounts').queue(database,req.account.id,req.body);return res.redirect(303,'/commercial-admin/accounts/removals/'+result.requestId);}));
  router.get('/commercial-admin/accounts/removals/:id',requireAccount,asyncRoute(async(req,res)=>{const removal=(await database.query('SELECT id,status,created_at,completed_at FROM developer_account_deletions WHERE id=$1 AND actor_account_id=$2',[req.params.id,req.account.id])).rows[0];if(!removal)throw new ValidationError('That account removal is unavailable.');const job=(await database.query("SELECT status,last_error FROM stockchief_runtime.jobs WHERE kind='developer.account-delete' AND payload->>'requestId'=$1 ORDER BY created_at DESC LIMIT 1",[removal.id])).rows[0];return res.page('commercial/account-removal-status',{title:'Test account removal',nav:'settings',removal,job});}));
  router.get('/commercial-admin',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>res.page('commercial/admin',{
    title:'Commercial control',nav:'settings',room:true,plans:await commercial.listPlans(database,{includeDrafts:true,includePrivate:true}),
    capabilities:commercialCatalog.CAPABILITIES.filter((row)=>!commercialCatalog.ALIASES[row[0]]).map((row)=>commercialCatalog.capability(row[0])),
    meters:commercialCatalog.METERS.map((row)=>commercialCatalog.meter(row[0])).filter((row)=>row.customerVisible),
    costRates:(await database.query('SELECT * FROM commercial_cost_rates ORDER BY provider,operation,effective_from DESC')).rows,
    criticalWarnings:(await database.query("SELECT * FROM commercial_critical_warnings WHERE status='OPEN' ORDER BY created_at DESC LIMIT 100")).rows,
    costCoverage:await require('../../commercial/cost-coverage').report(database),
    commercialAudit:(await database.query('SELECT * FROM commercial_change_audit ORDER BY created_at DESC LIMIT 50')).rows,
    economics:await commercialControl.portfolioEconomics(database),approvedOfferEconomics:require('../../commercial/approved-economics').all()})));
  router.get('/commercial-admin/cost-coverage',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>
    res.json(await require('../../commercial/cost-coverage').report(database,{start:req.query.start,end:req.query.end}))));
  const infrastructureOwner=(req,res,next)=>{const session=req.session?.owner;
    if(res.locals.ownerConsole!==true||req.owner?.role!=='OWNER'||req.owner.id!==req.account?.id||session?.accountId!==req.owner.id)return next(new AuthorizationError('Use the private Owner console to review infrastructure costs.'));
    if(req.method==='POST'&&(!Number.isFinite(session.authenticatedAt)||Date.now()-session.authenticatedAt>15*60000))return next(new AuthorizationError('Sign in with a fresh MFA code before verifying infrastructure costs.'));
    next();};
  router.get('/commercial-admin/infrastructure-cost-review',requireAccount,infrastructureOwner,asyncRoute(async(req,res)=>res.page('commercial/infrastructure-cost-review',{
    title:'Infrastructure cost review',nav:'settings',...await require('../../commercial/infrastructure-cost-review').page(database)})));
  router.post('/commercial-admin/infrastructure-cost-review',requireAccount,infrastructureOwner,asyncRoute(async(req,res)=>{
    let evidence;try{evidence=JSON.parse(req.body.evidence);}catch{throw new ValidationError('Provide valid cost evidence JSON.');}
    await require('../../commercial/infrastructure-cost-review').save(database,evidence,req.account.id,req.body.reason);
    req.flash('success','Evidence saved. Any remaining gaps must be resolved before verification.');res.redirect(303,'/commercial-admin/infrastructure-cost-review');}));
  router.post('/commercial-admin/infrastructure-cost-review/:id/verify',requireAccount,infrastructureOwner,asyncRoute(async(req,res)=>{
    await require('../../commercial/infrastructure-cost-review').approve(database,req.params.id,req.account.id,req.body);
    req.flash('success','Infrastructure evidence verified. Existing checkout switches and release approvals now determine whether paid checkout can resume.');res.redirect(303,'/commercial-admin/infrastructure-cost-review');}));
  router.post('/commercial-admin/plans/:id',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{const monthly=Math.max(0,Math.round(Number(req.body.monthlyAmount||0)*100));
    const annual=Math.max(0,Math.round(Number(req.body.annualAmount||0)*100));const approved=req.body.packagingApproved==='1';
    const existing=(await database.query('SELECT * FROM commercial_plans WHERE id=$1',[req.params.id])).rows[0];
    if(!existing)throw new ValidationError('That commercial plan does not exist.');if(approved&&!Number(existing.sales_only)&&
      (!monthly||!String(req.body.stripeMonthlyPriceId||'').trim()))
      throw new ValidationError('Before approving monthly checkout, set the monthly public price and Stripe Price ID.');
    if(approved&&!Number(existing.sales_only)){const incomplete=(await database.query(`SELECT definition.label
      FROM commercial_meter_definitions definition LEFT JOIN commercial_plan_meters meter
        ON meter.meter=definition.meter AND meter.plan_id=$1
      WHERE definition.kind='USAGE' AND definition.customer_visible=1
        AND (meter.meter IS NULL OR meter.included_units IS NULL OR meter.overage_mode IS NULL
          OR meter.overage_mode='CONTRACT'
          OR (meter.overage_mode='BILL' AND (meter.overage_block_units IS NULL OR meter.overage_block_units<=0
            OR meter.overage_amount_minor IS NULL)))
      ORDER BY definition.label`,[req.params.id])).rows;
      if(incomplete.length)throw new ValidationError(`Before approving checkout, set a complete included allowance and overage policy for: ${incomplete.map((row)=>row.label).join(', ')}.`);}
    await database.query(`UPDATE commercial_plans SET
      public_name=$2,outcome=$3,audience=$4,monthly_amount_minor=NULLIF($5,0),annual_amount_minor=NULLIF($6,0),
      stripe_monthly_price_id=NULLIF($7,''),stripe_annual_price_id=NULLIF($8,''),trial_days=$9,grace_days=$10,
      is_public=$11,is_recommended=$12,status=$13,packaging_status=$14,
      packaging_approved_at=CASE WHEN $14='APPROVED' THEN COALESCE(packaging_approved_at,now()) ELSE NULL END,
      packaging_approved_by_account_id=CASE WHEN $14='APPROVED' THEN $15 ELSE NULL END,updated_at=now() WHERE id=$1`,[req.params.id,req.body.publicName,
      req.body.outcome,req.body.audience,monthly,annual,req.body.stripeMonthlyPriceId||'',req.body.stripeAnnualPriceId||'',
      Math.max(0,Number(req.body.trialDays||0)),Math.max(0,Number(req.body.graceDays||7)),req.body.isPublic==='1'?1:0,
      req.body.isRecommended==='1'?1:0,['DRAFT','ACTIVE','ARCHIVED'].includes(req.body.status)?req.body.status:'DRAFT',
      approved?'APPROVED':'PROPOSED',req.account.id]);
    const after=(await database.query('SELECT * FROM commercial_plans WHERE id=$1',[req.params.id])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'plan',subjectId:req.params.id,
      action:'updated',beforeState:existing,afterState:after,reason:'Commercial plan edited',sourceIp:req.ip});
    await commercialControl.snapshotPlanVersion(database,req.params.id,{actorAccountId:req.account.id,
      reason:'Plan settings changed',sourceIp:req.ip});
    req.flash('success','Commercial plan updated.');return res.redirect(303,`/commercial-admin#${req.params.id}`);}));
  router.post('/commercial-admin/plans/:id/entitlements/:capability',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{
    const definition=commercialCatalog.assertCapabilityKey(req.params.capability);const enabled=req.body.enabled==='1'?1:0;
    req.params.capability=definition.key;
    if(enabled&&definition.readiness==='DISABLED')throw new ValidationError('That capability is not production-ready and cannot be sold.');
    const before=(await database.query('SELECT * FROM commercial_plan_entitlements WHERE plan_id=$1 AND capability=$2',
      [req.params.id,req.params.capability])).rows[0]||null;
    await database.query(`INSERT INTO commercial_plan_entitlements(plan_id,capability,enabled) VALUES($1,$2,$3)
      ON CONFLICT(plan_id,capability) DO UPDATE SET enabled=EXCLUDED.enabled`,[req.params.id,req.params.capability,enabled]);
    const after=(await database.query('SELECT * FROM commercial_plan_entitlements WHERE plan_id=$1 AND capability=$2',
      [req.params.id,req.params.capability])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'plan_entitlement',
      subjectId:`${req.params.id}:${req.params.capability}`,action:'updated',beforeState:before,afterState:after,
      reason:'Plan entitlement changed',sourceIp:req.ip});
    await commercialControl.snapshotPlanVersion(database,req.params.id,{actorAccountId:req.account.id,
      reason:`Entitlement ${req.params.capability} changed`,sourceIp:req.ip});
    req.flash('success','Plan entitlement updated.');return res.redirect(303,`/commercial-admin#${req.params.id}`);}));
  router.post('/commercial-admin/plans/:id/meters/:meter',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{
    commercialCatalog.assertMeterKey(req.params.meter);const before=(await database.query(
      'SELECT * FROM commercial_plan_meters WHERE plan_id=$1 AND meter=$2',[req.params.id,req.params.meter])).rows[0]||null;
    const nullable=(value)=>String(value??'').trim()===''?null:Math.max(0,Math.round(Number(value)));
    const overageMode=['PAUSE','BILL','PURCHASE','CONTRACT'].includes(req.body.overageMode)?req.body.overageMode:'PAUSE';
    if(overageMode==='BILL')throw new ValidationError('Implicit overage billing is retired. Use approved purchased usage packs.');
    if(['ai_work_credits','connected_operations'].includes(req.params.meter)&&overageMode!=='PURCHASE')
      throw new ValidationError('Customer usage uses included allowance, purchased packs and then a pause.');
    const overageBlockUnits=nullable(req.body.overageBlockUnits);
    const overageAmountMinor=String(req.body.overageAmount||'').trim()===''?null:Math.max(0,Math.round(Number(req.body.overageAmount)*100));
    if(overageMode==='BILL'&&(!overageBlockUnits||overageAmountMinor===null))throw new ValidationError(
      'Billed overage needs a positive block size and a price.');
    await database.query(`UPDATE commercial_plan_meters SET label=$3,included_units=$4,hard_limit=$5,
      overage_block_units=$6,overage_amount_minor=$7,overage_mode=$8 WHERE plan_id=$1 AND meter=$2`,[req.params.id,req.params.meter,
      req.body.label,nullable(req.body.includedUnits),nullable(req.body.hardLimit),overageBlockUnits,overageAmountMinor,overageMode]);
    const after=(await database.query('SELECT * FROM commercial_plan_meters WHERE plan_id=$1 AND meter=$2',
      [req.params.id,req.params.meter])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'plan_meter',
      subjectId:`${req.params.id}:${req.params.meter}`,action:'updated',beforeState:before,afterState:after,
      reason:'Plan usage policy changed',sourceIp:req.ip});
    await commercialControl.snapshotPlanVersion(database,req.params.id,{actorAccountId:req.account.id,
      reason:`Meter ${req.params.meter} changed`,sourceIp:req.ip});
    req.flash('success','Usage allowance updated.');return res.redirect(303,`/commercial-admin#${req.params.id}`);}));
  router.post('/commercial-admin/promos',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{const code=String(req.body.code||'').trim().toUpperCase();
    if(!/^[A-Z0-9_-]{3,40}$/.test(code))throw new ValidationError('Use 3–40 letters, numbers, dashes or underscores for the promo code.');
    const discount=Math.max(0,Math.min(100,Number(req.body.discountPercent||0)));
    if(discount>0&&!String(req.body.stripePromotionCodeId||'').trim())throw new ValidationError(
      'A discounted promotion needs its Stripe promotion code ID so checkout charges the approved amount.');
    const before=(await database.query('SELECT * FROM commercial_promo_codes WHERE code=$1',[code])).rows[0]||null;
    await database.query(`INSERT INTO commercial_promo_codes(code,active,plan_id,trial_days,discount_percent,stripe_promotion_code_id,
      redemption_limit,starts_at,ends_at) VALUES($1,$2,NULLIF($3,''),$4,$5,NULLIF($6,''),$7,NULLIF($8,'')::timestamptz,
      NULLIF($9,'')::timestamptz) ON CONFLICT(code) DO UPDATE SET active=EXCLUDED.active,plan_id=EXCLUDED.plan_id,trial_days=EXCLUDED.trial_days,
      discount_percent=EXCLUDED.discount_percent,stripe_promotion_code_id=EXCLUDED.stripe_promotion_code_id,
      redemption_limit=EXCLUDED.redemption_limit,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at`,[code,
      req.body.active==='1'?1:0,req.body.planId||'',Math.max(0,Number(req.body.trialDays||0)),discount,
      req.body.stripePromotionCodeId||'',String(req.body.redemptionLimit||'').trim()===''?null:Math.max(1,Number(req.body.redemptionLimit)),
      req.body.startsAt||'',req.body.endsAt||'']);
    const after=(await database.query('SELECT * FROM commercial_promo_codes WHERE code=$1',[code])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'promotion',subjectId:code,
      action:before?'updated':'created',beforeState:before,afterState:after,reason:'Promotion configuration changed',sourceIp:req.ip});
    req.flash('success','Promotion saved.');return res.redirect(303,'/commercial-admin#promotions');}));
  router.post('/commercial-admin/grants',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{const account=(await database.query(
      'SELECT * FROM accounts WHERE email=$1',[String(req.body.email||'').trim().toLowerCase()])).rows[0];
    if(!account)throw new ValidationError('No StockChief account uses that email.');const plan=await commercial.getPlan(database,req.body.planId);
    const existing=(await database.query('SELECT stripe_subscription_id FROM account_subscriptions WHERE account_id=$1',[account.id])).rows[0];
    if(existing?.stripe_subscription_id)throw new ValidationError(
      'This account has a Stripe subscription. Change or cancel it in Stripe before granting admin-funded access.');
    const status=req.body.kind==='trial'?'TRIALING':'COMP';const trialEnds=status==='TRIALING'
      ?new Date(Date.now()+Math.max(1,Number(req.body.days||1))*86400000).toISOString():null;
    const before=(await database.query('SELECT * FROM account_subscriptions WHERE account_id=$1',[account.id])).rows[0]||null;
    const saved=(await database.query(`INSERT INTO account_subscriptions
      (id,account_id,plan_id,plan_version_id,status,billing_interval,trial_ends_at,source)
      VALUES($1,$2,$3,(SELECT id FROM commercial_plan_versions WHERE plan_id=$3 AND status='ACTIVE'
        ORDER BY version_number DESC LIMIT 1),$4,'CUSTOM',$5,'ADMIN') ON CONFLICT(account_id) DO UPDATE SET
      plan_id=EXCLUDED.plan_id,plan_version_id=EXCLUDED.plan_version_id,status=EXCLUDED.status,billing_interval='CUSTOM',
      trial_ends_at=EXCLUDED.trial_ends_at,source='ADMIN',updated_at=now() RETURNING *`,
    [newId('sub'),account.id,plan.id,status,trialEnds])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'subscription_grant',subjectId:saved.id,
      action:before?'updated':'created',beforeState:before,afterState:saved,reason:`Admin ${status==='COMP'?'comp access':'trial'} grant`,sourceIp:req.ip});
    req.flash('success',`${plan.public_name} ${status==='COMP'?'comp access':'trial'} granted.`);
    return res.redirect(303,'/commercial-admin#grants');}));
  router.post('/commercial-admin/overrides',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{const account=(await database.query(
      'SELECT id FROM accounts WHERE email=$1',[String(req.body.email||'').trim().toLowerCase()])).rows[0];
    if(!account)throw new ValidationError('No StockChief account uses that email.');const capability=commercialCatalog.canonicalCapability(String(req.body.capability||'').trim());
    const definition=commercialCatalog.assertCapabilityKey(capability);const enabled=req.body.enabled==='1'?1:0;
    if(enabled&&definition.readiness==='DISABLED')throw new ValidationError('That capability is not production-ready and cannot be granted.');
    const created=(await database.query(`INSERT INTO commercial_entitlement_overrides
      (id,account_id,capability,enabled,ends_at,reason,source) VALUES($1,$2,$3,$4,NULLIF($5,'')::timestamptz,$6,'ADMIN') RETURNING *`,
    [newId('override'),account.id,capability,enabled,req.body.endsAt||'',req.body.reason||'Commercial override'])).rows[0];
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'entitlement_override',
      subjectId:created?.id||`${account.id}:${capability}`,action:'created',afterState:{accountId:account.id,capability,enabled,
        endsAt:req.body.endsAt||null},reason:req.body.reason||'Commercial override',sourceIp:req.ip});
    req.flash('success','Customer-specific entitlement override saved.');return res.redirect(303,'/commercial-admin#grants');}));
  router.post('/commercial-admin/meter-overrides',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{const account=(await database.query(
      'SELECT id FROM accounts WHERE email=$1',[String(req.body.email||'').trim().toLowerCase()])).rows[0];
    if(!account)throw new ValidationError('No StockChief account uses that email.');const meter=String(req.body.meter||'').trim();
    commercialCatalog.assertMeterKey(meter);const limit=Math.round(Number(req.body.limitUnits));
    if(!Number.isSafeInteger(limit)||limit<0)throw new ValidationError('The customer-specific limit must be zero or a positive whole number.');
    await database.query(`INSERT INTO commercial_entitlement_overrides
      (id,account_id,meter,limit_units,ends_at,reason,source) VALUES($1,$2,$3,$4,NULLIF($5,'')::timestamptz,$6,'ADMIN')`,
    [newId('override'),account.id,meter,limit,req.body.endsAt||'',req.body.reason||'Commercial limit override']);
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'meter_override',
      subjectId:`${account.id}:${meter}:${Date.now()}`,action:'created',afterState:{accountId:account.id,meter,limit,
        endsAt:req.body.endsAt||null},reason:req.body.reason||'Commercial limit override',sourceIp:req.ip});
    req.flash('success','Customer-specific usage limit saved.');return res.redirect(303,'/commercial-admin#limits');}));
  router.post('/commercial-admin/cost-rates',requireAccount,commercialAdmin,asyncRoute(async(req,res)=>{
    const created=await commercialControl.saveCostRate(database,{provider:req.body.provider,operation:req.body.operation,
      unit:req.body.unit,costPerUnitMinor:req.body.costPerUnitMinor,currency:req.body.currency||'USD',
      effectiveFrom:req.body.effectiveFrom,effectiveUntil:req.body.effectiveUntil,source:req.body.source||'ADMIN',
      actorAccountId:req.account.id,model:req.body.model||'',providerVersion:req.body.providerVersion||'',
      pricingBasis:req.body.pricingBasis,confidence:req.body.confidence});
    await commercialControl.audit(database,{actorAccountId:req.account.id,subjectType:'cost_rate',subjectId:created.id,
      action:'created',afterState:created,reason:'Variable-cost assumption changed',sourceIp:req.ip});
    req.flash('success','Variable-cost rate saved. Previously unpriced events covered by its effective period were reconciled; other cost gaps remain visible.');
    return res.redirect(303,'/commercial-admin#cost-rates');
  }));
  return router;}

module.exports={createPostgresCommercialRouter,renderPublic,commercialAdmin};
