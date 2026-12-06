'use strict';
const fs=require('node:fs'),path=require('node:path');
const proposed=require('../src/commercial/offers/wholesale-launch-2026-12-06');
const approved=require('../src/commercial/offers/approved-2026-11-02');
const economics=require('../src/commercial/approved-economics');
const destination=path.resolve('data/wholesale-pricing-20261206');fs.mkdirSync(destination,{recursive:true});
const scenarios=[];
for(const [planId,plan] of Object.entries(proposed.plans))for(const annual of [false,true])for(const mode of ['half','full','carry']){
 const fraction=mode==='half'?0.5:1,carry=mode==='carry';
 const base=economics.scenario(planId,{annual,fraction,carry});
 const factor=plan.limits.ai_work_credits/approved.plans[planId].limits.ai_work_credits;
 const revenueMinor=annual?plan.annualMinor/12:plan.monthlyMinor;
 const components={...base.components,aiMinor:base.components.aiMinor*factor,failureMinor:base.components.failureMinor*factor,
  stripeMinor:(annual?plan.annualMinor:plan.monthlyMinor)*0.036/(annual?12:1)+35/(annual?12:1)};
 const costMinor=Object.values(components).reduce((a,b)=>a+b,0);
 scenarios.push({planId,annual,mode,revenueMinor,components,costMinor,contributionMinor:revenueMinor-costMinor,
  contributionPercent:(revenueMinor-costMinor)/revenueMinor*100,
  qualification:'RESERVE_MODEL_NOT_MEASURED_FULL_COST_OR_MAXIMUM_CAPACITY_PROOF'});
}
const annualEnvelopes=Object.keys(proposed.plans).map(id=>require('../src/commercial/wholesale-economics').annualEnvelope(id));
if(annualEnvelopes.some(s=>s.contributionAfterOneFullUsageTrialMinor<=0))throw Error('The approved annual offer has a nonpositive funded annual reserve model.');
fs.writeFileSync(path.join(destination,'cost-review.json'),JSON.stringify({offer:proposed,scenarios,annualEnvelopes,
 limitations:['Cloud cost attribution is incomplete; these are reserve assumptions, not achieved margins.',
  'Support and infrastructure reserves are inherited from the approved model; validate against paid-pilot usage.',
  'Heavy one-off imports, assisted onboarding and maximum catalog capacity require separate qualification.',
  'No provider price or subscription is created or modified by this review.']},null,2));
const money=minor=>'$'+(minor/100).toLocaleString('en-US');
const cards=Object.entries(proposed.plans).map(([id,p])=>`<article><h2>${p.name}</h2><p class="price">${money(p.monthlyMinor)}<small>/month</small></p><p>${money(p.annualMinor)} billed annually</p><ul><li>${p.limits.active_skus.toLocaleString('en-US')} active SKUs</li><li>${p.limits.members} users</li><li>${p.limits.locations} warehouses per inventory</li><li>Inventories: ${p.limits.workspaces}</li><li>${p.limits.ai_work_credits.toLocaleString('en-US')} AI credits/month</li></ul><p>All core wholesale workflows included.</p></article>`).join('');
fs.writeFileSync(path.join(destination,'pricing-preview.html'),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>StockChief wholesale pricing review</title><style>body{font:16px/1.6 system-ui;background:#f6f7fb;color:#202638;margin:0}main{max-width:1120px;margin:auto;padding:40px 24px}h1{font-size:42px;line-height:1.15;letter-spacing:-.04em}h2{font-size:23px}.plans{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}article{background:white;border:1px solid #dce0e9;border-radius:16px;padding:28px}.price{font-size:40px;font-weight:700;line-height:1.2}small{font-size:15px;font-weight:400}ul{padding-left:20px}.notice{padding:14px 18px;background:#fff3d6;border-radius:10px}@media(max-width:700px){.plans{grid-template-columns:1fr}h1{font-size:32px}}</style><main><p>STOCKCHIEF · WHOLESALE INVENTORY</p><h1>One inventory system.<br>Room for your business to grow.</h1><p>For packaging, hardware and other nonperishable B2B wholesalers.</p><p class="notice">Review proposal. These prices are not live, and this page cannot start a subscription.</p><section class="plans">${cards}</section><h2>Every plan runs the daily wholesale workflow</h2><p>${proposed.includedCore.join(' · ')}.</p><h2>Clear billing</h2><p>${proposed.annualTerms} ${proposed.aiTerms} Stock quantities and manual sales/purchase orders have no additional proposed transaction fee. Existing subscribers retain their purchased terms.</p><p>Prices are USD before applicable tax. Postage and merchant processing fees remain payable to the connected provider. Optional integrations depend on actual availability.</p></main></html>`);
console.log(JSON.stringify({status:proposed.status,preview:path.join(destination,'pricing-preview.html'),
 monthlyPrices:Object.values(proposed.plans).map(p=>({name:p.name,monthlyMinor:p.monthlyMinor,annualMinor:p.annualMinor})),
 scenarios:scenarios.length,worstContributionPercent:Math.min(...scenarios.map(s=>s.contributionPercent)),allReserveScenariosPositive:scenarios.every(s=>s.contributionMinor>0),annualEnvelopes},null,2));
