'use strict';
// A reserve scenario, not realized profit or a promise about customer behaviour.
const offer=require('../src/commercial/offers/wholesale-launch-2026-12-07');
const economics=require('../src/commercial/wholesale-economics');
function review(){
 const plans=Object.entries(offer.plans).map(([id,p])=>{
  const annual=economics.annualEnvelope(id),monthly=economics.scenario(id);
  const annualAfterTrialPercent=annual.contributionAfterOneFullUsageTrialMinor/annual.revenueMinor*100;
  if(annualAfterTrialPercent<30)throw Error(id+' does not meet the 30% full-usage annual contribution floor after one trial.');
  return {id,name:p.name,monthlyPriceMinor:p.monthlyMinor,annualPriceMinor:p.annualMinor,aiCredits:p.limits.ai_work_credits,
   monthlyContributionMinor:monthly.contributionMinor,monthlyContributionPercent:monthly.contributionPercent,
   annualAfterTrialPercent,...annual};
 });
 const packs=[[500,2900],[2500,14900],[10000,59900]].map(([units,amountMinor])=>{
  const providerBudgetMinor=units*1.65,paymentReserveMinor=amountMinor*.036+35;
  const contributionMinor=amountMinor-providerBudgetMinor-paymentReserveMinor;
  if(providerBudgetMinor>amountMinor*.30||contributionMinor/amountMinor<.65)throw Error('Unsafe pack economics.');
  return {units,amountMinor,providerBudgetMinor,paymentReserveMinor,contributionMinor,contributionPercent:contributionMinor/amountMinor*100};
 });
 return {offerId:offer.id,qualification:'CONSERVATIVE_RESERVE_MODEL_NOT_REALIZED_PROFIT',minimumAnnualAfterTrialContributionPercent:30,
  assumptions:['100% of issued included AI and communication allowances used','AI reserve 1.5 cents per credit plus 10% failed-call reserve','Payment reserve 3.6% plus $0.35; annual fee amortized','Existing per-tier infrastructure and support reserves retained','One fully used 14-day trial allocated per annual subscriber','Carry funded by previously issued unused paid credits; no extra issuance'],
  limitations:['Infrastructure allocations require enough paying customers to cover shared fixed costs','Sales, acquisition, tax, exceptional refunds and unmeasured support are excluded','No maximum-concurrency production capacity certification or complete current provider invoice allocation'],plans,packs};
}
if(require.main===module)console.log(JSON.stringify(review(),null,2));
module.exports={review};
