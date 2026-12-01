'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{chromium}=require('playwright');
const purposeRoutes={
 'Prepare a stock receipt':'/purchasing/receive','Prepare an inventory transfer':'/transfers/new',
 'See what needs your attention':'/needs-you','Build a custom business report':'/reports/builder',
 'Check available stock':'/inventory/table','Propose an operating rule':'/reorder-rules',
 'Report a physical count':'/warehouse/counts/new','Add a supplier':'/suppliers/new',
 'Books & accounting detail — for your accountant':'/accounting/books',
};
// Signed installation and cookie-bound connection steps are exercised by
// shopify-public-install.test.js, including their required 400 responses.
// Handshakes and diagnostic/data endpoints are not customer pages. Their
// permissions, payloads and failure states have separate integration tests.
// QuickBooks' clean failure landing is covered, including its required 400,
// by quickbooks-oauth-security and accounting-oauth-return.
const nonPage=/^\/\.well-known\/microsoft-identity-association\.json$|^\/integrations\/shopify\/(?:install|callback|connect)$|^\/auth\/company\/callback$|^\/(?:api(?:\/|$)|healthz$|readyz$|ask\/health$|webhooks(?:\/|$)|commercial-admin(?:\/|$)|commercial\/events$|verify-email(?:\/|$)|reset-password$|invite$|complete-signup(?:\/|$)|billing\/portal$|events\/schema$|transfers\/availability$|pricing\/purchase-costs\/new$|upgrade$|billing\/(?:checkout\/complete|change)$|settings\/connections\/woocommerce\/return$|settings\/connections\/quickbooks\/authorization-result$|settings\/export$|settings\/connections\/payments\/(?:launch|return|state)$)/;
const publicAuth=new Set(['/login','/register','/signup','/forgot-password']);
// Audit CSV is exercised through its download link, not as an HTML page navigation.
function routes(app){const found=new Set();function visit(stack){for(const layer of stack||[]){if(layer.route?.methods?.get)for(const p of [].concat(layer.route.path))if(typeof p==='string'&&!p.includes(':')&&!p.includes('*')&&!p.includes('(')&&!nonPage.test(p)&&p!=='/audit/export'&&!publicAuth.has(p))found.add(p);if(layer.handle?.stack)visit(layer.handle.stack);}}visit(app._router?.stack);return [...found];}
function normalized(url,origin){const u=new URL(url,origin);u.hash='';u.pathname=u.pathname.replace(/\/$/,'')||'/';u.searchParams.sort();return u.pathname+u.search;}
test('required customer click gate visits page routes and detail families, blocks non-GET and checks actual click destinations',{timeout:1800000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t,{units:30}),{db,ctx}=f;
 const other=await require('../../src/domain/postgres-location-service').createLocation(db,ctx,{name:'Annex',kind:'warehouse'});
 const transfer=await require('../../src/transfers/postgres-transfer-service').request(db,ctx,{fromLocationId:f.location.id,toLocationId:other.id,lines:[{skuId:f.item.skuIds[0],quantity:1}],idempotencyKey:'click-gate-transfer'});
 const so=await f.workflows.createSalesOrder(db,ctx,{customerId:'fixture-customer',deliveryMethod:'PICKUP',idempotencyKey:'click-gate-sale',lines:[{skuId:f.item.skuIds[0],quantity:1,unitPriceMinor:1200}]});await f.workflows.confirmSalesOrder(db,ctx,so.salesOrderId,{idempotencyKey:'click-gate-confirm'});await f.workflows.fulfillSalesOrder(db,ctx,so.salesOrderId,{idempotencyKey:'click-gate-fulfill',lines:[{lineId:so.lineIds[0],locationId:f.location.id,quantity:1}]});
 const rma=await require('../../src/operations/postgres-returns').requestCustomerReturn(db,ctx,{salesOrderId:so.salesOrderId,quarantineLocationId:other.id,resolution:'REFUND',idempotencyKey:'click-gate-return',lines:[{salesOrderLineId:so.lineIds[0],quantity:1}]});
 const proposal=await require('../../src/assistant/postgres-service').createProposal(db,ctx,'Prepare a stock count for browser certification','inventory.adjust',{skuId:f.item.skuIds[0],locationId:f.location.id,countedQuantity:29,reason:'Browser certification only'},'Review the count');
 const po=(await db.query('SELECT id FROM purchase_orders WHERE workspace_id=$1 LIMIT 1',[ctx.workspaceId])).rows[0].id;
 const app=require('../../src/postgres-app').createPostgresApp({database:db,env:'test',sessionSecret:'isolated-click-gate'}),server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));}),browser=await chromium.launch(),context=await browser.newContext({viewport:{width:1440,height:1000},permissions:['clipboard-read','clipboard-write'],reducedMotion:'reduce'}),page=await context.newPage(),origin='http://127.0.0.1:'+server.address().port;
 f.cleanup(async()=>{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await app.locals.sessionStore.close();});page.setDefaultTimeout(8000);await page.goto(origin+'/login');await page.locator('[name=email]').fill(f.email);await page.locator('[name=password]').fill(f.password);await Promise.all([page.waitForURL(origin+'/'),page.getByRole('button',{name:'Sign in',exact:true}).click()]);
 // Keep a stable identity for the exact observed link while asynchronous badges
 // insert other anchors. An ordinal across all visible links is not stable.
 const forbidden=[],readOnlyPreviewBlocked=[];await context.route('**/*',route=>{if(!['GET','HEAD','OPTIONS'].includes(route.request().method())){const blocked={method:route.request().method(),path:new URL(route.request().url()).pathname};if(blocked.method==='POST'&&['/reports/preview','/sales/orders/quote'].includes(blocked.path))readOnlyPreviewBlocked.push(blocked);else forbidden.push(blocked);return route.abort();}return route.continue();});
 const details=['/orders/'+so.salesOrderId,'/purchasing/orders/'+po,'/inventory/'+f.item.itemId,'/sales/customers/fixture-customer','/suppliers/fixture-supplier','/returns/'+rma.customerReturnId,'/transfers/'+transfer.id,'/actions/'+proposal.proposal.id];
 const queue=[...new Set([...routes(app),...details])],seen=new Set(),failures=[],evidence=[],buttonEvidence=[],navigationClicks=new Set();let clicked=0,attempted=0,sharedNavigationClicksSkipped=0;
 const artifact=process.env.STOCKCHIEF_CLICK_ARTIFACT_DIR;
 function save(){if(artifact){fs.mkdirSync(artifact,{recursive:true});fs.writeFileSync(path.join(artifact,'click-gate.json'),JSON.stringify({at:new Date().toISOString(),pages:seen.size,linksClicked:clicked,sharedNavigationClicksSkipped,nonGetBlocked:forbidden,failures,pagesChecked:evidence,buttons:buttonEvidence,detailFamilies:details,providerEffects:'not executed; provider launch/return tested separately',paidCalls:0},null,2));}}
 page.on('dialog',d=>d.dismiss());
 // Direct URLs on an account without Agent terms must name the plan and offer billing.
 // Any navigation link to these URLs still hits the response check below.
 for(const [url,plan] of [['/planning/safety-stock','Growth'],['/reports/my-preferences','Custom'],['/autopilot/landed-costs/new','Pro']]){
  assert(queue.includes(url),'Missing gated route '+url);
  const response=await page.goto(origin+url),locked=page.locator('[data-agent-plan-locked]');
  assert.equal(response.status(),402,url);
  assert((await locked.innerText()).includes('the '+plan+' plan'),url);
  const [billing]=await Promise.all([page.waitForNavigation(),locked.getByRole('link',{name:'Review plans and terms'}).click()]);
  assert.equal(new URL(page.url()).pathname,'/settings/billing');assert.equal(billing.status(),200);
  seen.add(url);evidence.push({page:url,kind:'plan required',plan,status:402});
 }
 // Deep links can intentionally open a native modal (for example Add a location).
 // Dismiss it through the same control a customer uses before testing background navigation.
 async function dismissOpenDialogs(){let remaining=await page.locator('dialog[open]').count();while(remaining){const dialog=page.locator('dialog[open]').first(),close=dialog.locator('[data-modal-close], [data-close-ask]').first();if(await close.isVisible())await close.click();else await page.keyboard.press('Escape');const after=await page.locator('dialog[open]').count();assert(after<remaining,'Dialog could not be dismissed');remaining=after;}}
 page.on('pageerror',error=>{failures.push({page:new URL(page.url()).pathname,error:'Browser script error: '+error.message});save();});
 page.on('response',response=>{if(response.request().isNavigationRequest()&&response.frame()===page.mainFrame()&&response.status()>=400){failures.push({page:new URL(response.url()).pathname,error:'Click navigation HTTP '+response.status()});save();}});
 while(queue.length){const target=queue.shift(),key=new URL(target,origin).pathname;if(seen.has(key)||nonPage.test(key)||publicAuth.has(key))continue;seen.add(key);let response;
  try{response=await page.goto(origin+target,{waitUntil:'load'});assert(response.status()<400,'HTTP '+response.status());}catch(error){failures.push({page:target,error:String(error.message).slice(0,220)});save();continue;}
  if(!response.headers()['content-type']?.includes('text/html')){evidence.push({page:target,kind:'data endpoint',status:response.status()});continue;}
  if(new URL(page.url()).pathname==='/login'){failures.push({page:target,error:'Unexpected login redirect'});continue;}
  const sourceUrl=page.url();await dismissOpenDialogs();const htmlText=await page.locator('body').innerText();assert(htmlText.trim().length>20,'Blank page '+target);
  const links=await page.locator('a[href]').evaluateAll(nodes=>nodes.filter(a=>{const r=a.getBoundingClientRect();if(!a.getClientRects().length||r.right<=0||r.left>=innerWidth||getComputedStyle(a).visibility==='hidden')return false;for(let p=a.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open&&!p.querySelector('summary')?.contains(a))return false;return true;}).map(a=>{const stable=a.cloneNode(true);stable.querySelectorAll('time,.owner-outcomes__when').forEach(t=>t.remove());return {href:a.getAttribute('href'),dest:a.dataset.dest,download:a.getAttribute('download'),label:a.innerText.replace(/\s+/g,' ').trim(),identityLabel:stable.textContent.replace(/\s+/g,' ').trim(),quickDate:!!a.closest('nav[aria-label="Quick date ranges"]'),nav:!!a.closest('nav,.sc-toolbar,[role=navigation]'),decision:!!a.closest('.ny-card,[data-home-suggestion],[data-home-section=needs]')};}));
  const askLinks=links.filter(a=>!a.nav&&/^\/ask(?:\?|$)/.test(a.href));if(!key.startsWith('/ask')&&askLinks.length>2)failures.push({page:target,error:'More than 2 non-navigation Ask links',count:askLinks.length});
  for(const link of links){if(!link.dest){failures.push({page:target,label:link.label,error:'Missing declared destination'});continue;}if(link.href==='#'){failures.push({page:target,label:link.label,error:'Dead # link'});continue;}if(link.decision&&/^\/ask(?:\?|$)/.test(link.href))failures.push({page:target,label:link.label,error:'Decision or suggestion points to generic Ask'});
   if(purposeRoutes[link.label]&&new URL(link.dest,origin).pathname!==purposeRoutes[link.label])failures.push({page:target,label:link.label,error:'Wrong purpose route',declared:link.dest,expected:purposeRoutes[link.label]});
   if(!link.href.startsWith('/')&&!link.href.startsWith('#'))continue;let destination=new URL(link.dest,sourceUrl);if(destination.origin!==origin||nonPage.test(destination.pathname))continue;if(link.download===null&&!publicAuth.has(destination.pathname)&&!destination.pathname.includes('/launch'))queue.push(destination.pathname+destination.search);
   // Validate every link above and visit every page. Shared navigation with an
   // identical label, href and declared destination needs only one actual click.
   const navigationKey=link.nav&&link.href.startsWith('/')&&new URL(link.href,sourceUrl).href===destination.href?link.label+'|'+destination.href:null;
   if(navigationKey&&navigationClicks.has(navigationKey)){sharedNavigationClicksSkipped++;continue;}
   try{if(normalized(page.url(),origin)!==normalized(sourceUrl,origin)||new URL(page.url()).hash!==new URL(sourceUrl).hash)await page.goto(sourceUrl,{waitUntil:'load'});await dismissOpenDialogs();const candidates=page.locator('a[href]').filter({visible:true});const marker='click-gate-'+(++attempted);const selectedIndex=await candidates.evaluateAll((nodes,input)=>{const index=nodes.findIndex(a=>{const stable=a.cloneNode(true);stable.querySelectorAll('time,.owner-outcomes__when').forEach(t=>t.remove());if(stable.textContent.replace(/\s+/g,' ').trim()!==input.identityLabel)return false;const href=a.getAttribute('href');if(href===input.href)return true;if(input.quickDate){const live=new URL(href,input.base),prior=new URL(input.href,input.base);if(live.pathname!==prior.pathname)return false;for(const u of [live,prior]){if(u.searchParams.get('picked')!=='period'||!/^\\d{4}-\\d{2}-\\d{2}$/.test(u.searchParams.get('from')||'')||!/^\\d{4}-\\d{2}-\\d{2}$/.test(u.searchParams.get('to')||''))return false;u.searchParams.delete('from');u.searchParams.delete('to');u.searchParams.sort();}return live.search===prior.search;}if(input.key!=='/ask')return false;const first=new URL(href,input.base),original=new URL(input.href,input.base);if(first.pathname!=='/ask'||!first.searchParams.has('q'))return false;first.searchParams.delete('from');original.searchParams.delete('from');return first.pathname+first.search===original.pathname+original.search;});if(index>=0)nodes[index].setAttribute('data-customer-click-gate',input.marker);return index;},{href:link.href,label:link.label,identityLabel:link.identityLabel,quickDate:link.quickDate,key,base:sourceUrl,marker});if(selectedIndex<0){const state=await page.evaluate(href=>({url:location.pathname+location.search,title:document.title,readyState:document.readyState,sameHref:[...document.querySelectorAll('a[href]')].filter(a=>a.getAttribute('href')===href).map(a=>a.innerText.replace(/\s+/g,' ').trim())}),link.href);assert.fail('Link disappeared: '+JSON.stringify(state));}const selected=page.locator('a[data-customer-click-gate="'+marker+'"]');if(link.quickDate||(key==='/ask'&&destination.searchParams.has('q')))destination=new URL(await selected.getAttribute('data-dest'),sourceUrl);
    if(link.download!==null){const before=page.url(),downloaded=page.waitForEvent('download');await selected.click({timeout:5000});const download=await downloaded;assert.equal(await download.failure(),null,'Download failed');assert.equal(normalized(download.url(),origin),normalized(destination.href,origin),'Download came from the wrong route');const response=await context.request.get(destination.href);assert.equal(response.status(),200,'Download endpoint failed');assert.match(response.headers()['content-disposition']||'',/attachment/i);assert((await response.body()).length>0,'Downloaded file was empty');assert.equal(page.url(),before,'A download should preserve the current page');clicked++;buttonEvidence.push({page:target,label:link.label,action:'download verified'});continue;}
    const plan=await selected.getAttribute('data-open-plan');
    if(plan!==null){
     assert(['starter','growth','pro','enterprise'].includes(plan),'Unknown plan dialog');
     const before=page.url(),dialog=page.locator('dialog[data-plan-dialog="'+plan+'"]');
     assert.equal(normalized(await dialog.locator('[data-plan-source]').getAttribute('data-plan-source'),origin),normalized(destination.href,origin),'Dialog must load the same plan as its ordinary-page fallback');
     await selected.click({timeout:5000});await dialog.locator('[data-plan-job]').first().waitFor({state:'attached'});
     assert(await dialog.isVisible(),'Plan details must open');assert.equal(page.url(),before,'Details should preserve the pricing page');
     assert(await dialog.locator('[data-plan-job]:visible').count()>0,'Selected duty list must not be blank');
     assert.equal(await dialog.locator('[data-filter-mode="'+(await selected.getAttribute('data-open-mode')||'all')+'"]').getAttribute('aria-pressed'),'true');
     await dialog.locator('.plan-dialog-close').click();assert.equal(await dialog.getAttribute('open'),null);
     assert(await selected.evaluate(element=>element===document.activeElement),'Closing details returns focus to their link');
     clicked++;buttonEvidence.push({page:target,label:link.label,action:'matching plan details loaded and closed; ordinary fallback queued'});continue;
    }
    const before=page.url(),opensWindow=await selected.getAttribute('target')==='_blank';const opened=opensWindow?page.waitForEvent('popup'):null;await selected.click({timeout:5000,noWaitAfter:false});clicked++;
    if(opened){const popup=await opened;try{await popup.waitForLoadState('load');assert.equal(normalized(popup.url(),origin),normalized(destination.href,origin));}finally{await popup.close();}continue;}
    if((await page.locator('dialog[data-ask-panel][open]').count())>0){assert.equal(destination.pathname,'/ask','Unrelated link opened Ask panel');await page.locator('[data-close-ask]').click();}
    else if(destination.hash&&normalized(before,origin)===normalized(destination.href,origin)){const id=decodeURIComponent(destination.hash.slice(1));assert(await page.locator('[id='+JSON.stringify(id)+']').count(),'Fragment target missing');}
    else {const authenticatedRedirects={'/login':'/','/register':'/settings/billing','/signup':'/settings/billing'},expected=authenticatedRedirects[destination.pathname]||destination.href;await page.waitForURL(u=>normalized(u.href,origin)===normalized(expected,origin),{timeout:5000,waitUntil:'load'});assert((await page.locator('body').innerText()).trim().length>20,'Blank click result');}
    if(navigationKey)navigationClicks.add(navigationKey);
   }catch(error){failures.push({page:target,label:link.label,href:link.href,error:String(error.message).slice(0,3000)});}
  }
  await page.goto(sourceUrl,{waitUntil:'load'});await dismissOpenDialogs();for(const button of await page.locator('button').all()){if(!await button.isVisible())continue;if(await button.evaluate(b=>(b.closest('form')?.getAttribute('method')||'').toLowerCase()==='post'))continue;const label=(await button.innerText()).trim(),open=await button.getAttribute('data-modal-open');
   if(open){await button.click();assert(await page.locator('#'+open+'[open]').count());const close=page.locator('#'+open+' [data-modal-close]').first();if(await close.count())await close.click();else await page.keyboard.press('Escape');buttonEvidence.push({page:target,label,action:'open and close dialog'});continue;}
   const integration=await button.getAttribute('data-integration-open');
   if(integration){
    const before=page.url(),dialog=page.locator('dialog[id='+JSON.stringify(integration)+']');
    await button.click();assert(await dialog.isVisible());assert.equal(await dialog.getAttribute('open'),'');
    assert.equal(await dialog.getByRole('heading',{name:label,exact:true}).count(),1);
    await dialog.getByRole('button',{name:'Close',exact:true}).click();assert.equal(await dialog.getAttribute('open'),null);
    assert.equal(page.url(),before);buttonEvidence.push({page:target,label,action:'open and close the matching integration details'});continue;
   }
   if(await button.getAttribute('data-grid-open')!==null){await button.click();const dialog=page.locator('[data-grid-dialog][open]');assert(await dialog.count());await dialog.locator('[data-grid-close]').click();assert.equal(await page.locator('[data-grid-dialog][open]').count(),0);buttonEvidence.push({page:target,label,action:'variant grid opens and closes without changing stock'});continue;}
   const mode=await button.getAttribute('data-filter-mode');
   if(mode!==null){
    const before=page.url(),root=button.locator('xpath=ancestor::*[@data-plan-inline or @data-plan-dialog][1]');
    await button.click();assert.equal(await button.getAttribute('aria-pressed'),'true');assert.equal(await root.locator('[data-filter-mode][aria-pressed=true]').count(),1);
    const shown=await root.locator('[data-plan-job]:visible').evaluateAll(rows=>rows.map(row=>row.dataset.mode));
    assert(shown.every(value=>mode==='all'||value===mode),'Duty filter showed a different authority level');
    if(!shown.length)assert(await root.locator('[data-plan-empty]').isVisible());assert.equal(page.url(),before);
    buttonEvidence.push({page:target,label,action:'plan duty filter verified without navigation or a write'});continue;
   }
   const form=await button.evaluate(b=>b.closest('form')?.getAttribute('method')?.toLowerCase());if(form==='get'){const formAction=await button.evaluate(b=>b.closest('form').action);const before=page.url();const valid=await button.evaluate(b=>b.closest('form').checkValidity());if(!valid){await button.click();assert.equal(page.url(),before,'Required GET form submitted without input');buttonEvidence.push({page:target,label,action:'required input prevents blank submission'});continue;}const [check]=await Promise.all([page.waitForNavigation({waitUntil:'load'}),button.click()]);assert.equal(new URL(page.url()).pathname,new URL(formAction).pathname,'GET form went elsewhere');assert(check,'GET form must return an actual navigation response');assert(check.status()<400,'GET form failed '+target+' '+label+' '+page.url()+' HTTP '+check.status());assert((await page.locator('body').innerText()).trim().length>20);buttonEvidence.push({page:target,label,action:'GET form submitted and actual navigation response checked'});await page.goto(origin+target,{waitUntil:'load'});await dismissOpenDialogs();continue;}
   if(await button.getAttribute('data-switcher-toggle')!==null){await button.click();assert.equal(await button.getAttribute('aria-expanded'),'true');await button.click();buttonEvidence.push({page:target,label,action:'business chooser opens and closes'});continue;}
   if(await button.getAttribute('data-sidebar-toggle')!==null){await button.click();assert.equal(await button.getAttribute('aria-expanded'),'true');await button.click();assert.equal(await button.getAttribute('aria-expanded'),'false');buttonEvidence.push({page:target,label,action:'navigation toggled'});continue;}
   if(await button.getAttribute('data-close-ask')!==null){const dialog=button.locator('xpath=ancestor::dialog');await button.click();assert.equal(await dialog.getAttribute('open'),null);buttonEvidence.push({page:target,label,action:'Ask closed'});continue;}
   if(await button.getAttribute('data-authority-demo-toggle')!==null){const before=await button.getAttribute('aria-pressed');await button.click();assert.notEqual(await button.getAttribute('aria-pressed'),before);buttonEvidence.push({page:target,label,action:'authority illustration toggled'});continue;}
   const topic=await button.getAttribute('data-support-topic');if(topic!==null){const before=page.url();await button.click();const input=page.getByLabel('Message',{exact:true});assert.equal(await input.inputValue(),topic+': ');assert(await input.evaluate(e=>e===document.activeElement),'Topic focuses the actual message input');assert.equal(page.url(),before,'Topic selection stays in the conversation');buttonEvidence.push({page:target,label,action:'support message prefilled and focused'});continue;}
   const step=await button.getAttribute('data-story-step');if(step!==null){await button.click();assert.equal(await button.getAttribute('aria-current'),'step');buttonEvidence.push({page:target,label,action:'demo scene selected'});continue;}
   if(await button.getAttribute('data-story-play')!==null){const before=await button.getAttribute('aria-pressed');await button.click();assert.notEqual(await button.getAttribute('aria-pressed'),before);buttonEvidence.push({page:target,label,action:'demonstration playback toggled'});continue;}
   if(await button.getAttribute('data-story-restart')!==null){await button.click();assert.match(await page.locator('[data-story-counter]').innerText(),/^1 \//);buttonEvidence.push({page:target,label,action:'demonstration restarted'});continue;}
   if(await button.getAttribute('data-interval')!==null){await button.click();assert(await button.evaluate(b=>b.classList.contains('is-active')));buttonEvidence.push({page:target,label,action:'billing display selected'});continue;}
   if((await button.getAttribute('onclick')||'').includes('window.print')){await page.evaluate(()=>{window.__printed=false;window.print=()=>window.__printed=true;});await button.click();assert(await page.evaluate(()=>window.__printed));buttonEvidence.push({page:target,label,action:'print invoked'});continue;}
   if(await button.getAttribute('data-show-more')!==null){const shown=await page.locator('.show-batch__more span').first().innerText();await button.click();assert.notEqual(await page.locator('.show-batch__more span').first().innerText(),shown);buttonEvidence.push({page:target,label,action:'showed more of the list'});continue;}
   if(await button.getAttribute('data-show-less')!==null){await button.click();buttonEvidence.push({page:target,label,action:'showed less of the list'});continue;}
   const copy=await button.getAttribute('data-copy');if(copy!==null){await button.click();assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),copy);buttonEvidence.push({page:target,label,action:'copied declared value'});continue;}
   const chapter=await button.getAttribute('data-video-chapter');if(chapter!==null){const seek=Number(chapter);await page.waitForFunction(()=>{const v=document.querySelector('video');return v&&Number.isFinite(v.duration)&&v.duration>0;});await button.click();await page.waitForFunction(expected=>{const v=document.querySelector('video');return v&&v.currentTime>=Math.min(expected,v.duration-1)-.5;},seek);assert(await page.locator('video').isVisible());buttonEvidence.push({page:target,label,action:'recorded product video chapter verified'});continue;}
   const previewChapter=await button.getAttribute('data-preview-chapter');if(previewChapter!==null){await page.waitForFunction(()=>{const v=document.querySelector('[data-preview-video]');return v&&Number.isFinite(v.duration)&&v.duration>0;});await button.click();assert.equal(await button.getAttribute('aria-pressed'),'true');await page.waitForFunction(at=>document.querySelector('[data-preview-video]').currentTime>=at-.5,Number(previewChapter));buttonEvidence.push({page:target,label,action:'product video part selected'});continue;}if(await button.getAttribute('data-preview-play')!==null){const paused=await page.locator('[data-preview-video]').evaluate(v=>v.paused);await button.dispatchEvent('click');await page.waitForFunction(was=>document.querySelector('[data-preview-video]').paused!==was,paused);buttonEvidence.push({page:target,label,action:'product video played or paused'});continue;}
   buttonEvidence.push({page:target,label,action:'unclassified'});failures.push({page:target,label,error:'Unclassified non-POST button'});
  }
  evidence.push({page:target,kind:'HTML page',links:links.length});save();if(failures.length>=3)assert.fail(JSON.stringify(failures));
 }
 // The builder preview is debounced. Explicitly wait for its read-only POST
 // before leaving the page; a fast link sweep can otherwise abort every timer.
 const previewPage=await page.goto(origin+'/reports/builder?dataset=stock',{waitUntil:'load'});
 assert.equal(previewPage.status(),200,'Preview builder must load before exercising its controls');
 assert.equal(new URL(page.url()).pathname,'/reports/builder','Preview builder must keep the signed-in route');
 await dismissOpenDialogs();
 const totalChoice=page.getByLabel('One total',{exact:true});
 assert(await totalChoice.isVisible(),'Preview builder must show its real report choices');
 await Promise.all([
  page.waitForRequest(request=>request.method()==='POST'&&new URL(request.url()).pathname==='/reports/preview'),
  page.getByText('One total',{exact:true}).click()
 ]);
 assert(await totalChoice.isChecked(),'Clicking the visible choice must select the underlying radio');
 await page.waitForFunction(()=>document.querySelector('[data-report-preview-status]')?.textContent.includes('Preview unavailable'));
 assert.equal(forbidden.length,0,'A GET control attempted a mutation: '+JSON.stringify(forbidden));assert(readOnlyPreviewBlocked.some(r=>r.path==='/reports/preview'),'The read-only report preview was not exercised');save();assert.deepEqual(failures,[]);assert(details.every(route=>seen.has(new URL(route,origin).pathname)),'Missing detail family');t.diagnostic(JSON.stringify({pages:seen.size,linksClicked:clicked,buttons:buttonEvidence.length,nonGetBlocked:forbidden.length,paidCalls:0}));
});
