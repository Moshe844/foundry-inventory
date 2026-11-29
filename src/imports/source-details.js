'use strict';
// Big approved imports save their extra source columns (the product page's imported
// details) in a background step right after the stock commits, as default reorder
// points already are. Writing them inside each stock batch was about 13% of the
// database work of a 150,000-row import, while nothing in the import itself reads
// them. Small imports keep saving them inline. The catalogue agents that read these
// details are queued only once they are saved, so they see the same data as before.
const catalogFacts=require('../domain/postgres-catalog-facts');
const THRESHOLD=5000,PAGE=2000;

function deferred(plan){return Number(plan.recordsValid)>=THRESHOLD;}

async function afterStock(client,ctx,plan,executionId){
 if(!deferred(plan))return null;
 const queued=await require('../operations/postgres-job-queue').enqueue({query:client.query.bind(client),transaction:fn=>fn(client)},
  {workspaceId:ctx.workspaceId,kind:'import.save-source-details',idempotencyKey:'import-source-details:'+plan.id,
   payload:{importId:plan.id,executionId},priority:55,maxAttempts:5});
 return {state:'QUEUED',jobId:queued.job.id};
}

// Every imported row's details, read back from the same saved source row the stock
// batch used: its SKU and location were recorded when the row was imported.
async function apply(database,ctx,importId,{beforePage}={}){
 let lastRow=-1,lastId='',saved=0;
 for(;;){
  await beforePage?.();
  const rows=(await database.query(`SELECT id,row_number,sku_id,location_id,parsed::jsonb->'sourceFacts' AS facts FROM import_rows
   WHERE workspace_id=$1 AND import_id=$2 AND status='IMPORTED' AND (row_number,id)>($3::bigint,$4::text) ORDER BY row_number,id LIMIT ${PAGE}`,
  [ctx.workspaceId,importId,lastRow,lastId])).rows;
  if(!rows.length)break;
  const facts=[];
  for(const row of rows){
   if(!row.sku_id)continue;
   for(const [name,value]of Object.entries(row.facts||{}))facts.push({skuId:row.sku_id,locationId:row.location_id,name,value,importId,rowNumber:Number(row.row_number)});
  }
  if(facts.length)await database.transaction(client=>catalogFacts.saveManyInTransaction(client,ctx,facts));
  saved+=facts.length;lastRow=Number(rows.at(-1).row_number);lastId=rows.at(-1).id;
 }
 return saved;
}

async function run(job,database){
 const ready=(await database.query(`SELECT 1 FROM import_plans p JOIN import_executions e ON e.workspace_id=p.workspace_id AND e.import_id=p.id
  JOIN import_verifications v ON v.workspace_id=e.workspace_id AND v.execution_id=e.id AND v.verified=1
  WHERE p.workspace_id=$1 AND p.id=$2 AND e.id=$3 AND p.status='SUCCEEDED' AND e.status='SUCCEEDED'`,
 [job.workspaceId,job.payload.importId,job.payload.executionId])).rows.length;
 if(!ready)return {state:'NOT_REQUIRED',saved:0};
 const beforePage=async()=>{if(!job.leaseToken)return;
  const valid=(await database.query(`SELECT 1 FROM stockchief_runtime.jobs WHERE id=$1 AND workspace_id=$2 AND status='RUNNING' AND lease_token=$3
   AND lease_expires_at>floor(extract(epoch FROM clock_timestamp())*1000)`,[job.id,job.workspaceId,job.leaseToken])).rows.length;
  if(!valid)throw Object.assign(Error('Saving imported details stopped because its worker lease changed. Saved stock is unaffected.'),{code:'job_lease_lost'});};
 const saved=await apply(database,{workspaceId:job.workspaceId},job.payload.importId,{beforePage});
 // The catalogue agents read these details, so they start only now.
 await database.transaction(async client=>{
  await require('../catalog/agent-catalog-fixes').afterImport(client,job.workspaceId,job.payload.importId);
  await require('../catalog/agent-product-classification').afterImport(client,job.workspaceId,job.payload.importId);
 });
 return {state:'COMPLETE',saved};
}

module.exports={deferred,afterStock,apply,run};
