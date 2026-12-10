'use strict';
const {isShipping}=require('../../connections/connection-kind');
function activityLabel(connection,relativeTime){
 if(connection.provider_type==='cardknox')return 'Payments are checked when used';
 if(isShipping(connection)){
  if(connection.last_activity_at)return 'Last shipment update '+relativeTime(connection.last_activity_at);
  const config=connection.config&&typeof connection.config==='object'?connection.config:require('../../connections/postgres-service').parseJson(connection.config,{});
  return connection.provider_type==='shipstation_custom_store'?'Ready for ShipStation requests':config.shippingAccountMode==='TEST'?'Test account connected':'Shipping account connected';
 }
 return connection.last_synced_at?'Synced '+relativeTime(connection.last_synced_at):'Waiting for first sync';
}
function manageHref(connection){return isShipping(connection)?'/settings/shipping':'/settings/connections/'+encodeURIComponent(connection.id);}
function status(connection){
  if(!connection||connection.status==='disconnected')return 'Not connected';
  if(['AUTHORIZATION_FAILED','REAUTHORIZATION_REQUIRED'].includes(connection.setup_status))return 'Error';
  const health=connection.publicStatus||require('../../connections/postgres-service').publicStatus(connection);
  return health==='Needs attention'?'Error':health==='Disconnected'?'Not connected':health;
}
const names={shopify:'Shopify',woocommerce:'WooCommerce',bigcommerce:'BigCommerce',square:'Square',clover:'Clover',gmail:'Gmail',microsoft365:'Microsoft 365',quickbooks:'QuickBooks',xero:'Xero',stripe:'Stripe',cardknox:'Sola / Cardknox',shipstation:'ShipStation',shipstation_custom_store:'ShipStation Custom Store',shipengine:'ShipEngine',easypost:'EasyPost',shippo:'Shippo'};
const descriptions={shopify:'Import orders and keep products and stock in sync.',woocommerce:'Connect your store and keep stock and orders in sync.',bigcommerce:'Import products and orders, and keep stock in sync.',square:'Import sales and keep product stock in sync.',clover:'Connect your register, sales and product stock.',gmail:'Read business emails and prepare replies for review.',microsoft365:'Read business emails and prepare replies for review.',quickbooks:'Connect invoices, payments and your accounting records.',xero:'Connect invoices, payments and your accounting records.',reference_webhook:'Connect your own software using the business API.',erp_future:'Discuss connecting another business system.'};
function name(connection){return names[connection.provider_type]||connection.provider_type.replaceAll('_',' ').replace(/\b\w/g,c=>c.toUpperCase());}
function historyLabel(connection){return name(connection)+' · '+status(connection);}
function description(provider){return descriptions[provider.type]||'Connect your business account.';}
function logo(type){return type==='shipstation_custom_store'?'shipstation':['shopify','woocommerce','bigcommerce','square','clover','gmail','microsoft365','quickbooks','xero','stripe','cardknox','shipstation'].includes(type)?type:null;}
function issue(connection){if(status(connection)!=='Error')return null;if(['AUTHORIZATION_FAILED','REAUTHORIZATION_REQUIRED'].includes(connection.setup_status))return 'Sign in again to restore access.';if(!connection.catalogueSetupOptional&&(connection.itemsNeedingMapping||connection.locationsNeedingMapping))return 'Match your products and locations to finish setup.';if((connection.actionableIssues??connection.openIssues)>0)return 'Review the unresolved connection issues.';if(connection.last_error)return require('../../connections/provider-sync-failure').explanation(connection.config)||'The last update failed. Review the connection to continue.';return 'Updates are behind. Check and resume the connection.';}
function matchingSummary(connection){return [connection.unmatchedProducts?`${connection.unmatchedProducts} product${connection.unmatchedProducts===1?'':'s'}`:null,connection.unmatchedLocations?`${connection.unmatchedLocations} location${connection.unmatchedLocations===1?'':'s'}`:null].filter(Boolean).join(' and ')||'Products and locations';}
function accountingStage(stage){return ({READ_ONLY_VERIFIED:'Read-only access',SHADOW:'Comparison in progress',WRITE_READY:'Ready for approval',WRITE_ENABLED:'Approved posting enabled'})[stage]||'Review accounting settings';}
function availableForCustomer(provider,runtime){return runtime!=='production'||!provider.sandboxMode;}
function access(provider={}){
 const type=provider.type,category=['gmail','microsoft365'].includes(type)?'email':['quickbooks','xero'].includes(type)?'accounting':type==='stripe'?'payments':provider.category==='accounting'?'accounting':['email','communication'].includes(provider.category)?'email':'commerce';
 return ({email:{capability:'communications.email_ingestion',commercial:'connection.email'},accounting:{capability:'connections.accounting',commercial:'connection.accounting'},payments:{capability:'payments.customer',commercial:'payments.customer'},commerce:{capability:'connections.commerce',commercial:'connection.commerce'}})[category];
}
function groups(catalog){
 const result=[{title:'Sales channels',types:['shopify','woocommerce','bigcommerce','square','clover']},{title:'Email',types:['gmail','microsoft365']},{title:'Accounting',types:['quickbooks','xero']},{title:'Other business systems',types:[]}],known=new Set(result.flatMap(g=>g.types));
 for(const provider of catalog){if(known.has(provider.type)||['reference_webhook','erp_future'].includes(provider.type)||provider.integrationMode==='custom_contract')continue;const entitlement=access(provider).commercial,index=entitlement==='connection.accounting'?2:entitlement==='connection.email'?1:provider.category==='selling'?0:3;result[index].types.push(provider.type);known.add(provider.type);}
 return result;
}
function cards(catalog,connections){
  return catalog.map(provider=>{
    const records=connections.filter(c=>c.provider_type===provider.type&&c.status!=='disconnected');
    const connection=records.find(c=>status(c)==='Connected')||records[0]||null;
    const state=status(connection);
    return {provider,connection,records,state,lastSync:connection?.last_synced_at||null,
      action:connection?'Manage':'Connect',href:connection?'/settings/connections/'+encodeURIComponent(connection.id):null,
      needsMatching:Number(connection?.itemsNeedingMapping||0)+Number(connection?.locationsNeedingMapping||0)};
  });
}
module.exports={status,cards,name,historyLabel,description,logo,issue,matchingSummary,accountingStage,availableForCustomer,access,groups,isShipping,activityLabel,manageHref};
