'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
const imports=require('../../src/imports/postgres-service'),capacity=require('../../src/imports/postgres-capacity-review');
test('explicit flat-name grouping saves three products / nine exact SKUs and preserves stock, cost, prices and replay safety',{timeout:180000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser}=f;await f.subscribe('pro');
 const text='SKU,Product name,Category,Warehouse,Quantity,Unit cost,Selling price\n'+Array.from({length:9},(_,i)=>`GROUP-${i},Family ${Math.floor(i/3)},QA,Main store,2,1.25,4.75`).join('\n');
 let plan=await imports.analyse(db,ctx,{text,filename:'grouped-stock.csv',allowModel:false,reviewColumns:true});
 assert.equal(plan.recordsInvalid,0);
 const before=(await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n;
 let counts=await capacity.review(db,ctx.workspaceId,plan);assert.equal(counts.newProducts,9);assert.equal(counts.newSkus,9);
 assert.equal(counts.grouping.productsIfNamed,3);assert.equal(counts.grouping.choiceRequired,true);
 let page=await browser.get('/imports/'+plan.id).expect(200);assert.match(page.text,/3 distinct product names and 9 new SKUs/);
 assert.match(page.text,/Choose product grouping/);assert.doesNotMatch(page.text,/action="[^"]*\/approve-and-run"/);
 for(let i=0;i<7;i++)assert.match(page.text,new RegExp('name="column_'+i+'"'));
 assert.doesNotMatch(page.text,/Are these columns read right/);
 await browser.post('/imports/'+plan.id+'/approve-and-run').type('form').send({_csrf:f.csrf(page.text),integrityHash:plan.integrityHash}).expect(400);
 await assert.rejects(imports.revise(db,ctx,plan.id,{expectedHash:'stale',productGrouping:'name'}),/preview changed/);
 await assert.rejects(imports.revise(db,ctx,plan.id,{expectedHash:plan.integrityHash,productGrouping:'guess'}),/Choose how/);
 const beforeChoice=plan.integrityHash;plan=await imports.revise(db,ctx,plan.id,{expectedHash:plan.integrityHash,productGrouping:'sku'});
 assert.notEqual(plan.integrityHash,beforeChoice,'The explicit choice is part of the reviewed integrity hash');
 const separate=await capacity.review(db,ctx.workspaceId,plan);assert.equal(separate.newProducts,9);assert.equal(separate.grouping.choiceRequired,false,'The choice cannot reuse the undecided cache');
 await browser.post('/imports/'+plan.id+'/revise').type('form').send({_csrf:f.csrf(page.text),integrityHash:plan.integrityHash,productGrouping:'name'}).expect(303);
 const originalHash=plan.integrityHash;plan=await imports.get(db,ctx.workspaceId,plan.id);assert.notEqual(plan.integrityHash,originalHash);
 assert.equal(plan.transformations.productGrouping,'name');assert.equal(plan.approvalStatus,'AWAITING_APPROVAL');
 counts=await capacity.review(db,ctx.workspaceId,plan);assert.equal(counts.newProducts,3);assert.equal(counts.newSkus,9);assert.equal(counts.grouping.choiceRequired,false);
 assert.equal((await db.query('SELECT count(*)::int n FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n,before);
 await imports.approve(db,ctx,plan.id,plan.integrityHash);const result=await imports.execute(db,ctx,plan.id);
 assert.equal(result.verified,true);assert.equal(result.itemsCreated,3);assert.equal(result.skusCreated,9);
 const saved=(await db.query(`SELECT s.id,s.code,s.item_id,b.on_hand,c.quantity_units,c.total_cost_minor FROM skus s JOIN balances b ON b.workspace_id=s.workspace_id AND b.sku_id=s.id JOIN accounting_inventory_cost_balances c ON c.workspace_id=b.workspace_id AND c.sku_id=b.sku_id AND c.location_id=b.location_id WHERE s.workspace_id=$1 AND s.code LIKE 'GROUP-%' ORDER BY s.code`,[ctx.workspaceId])).rows;
 assert.equal(saved.length,9);assert.equal(new Set(saved.map(s=>s.item_id)).size,3);
 for(let i=0;i<9;i++){assert.equal(saved[i].code,'GROUP-'+i);assert.equal(Number(saved[i].on_hand),2);assert.equal(Number(saved[i].quantity_units),2);assert.equal(Number(saved[i].total_cost_minor),250);if(i%3)assert.equal(saved[i].item_id,saved[i-1].item_id);}
 for(const sku of saved)assert.equal((await require('../../src/pricing/postgres-service').currentPrice(db,ctx.workspaceId,sku.id)).amount_minor,475);
 const report=await imports.report(db,ctx.workspaceId,plan.id);assert.equal(report.verified,true);assert.equal(report.unitsEstablished,18);
 await assert.rejects(imports.revise(db,ctx,plan.id,{expectedHash:plan.integrityHash,productGrouping:'sku'}),/started|unapproved/);
 const retry=await imports.execute(db,ctx,plan.id);assert.equal(retry.duplicate,true);assert.equal(retry.execution.id,result.executionId);
 assert.equal((await db.query("SELECT sum(on_hand)::int n FROM balances WHERE workspace_id=$1 AND sku_id=ANY($2::text[])",[ctx.workspaceId,(await db.query("SELECT id FROM skus WHERE workspace_id=$1 AND code LIKE 'GROUP-%'",[ctx.workspaceId])).rows.map(r=>r.id)])).rows[0].n,18);
 // Existing exact SKU matches always retain their native product binding.
 const existing=await imports.analyse(db,ctx,{text:text+'\n',filename:'existing.csv',allowModel:false,productGrouping:'name',importMode:'add'});
 const existingCounts=await capacity.review(db,ctx.workspaceId,existing);assert.equal(existingCounts.newProducts,0);assert.equal(existingCounts.newSkus,0);
 t.diagnostic(JSON.stringify({products:3,skus:9,units:18,unitCostMinor:125,sellingPriceMinor:475,models:0}));
});

test('queued grouping works across validation pages; conflicting shared facts and invalid identities cannot be approved',{timeout:180000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx}=f;await f.subscribe('pro');
 let plan=await imports.analyse(db,ctx,{text:'SKU,Product name,Unit cost\n'+Array.from({length:603},(_,i)=>`PAGE-${i},Page family ${Math.floor(i/3)},1.00`).join('\n'),filename:'paged.csv',allowModel:false});
 const revisions=require('../../src/imports/postgres-preview-revisions'),jobs=require('../../src/operations/postgres-job-queue');
 assert.equal((await revisions.queue(db,ctx,plan.id,{expectedHash:plan.integrityHash,productGrouping:'name'})).queued,true);
 await assert.rejects(revisions.queue(db,ctx,plan.id,{expectedHash:plan.integrityHash,productGrouping:'sku'}),/already saved/);
 const done=await jobs.processOne(db,{'import.revise-preview':require('../../src/operations/postgres-runtime-handlers').create({})['import.revise-preview']},{owner:'grouping-regression',kinds:['import.revise-preview']});
 assert.equal(done.status,'COMPLETED',JSON.stringify(done.lastError));plan=await imports.get(db,ctx.workspaceId,plan.id);
 const counts=await capacity.review(db,ctx.workspaceId,plan);assert.equal(counts.newProducts,201);assert.equal(counts.newSkus,603);
 assert.equal((await capacity.review(db,'other-tenant',plan)).state,'unavailable');
 await imports.approve(db,ctx,plan.id,plan.integrityHash);const paged=await imports.execute(db,ctx,plan.id);assert.equal(paged.verified,true);assert.equal(paged.itemsCreated,201);assert.equal(paged.skusCreated,603);
 const families=(await db.query("SELECT count(*)::int skus FROM skus WHERE workspace_id=$1 AND code LIKE 'PAGE-%' GROUP BY item_id",[ctx.workspaceId])).rows;assert.equal(families.length,201);assert(families.every(r=>r.skus===3));
 const conflict=await imports.analyse(db,ctx,{text:'SKU,Product name,Category,Unit cost\nBAD-A,Same,A,1\nBAD-B,Same,B,1',allowModel:false,productGrouping:'name'});
 assert.equal(conflict.recordsInvalid,1);await assert.rejects(imports.approve(db,ctx,conflict.id,conflict.integrityHash),/invalid|attention|Correct/i);
 await assert.rejects(imports.analyse(db,ctx,{text:'SKU,Unit cost\nNO-NAME,1',allowModel:false,productGrouping:'name'}),/both Product name and SKU/);
 // Changing two column meanings at once clears both old assignments first.
 let columns=await imports.analyse(db,ctx,{text:'Product name,SKU,Unit cost\nSWAP-A,SWAP-B,1',allowModel:false,reviewColumns:true});
 await require('../../src/imports/agent-column-mapping').confirm(db,ctx,columns.id,{expectedHash:columns.integrityHash,choices:{0:'code',1:'name',2:'unitCost'}});
 columns=await imports.get(db,ctx.workspaceId,columns.id);assert.equal(columns.fieldMappings.code,0);assert.equal(columns.fieldMappings.name,1);
});
