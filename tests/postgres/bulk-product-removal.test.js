'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
test('selected product removal reviews every effect, protects open work and books, and replays one receipt',{timeout:300000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),{db,ctx,browser,csrf}=f;
 const savePage=async(name,html)=>{if(!process.env.STOCKCHIEF_UI_EVIDENCE_DIR)return;const fs=require('node:fs/promises'),path=require('node:path');await fs.mkdir(process.env.STOCKCHIEF_UI_EVIDENCE_DIR,{recursive:true});await fs.writeFile(path.join(process.env.STOCKCHIEF_UI_EVIDENCE_DIR,name),html.replace(/(name="(?:_csrf|integrityHash)" value=")[^"]*/g,'$1synthetic-preview'));};
 const catalog=require('../../src/domain/postgres-catalog-service'),bulk=require('../../src/domain/postgres-catalog-bulk'),removal=require('../../src/domain/postgres-record-removal');
 const make=(name,quantity=0)=>catalog.createItem(db,ctx,{name,baseCode:'BULK-'+randomUUID().slice(0,8),trackingMode:'quantity',...(quantity?{purchaseCost:'2',startingQuantity:quantity,startingLocationId:f.location.id}:{})});
 const active=async id=>(await db.query('SELECT is_active FROM items WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id])).rows[0]?.is_active;
 const amount=async sku=>(await db.query('SELECT coalesce(sum(on_hand),0)::text n FROM balances WHERE workspace_id=$1 AND sku_id=$2',[ctx.workspaceId,sku])).rows[0].n;
 const bookState=async()=>{
  const row=(await db.query(`SELECT
   (SELECT coalesce(sum(c.total_cost_minor),0)::text FROM accounting_inventory_cost_balances c WHERE c.workspace_id=$1) AS cost,
   (SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text FROM accounting_journal_lines l JOIN accounting_accounts a ON a.id=l.account_id WHERE l.workspace_id=$1 AND a.system_key='INVENTORY_ASSET') AS asset,
   (SELECT count(*)::int FROM (SELECT entry_id FROM accounting_journal_lines WHERE workspace_id=$1 GROUP BY entry_id HAVING sum(debit_minor)<>sum(credit_minor)) bad) AS unbalanced,
   (SELECT count(*)::int FROM movements WHERE workspace_id=$1) AS movements,
   (SELECT count(*)::int FROM accounting_journal_entries WHERE workspace_id=$1) AS journals`,[ctx.workspaceId])).rows[0];
  assert.equal(row.cost,row.asset);assert.equal(row.unbalanced,0);return row;
 };
 const busy=await make('Busy order product',3),unused=await make('Unused product');
 const order=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',idempotencyKey:randomUUID(),lines:[{skuId:busy.skuIds[0],quantity:1,unitPriceMinor:1200}]});
 await f.workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:randomUUID()});
 const orderBefore=(await db.query('SELECT * FROM sales_orders WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,order.salesOrderId])).rows[0],before=await bookState();
 const table=await browser.get('/inventory/table').expect(200);await savePage('stock-table.html',table.text);assert.match(table.text,/Delete selected/);assert.match(table.text,/Select all products on this page/);assert.match(table.text,/aria-label="Delete product/);
 const product=await browser.get('/inventory/'+f.item.itemId).expect(200);await savePage('product.html',product.text);assert.equal((product.text.match(new RegExp('href="/delete/product/'+f.item.itemId+'"','g'))||[]).length,1,'single-product deletion has one visible entry');
 const prepared=await browser.post('/inventory/bulk').type('form').send({_csrf:csrf(table.text),kind:'remove',itemIds:[f.item.itemId,busy.itemId,unused.itemId]}).expect(303);
 const path=prepared.headers.location,review=await bulk.get(db,ctx,path.split('/').at(-1));
 assert.equal(review.payload.removals.find(r=>r.id===unused.itemId).outcome,'erase');assert.equal(review.payload.removals.find(r=>r.id===f.item.itemId).outcome,'archive');assert.match(review.payload.removals.find(r=>r.id===busy.itemId).blockers.join(' '),/Open sales order/);
 assert.deepEqual(await bookState(),before,'preparing removal never changes stock or books');
 let page=await browser.get(path).expect(200);await savePage('bulk-review.html',page.text);assert.match(page.text,/confirmErase/);assert.match(page.text,/confirmStockRemoval/);assert.match(page.text,/Delete 2 eligible products/);assert.match(page.text,/Open sales order/);
 const approve=path+'/approve',fields={_csrf:csrf(page.text),integrityHash:review.integrity_hash};
 await browser.post(approve).type('form').send(fields).expect(400);
 await browser.post(approve).type('form').send({...fields,confirmErase:'yes'}).expect(400);assert.deepEqual(await bookState(),before);
 await assert.rejects(bulk.approve(db,ctx,review.id,'wrong',{erase:true,stock:true}),/review changed/i);
 await browser.post(approve).type('form').send({...fields,confirmErase:'yes',confirmStockRemoval:'yes'}).expect(303);
 const done=await bulk.get(db,ctx,review.id);assert.equal(done.status,'COMPLETED');assert.equal(done.result.find(r=>r.id===unused.itemId).outcome,'erased');assert.equal(done.result.find(r=>r.id===busy.itemId).outcome,'kept');
 assert.equal(await active(unused.itemId),undefined);assert.equal(Number(await active(f.item.itemId)),0);assert.equal(await amount(f.item.skuIds[0]),'0');assert.equal(Number(await active(busy.itemId)),1);assert.equal(await amount(busy.skuIds[0]),'3');
 assert.deepEqual((await db.query('SELECT * FROM sales_orders WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,order.salesOrderId])).rows[0],orderBefore,'the open order stays exactly intact');
 const after=await bookState();assert.equal(BigInt(before.asset)-BigInt(after.asset),400n);
 assert((await bulk.approve(db,ctx,review.id,review.integrity_hash,{erase:true,stock:true})).replayed);assert.deepEqual(await bookState(),after,'duplicate approval creates no duplicate stock or accounting effect');
 await assert.rejects(bulk.approve(db,ctx,review.id,'wrong'),/receipt does not match/);
 page=await browser.get(path).expect(200);await savePage('bulk-result.html',page.text);assert.match(page.text,/1 permanently deleted; 1 archived; 0 in progress; 1 kept/);assert.doesNotMatch(page.text,/name="confirmErase"/);

 await t.test('a new order invalidates the complete review before any earlier product is erased',async()=>{
  const first=await make('A stale unused product'),second=await make('Z stale stocked product',2),r=await bulk.prepare(db,ctx,{kind:'remove',itemIds:[first.itemId,second.itemId]});
  const sale=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',idempotencyKey:randomUUID(),lines:[{skuId:second.skuIds[0],quantity:1,unitPriceMinor:1200}]});await f.workflows.confirmSalesOrder(db,ctx,sale.salesOrderId,{idempotencyKey:randomUUID()});
  const snapshot=await bookState();await assert.rejects(bulk.approve(db,ctx,r.id,r.integrity_hash,{erase:true,stock:true}),/changed after this review/);
  assert.equal(Number(await active(first.itemId)),1);assert.equal(Number(await active(second.itemId)),1);assert.deepEqual(await bookState(),snapshot);assert.equal((await bulk.get(db,ctx,r.id)).status,'PENDING');
  await bulk.cancel(db,ctx,r.id);assert.equal((await bulk.get(db,ctx,r.id)).status,'CANCELLED');
 });
 await t.test('a failure in the second deletion rolls back the first and retains a retryable review',async()=>{
  const a=await make('A atomic unused'),b=await make('B atomic unused'),r=await bulk.prepare(db,ctx,{kind:'remove',itemIds:[a.itemId,b.itemId]});
  const failing={query:(...args)=>db.query(...args),transaction:(work,options)=>db.transaction(client=>work({query:(sql,values=[])=>{if(sql.startsWith('DELETE FROM items ')&&values[1]===b.itemId)throw new (require('../../src/domain/errors').ValidationError)('Injected second deletion failure');return client.query(sql,values);}}),options)};
  await assert.rejects(bulk.approve(failing,ctx,r.id,r.integrity_hash,{erase:true}),/Injected second/);assert.equal(Number(await active(a.itemId)),1);assert.equal(Number(await active(b.itemId)),1);assert.equal((await bulk.get(db,ctx,r.id)).status,'PENDING');
  await bulk.approve(db,ctx,r.id,r.integrity_hash,{erase:true});assert.equal(await active(a.itemId),undefined);assert.equal(await active(b.itemId),undefined);
 });
 await t.test('large removals retain one durable background job and an honest progress receipt',async()=>{
  const item=await make('Background product',2),r=await bulk.prepare(db,ctx,{kind:'remove',itemIds:[item.itemId]}),old=removal.settings.backgroundPositions;
  try{removal.settings.backgroundPositions=0;const started=await bulk.approve(db,ctx,r.id,r.integrity_hash,{stock:true});assert.equal(started.result[0].outcome,'running');
   assert((await bulk.approve(db,ctx,r.id,r.integrity_hash,{stock:true})).replayed);
   const jobs=(await db.query("SELECT * FROM stockchief_runtime.jobs WHERE workspace_id=$1 AND kind='records.remove-product' AND payload->>'itemId'=$2",[ctx.workspaceId,item.itemId])).rows;assert.equal(jobs.length,1);
   await removal.runProductRemoval({workspaceId:ctx.workspaceId,payload:jobs[0].payload,attemptCount:1,maxAttempts:5},db);assert.equal(await amount(item.skuIds[0]),'0');await bookState();
  }finally{removal.settings.backgroundPositions=old;}
 });
 await t.test('missing cost, owner revocation, tenant scope and selection limits stay protected',async()=>{
  const item=await make('Uncosted product');await require('../../src/domain/postgres-inventory-engine').receive(db,ctx,{skuId:item.skuIds[0],locationId:f.location.id,quantity:1,idempotencyKey:randomUUID()});
  const r=await bulk.prepare(db,ctx,{kind:'remove',itemIds:[item.itemId]});assert.match(r.payload.removals[0].blockers.join(' '),/cost/i);await assert.rejects(bulk.approve(db,ctx,r.id,r.integrity_hash,{stock:true}),/No selected product can be removed/);assert.equal(await amount(item.skuIds[0]),'1');
  const lockedPage=await browser.get('/inventory/bulk/reviews/'+r.id).expect(200);assert.match(lockedPage.text,/Delete 0 eligible products<\/button>/);assert.match(lockedPage.text,/type="submit" disabled/);
  const other=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Other',businessName:'Other isolated inventory',email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()});
  await assert.rejects(bulk.prepare(db,{workspaceId:other.workspaceId,actorId:other.userId},{kind:'remove',itemIds:[item.itemId]}),/belong to this inventory/);
  await assert.rejects(bulk.selected(db,ctx,[]),/between 1 and 100/);await assert.rejects(bulk.selected(db,ctx,Array.from({length:101},(_,i)=>'outside-'+i)),/between 1 and 100/);
  await db.query("UPDATE users SET role='clerk' WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,ctx.actorId]);
  try{await assert.rejects(bulk.prepare(db,ctx,{kind:'remove',itemIds:[item.itemId]}),/Only an owner/);await assert.rejects(bulk.approve(db,ctx,r.id,r.integrity_hash,{stock:true}),/Only an owner/);}finally{await db.query("UPDATE users SET role='owner' WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,ctx.actorId]);}
 });
 t.diagnostic(JSON.stringify({reviewedMixedRemoval:true,historyAndOpenOrderPreserved:true,exactStockAndBooks:true,replaySafe:true,atomicRollback:true,staleReviewBlocked:true,ownerAndTenantChecked:true,paidCalls:0}));
});
