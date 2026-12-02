'use strict';
const entitlements=require('./entitlements');
const control=require('./control-service');
const {newId}=require('../lib/util');
const {ValidationError}=require('../domain/errors');
const GMAIL_PROJECT_DAILY_SAFE_CEILING=72000000; // 90% of Google's current 80M-unit threshold.
// Google publishes per-method Gmail quota units. Keep the method separate from
// the customer's one Connected Operation: a quiet poll and a fetched message
// have different provider exposure. Unknown paths retain an unknown rate.
function gmailQuota(url,method){const address=new URL(url);if(address.hostname!=='gmail.googleapis.com')return null;
 const path=address.pathname;const verb=String(method||'GET').toUpperCase();
 if(/^\/gmail\/v1\/users\/[^/]+\/profile$/.test(path)&&verb==='GET')return {method:'getProfile',units:1};
 if(/^\/gmail\/v1\/users\/[^/]+\/watch$/.test(path)&&verb==='POST')return {method:'watch',units:100};
 if(/^\/gmail\/v1\/users\/[^/]+\/history$/.test(path)&&verb==='GET')return {method:'history.list',units:2};
 if(/^\/gmail\/v1\/users\/[^/]+\/messages$/.test(path)&&verb==='GET')return {method:'messages.list',units:5};
 if(/^\/gmail\/v1\/users\/[^/]+\/messages\/send$/.test(path))
  return verb==='POST'?{method:'messages.send',units:100}:null;
 if(/^\/gmail\/v1\/users\/[^/]+\/messages\/[^/]+\/attachments\/[^/]+$/.test(path)&&verb==='GET')
  return {method:'messages.attachments.get',units:20};
 if(/^\/gmail\/v1\/users\/[^/]+\/messages\/[^/]+$/.test(path)&&verb==='GET')return {method:'messages.get',units:20};
 return null;}
