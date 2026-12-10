-- A newly populated catalogue can have stale statistics. Selecting its first
-- variant from all SKUs after each insert can choose a catalogue-wide scan.
-- Insert batches now compare only their own first variant with the locked
-- existing summary. Deletion/update repair and all count deltas are unchanged.
CREATE OR REPLACE FUNCTION stockchief_sku_rollup_batch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected jsonb;
BEGIN
 IF TG_OP='INSERT' THEN
  SELECT jsonb_agg(to_jsonb(d)) INTO affected FROM(
   SELECT workspace_id,item_id,count(*)::bigint delta FROM new_skus GROUP BY workspace_id,item_id)d;
 ELSIF TG_OP='DELETE' THEN
  SELECT jsonb_agg(to_jsonb(d)) INTO affected FROM(
   SELECT workspace_id,item_id,-count(*)::bigint delta FROM old_skus GROUP BY workspace_id,item_id)d;
 ELSE
  SELECT jsonb_agg(to_jsonb(d)) INTO affected FROM(
   SELECT workspace_id,item_id,sum(delta)::bigint delta FROM(
    SELECT workspace_id,item_id,1 delta FROM new_skus UNION ALL
    SELECT workspace_id,item_id,-1 delta FROM old_skus) changes GROUP BY workspace_id,item_id)d;
 END IF;
 IF affected IS NULL THEN RETURN NULL; END IF;
 -- Repair a missing projection from its canonical pre-statement population.
 -- Normal item creation already installed the zero-count parent projection.
 WITH missing AS MATERIALIZED(
  SELECT d.workspace_id,d.item_id,d.delta
  FROM jsonb_to_recordset(affected)d(workspace_id text,item_id text,delta bigint)
  JOIN items i ON i.workspace_id=d.workspace_id AND i.id=d.item_id
  WHERE NOT EXISTS(SELECT 1 FROM item_catalog_rollups r WHERE r.workspace_id=d.workspace_id AND r.item_id=d.item_id)
 )
 INSERT INTO item_catalog_rollups(workspace_id,item_id,sku_count,updated_at,first_sku_id,first_sku_code,first_sku_position)
 SELECT d.workspace_id,d.item_id,(SELECT count(*) FROM skus s WHERE s.workspace_id=d.workspace_id AND s.item_id=d.item_id)-d.delta,
  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),s.id,s.code,s.position
 FROM missing d
 LEFT JOIN LATERAL(SELECT id,code,position FROM skus s WHERE s.workspace_id=d.workspace_id AND s.item_id=d.item_id
  ORDER BY position,id LIMIT 1)s ON true
 ORDER BY d.workspace_id,d.item_id ON CONFLICT(item_id) DO NOTHING;
 -- Serialize only the affected parent summaries. Counts use atomic deltas;
 -- a concurrent writer cannot overwrite another transaction's inserted SKUs.
 PERFORM r.item_id FROM item_catalog_rollups r
 JOIN jsonb_to_recordset(affected)d(workspace_id text,item_id text,delta bigint)
  ON r.workspace_id=d.workspace_id AND r.item_id=d.item_id
 ORDER BY r.workspace_id,r.item_id FOR UPDATE OF r;
 UPDATE item_catalog_rollups r SET sku_count=r.sku_count+d.delta,
  updated_at=to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
 FROM jsonb_to_recordset(affected)d(workspace_id text,item_id text,delta bigint)
 WHERE r.workspace_id=d.workspace_id AND r.item_id=d.item_id;
 IF TG_OP='INSERT' THEN
  -- The smallest existing variant is already locked in the parent summary.
  -- Only a newly inserted variant can precede it; inspect this batch alone.
  UPDATE item_catalog_rollups r SET first_sku_id=s.id,first_sku_code=s.code,first_sku_position=s.position
  FROM (SELECT DISTINCT ON(workspace_id,item_id) workspace_id,item_id,id,code,position
    FROM new_skus ORDER BY workspace_id,item_id,position,id)s
  WHERE r.workspace_id=s.workspace_id AND r.item_id=s.item_id
   AND (r.first_sku_id IS NULL OR (s.position,s.id)<(r.first_sku_position,r.first_sku_id));
 ELSE
 UPDATE item_catalog_rollups r SET first_sku_id=s.id,first_sku_code=s.code,first_sku_position=s.position
 FROM jsonb_to_recordset(affected)d(workspace_id text,item_id text,delta bigint)
 LEFT JOIN LATERAL(SELECT id,code,position FROM skus s WHERE s.workspace_id=d.workspace_id AND s.item_id=d.item_id
  ORDER BY position,id LIMIT 1)s ON true
 WHERE r.workspace_id=d.workspace_id AND r.item_id=d.item_id;
 END IF;
 RETURN NULL;
END $$;
