'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
test('order entry reads saved customer terms and owner pages preserve imported source records',{timeout:240000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t,{timeZone:'America/New_York'}),{db,ctx,browser}=f;await f.subscribe('growth');
 const commerce=require('../../src/operations/postgres-commerce');
 const first=await commerce.createCustomer(db,ctx,{name:'Net seventeen buyer',termsKind:'ON_ACCOUNT',netDays:'17',creditLimit:'1234.56'});
 const second=await commerce.createCustomer(db,ctx,{name:'Zero limit buyer',termsKind:'ON_ACCOUNT',netDays:'60',creditLimit:'0'});
 const page=await browser.get('/orders/new').query({customer:first.id});assert.equal(page.status,200,page.text.slice(0,300));
 const option=id=>new RegExp('<option value="'+id+'"[^>]*>').exec(page.text)?.[0];
 assert.match(option(first.id),/data-payment-terms="Net 17 days/);assert.match(option(first.id),/data-credit-limit="\$1,234\.56"/);
 assert.match(option(second.id),/data-payment-terms="Net 60 days/);assert.match(option(second.id),/data-credit-limit="\$0\.00"/);
 assert(page.text.includes('data-ox-customer-terms'));assert(page.text.includes('order-entry-ui.js'));
 const inline=await browser.post('/sales/customers').set('Accept','application/json').type('form').send({_csrf:f.csrf(page.text),name:'New inline buyer'});
 assert.equal(inline.status,201,inline.text);assert(inline.body.customer.paymentTerms);assert.equal(inline.body.customer.creditLimit,'No saved limit');
 const service=require('../../src/assistant/postgres-service'),direct=require('../../src/assistant/direct-business-reads');
 for(const question of ['How many units do I have on hand?','How many units do we have?','Show my total stock']){
  const answer=await direct.run(service,db,ctx,question);assert.equal(answer.provenance.modelCalls,0);assert.equal(answer.result.rows[0].onHand,4);
 }
 const locationNote='Imported from Square shop; square-location-OPAQUE123456',description='Imported from Clover shop; clover-product-OPAQUE987654';
 await db.query('UPDATE locations SET note=$2 WHERE workspace_id=$1 AND id=$3',[ctx.workspaceId,locationNote,f.location.id]);
 await db.query('UPDATE items SET description=$2 WHERE workspace_id=$1 AND id=$3',[ctx.workspaceId,description,f.item.itemId]);
 const locations=await browser.get('/locations');assert.equal(locations.status,200,locations.text.slice(0,300));
 // Raw edit values remain intact; only the visible note is presented without the provider key.
 assert(locations.text.includes('Imported from Square shop</'));assert(!locations.text.includes('square-location-OPAQUE123456</'));
 const detail=await browser.get('/inventory/'+f.item.itemId);assert.equal(detail.status,200,detail.text.slice(0,300));assert(detail.text.includes('Imported from Clover shop</p>'));assert(!detail.text.includes('OPAQUE987654</p>'));
 assert.equal((await db.query('SELECT description FROM items WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,f.item.itemId])).rows[0].description,description);
 assert.equal((await db.query('SELECT note FROM locations WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,f.location.id])).rows[0].note,locationNote);
});
