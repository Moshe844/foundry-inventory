'use strict';
function source(){return `WITH sku_stock_ready AS MATERIALIZED(SELECT coalesce((SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1),false) ready),
 sku_stock_deltas AS MATERIALIZED(
  SELECT sku_id,sum(quantity_delta)::numeric quantity FROM stockchief_runtime.sku_stock_pending
  WHERE workspace_id=$1 AND (SELECT ready FROM sku_stock_ready) GROUP BY sku_id)
 SELECT s.sku_id,(s.on_hand+coalesce(p.quantity,0))::numeric quantity
 FROM stockchief_runtime.sku_stock_totals s LEFT JOIN sku_stock_deltas p ON p.sku_id=s.sku_id
 WHERE s.workspace_id=$1 AND (SELECT ready FROM sku_stock_ready)
 UNION ALL SELECT p.sku_id,p.quantity FROM sku_stock_deltas p
 WHERE (SELECT ready FROM sku_stock_ready) AND NOT EXISTS(
  SELECT 1 FROM stockchief_runtime.sku_stock_totals s WHERE s.workspace_id=$1 AND s.sku_id=p.sku_id)
 UNION ALL SELECT b.sku_id,sum(b.on_hand)::numeric quantity FROM balances b
 WHERE b.workspace_id=$1 AND NOT(SELECT ready FROM sku_stock_ready) GROUP BY b.sku_id`;}
// A business's active SKUs ($1), and how many of them hold no stock (zero or
// below), with the same quantities as source(). Joining every SKU row to its
// total took 1.8 s on Home for a 1,000,000-SKU business on live: it read the
// whole SKU table (1.5 GB, shared by every business) only to learn which SKUs
// are active. These counts read no SKU row and join nothing per SKU:
// - active SKUs are counted from an index of active SKUs;
// - SKUs holding stock are counted from the summary's own index, corrected by
//   the SKUs with queued changes (few, once the summary is current);
// - an archived SKU still holding stock is taken back out of that count. They
//   are listed by their own small index and looked up one by one.
// Stock above zero always has its SKU: positions are removed with their SKU,
// and that removal is queued like any other change.
function skuCounts(){return `WITH sku_stock_ready AS MATERIALIZED(SELECT coalesce((SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1),false) ready),
 sku_stock_deltas AS MATERIALIZED(
  SELECT sku_id,sum(quantity_delta)::numeric quantity FROM stockchief_runtime.sku_stock_pending
  WHERE workspace_id=$1 AND (SELECT ready FROM sku_stock_ready) GROUP BY sku_id),
 active AS MATERIALIZED(SELECT count(*) n FROM skus WHERE workspace_id=$1 AND is_active=1),
 stocked AS MATERIALIZED(SELECT CASE WHEN (SELECT ready FROM sku_stock_ready) THEN
   (SELECT count(*) FROM stockchief_runtime.sku_stock_totals t WHERE t.workspace_id=$1 AND t.on_hand>0)
   +(SELECT coalesce(sum((coalesce(t.on_hand,0)+p.quantity>0)::int-(coalesce(t.on_hand,0)>0)::int),0) FROM sku_stock_deltas p
     LEFT JOIN stockchief_runtime.sku_stock_totals t ON t.workspace_id=$1 AND t.sku_id=p.sku_id)
  ELSE (SELECT count(*) FROM (SELECT 1 FROM balances b WHERE b.workspace_id=$1 GROUP BY b.sku_id HAVING sum(b.on_hand)>0) b) END n),
 archived_stocked AS MATERIALIZED(SELECT count(*) n FROM skus s WHERE s.workspace_id=$1 AND s.is_active<>1 AND
  CASE WHEN (SELECT ready FROM sku_stock_ready) THEN
   coalesce((SELECT t.on_hand FROM stockchief_runtime.sku_stock_totals t WHERE t.workspace_id=$1 AND t.sku_id=s.id),0)
   +coalesce((SELECT sum(p.quantity_delta) FROM stockchief_runtime.sku_stock_pending p WHERE p.workspace_id=$1 AND p.sku_id=s.id),0)
  ELSE (SELECT coalesce(sum(b.on_hand),0) FROM balances b WHERE b.workspace_id=$1 AND b.sku_id=s.id) END>0)
 SELECT active.n AS sku_count,active.n-(stocked.n-archived_stocked.n) AS zero_count FROM active,stocked,archived_stocked`;}
