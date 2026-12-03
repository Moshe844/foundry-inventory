'use strict';
// Report exports need the full inventory. List-page badges need only the
// visible items, before stock positions and totals are materialized.
function source({scopeItems=false,skuIdsOnly=false,probeItems=false}={}){
 if(typeof scopeItems!=='boolean'||typeof skuIdsOnly!=='boolean'||typeof probeItems!=='boolean'||probeItems&&!scopeItems)throw new TypeError('Choose fixed item and identity scopes; direct probes need an item scope.');
 const selected=scopeItems?'selected_skus AS MATERIALIZED(SELECT id FROM skus WHERE workspace_id=$1 AND item_id=ANY($2::text[])),':'';
 // A product's own SKUs probe their policies and stock by key. Right after an
 // import the planner still believes these tables are empty and joined each
 // SKU to a scan of every policy: ten seconds for one 2,100-variant product.
 // A general item scope may contain the entire catalogue. Keep its set-based
 // scan; callers rendering one product explicitly choose the direct probes.
 const policySource=probeItems?'selected_skus selected CROSS JOIN LATERAL(SELECT * FROM reorder_policies WHERE workspace_id=$1 AND sku_id=selected.id OFFSET 0) p':'reorder_policies p'+(scopeItems?' JOIN selected_skus selected ON selected.id=p.sku_id':'');
 const stockSource=probeItems?'selected_skus selected CROSS JOIN LATERAL(SELECT sku_id,location_id,on_hand,workspace_id FROM balances WHERE workspace_id=$1 AND sku_id=selected.id OFFSET 0) b':'balances b';
 const stockScope=scopeItems&&!probeItems?'AND b.sku_id IN(SELECT id FROM selected_skus)':'';
 const totals=scopeItems?'SELECT sku_id,sum(on_hand) AS on_hand FROM stock_positions GROUP BY sku_id':`SELECT total.sku_id,total.quantity-coalesce(inactive.on_hand,0) AS on_hand
 FROM (${require('../projections/postgres-sku-stock').source()}) total
 LEFT JOIN(SELECT b.sku_id,sum(b.on_hand) AS on_hand FROM balances b
  WHERE b.workspace_id=$1 AND EXISTS(SELECT 1 FROM locations WHERE workspace_id=$1 AND is_active<>1)
  AND b.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active<>1)) GROUP BY b.sku_id) inactive ON inactive.sku_id=total.sku_id
 WHERE EXISTS(SELECT 1 FROM eligible_policies WHERE location_id IS NULL)`;
 // Warehouse arrays are membership sets. A full-inventory read need not sort every
 // policy SKU before the bounded stock lookup. Retain the established join shape
 // and scoped-query SQL; cold catalogues require one stock batch per warehouse.
 //
 // The whole inventory reads each ruled warehouse's positions as one indexed range
 // instead of probing a list of every ruled SKU: a million-SKU import gives every SKU
 // a warehouse rule, and building and probing that list took most of the 5-11 s
 // report. Warehouse and whole-business rules are then read apart, so the million
 // warehouse rules are not hashed against whole-business totals they never use.
 //
 // Warehouse rules meet that range through a FULL JOIN. A full join can only be
 // hashed or merged, so each side is read exactly once whatever the statistics say:
 // a freshly imported rule table cannot turn it into a stock probe per rule. The
 // CASE filter drops stock that has no rule without letting the planner reduce the
 // join to a left join, and it still runs inside parallel workers. This replaces
 // writing every ruled position to an intermediate table first, which cost 3-4 s at
 // a million SKUs. Without any warehouse rule the stock range is never read.
 const whole=!scopeItems,positionColumns=onHand=>skuIdsOnly?'p.sku_id':`p.workspace_id,p.sku_id,p.location_id,p.reorder_point,p.target_stock,
 ${onHand}::numeric AS on_hand`;
 const activeSites='ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1)';
 const ruledSites=`SELECT DISTINCT location_id FROM reorder_policies
 WHERE workspace_id=$1 AND reorder_point IS NOT NULL AND location_id=ANY(${activeSites})`;
 const localStock=whole?`SELECT b.sku_id,b.location_id,b.on_hand FROM balances b
 WHERE b.workspace_id=$1 AND b.location_id=ANY(ARRAY(SELECT location_id FROM ruled_sites))
 AND EXISTS(SELECT 1 FROM ruled_sites)`
 :`SELECT stock.sku_id,stock.location_id,stock.on_hand
 FROM(SELECT location_id,array_agg(sku_id${scopeItems?' ORDER BY sku_id':''}) AS sku_ids FROM eligible_policies
  WHERE location_id IS NOT NULL GROUP BY location_id) sites
 CROSS JOIN LATERAL(SELECT b.sku_id,b.location_id,b.on_hand FROM balances b
  WHERE b.workspace_id=$1 AND b.location_id=sites.location_id AND b.sku_id=ANY(sites.sku_ids) OFFSET 0) stock`;
 const lowPositions=whole?`SELECT ${positionColumns('coalesce(stock.on_hand,0)')}
 FROM (SELECT workspace_id,sku_id,location_id,reorder_point,target_stock FROM reorder_policies
  WHERE workspace_id=$1 AND reorder_point IS NOT NULL AND location_id=ANY(${activeSites})) p
 FULL JOIN (${localStock}) stock ON stock.sku_id=p.sku_id AND stock.location_id=p.location_id
 WHERE CASE WHEN p.sku_id IS NULL THEN false ELSE coalesce(stock.on_hand,0)<=p.reorder_point END
 UNION ALL
 SELECT ${positionColumns('coalesce(total.on_hand,0)')}
 FROM eligible_policies p
 LEFT JOIN stock_totals total ON total.sku_id=p.sku_id
 WHERE coalesce(total.on_hand,0)<=p.reorder_point`
 :`SELECT ${positionColumns('coalesce(CASE WHEN p.location_id IS NULL THEN total.on_hand ELSE stock.on_hand END,0)')}
 FROM eligible_policies p
 LEFT JOIN local_stock stock ON stock.sku_id=p.sku_id AND stock.location_id=p.location_id
 LEFT JOIN stock_totals total ON total.sku_id=p.sku_id
 WHERE coalesce(CASE WHEN p.location_id IS NULL THEN total.on_hand ELSE stock.on_hand END,0)<=p.reorder_point`;
 return `WITH ${selected}eligible_policies AS MATERIALIZED(
 SELECT ${skuIdsOnly?'':'p.workspace_id,'}p.sku_id,p.location_id,p.reorder_point${skuIdsOnly?'':',p.target_stock'} FROM ${policySource}
 WHERE p.workspace_id=$1 AND p.reorder_point IS NOT NULL
 ${whole?'AND p.location_id IS NULL':skuIdsOnly?'AND (p.location_id IS NULL OR p.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1)))':''}),
 stock_positions AS NOT MATERIALIZED(
 SELECT b.sku_id,b.location_id,b.on_hand FROM ${stockSource}
 WHERE b.workspace_id=$1 AND b.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1))
 ${stockScope}
 AND EXISTS(SELECT 1 FROM eligible_policies WHERE location_id IS NULL)
 ),stock_totals AS MATERIALIZED(${totals}),
 ${whole?`ruled_sites AS MATERIALIZED(${ruledSites}),`:`local_stock AS MATERIALIZED(${localStock}),`}
 low_positions AS MATERIALIZED(${lowPositions})
 ${skuIdsOnly?'SELECT DISTINCT sku_id FROM low_positions':`SELECT i.id AS record_id,s.code AS sku,concat_ws(' — ',i.name,nullif(s.variant_label,'')) AS product,coalesce(l.name,'Whole business') AS location,
 p.on_hand,p.reorder_point::numeric AS reorder_point,p.target_stock::numeric AS target_stock
 FROM low_positions p JOIN skus s ON s.workspace_id=p.workspace_id AND s.id=p.sku_id JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id LEFT JOIN locations l ON l.workspace_id=p.workspace_id AND l.id=p.location_id
 WHERE s.is_active=1 AND i.is_active=1 AND (p.location_id IS NULL OR l.is_active=1)`}`;
}
module.exports={source};
