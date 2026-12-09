'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const express=require('express'),request=require('supertest'),ejs=require('ejs');
const gateway=require('../../src/payments/postgres-cardknox'),config=require('../../src/config');
const formKeys=require('../../src/web/form-request-keys');
const {createCardknoxPublicRouter}=require('../../src/web/routes/postgres-cardknox');

test('the rendered Sola form accepts its framework key without forwarding it to capture',{timeout:15000},async t=>{
 const token='T'.repeat(43),origin=new URL(config.connections.publicOrigin||'http://127.0.0.1').origin;
 const html=formKeys.withKeys(await ejs.renderFile(path.join(__dirname,'../../src/web/views/payments/cardknox.ejs'),
  {title:'Secure payment',business:'Synthetic sandbox',amount:'$1.00',status:'READY',enabled:true,sandbox:true,token,ifieldsKey:'public-offline-fixture',assetVersion:'field-experience-test'}));
 assert.match(html,/cardknox-payment\.js\?v=field-experience-test/,'payment-script updates bypass the seven-day static asset cache');
 const generated=html.match(/name="idempotencyKey" value="([^"]+)"/);
 assert.ok(generated,'the real shared renderer injects its normal key into the payment form');
 const fields={formToken:token,idempotencyKey:generated[1],cardToken:'secure-sut-card-offline-fixture',cvvToken:'secure-sut-cvv-offline-fixture',expiry:'1249'};
 let calls=0;
 t.mock.method(gateway,'pay',async(db,received,input)=>{
  calls++;assert.equal(received,token);
  assert.deepEqual(input,{cardToken:fields.cardToken,cvvToken:fields.cvvToken,expiry:fields.expiry});
  return {status:'APPROVED'};
 });
 const app=express();app.set('views',path.join(__dirname,'../../src/web/views'));app.set('view engine','ejs');
 app.use(formKeys.middleware);app.use(createCardknoxPublicRouter({}));
 const post=body=>request(app).post('/pay/cardknox/'+token).set('Host',new URL(origin).host).set('Origin',origin).type('form').send(body);
 const accepted=await post(fields);assert.equal(accepted.status,303);
 assert.equal(accepted.headers.location,'/pay/cardknox/'+token);assert.equal(calls,1);
 for(const extra of [{xCardNum:'4444333322221111'},{xCVV:'123'},{amount:'999.00'},{idempotencyKey:'caller-chosen-payment-key'},{idempotencyKey:['form-'+ 'a'.repeat(36),'another']}]){
  const rejected=await post({...fields,...extra});assert.equal(rejected.status,400);
  assert.match(rejected.text,/Only secure payment tokens are accepted/);
 }
 assert.equal(calls,1,'unexpected payment fields and invalid framework keys cannot reach capture');
 const missing=await post({...fields,formToken:'not-the-link-token'});assert.equal(missing.status,401);
 const wrongOrigin=await request(app).post('/pay/cardknox/'+token).set('Host',new URL(origin).host).set('Origin','https://unrelated.example.test').type('form').send(fields);
 assert.equal(wrongOrigin.status,401);assert.equal(calls,1,'origin and original-link checks remain enforced');
 const {idempotencyKey,...withoutFrameworkKey}=fields;
 assert.equal((await post(withoutFrameworkKey)).status,303,'existing token-only clients remain compatible');
 assert.equal(calls,2);
});
