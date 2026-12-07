'use strict';
const ids=['ai-500-v5','ai-2500-v5','ai-10000-v5'];
async function execute(db,{prices,provider=require('../src/commercial/stripe-billing'),providerOptions={}}={}){
 const packs=(await db.query('SELECT * FROM commercial_usage_packs WHERE id=ANY($1::text[])',[ids])).rows;
 if(packs.length!==ids.length)throw Error('Apply the additive wholesale prepaid migration first.');
 const seen=new Set();
 for(const pack of packs){
  await require('../src/commercial/paid-model-budget').assertSafePack(db,pack);
  const priceId=prices?.[pack.id],price=priceId&&await provider.retrievePrice(priceId,providerOptions);
  if(!price||seen.has(priceId)||price.id!==priceId||price.active!==true||price.livemode!==true||price.type!=='one_time'||price.recurring||String(price.currency).toUpperCase()!==pack.currency||Number(price.unit_amount)!==Number(pack.amount_minor))throw Error('A live prepaid price differs from its approved funded pack.');
  seen.add(priceId);
 }
 return db.transaction(async client=>{
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('commercial-wholesale-publication',0))");
  for(const pack of packs){const saved=(await client.query('SELECT stripe_price_id FROM commercial_usage_packs WHERE id=$1 FOR UPDATE',[pack.id])).rows[0];
   if(saved.stripe_price_id&&saved.stripe_price_id!==prices[pack.id])throw Error('This prepaid pack already has different immutable price bindings.');
   await client.query('UPDATE commercial_usage_packs SET stripe_price_id=$2 WHERE id=$1',[pack.id,prices[pack.id]]);
  }
  await require('../src/commercial/control-service').audit(client,{subjectType:'commercial_offer',subjectId:'wholesale-prepaid-2026-12-07',action:'published',afterState:{prices},reason:'Explicit prepaid purchases; provider cost capped at 30%; no existing grant or subscriber changed.'});
  return {status:'PUBLISHED',packIds:ids};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
if(require.main===module){
 if(!process.argv.includes('--execute'))throw Error('Explicit --execute and independently verified --prices-file are required.');
 const at=process.argv.indexOf('--prices-file');if(at<0)throw Error('Pass --prices-file with independently verified live one-time prices.');
 require('../src/config');const prices=JSON.parse(require('node:fs').readFileSync(process.argv[at+1],'utf8'));
 const db=require('../src/db/postgres').openPostgres(process.env.FOUNDRY_DATABASE_MIGRATION_URL||process.env.FOUNDRY_DATABASE_URL);
 execute(db,{prices}).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>db.close());
}
module.exports={execute};
