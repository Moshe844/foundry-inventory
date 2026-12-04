'use strict';
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),directory=path.resolve(process.env.STOCKCHIEF_COPY_BENCHMARK_OUTPUT||path.join(root,'output/aws-import-copy-comparison'));

function acceptedStockTime(elapsedMs,approvedOverageMs=0){
 if(!Number.isFinite(elapsedMs)||elapsedMs<0||!Number.isSafeInteger(approvedOverageMs)||approvedOverageMs<0||approvedOverageMs>4000)
  throw new Error('Import timing requires a measured duration and an approved tolerance from 0 to 4000 ms.');
 return approvedOverageMs===0?elapsedMs<60000:elapsedMs<=60000+approvedOverageMs;
}

async function run(mode){
 const filename=path.join(directory,mode+'.log'),log=fs.createWriteStream(filename);
 const reference=process.env.STOCKCHIEF_COPY_REFERENCE==='1';
 const child=spawn(process.execPath,[...(reference&&mode==='baseline'?['--require','./tests/helpers/import-cpu-reference.cjs']:[]),'--max-old-space-size=1536','--test','--test-concurrency=1','tests/certification/import-copy-comparison.test.js'],{
  cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'test',FOUNDRY_SKIP_LOCAL_ENV:'1',
   STOCKCHIEF_COPY_BENCHMARK:'1',STOCKCHIEF_IMPORT_PROFILE:process.env.STOCKCHIEF_COPY_DIAGNOSTICS==='1'?'1':'0',STOCKCHIEF_COPY_BENCHMARK_MODE:mode,STOCKCHIEF_IMPORT_COPY:reference||mode==='copy'?'true':'false',
   STOCKCHIEF_COPY_BENCHMARK_OUTPUT:directory,FOUNDRY_IMPORT_STOCK_WORKERS:mode==='copy'?'4':reference?'3':'0'},
 });
 let pending='',result;
 const consume=chunk=>{
  log.write(chunk);process.stdout.write(chunk);pending+=chunk.toString('utf8');
  const lines=pending.split('\n');pending=lines.pop();
  for(const line of lines){const at=line.indexOf('COPY_BENCHMARK ');if(at>=0)result=JSON.parse(line.slice(at+'COPY_BENCHMARK '.length));}
 };
 child.stdout.on('data',consume);child.stderr.on('data',chunk=>{log.write(chunk);process.stderr.write(chunk);});
 try{
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>code===0?resolve():reject(new Error(mode+' benchmark failed: '+(signal||code))));});
  if(!result)throw new Error(mode+' benchmark produced no verified result.');
  return result;
 }finally{await new Promise(resolve=>log.end(resolve));}
}

async function main(){
 const approvedOverageMs=Number(process.env.STOCKCHIEF_COPY_ACCEPTED_OVERAGE_MS||0);
 acceptedStockTime(0,approvedOverageMs);
 if(process.env.STOCKCHIEF_COPY_REQUIRE_60S==='1'&&process.env.STOCKCHIEF_COPY_DIAGNOSTICS==='1')
  throw new Error('Run the strict 60-second gate without diagnostic profilers; collect profiles in a separate diagnostic run.');
 fs.mkdirSync(directory,{recursive:true});
 // Fresh Node processes and freshly initialized databases on the same CI
 // machine prevent module warm-up or another runner from becoming the result.
 const baseline=await run('baseline'),copy=await run('copy');
 for(const key of ['catalogueSourceHash','stockSourceHash','products','skus','warehouses','openingStockRows'])assert.equal(copy[key],baseline[key],key+' must match before and after');
 assert.deepEqual(copy.actual,baseline.actual);
 for(const key of ['batchVerificationRows','finalCanonicalReconciliations','exactAtomicReceipts','paidCalls'])assert.deepEqual(copy.verification[key],baseline.verification[key],key);
 for(const value of [baseline,copy])assert.equal(value.verification.batchReconciliations,value.verification.receiptBatches,'Every committed receipt must retain its full batch reconciliation.');
 const result={baseline,copy,stockTimeSavedMs:baseline.stockImportMs-copy.stockImportMs,
  catalogueTimeSavedMs:baseline.catalogueMs-copy.catalogueMs,stockUnder60Seconds:copy.stockImportMs<60000,
  approvedTimingOverageMs:approvedOverageMs,acceptedStockTargetMs:60000+approvedOverageMs,
  stockWithinAcceptedTarget:acceptedStockTime(copy.stockImportMs,approvedOverageMs),
  sameMachine:true,exactSameSources:true,integrityPassed:true,hostedCertification:false,diagnosticsEnabled:process.env.STOCKCHIEF_COPY_DIAGNOSTICS==='1',
  ...(process.env.STOCKCHIEF_COPY_REFERENCE==='1'?{referenceCommit:'6f578146aefd1d6746eb25560ea264ef116af580',referenceFiles:['src/domain/exact-quantity.js','src/imports/postgres-service.js','src/imports/postgres-execution-identities.js']}:{} )};
 fs.writeFileSync(path.join(directory,'comparison.json'),JSON.stringify(result,null,2)+'\n');
 console.log('COPY_COMPARISON '+JSON.stringify(result));
 if(process.env.STOCKCHIEF_COPY_REQUIRE_60S==='1'&&!result.stockWithinAcceptedTarget)throw new Error('The 150,000-row COPY workload took '+copy.stockImportMs+' ms; the accepted '+result.acceptedStockTargetMs+' ms budget (60,000 ms target plus '+approvedOverageMs+' ms approved tolerance) is not met.');
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={acceptedStockTime};
