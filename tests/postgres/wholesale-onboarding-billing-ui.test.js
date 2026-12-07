'use strict';
process.env.NODE_ENV='test';process.env.FOUNDRY_SKIP_LOCAL_ENV='1';
process.env.STOCKCHIEF_RUNTIME_ENV='staging';process.env.STOCKCHIEF_STAGING_SUBSCRIPTION_CHECKOUT='1';
process.env.STOCKCHIEF_BILLING_STRIPE_SECRET_KEY='sk_test_visual_fixture';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),fs=require('node:fs'),path=require('node:path');

test('onboarding, billing and related wholesale screens work on desktop and phone without theme regressions',{timeout:240000},async t=>{
 const f=await require('../helpers/agent-workflow-fixture').fixture(t),db=f.db;
 await require('../../src/assistant/codex-staging-readiness').verifyPricing(db);
 const offer=require('../../src/commercial/offers/wholesale-launch-2026-12-07');
 const prices=Object.fromEntries(Object.keys(offer.plans).map(id=>[id,{MONTHLY:'price_month_'+id,ANNUAL:'price_year_'+id}]));
 const provider={retrievePrice:async id=>{
  const pack=(await db.query('SELECT * FROM commercial_usage_packs WHERE id=$1',[id.replace(/^price_/, '')])).rows[0];
  if(pack)return {id,active:true,livemode:true,type:'one_time',currency:'usd',unit_amount:Number(pack.amount_minor)};
  const plan=id.split('_').at(-1),annual=id.startsWith('price_year_');return {id,active:true,type:'recurring',currency:'usd',unit_amount:annual?offer.plans[plan].annualMinor:offer.plans[plan].monthlyMinor,recurring:{interval:annual?'year':'month'}};
 },listInvoices:async()=>({data:[]})};
 await require('../../src/commercial/publish-wholesale-offer').publish(db,{prices,provider,qualification:{offerId:offer.id,costReview:true,capacityReview:true}});
 await require('../../scripts/publish-wholesale-ai-packs').execute(db,{prices:Object.fromEntries(['ai-500-v5','ai-2500-v5','ai-10000-v5'].map(id=>[id,'price_'+id])),provider});
 await f.subscribe('starter');
 await db.query("UPDATE accounts SET email_verified_at=now() WHERE id=$1",[f.owner.accountId]);
 await db.query("UPDATE account_subscriptions SET source='SELF_SERVICE',billing_interval='MONTHLY',stripe_customer_id='cus_ui',stripe_subscription_id='sub_ui',current_period_start=now(),current_period_end=now()+interval '1 month' WHERE account_id=$1",[f.owner.accountId]);
 await db.query("INSERT INTO commercial_revenue_events(id,account_id,source_id,kind,amount_minor,currency,occurred_at,detail) VALUES('ui-cash',$1,'invoice:in_ui','SUBSCRIPTION',9900,'USD',now(),$2::jsonb)",[f.owner.accountId,JSON.stringify({stripeSubscriptionId:'sub_ui',stripeCashVerified:true,cashMinor:9900,invoiceId:'in_ui'})]);
 await db.query('UPDATE commercial_release_control SET checkout_enabled=true,economics_approved_at=now(),readiness_approved_at=now() WHERE singleton=true');
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:randomUUID(),commercialOptions:{billingProvider:provider,testMode:true,loadInvoices:false,publicOrigin:'request'}});
 const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
 const browser=await require('playwright').chromium.launch({headless:true});
 f.cleanup(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await app.locals.sessionStore.close();});
 const base='http://127.0.0.1:'+server.address().port,page=await browser.newPage({reducedMotion:'reduce'}),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 const proof=process.env.STOCKCHIEF_BILLING_UI_PROOF_DIR||path.resolve('data/wholesale-billing-ui-20261207');fs.mkdirSync(proof,{recursive:true});
 await page.goto(base+'/login');await page.getByLabel('Work email').fill(f.email);await page.locator('[name=password]').fill(f.password);
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 const overflow=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page must fit viewport');
 for(const width of [1440,390])await t.test(width+'px onboarding and billing',async()=>{
  await page.setViewportSize({width,height:1000});await page.goto(base+'/onboarding');
  await page.locator('.setup-drop').waitFor({state:'visible'});await overflow();
  assert((await page.locator('.setup-drop').boundingBox()).y<550,'upload is the first prominent action');
  assert.equal(await page.locator('.setup-allowance').getAttribute('open'),null);
  assert.equal(await page.locator('.setup-industry details').getAttribute('open'),null);
  await page.screenshot({path:path.join(proof,'onboarding-'+width+'.png'),fullPage:true,animations:'disabled'});
  await page.locator('.setup-industry summary').click();await page.getByLabel('Business industry',{exact:true}).selectOption('hardware');
  await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Save industry',exact:true}).click()]);
  assert.equal((await require('../../src/operations/postgres-industry-profile').get(db,f.ctx.workspaceId)).key,'hardware');
  await page.getByText('Import limits and file sizes',{exact:true}).click();assert(await page.locator('.setup-allowance__body').isVisible());await overflow();
  await page.goto(base+'/settings/billing');await page.locator('.ox-usage-grid').waitFor({state:'visible'});await overflow();
  const refund=page.locator('.sc-guarantee');assert.equal(await refund.getAttribute('open'),null);
  assert.equal(await page.getByRole('button',{name:'Cancel and refund',exact:true}).isVisible(),false);
  const ai=page.locator('[data-usage-category="ai_work_credits"]');assert.match(await ai.locator('.ox-usage-card__balance').innerText(),/500\s+available/);
  await ai.locator('summary').click();assert.equal(await ai.getByRole('button').count(),3);
  const styles=await ai.evaluate(el=>{const p=el.querySelector('progress'),b=el.querySelector('button'),n=el.querySelector('.ox-usage-card__balance');return {appearance:getComputedStyle(p).appearance,height:p.getBoundingClientRect().height,buttonBackground:getComputedStyle(b).backgroundColor,gap:getComputedStyle(n).columnGap};});
  assert.equal(styles.appearance,'none');assert.equal(styles.height,6);assert.equal(styles.buttonBackground,'rgb(255, 255, 255)');assert.equal(styles.gap,'8px');
  if(width===390)assert.equal(await page.locator('.ox-usage-grid').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),1);
  const gridStyle=await page.locator('.ox-usage-grid').evaluate(el=>{const rules=[];function read(list){for(const r of list){if(r.selectorText&&el.matches(r.selectorText)&&r.style.padding)rules.push({selector:r.selectorText,padding:r.style.padding,priority:r.style.getPropertyPriority('padding')});if(r.cssRules?.length)read(r.cssRules);}}for(const sheet of document.styleSheets)read(sheet.cssRules);return {padding:getComputedStyle(el).padding,inline:el.getAttribute('style'),ancestors:[el.parentElement.className,el.parentElement.parentElement.className,el.parentElement.parentElement.parentElement.className],rules};});
  assert.equal(gridStyle.padding,'0px',JSON.stringify(gridStyle));
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.screenshot({path:path.join(proof,'billing-'+width+'.png'),fullPage:true,animations:'disabled'});
  await page.locator('#billing-overview').screenshot({path:path.join(proof,'usage-cards-'+width+'.png'),animations:'disabled'});
  await refund.locator('summary').click();assert(await page.getByRole('button',{name:'Cancel and refund',exact:true}).isVisible());
  assert.equal(await refund.locator('input[type=checkbox]').getAttribute('required'),'');
  assert.equal(await refund.locator('form').evaluate(el=>el.checkValidity()),false,'refund requires explicit confirmation');
  await refund.screenshot({path:path.join(proof,'refund-'+width+'.png'),animations:'disabled'});
  for(const section of ['history','plans','overview']){await page.locator('[data-billing-link="'+section+'"]').click();assert(await page.locator('[data-billing-panel="'+section+'"]').first().isVisible());await overflow();}
  for(const route of ['/','/settings?section=general','/usage','/inventory','/orders','/purchasing/orders','/reports']){
   const response=await page.goto(base+route);assert.equal(response.status(),200,route);await overflow();
   if(route==='/')assert.match(await page.locator('main').innerText(),/Hardware/);
   if(route==='/purchasing/orders'){const action=await page.locator('[data-ox-new-po]').boundingBox();assert(action.x>=0&&action.x+action.width<=width,'New purchase order must remain fully visible');}
   const screen=({'/':'home','/settings?section=general':'settings','/usage':'usage','/inventory':'stock','/orders':'orders','/purchasing/orders':'purchasing','/reports':'reports'})[route];
   await page.screenshot({path:path.join(proof,screen+'-'+width+'.png'),animations:'disabled'});
  }
 });
 assert.deepEqual(errors,[]);assert.equal(await f.balance(),4,'screen actions cannot change stock');
 assert.equal((await db.query('SELECT status FROM account_subscriptions WHERE account_id=$1',[f.owner.accountId])).rows[0].status,'ACTIVE');
});
