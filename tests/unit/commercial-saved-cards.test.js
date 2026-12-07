'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const stripe=require('../../src/commercial/stripe-billing');

function capture(){
 const calls=[];
 return {calls,options:{secretKey:'sk_test_saved_cards_fixture',fetch:async(url,request)=>{
  calls.push({url,method:request.method,key:request.headers['Idempotency-Key'],body:new URLSearchParams(request.body)});
  return new Response(JSON.stringify({id:'cs_fixture',url:'https://checkout.stripe.com/fixture'}),
   {status:200,headers:{'content-type':'application/json'}});
 }}};
}

test('subscription checkout offers explicit consent to save a card for later purchases',async()=>{
 for(const customerId of [undefined,'cus_existing_owner']){
  const f=capture();
  await stripe.createCheckout({attemptId:'signup_once',accountId:'account_owner',customerId,
   email:'owner@example.test',priceId:'price_starter_monthly',planId:'starter',planVersionId:'version_owned',
   successUrl:'https://stockchief.example.test/success',cancelUrl:'https://stockchief.example.test/billing'},f.options);
  assert.equal(f.calls.length,1);
  const request=f.calls[0];
  assert.equal(request.body.get('mode'),'subscription');
  assert.equal(request.body.get('saved_payment_method_options[payment_method_save]'),'enabled');
  assert.equal(request.body.get('customer'),customerId||null);
  assert.equal(request.body.get('customer_email'),customerId?null:'owner@example.test');
  assert.equal(request.body.get('line_items[0][price]'),'price_starter_monthly');
  assert.equal(request.key,'stockchief-checkout:signup_once');
  assert.equal(request.body.has('payment_method_data[allow_redisplay]'),false,'Stripe collects the customer choice');
 }
});

test('manual top-up can display the same customer subscription card without making an off-session charge',async()=>{
 const f=capture();
 const input={purchaseId:'purchase_once',accountId:'account_owner',customerId:'cus_existing_owner',
  priceId:'price_prepaid_500',successUrl:'https://stockchief.example.test/billing?purchase=pending',
  cancelUrl:'https://stockchief.example.test/billing?purchase=cancelled'};
 await stripe.createAddonCheckout(input,f.options);
 await stripe.createAddonCheckout(input,f.options);
 for(const request of f.calls){
  assert.equal(request.url,'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(request.method,'POST');
  assert.equal(request.body.get('mode'),'payment','top-ups stay one-time purchases');
  assert.equal(request.body.get('customer'),'cus_existing_owner');
  assert.equal(request.body.has('customer_creation'),false,'reuse the subscription customer');
  assert.equal(request.body.get('line_items[0][price]'),'price_prepaid_500');
  assert.equal(request.body.get('line_items[0][quantity]'),'1');
  assert.equal(request.body.get('saved_payment_method_options[allow_redisplay_filters][0]'),'always');
  assert.equal(request.body.get('saved_payment_method_options[allow_redisplay_filters][1]'),'limited');
  assert.equal(request.body.has('saved_payment_method_options[allow_redisplay_filters][2]'),false);
  assert.equal(request.body.get('saved_payment_method_options[payment_method_save]'),'enabled');
  assert.equal(request.body.has('confirm'),false);
  assert.equal(request.body.has('off_session'),false);
  assert.equal(request.body.has('subscription_data'),false);
  assert.equal(request.body.get('metadata[stockchief_account_id]'),'account_owner');
  assert.equal(request.body.get('metadata[stockchief_purchase_id]'),'purchase_once');
  assert.equal(request.key,'stockchief-addon:purchase_once');
 }
});