// Building a business's first summary folds every stock position and clears
// every queued change those positions already include. As one statement each,
// a 1,000,000-SKU business could not finish inside the 15 s statement limit on
// live: the summary was never built, its refresh jobs failed forever, and every
// page fell back to adding up all positions. Both steps now work through
// bounded, keyed chunks inside the same snapshot, so the published totals are
// still exactly that snapshot's positions and no statement grows with the
// business.
const bootstrapChunkLimit=20000;
async function dropTotals(c,workspaceId,chunk){
 for(let after=null;;){
  const last=(await c.query(`WITH listed AS MATERIALIZED(SELECT sku_id FROM stockchief_runtime.sku_stock_totals
    WHERE workspace_id=$1${after?' AND sku_id>$2::text':''} ORDER BY sku_id LIMIT ${chunk}),
   dropped AS(DELETE FROM stockchief_runtime.sku_stock_totals t USING listed l WHERE t.workspace_id=$1 AND t.sku_id=l.sku_id)
   SELECT max(sku_id) sku_id FROM listed`,after?[workspaceId,after]:[workspaceId])).rows[0].sku_id;
  if(last==null)return;after=last;
 }
}
async function foldPositions(c,workspaceId,chunk){
 for(let after=null;;){
  const last=(await c.query(`WITH chunk AS MATERIALIZED(SELECT location_id,sku_id,on_hand FROM balances
    WHERE workspace_id=$1${after?' AND (location_id,sku_id)>($2::text,$3::text)':''} ORDER BY location_id,sku_id LIMIT ${chunk}),
   folded AS(INSERT INTO stockchief_runtime.sku_stock_totals(workspace_id,sku_id,on_hand) SELECT $1,sku_id,sum(on_hand) FROM chunk GROUP BY sku_id
    ON CONFLICT(workspace_id,sku_id) DO UPDATE SET on_hand=stockchief_runtime.sku_stock_totals.on_hand+EXCLUDED.on_hand)
   SELECT location_id,sku_id FROM chunk ORDER BY location_id DESC,sku_id DESC LIMIT 1`,after?[workspaceId,after.location_id,after.sku_id]:[workspaceId])).rows[0];
  if(!last)return;after=last;
 }
}
async function clearFolded(c,workspaceId,snapshot,chunk){
 for(let after=null;;){
  const last=(await c.query(`WITH listed AS MATERIALIZED(SELECT sku_id,change_xid FROM stockchief_runtime.sku_stock_pending
    WHERE workspace_id=$1${after?' AND (sku_id,change_xid)>($3::text,$4::xid8)':''} ORDER BY sku_id,change_xid LIMIT ${chunk}),
   cleared AS(DELETE FROM stockchief_runtime.sku_stock_pending p USING listed l
    WHERE p.workspace_id=$1 AND p.sku_id=l.sku_id AND p.change_xid=l.change_xid AND pg_visible_in_snapshot(p.change_xid,$2::pg_snapshot))
   SELECT sku_id,change_xid::text change_xid FROM listed ORDER BY sku_id DESC,change_xid DESC LIMIT 1`,after?[workspaceId,snapshot,after.sku_id,after.change_xid]:[workspaceId,snapshot])).rows[0];
  if(!last)return;after=last;
 }
}
async function refreshBatch(db,workspaceId,{beforePublish,batchSize=5000,bootstrapChunk=bootstrapChunkLimit}={}){
 if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>5000)throw new TypeError('Choose a bounded stock-summary batch.');
 if(!Number.isSafeInteger(bootstrapChunk)||bootstrapChunk<1||bootstrapChunk>bootstrapChunkLimit)throw new TypeError('Choose a bounded stock-summary bootstrap chunk.');
 return db.transaction(async c=>{
  const ready=(await c.query('SELECT initialized FROM stockchief_runtime.sku_stock_state WHERE workspace_id=$1',[workspaceId])).rows[0]?.initialized;
  if(!ready){
   const snapshot=(await c.query('SELECT pg_current_snapshot()::text snapshot')).rows[0].snapshot;
   await c.query('INSERT INTO stockchief_runtime.sku_stock_state(workspace_id) VALUES($1) ON CONFLICT DO NOTHING',[workspaceId]);
   await dropTotals(c,workspaceId,bootstrapChunk);
   await foldPositions(c,workspaceId,bootstrapChunk);
   await beforePublish?.();
   await clearFolded(c,workspaceId,snapshot,bootstrapChunk);
   await c.query('UPDATE stockchief_runtime.sku_stock_state SET initialized=true WHERE workspace_id=$1',[workspaceId]);
  }else{
   // Intermediate stored totals may be negative when an older transaction ID
   // commits an issue after a newer receipt. Readers always add the remaining
   // committed deltas in the same snapshot; that combined total stays exact.
   await c.query(`WITH selected AS(SELECT sku_id,change_xid FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1 ORDER BY change_xid,sku_id LIMIT ${batchSize}),
    removed AS(DELETE FROM stockchief_runtime.sku_stock_pending p USING selected s WHERE p.workspace_id=$1 AND p.sku_id=s.sku_id AND p.change_xid=s.change_xid RETURNING p.sku_id,p.quantity_delta)
    INSERT INTO stockchief_runtime.sku_stock_totals(workspace_id,sku_id,on_hand) SELECT $1,sku_id,sum(quantity_delta) FROM removed GROUP BY sku_id
    ON CONFLICT(workspace_id,sku_id) DO UPDATE SET on_hand=stockchief_runtime.sku_stock_totals.on_hand+EXCLUDED.on_hand`,[workspaceId]);
   await beforePublish?.();
  }
  return {initialized:true,done:!(await c.query('SELECT 1 FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=$1 LIMIT 1',[workspaceId])).rows.length};
 },{isolation:'REPEATABLE READ',retrySafe:!beforePublish,statementTimeoutMs:15000,lockTimeoutMs:1000,jit:false});
}
async function refresh(db,workspaceId){return db.withSessionLock('sku-stock:'+workspaceId,async session=>{for(const deadline=Date.now()+10000;Date.now()<deadline;){const result=await refreshBatch(session,workspaceId);if(result.done)return result;}return {initialized:true,done:false};});}
async function schedule(db,{now=Date.now()}={}){
 const rows=(await db.query(`SELECT w.id FROM workspaces w LEFT JOIN stockchief_runtime.sku_stock_state s ON s.workspace_id=w.id
  LEFT JOIN LATERAL(SELECT change_xid FROM stockchief_runtime.sku_stock_pending WHERE workspace_id=w.id ORDER BY change_xid,sku_id LIMIT 1)p ON true
  WHERE w.deletion_requested_at IS NULL AND NOT EXISTS(SELECT 1 FROM platform_account_access a WHERE a.account_id=w.owner_account_id AND a.disabled_at IS NOT NULL)
  AND (NOT coalesce(s.initialized,false) AND (SELECT b.sku_id FROM balances b WHERE b.workspace_id=w.id ORDER BY b.location_id,b.sku_id LIMIT 1) IS NOT NULL OR p.change_xid IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM import_executions e WHERE e.workspace_id=w.id AND e.status='EXECUTING')
  AND NOT EXISTS(SELECT 1 FROM stockchief_runtime.jobs j WHERE j.workspace_id=w.id AND j.kind='inventory.refresh-sku-stock' AND j.status IN('PENDING','RUNNING','RETRY'))
  ORDER BY coalesce(s.initialized,false),p.change_xid,w.id LIMIT 5`)).rows;
 for(const row of rows)await require('../operations/postgres-job-queue').enqueue(db,{workspaceId:row.id,kind:'inventory.refresh-sku-stock',idempotencyKey:'sku-stock:'+Math.floor(now/30000),priority:80,maxAttempts:5,now});return rows.length;
}
module.exports={source,skuCounts,refreshBatch,refresh,schedule};
