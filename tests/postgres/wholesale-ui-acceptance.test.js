'use strict';
process.env.NODE_ENV='test';process.env.FOUNDRY_SKIP_LOCAL_ENV='1';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
test('wholesale handover preserves stock and responsive order, product and count screens stay usable',{timeout:360000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t,{units:12}),{db,ctx}=f;
 await f.subscribe('pro');
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:randomUUID(),assetVersion:'pr331-review'});
 const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
 const browser=await require('playwright').chromium.launch({headless:true});
 f.cleanup(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await app.locals.sessionStore.close();});
 const origin='http://127.0.0.1:'+server.address().port,page=await browser.newPage({reducedMotion:'reduce'}),errors=[],requests=[];
 await page.context().route('**/*',route=>{const url=route.request().url();if(url.startsWith(origin+'/')||url.startsWith('data:'))return route.continue();requests.push(new URL(url).hostname);return route.abort();});
 page.on('pageerror',e=>errors.push(e.message));
 const proof=process.env.STOCKCHIEF_PR331_UI_PROOF_DIR;if(proof)fs.mkdirSync(proof,{recursive:true});
 const order=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'SHIP',shipToAddress:'10 Jobsite Rd, Albany, NY 12207',fulfillmentLocationId:f.location.id,idempotencyKey:randomUUID(),lines:[{skuId:f.item.skuIds[0],quantity:4,unitPriceMinor:1200}]});
 await f.workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:randomUUID()});
 const po=await f.workflows.createPurchaseOrder(db,ctx,{supplierId:'fixture-supplier',destinationLocationId:f.location.id,idempotencyKey:randomUUID(),lines:[{skuId:f.item.skuIds[0],quantityUnits:1234567,unitCost:1}]});
 await f.workflows.approvePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:randomUUID()});await f.workflows.placePurchaseOrder(db,ctx,po.purchaseOrderId,{idempotencyKey:randomUUID()});
 await require('../../src/operations/postgres-commerce').linkSupplierItem(db,ctx,{supplierId:'fixture-supplier',skuId:f.item.skuIds[0],purchaseUnit:'case',unitsPerPurchaseUnit:100,lastUnitCost:0.02});
 await page.goto(origin+'/login');await page.getByLabel('Work email').fill(f.email);await page.locator('[name=password]').fill(f.password);await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 await page.setViewportSize({width:1000,height:1000});await page.goto(origin+'/sales/orders/'+order.salesOrderId);
 const form=page.locator('form[action="/sales/orders/'+order.salesOrderId+'/fulfill"]');
 const fold=page.locator('#record-left');if(!await fold.evaluate(el=>el.open))await fold.locator('> summary').click();
 await form.getByText('Change how the goods actually left',{exact:true}).click();
 const tracking=form.locator('[name=trackingNumber]');assert(await tracking.isVisible());await tracking.fill('1Z999AA10123456784');
 for(const value of ['COLLECTED','DELIVERED_BY_US','CARRIER']){await form.locator('[name=handover][value="'+value+'"]').check();assert.equal(await tracking.isVisible(),value==='CARRIER');}
 if(proof)await page.screenshot({path:path.join(proof,'handover-1000.png'),fullPage:true});
 await form.locator('[name=quantity]').first().fill('2');await Promise.all([page.waitForNavigation(),form.getByRole('button',{name:'Record these goods as gone',exact:true}).click()]);
 assert.equal(await f.balance(),10,'the UI handover must reduce stock exactly once');
 const shipment=(await db.query('SELECT handover,carrier,tracking_number FROM sales_shipments WHERE workspace_id=$1 AND sales_order_id=$2',[ctx.workspaceId,order.salesOrderId])).rows;
 assert.equal(shipment.length,1);assert.equal(shipment[0].handover,'CARRIER');assert.equal(shipment[0].tracking_number,'1Z999AA10123456784');
 await f.workflows.cancelSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:randomUUID()});
 const evidence={widths:[],shipment,stockAfterHandover:10,externalRequestsBlocked:[...new Set(requests)]};
 const routes=[['order','/sales/orders/'+order.salesOrderId],['product','/inventory/'+f.item.itemId],['count','/warehouse/counts/new?locationId='+f.location.id],['new-order','/sales/orders/new'],['new-product','/inventory/new'],['purchase-order','/purchasing/orders/'+po.purchaseOrderId],['receive','/purchasing/orders/'+po.purchaseOrderId+'/receive'],['new-purchase','/purchasing/orders/new?supplier=fixture-supplier']];
 for(const width of [1600,1400,1281,1280,1101,1100,1000,820,819,390]){
  await page.setViewportSize({width,height:1000});const record={width,pages:[]};
  for(const [name,route] of routes){const response=await page.goto(origin+route);assert.equal(response.status(),200,route);assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' overflow at '+width);
   if(width>=820&&width<=1280&&['order','new-order','new-purchase','purchase-order'].includes(name)){
    const entry=['new-order','new-purchase'].includes(name),main=page.locator(name==='order'?'.ox-order__main':entry?'.ox-form > .ox-col':'.ox-2col__main'),side=page.locator(name==='order'?'.ox-order__side':entry?'.ox-side':'.ox-2col__side');
    const mainBox=await main.boundingBox(),sideBox=await side.boundingBox();assert(mainBox&&sideBox,name+' columns must exist');assert(sideBox.y>=mainBox.y+mainBox.height-1,name+' side cards must sit below the main column at '+width);assert(Math.abs(mainBox.x-sideBox.x)<=2,name+' stacked columns must share their left edge at '+width);
   }
   if(name==='order'){
    const fulfillment=page.locator('#fulfilment');assert.match(await fulfillment.locator('summary').innerText(),/2 of 4 shipped · rest cancelled/);assert.match(await fulfillment.locator('summary').innerText(),/Partly shipped/);
    assert.equal(await fulfillment.evaluate(el=>el.open),false,'completed shipments should stay available without taking a screen of space');
    assert.equal(await page.locator('[data-order-reference]').evaluate(el=>el.open),false,'secondary terms start folded');
    assert.equal(await page.locator('details:has([data-order-profit])').evaluate(el=>el.open),false,'the profit summary remains visible with journal details folded');
    if(width===390){const lines=await page.locator('[data-order-lines]').boundingBox(),payment=await page.locator('[data-ox-paycard]').boundingBox();assert(lines.y+lines.height<=payment.y,'phone order lines come before payment');assert(lines.y<800,'phone order lines should start within the first screen');}
    await fulfillment.locator('summary').click();assert(await fulfillment.getByText('1Z999AA10123456784',{exact:true}).isVisible(),'tracking remains accessible');await fulfillment.locator('summary').click();
   }
   if(name==='product'){const menu=page.locator('.sc-product-more');await menu.locator('>summary').click();assert.equal(await page.locator('a[href="/delete/product/'+f.item.itemId+'"]').count(),1);assert(await menu.getByRole('link',{name:'Delete product',exact:true}).isVisible());}
   if(name==='new-product'){const box=await page.getByLabel('Item code').boundingBox();assert(box.height>=30&&box.height<=56,'Item code input must keep an ordinary control height');}
   if(name==='new-order'){await page.getByPlaceholder('Search products or scan a barcode').fill('Parcel');await page.getByRole('option').filter({hasText:'Parcel item'}).first().click();await page.locator('[name=unitPrice]').first().fill('1234.56');}
   if(name==='new-purchase'){await page.getByRole('combobox',{name:'Add product',exact:true}).fill('Parcel');await page.getByRole('option').filter({hasText:'Parcel item'}).click();}
   if(['new-order','new-purchase','receive'].includes(name)){
    const quantity=page.locator('.ox-step input').first();await quantity.fill('1234567');
    const metrics=await quantity.evaluate(input=>{const style=getComputedStyle(input),canvas=document.createElement('canvas'),measure=canvas.getContext('2d');measure.font=style.font;return {value:input.value,text:measure.measureText(input.value).width,inner:input.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),width:input.getBoundingClientRect().width};});
    assert(metrics.inner>=metrics.text+2,name+' quantity digits must be fully visible at '+width+': '+JSON.stringify(metrics));
    const step=quantity.locator('..');await step.locator('[data-ox-dec]').click();assert.equal(await quantity.inputValue(),'1234566');await step.locator('[data-ox-inc]').click();assert.equal(await quantity.inputValue(),'1234567');
   }
   if(['new-order','new-purchase'].includes(name)){const total=page.locator('[data-line-total]').first();assert(await total.isVisible(),name+' line total stays visible at '+width);assert(await total.evaluate(el=>el.scrollWidth<=el.clientWidth+1),name+' full line total must fit at '+width);if(name==='new-purchase'&&width<=1280){assert.equal(await page.locator('.ox-polines td.ox-line__qty').first().evaluate(el=>getComputedStyle(el,'::before').content),'"Packs"');assert.equal(await page.locator('.ox-polines td:nth-child(3)').first().evaluate(el=>getComputedStyle(el,'::before').content),'"Unit cost"');}}
   if(name==='new-order'&&await page.locator('.ox-lines').count()){const table=page.locator('.ox-lines').first(),box=await table.boundingBox();for(const cell of await table.locator('tbody tr').first().locator('td').evaluateAll(nodes=>nodes.map(n=>{const r=n.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};})))if(cell.width>0)assert(cell.left>=box.x-1&&cell.right<=box.x+box.width+1,'Order quantity, price and total must fit the line area at '+width);}
   if(name==='count'){const filter=page.locator('.count-filter');await filter.locator('.live-search__submit').waitFor({state:'attached'});record.countColumns=await filter.evaluate(el=>getComputedStyle(el).gridTemplateColumns);if(width===390){const w=(await filter.boundingBox()).width;for(const box of await filter.locator('.field').evaluateAll(ns=>ns.map(n=>n.getBoundingClientRect().width)))assert(box>=w-2,'phone count filters must stack');}}
   if(proof)await page.screenshot({path:path.join(proof,name+'-'+width+'.png'),fullPage:true,animations:'disabled'});record.pages.push(name);
  }
  await page.goto(origin+'/locations');await page.getByRole('button',{name:/Add (your first )?location/}).first().click();const dialog=page.locator('#modal-location');const rect=await dialog.boundingBox();assert(Math.abs(rect.x+rect.width/2-width/2)<=2,'location dialog must be horizontally centered at '+width);if(proof)await page.screenshot({path:path.join(proof,'location-dialog-'+width+'.png'),animations:'disabled'});evidence.widths.push(record);
 }
 assert.equal(await f.balance(),10,'viewing, filtering and canceling the remainder cannot move stock');assert.deepEqual(errors,[]);evidence.pageErrors=errors;if(proof)fs.writeFileSync(path.join(proof,'evidence.json'),JSON.stringify(evidence,null,2)+'\n');t.diagnostic(JSON.stringify(evidence));
});
