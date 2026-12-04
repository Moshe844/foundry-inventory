'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {chromium}=require('playwright');
const {startCluster}=require('../helpers/postgres-cluster');
const {openPostgres}=require('../../src/db/postgres');
const {migratePostgres}=require('../../src/db/migrate-postgres');
const {createPostgresApp}=require('../../src/postgres-app');

// A 68 MB CSV took ten minutes to reach StockChief on a slow connection while
// the Read the file button only spun. The browser now compresses text files
// before upload and shows real progress; the saved source must still be the
// exact original file.
test('real Chromium compresses a large CSV upload, shows its progress and saves the exact original',{timeout:180000},async t=>{
  const cluster=await startCluster();
  let database,app,server,browser;
  t.after(async()=>{
    const failures=[];
    for(const cleanup of [()=>browser?.close(),async()=>{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}},()=>app?.locals.sessionStore.close(),()=>database?.close(),()=>cluster.stop()]){
      try{await cleanup();}catch(error){failures.push(error);}
    }
    if(failures.length)throw new AggregateError(failures,'Upload fixture cleanup failed');
  });
  database=openPostgres(cluster.connectionString,{applicationName:'stockchief-import-compressed-upload'});
  await migratePostgres(database);
  app=createPostgresApp({database,env:'test',sessionSecret:'import-compressed-upload-secret'});
  server=await new Promise(resolve=>{const started=app.listen(0,'127.0.0.1',()=>resolve(started));});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1280,height:900}});const errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(20000);
  const base=`http://127.0.0.1:${server.address().port}`;
  await page.goto(`${base}/register`);
  await page.getByLabel('Business name').fill('Compressed Upload Business');
  await page.getByLabel('Your name').fill('Upload Owner');
  await page.getByLabel('Work email').fill('compressed-upload@example.test');
  await page.getByLabel('Business time zone').fill('UTC');
  await page.locator('input[name="password"]').fill('compressed-upload-password');if(await page.locator('input[name="confirmPassword"]').count())await page.locator('input[name="confirmPassword"]').fill('compressed-upload-password');
  await Promise.all([page.waitForURL(`${base}/onboarding`),page.getByRole('button',{name:'Create account'}).click()]);

  const original=Buffer.from('Product,SKU,Location,Quantity,Unit cost\n'+Array.from({length:8000},(_,i)=>`Copper elbow ${i},CE-${String(i).padStart(5,'0')},Main Warehouse,${i%40},2.50\n`).join(''));
  await page.goto(`${base}/imports`);
  const form=page.locator('form[data-import-file-upload]');
  // The page compresses from 1 MB; this fixture is smaller, so lower the threshold for the test.
  await form.evaluate(element=>{element.dataset.compressFrom='1024';});
  await page.locator('input[type="file"][name="file"]').setInputFiles({name:'large-stock.csv',mimeType:'text/csv',buffer:original});
  let release;const held=new Promise(resolve=>{release=resolve;});
  await page.route(`${base}/imports`,async route=>{if(route.request().method()==='POST')await held;await route.continue();});
  const posted=page.waitForRequest(request=>request.url()===`${base}/imports`&&request.method()==='POST');
  await page.getByRole('button',{name:'Read the file'}).click();
  const request=await posted;
  const panel=page.locator('[data-import-upload-progress]');
  await panel.waitFor({state:'visible'});
  assert.match(await panel.innerText(),/Uploading your file|Saving your file/);
  assert.equal(await page.getByRole('button',{name:/Uploading/}).isDisabled(),true,'The button cannot send the file twice');
  const body=request.postDataBuffer();
  assert.ok(body.length*5<original.length,`The browser sends the CSV compressed (${body.length} bytes for ${original.length})`);
  assert.match(body.toString('latin1'),/name="fileEncoding"\r\n\r\ngzip\r\n/);
  assert.match(body.toString('latin1'),new RegExp(`name="fileBytes"\\r\\n\\r\\n${original.length}\\r\\n`));
  assert.match(body.toString('latin1'),/name="_csrf"/,'The upload keeps its CSRF token');
  release();
  await page.waitForURL(/\/imports\/uploads\/upl_/);
  const saved=(await database.query('SELECT source_name,source_bytes,source_hash,source_content FROM import_source_uploads ORDER BY created_at DESC LIMIT 1')).rows[0];
  assert.equal(saved.source_name,'large-stock.csv');
  assert.equal(Number(saved.source_bytes),original.length);
  assert.equal(saved.source_hash,crypto.createHash('sha256').update(original).digest('hex'),'The saved checksum is the original file\'s');
  assert.ok(saved.source_content.equals(original),'The saved source is byte-for-byte the original file');
  await page.unroute(`${base}/imports`);

  // A refused upload says why and lets the owner try again; it never spins forever.
  await page.goto(`${base}/imports`);
  await page.locator('input[type="file"][name="file"]').setInputFiles({name:'small.csv',mimeType:'text/csv',buffer:Buffer.from('Product,SKU\nValve,V-1\n')});
  await page.route(`${base}/imports`,route=>route.request().method()==='POST'
    ?route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:{code:'validation_error',message:'Choose a file within the upload size shown on this page.'}})})
    :route.continue());
  await page.getByRole('button',{name:'Read the file'}).click();
  const problem=page.locator('[data-import-upload-error]');
  await problem.waitFor({state:'visible'});
  assert.equal(await problem.innerText(),'Choose a file within the upload size shown on this page.');
  assert.equal(await panel.isVisible(),false);
  assert.equal(await page.getByRole('button',{name:'Read the file'}).isEnabled(),true);
  assert.equal(new URL(page.url()).pathname,'/imports');
  assert.deepEqual(errors,[]);
});

