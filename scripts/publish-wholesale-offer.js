'use strict';
// Explicit release operation; ordinary server starts never create Stripe prices.
const offer=require('../src/commercial/offers/wholesale-launch-2026-12-07');
const billing=require('../src/commercial/stripe-billing');
async function preparePrices({provider=billing,providerOptions={}}={}){
 const prices={};
 for(const [id,plan] of Object.entries(offer.plans)){
  prices[id]={};let product;
  for(const [interval,amount] of [['MONTHLY',plan.monthlyMinor],['ANNUAL',plan.annualMinor]]){
   const lookup=offer.id+':'+id+':'+interval;
   const existing=await provider.__internal.call('/prices?active=true&lookup_keys%5B%5D='+encodeURIComponent(lookup),{...providerOptions,method:'GET'});
   if(existing.data?.length>1)throw Error('Duplicate approved price lookup key.');
   const price=existing.data?.[0]||await provider.__internal.call('/prices',{...providerOptions,idempotencyKey:lookup,
    values:{currency:'usd',unit_amount:amount,'recurring[interval]':interval==='ANNUAL'?'year':'month',lookup_key:lookup,
     ...(product?{product}:{'product_data[name]':'StockChief '+plan.name+' · Wholesale'}),
     'metadata[stockchief_offer_id]':offer.id,'metadata[stockchief_plan_id]':id}});
   prices[id][interval]=price.id;product=typeof price.product==='string'?price.product:price.product?.id;
  }
 }
 return prices;
}
async function execute(database,{provider=billing,providerOptions={},prices:preparedPrices}={}){
 // Restricted billing keys need no account-administration permission. Verify
 // the connection against its existing, known live catalog before any writes.
 const anchors=(await database.query(`SELECT p.stripe_monthly_price_id,v.monthly_amount_minor FROM commercial_plans p
  JOIN commercial_plan_versions v ON v.plan_id=p.id AND v.status='ACTIVE' WHERE p.id=ANY($1::text[])`,[Object.keys(offer.plans)])).rows;
 if(anchors.length!==3)throw Error('The existing live billing catalog cannot be verified.');
 for(const anchor of anchors){const price=await provider.retrievePrice(anchor.stripe_monthly_price_id,providerOptions);
  if(price.id!==anchor.stripe_monthly_price_id||price.livemode!==true||String(price.currency).toUpperCase()!=='USD'||Number(price.unit_amount)!==Number(anchor.monthly_amount_minor))throw Error('The billing connection does not match the existing live catalog.');}
 const prices=preparedPrices;
 if(!prices)throw Error('Pass independently verified December 7 price bindings with --prices-file. Existing Stripe prices cannot be reused for different purchased terms.');
 const result=await require('../src/commercial/publish-wholesale-offer').publish(database,{prices,provider,providerOptions,
  qualification:{offerId:offer.id,costReview:true,capacityReview:true,livePrices:true}});
 return {...result,prices};
}
if(require.main===module){
 if(!['--execute','--cost-reviewed','--capacity-reviewed'].every(arg=>process.argv.includes(arg)))throw Error('Use --execute --cost-reviewed --capacity-reviewed only after reviewing this exact approved offer.');
 require('../src/config');
 if(!/^(?:sk|rk)_live_/.test(process.env.STOCKCHIEF_BILLING_STRIPE_SECRET_KEY||''))throw Error('Publication requires the existing live StockChief billing connection.');
 // Use the existing runtime configuration; no credential is logged.
 const url=process.env.FOUNDRY_DATABASE_MIGRATION_URL||process.env.FOUNDRY_DATABASE_URL;
 if(!url)throw Error('The existing PostgreSQL release connection is required.');
 const db=require('../src/db/postgres').openPostgres(url);
 const pricesIndex=process.argv.indexOf('--prices-file');
 const prices=pricesIndex>=0?JSON.parse(require('node:fs').readFileSync(process.argv[pricesIndex+1],'utf8')):undefined;
 execute(db,{prices}).then(result=>console.log(JSON.stringify(result))).catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>db.close());
}
module.exports={execute,preparePrices};
