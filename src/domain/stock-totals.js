'use strict';
// One answer to "how much stock do we hold", for every page and for Ask.
//
// Products counted in whole units (pieces, pairs, boxes) add into one total of
// units. Products measured in kilograms, metres or litres are never added to
// them (3.75 kg is not 3.75 more pairs): each measured unit keeps its own
// total. Every stock-holding status is included; archiving a product writes its
// stock off, so an archived product normally holds none.
//
// The totals read the per-product, per-location rollup that a trigger keeps
// equal to the stock positions, so a business-wide total reads one row per
// product and location instead of every variant.
//
// Counted units are the business's whole rollup total less its measured
// products. The whole total reads no product at all; only measured products
// are looked up, found through their own index (most businesses have few or
// none). Reading every row's product by its key, to tell counted from measured,
// took 2 s for a 200,000-product business on live. Neither part joins the
// rollup to every product: as such a join, a business that PostgreSQL had not
// sampled yet (one being imported) was estimated at one product and every
// product was read once per row (30 s on the home page).
const MEASURED='coalesce(i.quantity_precision,0)>0';

// A JSON value {units, measured:[{unit, quantity}]} for one business, or for one
// location of it. The arguments are SQL expressions (a parameter or a column).
function totalsSql(workspace,location=null){
  const atLocation=location?` AND r.location_id=${location}`:'';
  return `(SELECT jsonb_build_object('units',coalesce(whole.quantity,0)-coalesce(measured.quantity,0),
      'measured',coalesce(measured.list,'[]'::jsonb))
    FROM (SELECT sum(r.on_hand) AS quantity FROM item_location_balances r WHERE r.workspace_id=${workspace}${atLocation}) whole,
    (SELECT sum(t.quantity) AS quantity,
        jsonb_agg(jsonb_build_object('unit',t.unit,'quantity',t.quantity) ORDER BY t.unit) FILTER(WHERE t.quantity<>0) AS list
      FROM (SELECT coalesce(nullif(i.unit_label,''),'measured') AS unit,sum(r.on_hand) AS quantity
        FROM items i JOIN item_location_balances r ON r.item_id=i.id AND r.workspace_id=i.workspace_id${atLocation}
        WHERE i.workspace_id=${workspace} AND i.quantity_precision>0 GROUP BY 1) t) measured)`;
}

function read(value){
  const totals=typeof value==='string'?JSON.parse(value):value||{};
  return {units:Number(totals.units)||0,measured:(totals.measured||[]).map(m=>({unit:String(m.unit),quantity:Number(m.quantity)}))};
}

async function forBusiness(database,workspaceId){
  return read((await database.query(`SELECT ${totalsSql('$1')} AS totals`,[workspaceId])).rows[0].totals);
}

// "3.75 kg, 12 m" for the measured part, in the order the totals list them.
function measuredText(measured){
  const qty=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});
  return (measured||[]).map(m=>`${qty.format(m.quantity)} ${m.unit}`).join(', ');
}

// Measured amounts listed per position or group, added up per unit.
function byUnit(entries){
  const totals=new Map();
  for(const entry of entries||[]){const quantity=Number(entry.quantity);if(!quantity)continue;totals.set(String(entry.unit),(totals.get(String(entry.unit))||0)+quantity);}
  return [...totals].sort(([a],[b])=>a.localeCompare(b)).map(([unit,quantity])=>({unit,quantity:Math.round(quantity*1e6)/1e6}));
}

// "22 units and 1.25 kg": stock still without a recorded cost, counted and
// measured apart. missingCostUnits stays the any-missing signal callers test;
// a summary saved before the split is shown as it was.
function missingCostText(coverage){
  const {unitCount}=require('../lib/units');
  if(!coverage)return '';
  const measured=coverage.missingCostMeasured||[];
  const counted=coverage.missingCostCounted!=null?Number(coverage.missingCostCounted):measured.length?0:Number(coverage.missingCostUnits)||0;
  const parts=[];
  if(counted)parts.push(unitCount(counted,'unit'));
  if(measured.length)parts.push(measuredText(measured));
  return parts.join(' and ')||unitCount(Number(coverage.missingCostUnits)||0,'unit');
}

module.exports={MEASURED,totalsSql,read,forBusiness,measuredText,byUnit,missingCostText};
