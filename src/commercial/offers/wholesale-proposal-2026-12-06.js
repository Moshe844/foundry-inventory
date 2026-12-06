'use strict';
// Review candidate only. No catalog, Stripe product, subscription or grant reads
// this module. A new approved version must be published before customers buy it.
const prior=require('./approved-2026-11-02');
const id='wholesale-proposal-2026-12-06';
const changes={
 starter:{name:'Starter',monthlyMinor:14900,annualMinor:149000,skus:5000,aiCredits:1000},
 growth:{name:'Growth',monthlyMinor:34900,annualMinor:349000,skus:50000,aiCredits:3000},
 pro:{name:'Scale',monthlyMinor:69900,annualMinor:699000,skus:250000,aiCredits:6000},
};
const plans=Object.fromEntries(Object.entries(changes).map(([key,change])=>[key,{
 ...prior.plans[key],name:change.name,monthlyMinor:change.monthlyMinor,annualMinor:change.annualMinor,
 limits:{...prior.plans[key].limits,products:change.skus,active_skus:change.skus,ai_work_credits:change.aiCredits},
 capabilities:[...new Set([...prior.plans[key].capabilities,'warehouse.advanced'])],
}]));
function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
module.exports=freeze({id,status:'PROPOSED_NOT_LIVE',currency:'USD',plans,
 annualTerms:'Annual payment equals ten monthly payments; billed once per year.',
 existingCustomers:'Retain their purchased price, entitlement snapshot and accepted credits. No automatic migration.',
 includedCore:['Products and SKUs','Cases, boxes, packs and pallets','Warehouses, bins and barcode workflows',
  'Purchase orders and partial receiving','Customer orders, reservations and fulfillment','Customer and supplier returns',
  'Transfers and counts','Stock valuation and profitability reports','CSV and Excel imports/exports','Team permissions and audit history'],
 aiTerms:'Included monthly AI credits; extra prepaid usage requires an explicit purchase. No unlimited AI promise.',
});
