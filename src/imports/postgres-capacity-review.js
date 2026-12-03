'use strict';

const entitlements=require('../commercial/entitlements');
const identities=require('./postgres-execution-identities');
const caches=new WeakMap(),MAX_ENTRIES=128,TTL_MS=300000;

// Only the frozen source counts are cached. Current account usage, grants and
// plan limits are read on every review, and approval retains its own checks.
async function sourceCounts(database,workspaceId,plan){
 let cache=caches.get(database);if(!cache){cache=new Map();caches.set(database,cache);}
 const key=JSON.stringify([workspaceId,plan.id,plan.integrityHash]),prior=cache.get(key);
 if(prior&&prior.expires>Date.now()){cache.delete(key);cache.set(key,prior);return prior.promise;}
 const entry={expires:Date.now()+TTL_MS};
 entry.promise=database.transaction(async client=>{
  await client.query('SET TRANSACTION READ ONLY');
  const saved=(await client.query(`SELECT execution_identity_hash FROM import_plans
   WHERE workspace_id=$1 AND id=$2 AND integrity_hash=$3`,[workspaceId,plan.id,plan.integrityHash])).rows[0];
  if(saved?.execution_identity_hash!==plan.integrityHash)return null;
  return identities.counts(client,{workspaceId},plan);
 },{isolation:'REPEATABLE READ',statementTimeoutMs:5000,lockTimeoutMs:1000});
 cache.set(key,entry);while(cache.size>MAX_ENTRIES)cache.delete(cache.keys().next().value);
 try{const result=await entry.promise;if(!result&&cache.get(key)===entry)cache.delete(key);return result;}
 catch(error){if(cache.get(key)===entry)cache.delete(key);throw error;}
}

function check(meter,label,additional,state,{perFile=false}={}){
 const current=perFile?0:Number(state.capacityUsed??state.used??0),limit=state.hardLimit===null?null:Number(state.hardLimit);
 const projected=current+Number(additional);
 if(![current,Number(additional),projected].every(n=>Number.isSafeInteger(n)&&n>=0)||limit!==null&&(!Number.isSafeInteger(limit)||limit<0))
  throw new Error('The import capacity counts could not be verified.');
 return {meter,label,current,additional:Number(additional),projected,limit,perFile,blocked:limit!==null&&projected>limit};
}

async function review(database,workspaceId,plan,{updating=false}={}){
 if(plan.status!=='READY'||plan.approvalStatus!=='AWAITING_APPROVAL'||plan.isExpired||updating||plan.transformations?.dataset==='suppliers')return null;
 let counts;
 try{counts=await sourceCounts(database,workspaceId,plan);}
 catch(error){if(!['57014','55P03'].includes(error.code))throw error;return {state:'unavailable',checks:[],reason:'The capacity check could not finish. Refresh this preview to check again.'};}
 if(!counts)return {state:'unavailable',checks:[],reason:'Recheck the saved column mapping before approving this older preview so its product and SKU counts can be verified.'};
 const scope=await entitlements.ownerScopeForWorkspace(database,workspaceId),subscription=await entitlements.subscriptionFor(database,scope.accountId),checks=[];
 for(const [meter,label,additional,options]of [['import_rows','Rows per file',plan.recordsDetected,{perFile:true}],['products','Products',counts.products,{}],['active_skus','SKUs',counts.skus,{}]]){
  const state=await entitlements.meterState(database,scope,meter,{subscription});
  checks.push(check(meter,label,additional,state,options));
 }
 return {state:checks.some(row=>row.blocked)?'blocked':'ready',checks,newProducts:Number(counts.products),newSkus:Number(counts.skus)};
}
module.exports={review,check};
