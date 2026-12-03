'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
const imports=require('../../src/imports/postgres-service'),capacity=require('../../src/imports/postgres-capacity-review');

test('preview capacity uses frozen identities, fresh account usage and limits, and preserves canonical approval',{timeout:180000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser}=f;await f.subscribe('pro');
 const before=await db.query('SELECT id FROM items WHERE workspace_id=$1',[ctx.workspaceId]);
 const setLimit=async(meter,limit)=>db.query(`INSERT INTO commercial_entitlement_overrides(id,account_id,meter,limit_units,reason)
  VALUES($1,$2,$3,$4,'Disposable capacity preview regression') ON CONFLICT(id) DO UPDATE SET limit_units=EXCLUDED.limit_units`,['preview-'+meter,f.owner.accountId,meter,limit]);
 await setLimit('products',2);await setLimit('active_skus',10);
 let plan=await imports.analyse(db,ctx,{text:'SKU,Product name,Unit cost\nCAP-1,First,1.00\nCAP-2,Second,1.00',filename:'capacity.csv',allowModel:false});
 const state=await capacity.review(db,ctx.workspaceId,plan);
 assert.equal(state.state,'blocked');assert.equal(state.newProducts,2);assert.equal(state.newSkus,2);
 assert.equal(state.checks.find(r=>r.meter==='products').current,before.rows.length);
 const page=await browser.get('/imports/'+plan.id).expect(200);
 assert.match(page.text,/Will this file fit your plan\?/);assert.match(page.text,/data-capacity-meter="products" data-capacity-status="blocked"/);
 assert.match(page.text,/data-capacity-meter="active_skus" data-capacity-status="fits"/);assert.match(page.text,/Review import capacity/);
 assert.doesNotMatch(page.text,/action="[^"]*\/(?:approve|approve-and-run)"/);
 await assert.rejects(imports.approve(db,ctx,plan.id,plan.integrityHash),/Active products.*plan limit/);
 assert.equal((await imports.get(db,ctx.workspaceId,plan.id)).approvalStatus,'AWAITING_APPROVAL');
 assert.deepEqual((await db.query('SELECT id FROM items WHERE workspace_id=$1',[ctx.workspaceId])).rows,before.rows);

 // Limits and live account usage are never cached along with source identities.
 await setLimit('products',3);
 assert.equal((await capacity.review(db,ctx.workspaceId,plan)).state,'ready');
 const ready=await browser.get('/imports/'+plan.id).expect(200);assert.match(ready.text,/Approve and import 2 rows/);
 await require('../../src/domain/postgres-catalog-service').createItem(db,ctx,{name:'Another existing product',baseCode:'CAP-EXISTING',trackingMode:'quantity'});
 assert.equal((await capacity.review(db,ctx.workspaceId,plan)).state,'blocked');
 await setLimit('products',null);assert.equal((await capacity.review(db,ctx.workspaceId,plan)).state,'ready');
 await setLimit('active_skus',2);assert.equal((await capacity.review(db,ctx.workspaceId,plan)).checks.find(r=>r.meter==='active_skus').blocked,true);
 await setLimit('active_skus',10);
 // Variant grouping stays canonical: two size SKUs share one product.
 const grouped=await imports.analyse(db,ctx,{text:'SKU,Product name,Size,Unit cost\nCAP-SMALL,One family,Small,1.00\nCAP-LARGE,One family,Large,1.00',filename:'variants.csv',allowModel:false});
 const groupedCapacity=await capacity.review(db,ctx.workspaceId,grouped);
 assert.equal(groupedCapacity.newProducts,1);assert.equal(groupedCapacity.newSkus,2);
 // A different tenant cannot read cached counts, even with the same plan ID/hash.
 assert.equal((await capacity.review(db,'not-this-workspace',plan)).state,'unavailable');
 assert.equal(await capacity.review(db,ctx.workspaceId,{...plan,approvalStatus:'APPROVED'}),null);
 assert.equal(await capacity.review(db,ctx.workspaceId,plan,{updating:true}),null);
 assert.equal(await capacity.review(db,ctx.workspaceId,{...plan,isExpired:true}),null);
 // A changed source hash cannot reuse the previous source count cache.
 assert.equal((await capacity.review(db,ctx.workspaceId,{...plan,integrityHash:'changed-source'})).state,'unavailable');
 await imports.approve(db,ctx,plan.id,plan.integrityHash);
 assert.equal((await imports.get(db,ctx.workspaceId,plan.id)).approvalStatus,'APPROVED');
 const approved=await browser.get('/imports/'+plan.id).expect(200);assert.doesNotMatch(approved.text,/Will this file fit your plan\?/);assert.match(approved.text,/Import and verify/);
});
