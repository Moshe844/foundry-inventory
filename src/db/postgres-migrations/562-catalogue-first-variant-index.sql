-- A batch refreshes the first variant of each affected product. Match both
-- the product filter and its ordering so a LIMIT 1 cannot sort the full
-- catalogue while PostgreSQL statistics catch up with an import. No rows,
-- plan limits, stock or valuation are changed.
CREATE INDEX IF NOT EXISTS ix_skus_workspace_item_position
 ON skus(workspace_id,item_id,position,id) INCLUDE(code);