function definition(url){const address=new URL(url);const host=address.hostname;
 if(host==='api.zippopotam.us')return {
  provider:'zippopotam',capability:'sales_orders.core',version:'public-v1',host};
 if(host==='oauth2.googleapis.com'&&address.pathname==='/token')return {
  provider:'google_oauth',capability:'communications.email_ingestion',version:'oauth2-v1',host};
 if(host==='x1.cardknox.com'&&address.pathname==='/gatewayjson')return {provider:'cardknox',capability:'payments.customer',version:'5.0.0',host};
 const rows=[[/googleapis\.com$/,'gmail','communications.email_ingestion'],[/microsoft\.com$/,'microsoft365','communications.email_ingestion'],
 [/intuit\.com$/,'quickbooks','connections.accounting'],[/xero\.com$/,'xero','connections.accounting'],
 [/stripe\.com$/,'stripe','payments.customer'],[/easypost\.com$/,'easypost','shipping.rates'],[/goshippo\.com$/,'shippo','shipping.rates'],
 [/shipengine\.com$/,'shipengine','shipping.rates'],[/shipstation\.com$/,'shipstation','shipping.rates'],
 [/shopify\.com$/,'shopify','connections.commerce'],[/squareup\.com$/,'square','connections.commerce'],[/clover\.com$/,'clover','connections.commerce'],[/(^|\.)bigcommerce\.com$/,'bigcommerce','connections.commerce']];
 const found=rows.find(([pattern])=>pattern.test(host));return {provider:found?.[1]||host,capability:found?.[2]||'connections.commerce',
 version:address.pathname.match(/\/(v\d+(?:\.\d+)?)\//)?.[1]||'unversioned',host};}
async function reserveGmailQuota(database,quota,ceiling=GMAIL_PROJECT_DAILY_SAFE_CEILING){
 if(!quota||!Number.isSafeInteger(quota.units)||quota.units<1||
   !Number.isSafeInteger(ceiling)||ceiling<quota.units)
  throw new ValidationError('Unrecognized or over-limit Gmail API method; provider request was not sent.');
 const row=await database.query(`INSERT INTO commercial_provider_daily_quotas
   (provider,day_utc,reserved_units) VALUES('gmail',(now() AT TIME ZONE 'UTC')::date,$1)
   ON CONFLICT(provider,day_utc) DO UPDATE SET
    reserved_units=commercial_provider_daily_quotas.reserved_units+EXCLUDED.reserved_units,
    updated_at=now()
   WHERE commercial_provider_daily_quotas.reserved_units+EXCLUDED.reserved_units<=$2
   RETURNING reserved_units`,[quota.units,ceiling]);
 if(!row.rows.length)throw new ValidationError('Gmail project quota safety ceiling reached. Mail processing is paused before a chargeable provider call.');
 return Number(row.rows[0].reserved_units);
}
async function before(context,url,init,provider){const def=definition(url);if(provider==='Odoo ERP'){def.provider='odoo';def.capability='connections.custom_api';def.version='json2';}
 if(provider==='StockChief Road Routing'){def.provider='stockchief_osrm';def.capability='shipping.workflow';def.version='table-v1';}
 if(provider==='StockChief Slack'){def.provider='slack';def.capability='ask.lookup';def.version='slash-command-v1';}
 if(provider==='StockChief Teams'){def.provider='microsoft_teams';def.capability='ask.lookup';def.version='bot-framework-v3';}
 const headers=init.headers||{};const version=Object.entries(headers).find(([key])=>
   ['stripe-version','square-version','x-api-version'].includes(key.toLowerCase()))?.[1];
 const address=new URL(url);
 def.version=version||address.pathname.match(/\/api\/(20\d{2}-\d{2})\//)?.[1]
   ||address.pathname.match(/\/api\.xro\/(\d+\.\d+)\//)?.[1]||def.version;
 if(address.searchParams.has('minorversion'))def.version+=`:minor${address.searchParams.get('minorversion')}`;
 if(provider==='StockChief Billing')return {def,key:newId('billinghttp'),billing:true,url,method:init.method||'GET'};
 if(require('../connections/shopify-install-authorization').admit(context,url,init))
   return {def,key:newId('shopify-install-attempt'),funded:true,resourceOnly:true,url,method:'POST'};
 if(!context.scope?.workspaceId){await control.recordCost(context.database,context.scope||{},
   {provider:def.provider,operation:'blocked_unscoped_provider_request',unit:'attempt',quantity:1,
    idempotencyKey:newId('unscoped'),providerVersion:def.version,detail:{hostname:def.host,providerNotCalled:true}});
   throw new (require('../domain/errors').ValidationError)('An outside operating request requires a scoped commercial inventory.');}
 if(!context.system)await entitlements.assertCapability(context.database,context.scope,def.capability,{providerType:def.provider});
 if(def.host==='gmail.googleapis.com')await reserveGmailQuota(context.database,gmailQuota(url,init.method));
 if(context.system&&def.provider!=='cardknox')return {def,key:newId('system-providerattempt'),funded:true,url,method:init.method||'GET'};
 const key=newId('providerattempt');
 const method=String(init.method||'GET').toUpperCase();
 const oauth=def.provider==='google_oauth'||/\/(?:oauth|oauth2)(?:\/|$)/.test(address.pathname)||
   (method==='POST'&&address.origin==='https://identity.xero.com'&&address.pathname==='/connect/token')||
   (method==='DELETE'&&address.origin==='https://api.xero.com'&&/^\/connections\/[A-Za-z0-9_-]{1,200}$/.test(address.pathname));
 const qualifiedOdooRead=provider==='Odoo ERP'&&/\/(?:search_read|search_count|fields_get|read)$/.test(address.pathname);
 if(!context.funded&&!['GET','HEAD','OPTIONS'].includes(method)&&!oauth&&!qualifiedOdooRead)
  throw new ValidationError('An external change requires its registered business operation. No provider request was sent.');
 // Customer usage belongs to the committed business-object operation, never
 // to an HTTP page, poll, retry or mirror. Preserve provider attempt/quota
 // accounting below even when there is no customer-billable operation.
 const cardknoxSandboxCost=def.provider==='cardknox'?require('../payments/cardknox-sandbox-qualification').requestCost(context,url,init):null;
 if(def.provider==='cardknox'&&!cardknoxSandboxCost){
  const priced=(await context.database.query("SELECT 1 FROM commercial_cost_rates WHERE provider='cardknox' AND operation='http_request' AND unit='request' AND model='' AND provider_version=$1 AND effective_from<=now() AND (effective_until IS NULL OR effective_until>now()) AND pricing_basis IN ('VERIFIED_PUBLIC','VERIFIED_CONTRACT') LIMIT 1",[def.version])).rows.length;
  if(!priced)throw Object.assign(new ValidationError('Sola needs verified provider fee terms for this request. No provider request was sent.'),{providerWriteAttempted:false});
 }
 return {def,key,funded:true,resourceOnly:true,url,method:init.method||'GET',cardknoxSandboxCost};}
async function after(context,attempt,success,detail){
 if(!attempt.billing&&!attempt.funded){if(success)await entitlements.commitUsage(context.database,context.scope,
 {meter:'connected_operations',idempotencyKey:attempt.key});else await entitlements.reverseUsage(context.database,context.scope,
 {meter:'connected_operations',idempotencyKey:attempt.key,reason:'The provider request failed.'});}
 const gmail=attempt.url?gmailQuota(attempt.url,attempt.method):null;
 const billingClassification=attempt.billing?(require('./stripe-request-classification').classify(attempt.url)||require('./shopify-billing').requestEvidence(attempt.url,attempt.method)):null;
 const connectorClassification=attempt.billing?null:require('./connector-request-cost').classify(attempt.def,attempt.url,attempt.method);
 const gmailNoIncrementalFee=gmail&&attempt.def.host==='gmail.googleapis.com'?{
   basis:'VERIFIED_NO_INCREMENTAL_GMAIL_API_FEE_BELOW_RESERVED_DAILY_THRESHOLD',
   source:'https://developers.google.com/workspace/gmail/api/reference/quota',
   projectDailySafetyCeiling:GMAIL_PROJECT_DAILY_SAFE_CEILING}:null;
 await control.recordCost(context.database,context.scope||{},{provider:attempt.billing?(billingClassification?.provider||'stripe_billing'):attempt.def.provider,
 operation:gmail?'gmail_api_quota':'http_request',unit:gmail?'quota_unit':'request',quantity:gmail?.units||1,
 providerVersion:attempt.def.version,idempotencyKey:attempt.key,
 ...(billingClassification?{amountMinor:0,costBasis:billingClassification.basis,costConfidence:'HIGH',
   costSource:billingClassification.source}:{}),
 ...(gmailNoIncrementalFee?{amountMinor:0,costBasis:gmailNoIncrementalFee.basis,
   costConfidence:'HIGH',costSource:gmailNoIncrementalFee.source}:{}),
 ...(attempt.cardknoxSandboxCost?{amountMinor:0,costBasis:attempt.cardknoxSandboxCost.basis,costConfidence:attempt.cardknoxSandboxCost.confidence,costSource:attempt.cardknoxSandboxCost.source}:{}),
 ...(connectorClassification?{amountMinor:0,costBasis:connectorClassification.basis,
   costConfidence:'HIGH',costSource:connectorClassification.source}:{}),
 detail:{...detail,hostname:attempt.def.host,requestId:context.requestId,
   ...(attempt.billing&&attempt.url?{providerPath:new URL(attempt.url).pathname,
     providerMethod:String(attempt.method||'GET').toUpperCase()}:{}),
   ...(billingClassification?{feeResponsibility:'NO_INCREMENTAL_HTTP_REQUEST_FEE',
     evidence:billingClassification,...(billingClassification.provider==='shopify_billing'?{otherShopifyFees:'Shopify subscription revenue-share, processing fees and merchant charges remain separate.'}:{otherStripeFees:'Reconcile actual balance transactions and Billing volume charges separately.'})}:{}),
   ...(gmailNoIncrementalFee?{feeResponsibility:'NO_INCREMENTAL_GMAIL_API_FEE_BELOW_DAILY_THRESHOLD',
     evidence:gmailNoIncrementalFee}:{}),
   providerOperation:gmail?.method||null,quotaSource:gmail?'https://developers.google.com/workspace/gmail/api/reference/quota':null}});}
module.exports={definition,before,after,gmailQuota,reserveGmailQuota,GMAIL_PROJECT_DAILY_SAFE_CEILING};
