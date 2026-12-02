'use strict';
// The Stock value card on Reports: the business's book value and its twelve
// biggest SKU values for the chart. These are the numbers the inventory_valuation
// report gives grouped by SKU (largest first, then SKU code, with the
// whole-population total). That report labels and groups every SKU to keep
// twelve, which took 3.3 s on live for a million-SKU business, on every first
// load of Reports.
//
// Only SKUs whose value reaches the twelfth largest are labelled and ranked.
// Equal values are all kept, so the SKU-code order among them is unchanged.
// The total sums the same per-SKU values without labelling them. Every
// summarized SKU exists in this business: summaries are built from its cost
// balances, which cannot outlive their SKU, and changed SKUs are read live.
const summaries=require('../projections/postgres-cost-summaries');
const CHART_ROWS=12;

function rankedSql(){const source=summaries.source();return `WITH edge AS MATERIALIZED (
  SELECT c.total_cost_minor FROM (${source}) c ORDER BY c.total_cost_minor DESC LIMIT 1 OFFSET $2::int-1
 ), reaching AS MATERIALIZED (
  SELECT c.sku_id,c.total_cost_minor FROM (${source}) c
  WHERE c.total_cost_minor>=coalesce((SELECT total_cost_minor FROM edge),'-Infinity'::numeric)
 ) SELECT s.code AS sku,r.total_cost_minor AS total FROM reaching r
 CROSS JOIN LATERAL(SELECT code FROM skus WHERE workspace_id=$1 AND id=r.sku_id LIMIT 1) s
 ORDER BY r.total_cost_minor DESC,s.code LIMIT $2`;}
function totalSql(){return `SELECT sum(c.total_cost_minor) AS total FROM (${summaries.source()}) c`;}

// {rows:[{sku,total}], overall:{value}} in the shape reports.run gives the card.
async function trend(db,workspaceId,currency,{rows:limit=CHART_ROWS}={}){
  return db.transaction(async client=>{
    // The report reads book values only in the business's base currency.
    const books=(await client.query('SELECT 1 FROM accounting_settings WHERE workspace_id=$1 AND enabled=1 AND base_currency=$2',[workspaceId,currency])).rows[0];
    if(!books)return {rows:[],overall:{value:null}};
    const rows=(await client.query(rankedSql(),[workspaceId,limit])).rows;
    const value=rows.length?(await client.query(totalSql(),[workspaceId])).rows[0].total:null;
    return {rows,overall:{value}};
  },{isolation:'REPEATABLE READ',readOnly:true,statementTimeoutMs:10000,lockTimeoutMs:2000,jit:false});
}

module.exports={trend,rankedSql,totalSql,CHART_ROWS};
