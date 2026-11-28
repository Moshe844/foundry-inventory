'use strict';
// The production Blueprint's sync is paused; a Manual Sync applies this file. Production
// runs on dashboard-made Ohio services with the database on AWS. The retired Virginia
// database, web and worker must never come back: a sync preview on 2026-11-24 offered
// to shrink and restart the old database, and recreating it would bill an empty copy.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
test('the production Blueprint keeps only the shared settings group and warns before any sync',()=>{
 const text=fs.readFileSync(path.join(__dirname,'../../render.production-pilot.yaml'),'utf8').replace(/\r\n/g,'\n');
 assert.match(text.split('\n')[0],/Do not run a Manual Sync without reviewing every/);
 assert.match(text,/^ {8}envVarGroups:\n {10}- name: stockchief-production-runtime\n/m);
 for(const section of ['databases:','services:'])assert(!text.includes(section),'the Blueprint must not define '+section);
 for(const retired of ['region: virginia','name: stockchief-production\n','name: stockchief-production-web\n','name: stockchief-production-worker\n'])
  assert(!text.includes(retired),'retired Virginia resource: '+retired.trim());
});
