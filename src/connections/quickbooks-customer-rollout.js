'use strict';
const config=require('../config'),{AuthenticationError}=require('../domain/errors');
const SOURCE='QUICKBOOKS_SELF_SERVICE_V1',READ_CAPABILITIES=new Set(['connections.accounting','accounting.sync']);
const parse=value=>{if(value&&typeof value==='object')return value;try{return JSON.parse(value||'{}');}catch{return {};}};
// Bind release approval to the reviewed live Intuit application. Configuring
// OAuth alone must not turn an unapproved application into a public connector.
function approvedClientId(){const id=process.env.STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID||'';
 return process.env.STOCKCHIEF_RUNTIME_ENV==='production'&&id===config.connections.quickbooks.clientId&&config.connections.quickbooks.configured&&config.connections.quickbooks.environment==='production'?id:'';}
function enabled(){return Boolean(approvedClientId()&&process.env.STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_APPROVED==='1');}
function certified(connection){const proof=parse(connection?.config).quickbooksCustomerEvidence;
 return Boolean(approvedClientId()&&connection?.provider_type==='quickbooks'&&proof?.source===SOURCE&&proof.clientId===approvedClientId()&&proof.workspaceId===connection.workspace_id&&proof.providerAccountId===connection.provider_account_id&&proof.approvedByUserId===connection.authorized_by_user_id);}
function evidence(connection,actorId,result){
 if(!enabled()||!actorId||!result.accountId||result.credentials?.realmId!==result.accountId||result.verifiedFact?.externalId!==result.accountId||!Array.isArray(result.capabilities)||!result.capabilities.includes('accounting:read'))
  throw new AuthenticationError('QuickBooks did not confirm the authorized company. Your existing connection is preserved.');
 return {source:SOURCE,clientId:approvedClientId(),workspaceId:connection.workspace_id,providerAccountId:result.accountId,approvedByUserId:actorId};
}
async function permitsCapability(database,scope,subscription,capability){
 if(!READ_CAPABILITIES.has(capability)||!require('./xero-customer-rollout').eligible(subscription)||!scope.workspaceId||!approvedClientId())return false;
 if(enabled())return true;
 const rows=(await database.query("SELECT workspace_id,provider_type,provider_account_id,authorized_by_user_id,config FROM workspace_connectors WHERE workspace_id=$1 AND provider_type='quickbooks' AND status<>'disconnected'",[scope.workspaceId])).rows;
 return rows.some(certified);
}
module.exports={SOURCE,READ_CAPABILITIES,approvedClientId,enabled,certified,evidence,permitsCapability};
