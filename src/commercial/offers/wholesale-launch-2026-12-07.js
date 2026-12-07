'use strict';
// Prospective launch revision. Never edit the December 6 purchased snapshots.
const previous=require('./wholesale-launch-2026-12-06');
const id='wholesale-launch-2026-12-07';
const credits={starter:500,growth:1500,pro:2500};
const plans=Object.fromEntries(Object.entries(previous.plans).map(([key,plan])=>[key,{
 ...plan,limits:{...plan.limits,ai_work_credits:credits[key]},
}]));
function configuration(planId,prior={}){return {...previous.configuration(planId,prior),wholesaleOfferId:id,
 providerCostCeilingsMinor:{...prior.providerCostCeilingsMinor,ai:Math.round(credits[planId]*1.5*1.1)}};}
function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
module.exports=freeze({...previous,id,status:'PROPOSED_FOR_PUBLICATION',plans,configuration,
 aiTerms:'A standard inventory question uses 20 AI credits; an import mapping uses 100. Longer AI work shows its credit allowance before approval. Buy additional prepaid credits when needed. Manual inventory operations do not use AI credits.'});
