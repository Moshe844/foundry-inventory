'use strict';
// Approved launch offer. Historical offers, subscriptions and paid grants keep
// their original snapshots. Internal `pro` remains the Scale plan identifier.
const prior=require('./approved-2026-11-02');
const id='wholesale-launch-2026-12-06';
const changes={
 starter:{name:'Starter',outcome:'Run your first wholesale inventory with a small team.',monthlyMinor:9900,annualMinor:99000,skus:5000,aiCredits:1000},
 growth:{name:'Growth',outcome:'Coordinate more products, people and warehouses.',monthlyMinor:24900,annualMinor:249000,skus:50000,aiCredits:3000},
 pro:{name:'Scale',outcome:'Manage larger catalogs and distribution operations.',monthlyMinor:49900,annualMinor:499000,skus:250000,aiCredits:6000},
};
const essential=['identity.core','workspace.core','inventory.core','inventory.multi_location','inventory.counts',
 'inventory.transfers','purchasing.core','purchasing.suppliers','receiving.core','sales_orders.core','fulfillment.core',
 'returns.core','accounting.core','accounting.reports','imports.spreadsheet','planning.basic','operations.alerts','warehouse.advanced'];
const plans=Object.fromEntries(Object.entries(changes).map(([key,c])=>[key,{
 ...prior.plans[key],name:c.name,outcome:c.outcome,monthlyMinor:c.monthlyMinor,annualMinor:c.annualMinor,
 limits:{...prior.plans[key].limits,products:c.skus,active_skus:c.skus,ai_work_credits:c.aiCredits},
 capabilities:[...new Set([...prior.plans[key].capabilities,...essential])],
}]));
const trial={days:14,aiCredits:500,providerBudgetMinor:825,requiresCard:false,autoConverts:false};
function configuration(planId,previous={}){return {...previous,
 // Retain the completed agent credit/operation semantics and integrations.
 offerId:'agent-v3',wholesaleOfferId:id,publicName:plans[planId].name,
 locationAccounting:'sites_and_sublocations',trial,
 providerCostReserves:prior.configuration(planId).providerCostReserves,
 providerCostCeilingsMinor:{...previous.providerCostCeilingsMinor,ai:Math.round(plans[planId].limits.ai_work_credits*1.5*1.1)},
};}
function freeze(v){if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
module.exports=freeze({id,status:'USER_APPROVED',currency:'USD',plans,essential,trial,configuration,
 annualTerms:'Annual payment equals ten monthly payments; billed once per year.',
 includedCore:['Products and SKUs','Cases, boxes, packs and pallets','Warehouses, bins and barcode workflows',
 'Purchase orders and partial receiving','Sales orders, reservations and fulfillment','Customer and supplier returns',
 'Transfers and counts','Stock valuation and profitability reports','CSV and Excel imports/exports','Team permissions and audit history'],
 aiTerms:'A standard inventory question uses 20 AI credits; an import mapping uses 100. Longer AI work shows its credit allowance before approval. Extra usage requires an explicit prepaid purchase. Manual inventory operations do not use AI credits.',
});
