'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const envIndex=process.argv.indexOf('--env-file');if(envIndex>=0)process.loadEnvFile(process.argv[envIndex+1]);
const config=require('../src/config'),offer=require('../src/commercial/offers/wholesale-launch-2026-12-06'),provider=require('../src/commercial/stripe-billing');
async function main(){
 if(!/^sk_test_/.test(config.commercial.stripeSecretKey||''))throw Error('This verification requires an existing Stripe TEST key; no live requests were made.');
 const account=await provider.__internal.call('/account',{method:'GET'});
 if(account.id!==require('../src/commercial/stripe-live-fee-evidence').accountId)throw Error('The test key belongs to a different billing account.');
 const prices=await require('./publish-wholesale-offer').preparePrices(),results=[];
 for(const [id,values] of Object.entries(prices))for(const [interval,priceId] of Object.entries(values)){
  const price=await provider.retrievePrice(priceId),expected=interval==='ANNUAL'?offer.plans[id].annualMinor:offer.plans[id].monthlyMinor;
  if(price.livemode!==false||Number(price.unit_amount)!==expected||price.recurring?.interval!==(interval==='ANNUAL'?'year':'month'))throw Error('A TEST price differs from the approved terms.');
  const session=await provider.createCheckout({attemptId:'wholesale_test_'+randomUUID(),accountId:'wholesale-test-fixture',planId:id,priceId,planVersionId:offer.id+':'+id,email:'wholesale-check@example.test',successUrl:'https://example.test/complete',cancelUrl:'https://example.test/cancel'});
  try{if(session.livemode!==false||Number(session.amount_total)!==expected||session.mode!=='subscription')throw Error('The TEST checkout differs from the approved terms.');
   results.push({planId:id,interval,priceId,amountMinor:session.amount_total,livemode:session.livemode,sessionId:session.id});
  }finally{await provider.__internal.call('/checkout/sessions/'+encodeURIComponent(session.id)+'/expire');}
 }
 const report={offerId:offer.id,checkedAt:new Date().toISOString(),billingAccount:account.id,results,checkoutsExpired:true,paymentsCreated:0,productionDatabaseTouched:false};
 const folder=path.resolve('data/wholesale-pricing-20261206');fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'stripe-test.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify({offerId:offer.id,pricesVerified:results.length,checkoutsExpired:true,paymentsCreated:0}));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
