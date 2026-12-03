'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest'),path=require('node:path'),ejs=require('ejs');
const phones=require('../../src/autopilot/alert-phones');

test('SMS enrollment rejects absent or forged consent before any database or provider work',async()=>{
 let queries=0;const db={query(){queries++;throw Error('No database work permitted');}},ctx={workspaceId:'synthetic',actorId:'synthetic-owner'};
 for(const consent of [undefined,false,'yes',1,{},['yes']])await assert.rejects(phones.setPhone(db,ctx,'+15555550123',consent),/consent checkbox/);
 assert.equal(queries,0);
});

test('actual enrollment and public preview share unchecked consent and disclosures',async()=>{
 const partial=path.resolve(__dirname,'../../src/web/views/partials/sms-enrollment.ejs');
 const actual=await ejs.renderFile(partial,{preview:false}),preview=await ejs.renderFile(partial,{preview:true});
 for(const html of [actual,preview]){
  assert.match(html,/name="smsConsent" value="yes" required/);assert.doesNotMatch(html,/<input[^>]*name="smsConsent"[^>]* checked/);
  for(const phrase of ['Message frequency varies','Message and data rates may apply','Reply HELP','STOP to cancel','not a condition of purchasing','/terms#sms','/privacy#sms'])assert.ok(html.includes(phrase),phrase);
 }
 assert.doesNotMatch(actual,/<input[^>]* disabled/);assert.match(actual,/<button type="submit"/);
 assert.match(preview,/<input[^>]*name="phone"[^>]* disabled/);assert.match(preview,/<input[^>]*name="smsConsent"[^>]* disabled/);
 assert.match(preview,/<span[^>]*aria-disabled="true">Send a code — preview only<\/span>/);assert.doesNotMatch(preview,/<button/);
});

test('carrier proof and SMS policies are public without activating a sender',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),app=require('../../src/postgres-app').createPostgresApp({database:f.db,env:'test',sessionSecret:'synthetic-sms-consent'});
 f.cleanup(()=>app.locals.sessionStore.close());const anonymous=request(app);
 const proof=await anonymous.get('/sms').expect(200);assert.match(proof.text,/Enrollment form preview/);
 assert.match(proof.text,/preview is disabled and does not collect a phone number or send a message/);
 assert.match(proof.text,/name="smsConsent" value="yes" required disabled/);assert.doesNotMatch(proof.text,/<form[^>]*action="[^"]*alert-devices/);
 const privacy=await anonymous.get('/privacy').expect(200),terms=await anonymous.get('/terms').expect(200);
 assert.match(privacy.text,/SMS opt-in consent are not sold, rented or shared/);
 assert.match(terms.text,/Consent is not a condition of purchase/);
 assert.match(terms.text,/Reply STOP to cancel/);
});
