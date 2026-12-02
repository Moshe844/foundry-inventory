'use strict';

// Explain the buying decision using only capabilities in the displayed contract.
// This is presentation; it never grants access or changes a plan or price.
const FIT={
 starter:{audience:'For a small team running day-to-day stock and orders.',decision:'Choose Starter when you need the core workflow with a smaller team and you approve the work.',outcomes:[
  ['inventory.core','Know what stock is available and follow its movements.'],
  ['purchasing.core','Keep purchase orders, suppliers and receiving together.'],
  ['sales_orders.core','Carry customer orders through to invoices.']]},
 growth:{audience:'For a growing team coordinating purchasing, stock and orders.',decision:'Choose Growth when several people need clear responsibilities, purchasing limits and better planning.',outcomes:[
  ['authority.advanced','Give people defined roles and purchase approval limits.'],
  ['planning.transfer_before_buy','Review stock you can transfer before buying more.'],
  ['reports.advanced','Compare reports and review planning scenarios.']]},
 pro:{audience:'For a larger operation with more capacity and approved automatic work.',decision:'Choose Pro when you need its larger allowances and want eligible repeat work handled within rules you approve.',outcomes:[
  ['automation.purchasing','Permit eligible purchasing within your approved limits.'],
  ['automation.transfers','Permit eligible transfers within your approved limits.'],
  ['migration.assisted','Request help with onboarding, imports and migration.']]},
 enterprise:{audience:'For workflows, capacity and service agreed with your business.',decision:'Discuss your systems, data volumes and workflow before agreeing a custom scope.',outcomes:[
  ['connections.custom_api','Agree the mappings and qualification for custom connections.']]}
};

function presentation(plan){
 const copy=FIT[plan.id]||FIT.enterprise;
 const available=new Set((plan.features||[]).map(feature=>feature.capability));
 return {audience:copy.audience,decision:copy.decision,
  outcomes:copy.outcomes.filter(([capability])=>available.has(capability))
   .map(([capability,text])=>({capability,text}))};
}
module.exports={presentation};
