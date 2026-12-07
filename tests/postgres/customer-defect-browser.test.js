'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{chromium}=require('playwright');
test('customer pages stay readable and usable at phone and desktop widths, including errors and recovery',{timeout:240000},async t=>{
 const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);await require('../../src/db/migrate-postgres').migratePostgres(db);
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:randomUUID()}),server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));}),origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch(),context=await browser.newContext({timezoneId:'America/New_York'}),page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 t.after(async()=>{await browser.close();await new Promise(r=>server.close(r));await app.locals.sessionStore.close();await db.close();await cluster.stop();});
 for(const width of [390,1440]){await page.setViewportSize({width,height:900});
  for(const path of ['/','/pricing','/register','/login','/forgot-password','/unfamiliar-missing-page']){
   const response=await page.goto(origin+path);assert.equal(response.status(),path.includes('missing')?404:200,path);
   const size=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,body:document.body.scrollWidth}));assert(size.scroll<=width+1&&size.body<=width+1,JSON.stringify({path,width,size}));
   if(path==='/'){const cards=await page.locator('.flow-card').evaluateAll(ns=>ns.map(n=>{const r=n.getBoundingClientRect();return{x:r.x,y:r.y,r:r.right,b:r.bottom};}));for(let i=0;i<cards.length;i++)for(let j=i+1;j<cards.length;j++)assert(!(cards[i].x<cards[j].r&&cards[j].x<cards[i].r&&cards[i].y<cards[j].b&&cards[j].y<cards[i].b),'overlapping hero cards '+width);}
   if(path.includes('missing')){assert.match(await page.locator('body').innerText(),/support@stockchiefhq.com/);assert.doesNotMatch(await page.locator('body').innerText(),/Cannot GET/);}
  }
 }
 await page.goto(origin+'/forgot-password');await page.getByLabel('Work email').fill(randomUUID()+'@example.test');await page.getByRole('button',{name:'Send reset link'}).click();assert.equal(await page.locator('form').count(),0);assert.match(await page.locator('h1').innerText(),/Check your email/);
 const auth=require('../../src/domain/postgres-auth-service'),email=randomUUID()+'@example.test',password=randomUUID()+'!A',owner=await auth.createBusiness(db,{name:'Owner',businessName:'Browser verification',email,password}),ctx={workspaceId:owner.workspaceId,actorId:owner.userId};
 await db.query("UPDATE workspaces SET time_zone='America/New_York' WHERE id=$1",[ctx.workspaceId]);
 const catalog=require('../../src/domain/postgres-catalog-service'),product=await catalog.createItem(db,ctx,{name:'Unfamiliar archived product',baseCode:'ARCH-'+randomUUID().slice(0,8),trackingMode:'quantity'});await catalog.setItemActive(db,ctx,product.itemId,false);
 await page.goto(origin+'/login');await page.getByLabel('Work email').fill(email);await page.locator('[name=password]').fill(password);await Promise.all([page.waitForURL(origin+'/'),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 assert.equal(await page.title(),'Home · StockChief');const greeting=await page.locator('[data-local-greeting]').innerText();const hour=Number(new Intl.DateTimeFormat('en-US',{hour:'numeric',hourCycle:'h23',timeZone:'America/New_York'}).format(new Date()));assert.equal(greeting,hour<12?'Good morning':hour<18?'Good afternoon':'Good evening');
 await page.goto(origin+'/inventory/'+product.itemId);await page.locator('.sc-product-more > summary').click();assert.equal(await page.getByRole('button',{name:'Restore',exact:true}).count(),1);await page.getByRole('button',{name:'Restore',exact:true}).click();assert.equal(Number((await db.query('SELECT is_active FROM items WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,product.itemId])).rows[0].is_active),1);
 // Live-search enhancement must not squeeze the phone's count filters into
 // desktop columns. Each labelled control needs the full available row.
 await page.setViewportSize({width:390,height:900});await page.goto(origin+'/warehouse/counts/new');
 const countFilter=page.locator('form[action="/warehouse/counts/new"]');
 await countFilter.locator('.live-search__submit').waitFor({state:'attached'});
 if(process.env.STOCKCHIEF_PR331_UI_PROOF_DIR){const fs=require('node:fs'),path=require('node:path');fs.mkdirSync(process.env.STOCKCHIEF_PR331_UI_PROOF_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.STOCKCHIEF_PR331_UI_PROOF_DIR,'count-phone.png'),fullPage:true});}
 const filterWidth=(await countFilter.boundingBox()).width;
 const phoneFields=await countFilter.locator('.field').evaluateAll(nodes=>nodes.map(n=>{const r=n.getBoundingClientRect();return {width:r.width,top:r.top,bottom:r.bottom};}));
 assert.equal(phoneFields.length,3);for(const field of phoneFields)assert(field.width>=filterWidth-2,'Each phone count filter must have a full row: '+JSON.stringify({filterWidth,phoneFields}));
 for(let i=1;i<phoneFields.length;i++)assert(phoneFields[i].top>=phoneFields[i-1].bottom,'Phone count filters must stack without overlap');
 for(const selector of ['.count-line__qty > span','.count-line__cost > span']){const label=page.locator(selector).first(),box=await label.boundingBox();assert(box.width>=60&&box.height>=14,'Phone quantity and unit-cost labels must be readable');assert.equal(await label.evaluate(el=>getComputedStyle(el).clipPath),'none');}
 assert(await countFilter.getByLabel('Find a product or SKU').isVisible());assert(await countFilter.getByLabel('Category',{exact:true}).isVisible());assert(await countFilter.locator('label:has(> span:text-is("Location")) > select[name=locationId]').isVisible());
 await page.setViewportSize({width:1440,height:900});
 const sku=(await db.query('SELECT id FROM skus WHERE workspace_id=$1 AND item_id=$2',[ctx.workspaceId,product.itemId])).rows[0];await page.goto(origin+'/warehouse/labels/sku/'+sku.id);assert.equal(await page.locator('svg[data-barcode]').count(),1);
 await page.goto(origin+'/pricing/new');assert.match(await page.locator('h1').innerText(),/Change selling prices/);assert.equal(await page.getByRole('link',{name:'Set price',exact:true}).count(),1);
 for(const path of ['/autopilot','/inventory/new','/imports','/accounting/periods']){const r=await page.goto(origin+path);assert.equal(r.status(),200,path);}
 await db.query('UPDATE accounts SET password_hash=$2 WHERE id=$1',[owner.accountId,require('../../src/domain/auth-service').hashPassword('12345678')]);
 await page.locator('form[action="/logout"] button').first().click();await page.goto(origin+'/login');await page.getByLabel('Work email').fill(email);await page.locator('[name=password]').fill('12345678');await Promise.all([page.waitForURL(origin+'/'),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 assert.match(await page.locator('[data-flash-stack]').innerText(),/Please strengthen your password/);await page.goto(origin+'/inventory');assert.doesNotMatch(await page.locator('main').innerText(),/Please strengthen your password/);await page.goto(origin+'/settings/password');await page.getByLabel('Current password').fill('12345678');const nextPassword=randomUUID()+'!A';await page.getByLabel('New password',{exact:true}).fill(nextPassword);await page.getByLabel('Confirm new password').fill(nextPassword);await Promise.all([page.waitForURL(origin+'/'),page.getByRole('button',{name:'Update password',exact:true}).click()]);assert.equal(await page.getByRole('link',{name:'Update your password',exact:true}).count(),0);assert(await auth.authenticate(db,email,nextPassword));assert.equal(await auth.authenticate(db,email,'12345678'),null);
 assert.deepEqual(errors,[]);t.diagnostic(JSON.stringify({actualBrowser:true,actualPostgres:true,widths:[390,1440],branded404:true,archivedProductRestored:true,barcodeRenders:true,passwordRecoveryReplacesForm:true,paidCalls:0}));
});
