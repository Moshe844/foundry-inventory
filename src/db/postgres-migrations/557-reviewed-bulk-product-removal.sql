-- Preserve completed bulk review receipts and reuse canonical product removal.
ALTER TABLE catalog_bulk_reviews DROP CONSTRAINT catalog_bulk_reviews_kind_check;
ALTER TABLE catalog_bulk_reviews ADD CONSTRAINT catalog_bulk_reviews_kind_check
 CHECK(kind IN ('archive','restore','price','cost','reorder','remove'));
ALTER TABLE catalog_bulk_reviews ADD COLUMN result JSONB;
