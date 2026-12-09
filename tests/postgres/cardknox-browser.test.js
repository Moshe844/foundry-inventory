'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{chromium}=require('playwright');
test('Sola public payment page protects private credentials, closed links and activation',{timeout:90000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,gateway=require('../../src/payments/postgres-cardknox'),payments=require('../../src/payments/postgres-collection');
 const old=process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED;process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED='true';t.after(()=>{if(old===undefined)delete process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED;else process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED=old;});
 await gateway.connect(db,ctx,{apiKey:'private-browser-fixture-key',ifieldsKey:'public-browser-fixture-key',testMode:'true'},{verify:async()=>{}});
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:'sola-public-page'}),server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));}),browser=await chromium.launch();f.cleanup(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await app.locals.sessionStore.close();});const origin='http://127.0.0.1:'+server.address().port;
 const order=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',fulfillmentLocationId:f.location.id,idempotencyKey:'public-sola',lines:[{skuId:f.item.skuIds[0],quantity:1,unitPriceMinor:1250}]});await f.workflows.confirmSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:'public-confirm'});await f.workflows.fulfillSalesOrder(db,ctx,order.salesOrderId,{idempotencyKey:'public-fulfill',lines:[{lineId:order.lineIds[0],locationId:f.location.id,quantity:1}]});
 const queued=await payments.queueRequest(db,ctx,order.salesOrderId,{provider:'cardknox'});await payments.executeRequestEffect(db,ctx.workspaceId,queued.effectId,{accountContext:async account=>({...await gateway.context(db,account),publicOrigin:origin})});const row=await payments.get(db,ctx.workspaceId,queued.request.id);
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 // All provider resources stay offline. This checks the real route, CSP and browser window without taking a payment.
 await page.context().route('**/*',route=>{const url=route.request().url();if(url.startsWith(origin+'/'))return route.continue();if(url==='https://cdn.cardknox.com/ifields/3.5.2607.1401/ifields.min.js')return route.fulfill({contentType:'application/javascript',body:'window.setAccount=function(){};window.setIfieldStyle=function(){};window.getTokens=function(){};'});if(url.startsWith('https://cdn.cardknox.com/ifields/'))return route.fulfill({contentType:'text/html',body:'<!doctype html><html><body>Secure provider field fixture</body></html>'});return route.abort();});
 process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED='false';const response=await page.goto(row.hostedUrl);assert.equal(response.status(),200);assert.match(await page.locator('main').innerText(),/not enabled yet/);assert.match(await page.locator('main').innerText(),/12.50/);assert.doesNotMatch(await response.text(),/private-browser-fixture-key/);assert.equal(await page.locator('iframe').count(),0);
 assert.equal(response.headers()['x-frame-options'],'SAMEORIGIN');assert.match(response.headers()['content-security-policy'],/frame-ancestors 'self'/);
 process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED='true';
 await page.goto(origin+'/login');await page.getByLabel('Work email').fill(f.email);await page.locator('[name=password]').fill(f.password);await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 const proof=process.env.STOCKCHIEF_CARDKNOX_UI_PROOF_DIR;if(proof)require('node:fs').mkdirSync(proof,{recursive:true});
 for(const width of [390,820,1400]){
  await page.setViewportSize({width,height:900});const orderResponse=await page.goto(origin+'/orders/'+order.salesOrderId);assert.equal(orderResponse.status(),200);assert.equal(orderResponse.headers()['x-frame-options'],'DENY');assert.match(orderResponse.headers()['content-security-policy'],/frame-src 'self'/);
  const tabs=page.context().pages().length;await page.locator('a[href="'+row.hostedUrl+'"]').first().click();const dialog=page.getByRole('dialog',{name:'Secure card payment'});assert(await dialog.isVisible());assert.equal(page.context().pages().length,tabs,'Sola must stay inside StockChief');
  const checkout=page.frameLocator('.sc-card-payment iframe');await checkout.getByRole('button',{name:'Pay $12.50',exact:true}).waitFor();assert.equal(await checkout.locator('iframe').count(),2,'only provider fields collect card data');assert.equal(await checkout.locator('input[name=cardNumber],input[name=cvv]').count(),0);assert.equal(await checkout.getByLabel('Expiry (MM/YY)').getAttribute('name'),'expiry');
  const box=await dialog.boundingBox();assert(box.x>=0&&box.x+box.width<=width+1,'payment dialog fits '+width);assert(box.y>=0&&box.y+box.height<=901,'payment dialog fits the screen height');
  if(proof)await page.screenshot({path:require('node:path').join(proof,'sola-window-'+width+'.png'),fullPage:true});
  await Promise.all([page.waitForNavigation(),dialog.getByRole('button',{name:'Close payment'}).click()]);assert.equal(await page.locator('dialog[open]').count(),0);
 }
 await page.goto(row.hostedUrl);assert.equal(await page.locator('.payment-card').count(),1);assert(await page.getByRole('button',{name:'Pay $12.50',exact:true}).isEnabled());
 assert.deepEqual(errors,[]);
 await db.query("UPDATE payment_requests SET status='VOID' WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,row.id]);await page.reload();assert.match(await page.locator('main').innerText(),/payment link is closed/);
 const rejected=await page.request.post(row.hostedUrl,{headers:{Origin:'https://unrelated.example.test'},form:{formToken:new URL(row.hostedUrl).pathname.split('/').at(-1)}});assert.equal(rejected.status(),401);
 assert.equal(Number((await db.query('SELECT count(*) n FROM cardknox_payment_attempts WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n),0);
});
