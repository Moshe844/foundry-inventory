'use strict';
const permissions=require('../actions/permissions'),{ValidationError}=require('../domain/errors'),money=require('../domain/currency');
// Products walked for one page before adding up the whole catalogue instead (tests lower it).
const limits={walk:5000};
// Totals are calculated before paging children. A large item's subtotal must
// never be the sum of only the first screen of its variants.
async function stockValue(db,ctx,actor,currency,{afterItem=null}={}){
 permissions.assertCan(actor,permissions.VIEW,'view stock value');
 if(afterItem!==null&&(typeof afterItem!=='string'||afterItem.length>160))throw new ValidationError('Choose a valid report page.');
 // A page of products is found by walking the business's products in order, each one adding
 // up only its own variants' stock and costs, until 26 hold something. Adding up every SKU
 // of the business first and then keeping 25 products took 3-5 s at a million SKUs.
 const positions=skuFilter=>`SELECT s.item_id,s.id AS sku_id,s.code,s.variant_label,p.units,c.costed,c.value,greatest(p.units-c.costed,0) AS missing
 FROM skus s
 CROSS JOIN LATERAL(SELECT coalesce(sum(on_hand),0)::numeric AS units FROM balances WHERE workspace_id=$1 AND sku_id=s.id) p
 CROSS JOIN LATERAL(SELECT coalesce(sum(quantity_units),0)::numeric AS costed,coalesce(sum(total_cost_minor),0)::bigint AS value
  FROM accounting_inventory_cost_balances WHERE workspace_id=$1 AND sku_id=s.id) c
 WHERE s.workspace_id=$1 AND ${skuFilter} AND (p.units<>0 OR c.costed<>0 OR c.value<>0)`;
 const measuredUnit=`CASE WHEN coalesce(i.quantity_precision,0)>0 THEN coalesce(nullif(i.unit_label,''),'measured') END`;
 const parentColumns=`item_id,name,base_code,measured_unit,sum(units)::numeric AS units,sum(costed)::numeric AS costed,sum(missing)::numeric AS missing,sum(value)::bigint AS value,count(*)::int AS variant_count`;
 const operation=async client=>{
  // The walk covers at most limits.walk products. This business's products are read first
  // (OFFSET 0) and then ordered, so the planner cannot walk every business's products by key
  // instead. A catalogue that holds stock in fewer of them than a page needs is added up
  // whole, as before.
  const walked=(await client.query(`SELECT i.id AS item_id,i.name,i.base_code,${measuredUnit} AS measured_unit,t.units,t.costed,t.missing,t.value,t.variant_count
   FROM (SELECT * FROM (SELECT id,name,base_code,quantity_precision,unit_label FROM items WHERE workspace_id=$1 AND ($2::text IS NULL OR id>$2) OFFSET 0) own
    ORDER BY id LIMIT ${limits.walk}) i
   CROSS JOIN LATERAL(SELECT ${parentColumns.replace('item_id,name,base_code,measured_unit,','')}
    FROM (${positions('s.item_id=i.id')}) v) t
   WHERE t.variant_count>0 ORDER BY i.id LIMIT 26`,[ctx.workspaceId,afterItem])).rows;
  const complete=walked.length===26||(await client.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM items WHERE workspace_id=$1 AND ($2::text IS NULL OR id>$2) LIMIT ${limits.walk+1}) remaining`,[ctx.workspaceId,afterItem])).rows[0].n<=limits.walk;
  const all=complete?walked:(await client.query(`WITH physical AS(SELECT sku_id,sum(on_hand)::numeric AS units FROM balances WHERE workspace_id=$1 GROUP BY sku_id),
 costs AS(SELECT sku_id,sum(quantity_units)::numeric AS costed,sum(total_cost_minor)::bigint AS value FROM accounting_inventory_cost_balances WHERE workspace_id=$1 GROUP BY sku_id),
 positions AS(SELECT i.id AS item_id,i.name,i.base_code,${measuredUnit} AS measured_unit,s.id AS sku_id,coalesce(p.units,0) AS units,coalesce(c.costed,0) AS costed,coalesce(c.value,0) AS value,
 greatest(coalesce(p.units,0)-coalesce(c.costed,0),0) AS missing
 FROM skus s JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id LEFT JOIN physical p ON p.sku_id=s.id LEFT JOIN costs c ON c.sku_id=s.id
 WHERE s.workspace_id=$1 AND (coalesce(p.units,0)<>0 OR coalesce(c.costed,0)<>0 OR coalesce(c.value,0)<>0))
 SELECT ${parentColumns} FROM positions WHERE ($2::text IS NULL OR item_id>$2) GROUP BY item_id,name,base_code,measured_unit ORDER BY item_id LIMIT 26`,[ctx.workspaceId,afterItem])).rows;
  const parents=all.slice(0,25),children=parents.length?(await client.query(`SELECT * FROM(SELECT v.item_id,i.name,i.base_code,${measuredUnit} AS measured_unit,
    v.sku_id,v.code,v.variant_label,v.units,v.costed,v.value,v.missing,row_number() OVER(PARTITION BY v.item_id ORDER BY lower(v.variant_label),v.code,v.sku_id) AS child_position
   FROM (${positions('s.item_id=ANY($2::text[])')}) v JOIN items i ON i.workspace_id=$1 AND i.id=v.item_id) bounded
   WHERE child_position<=100 ORDER BY item_id,child_position`,[ctx.workspaceId,parents.map(r=>r.item_id)])).rows:[];
  const format=row=>{if(!Number.isSafeInteger(Number(row.value)))throw new ValidationError('This stock value exceeds the supported exact money range.');return {...row,valueLabel:money.format(Number(row.value),currency)};};
  return {items:parents.map(row=>({...format(row),variants:children.filter(c=>c.item_id===row.item_id).map(format)})),hasMore:all.length>25,nextAfterItem:parents.at(-1)?.item_id||null,currency};
 };
 return db.transaction(operation,{isolation:'REPEATABLE READ',readOnly:true,statementTimeoutMs:10000,lockTimeoutMs:2000});
}
module.exports={stockValue,limits};
