-- Home counts a business's SKUs that hold no stock without reading the SKU
-- table: active SKUs come from an index of active SKUs, and stock from the SKU
-- stock summary. An archived SKU that still holds stock has to be taken back
-- out of that count, and this small index lists a business's archived SKUs so
-- it can be found without reading every SKU row.
CREATE INDEX IF NOT EXISTS ix_skus_archived ON skus(workspace_id,id) WHERE is_active<>1;
