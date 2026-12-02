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
 // Keep whole-business rules separate from warehouse batches. A direct policy-to-stock
 // join chose 50,000 separate index probes on a cold multi-bin catalogue. Read each
 // warehouse's requested SKU batch once instead. Its key-array order is not used, so
 // whole-inventory batches avoid sorting every policy SKU.
 const whole=!scopeItems,positionColumns=onHand=>skuIdsOnly?'p.sku_id':`p.workspace_id,p.sku_id,p.location_id,p.reorder_point,p.target_stock,
 ${onHand}::numeric AS on_hand`;
 const warehousePolicies=whole?`SELECT p.location_id,array_agg(p.sku_id) AS sku_ids FROM reorder_policies p
 WHERE p.workspace_id=$1 AND p.reorder_point IS NOT NULL AND p.location_id IS NOT NULL
 AND p.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1)) GROUP BY p.location_id`
 :`SELECT location_id,array_agg(sku_id ORDER BY sku_id) AS sku_ids FROM eligible_policies
  WHERE location_id IS NOT NULL GROUP BY location_id`;
 const lowPositions=whole?`SELECT ${positionColumns('coalesce(stock.on_hand,0)')} FROM reorder_policies p
 LEFT JOIN local_stock stock ON stock.sku_id=p.sku_id AND stock.location_id=p.location_id
 WHERE p.workspace_id=$1 AND p.reorder_point IS NOT NULL AND p.location_id IS NOT NULL
 AND p.location_id=ANY(ARRAY(SELECT id FROM locations WHERE workspace_id=$1 AND is_active=1))
 AND coalesce(stock.on_hand,0)<=p.reorder_point
 UNION ALL
 SELECT ${positionColumns('coalesce(total.on_hand,0)')} FROM eligible_policies p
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
 local_stock AS MATERIALIZED(
 SELECT stock.sku_id,stock.location_id,stock.on_hand
 FROM(${warehousePolicies}) sites
 CROSS JOIN LATERAL(SELECT b.sku_id,b.location_id,b.on_hand FROM balances b
  WHERE b.workspace_id=$1 AND b.location_id=sites.location_id AND b.sku_id=ANY(sites.sku_ids) OFFSET 0) stock),
 low_positions AS MATERIALIZED(${lowPositions})
 ${skuIdsOnly?'SELECT DISTINCT sku_id FROM low_positions':`SELECT i.id AS record_id,s.code AS sku,concat_ws(' — ',i.name,nullif(s.variant_label,'')) AS product,coalesce(l.name,'Whole business') AS location,
 p.on_hand,p.reorder_point::numeric AS reorder_point,p.target_stock::numeric AS target_stock
 FROM low_positions p JOIN skus s ON s.workspace_id=p.workspace_id AND s.id=p.sku_id JOIN items i ON i.workspace_id=s.workspace_id AND i.id=s.item_id LEFT JOIN locations l ON l.workspace_id=p.workspace_id AND l.id=p.location_id
 WHERE s.is_active=1 AND i.is_active=1 AND (p.location_id IS NULL OR l.is_active=1)`}`;
}
module.exports={source};
