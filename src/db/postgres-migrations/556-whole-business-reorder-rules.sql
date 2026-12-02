-- The low-stock count (Buy, Purchase orders, Reports) reads a business's
-- whole-business reorder rules, the ones with no location. Without this index
-- it read every rule of the business to find them: a million rules for a
-- million-SKU import, which gives each SKU a rule for its warehouse.
CREATE INDEX IF NOT EXISTS ix_reorder_policies_whole_business ON reorder_policies(workspace_id,sku_id) INCLUDE (reorder_point) WHERE location_id IS NULL;
