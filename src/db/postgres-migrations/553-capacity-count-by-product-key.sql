-- Counting a business's active SKUs joined each SKU to its product through a
-- business-wide product scan. Before PostgreSQL has sampled a freshly imported
-- catalogue it estimates one product, and the plan limit check that every
-- import runs then compared every SKU with every product: 50,000 SKUs x 5,000
-- products took 16-22 s, twice per import (125 million rows filtered). Each SKU
-- now looks up its own product by primary key alone, and the business and the
-- product's state are checked outside that lookup, so the count reads one key
-- per SKU whatever the statistics say. The result is unchanged.
CREATE OR REPLACE VIEW stockchief_runtime.inventory_capacity WITH(security_invoker=true) AS
 SELECT w.id AS workspace_id,
 (SELECT count(*) FROM skus s
   CROSS JOIN LATERAL (SELECT i.workspace_id,i.is_active FROM items i WHERE i.id=s.item_id OFFSET 0) i
   WHERE s.workspace_id=w.id AND s.is_active=1 AND i.workspace_id=w.id AND i.is_active=1) AS active_skus,
 (SELECT count(*) FROM items i WHERE i.workspace_id=w.id AND i.is_active=1) AS active_products
 FROM workspaces w;
