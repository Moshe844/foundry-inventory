'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');

test('the explicitly approved four-second margin does not expand the import budget further',()=>{
 const {acceptedStockTime}=require('../../scripts/benchmark-import-copy');
 assert.equal(acceptedStockTime(59999),true);assert.equal(acceptedStockTime(60000),false);
 assert.equal(acceptedStockTime(62465,4000),true);assert.equal(acceptedStockTime(64000,4000),true);
 assert.equal(acceptedStockTime(64001,4000),false);assert.equal(acceptedStockTime(65389,4000),false);
 for(const margin of [-1,4001,Infinity,NaN,1.5])assert.throws(()=>acceptedStockTime(60000,margin),/approved tolerance/);
});

test('strict import timing rejects diagnostic profiler overhead before starting a fixture',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'stockchief-benchmark-timing-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const result=spawnSync(process.execPath,[path.resolve(__dirname,'../../scripts/benchmark-import-copy.js')],{
  windowsHide:true,encoding:'utf8',timeout:10000,
  env:{...process.env,NODE_ENV:'test',STOCKCHIEF_COPY_REQUIRE_60S:'1',STOCKCHIEF_COPY_DIAGNOSTICS:'1',STOCKCHIEF_COPY_BENCHMARK_OUTPUT:directory},
 });
 assert.ifError(result.error);
 assert.equal(result.status,1);
 assert.match(result.stderr,/strict 60-second gate without diagnostic profilers/);
 assert.deepEqual(fs.readdirSync(directory),[],'No benchmark process or database fixture should have started.');
});
