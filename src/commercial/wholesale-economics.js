'use strict';
const offer=require('./offers/wholesale-launch-2026-12-06'),previous=require('./approved-economics');
function scenario(planId,{annual=false,fraction=1,carry=false}={}){
 const plan=offer.plans[planId],old=require('./offers/approved-2026-11-02').plans[planId];
 const base=previous.scenario(planId,{annual,fraction,carry}),factor=plan.limits.ai_work_credits/old.limits.ai_work_credits;
 const revenueMinor=annual?plan.annualMinor/12:plan.monthlyMinor;
 const components={...base.components,aiMinor:base.components.aiMinor*factor,failureMinor:base.components.failureMinor*factor,
  stripeMinor:(annual?plan.annualMinor:plan.monthlyMinor)*.036/(annual?12:1)+35/(annual?12:1)};
 const costMinor=Object.values(components).reduce((a,b)=>a+b,0);
 return {planId,annual,fraction,carry,revenueMinor,components,costMinor,contributionMinor:revenueMinor-costMinor,
  contributionPercent:(revenueMinor-costMinor)/revenueMinor*100,carryFundingIsNewRevenue:false};
}
function annualEnvelope(planId){
 const plan=offer.plans[planId],full=scenario(planId,{annual:true}),peak=scenario(planId,{annual:true,carry:true});
 const carryLiabilityMinor=peak.costMinor-full.costMinor;
 const trialVariableMinor=offer.trial.providerBudgetMinor+full.components.incomingMinor+full.components.outgoingMinor+full.components.connectedMinor;
 const trialCostMinor=trialVariableMinor+(full.components.infrastructureMinor+full.components.supportMinor)*14/30;
 return {planId,revenueMinor:plan.annualMinor,costMinor:full.costMinor*12,contributionMinor:plan.annualMinor-full.costMinor*12,
  annualCreditsIssued:plan.limits.ai_work_credits*12,carryLiabilityMinor,peakMonthContributionMinor:peak.contributionMinor,
  trialCostMinor,contributionAfterOneFullUsageTrialMinor:plan.annualMinor-full.costMinor*12-trialCostMinor,
  note:'Carry uses previously issued, paid unused credits. It is a timing liability, never extra revenue or unlimited new credit issuance.'};
}
module.exports={scenario,annualEnvelope};
