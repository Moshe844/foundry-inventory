'use strict';

const entitlements=require('../commercial/entitlements');
const identities=require('./postgres-execution-identities');
const fields=require('./fields'),{codeKey}=require('../domain/catalog-identity');
const caches=new WeakMap(),MAX_ENTRIES=128,TTL_MS=300000;
function groupingAvailable(plan){
 const m=plan.fieldMappings||{},t=plan.transformations||{};
 return m.name!==undefined&&m.code!==undefined&&!t.workbook&&!t.visualSource&&!t.handwriting&&
  !['image','pdf'].includes(plan.sourceKind)&&!t.variantColumns?.length&&!fields.VARIANT_FIELDS.some(f=>m[f]!==undefined);
}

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
  const counts=await identities.counts(client,{workspaceId},plan),m=plan.fieldMappings,t=plan.transformations||{};
  const available=groupingAvailable(plan);
  const grouping={available,mode:t.productGrouping||null,choiceRequired:false,productsIfNamed:null};
  // The prospective count is exact only for a complete, all-new flat source
  // without separate tracking/unit definitions. Other sources can still make
  // an explicit choice, then use the canonical revalidated identities.
  if(available&&!t.productGrouping&&Number(counts.updated)===0&&!plan.recordsInvalid&&plan.recordsValid===plan.recordsDetected&&
    ['unitLabel','serial','lotCode','serialTracked','lotTracked'].every(f=>m[f]===undefined)){
   const scratch=require('./validation-scratch').create(),names=scratch.map('name-count');let total=0,lastRow=0,lastId='';
   try{for(;;){const page=(await client.query(`SELECT id,row_number,raw::jsonb->>$3::int name FROM import_rows
     WHERE workspace_id=$1 AND import_id=$2 AND (row_number,id)>($4::bigint,$5::text) ORDER BY row_number,id LIMIT 5000`,[workspaceId,plan.id,m.name,lastRow,lastId])).rows;
    if(!page.length)break;for(const row of page){const name=codeKey(row.name);if(name&&!names.has(name)){names.add(name);total++;}}
    lastRow=Number(page.at(-1).row_number);lastId=page.at(-1).id;
   }grouping.productsIfNamed=total;grouping.choiceRequired=total<Number(counts.products);
   }finally{scratch.close();}
  }
  return {...counts,grouping};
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
 return {state:checks.some(row=>row.blocked)?'blocked':'ready',checks,newProducts:Number(counts.products),newSkus:Number(counts.skus),grouping:counts.grouping};
}
module.exports={review,check,groupingAvailable};
