'use strict';process.env.NODE_ENV='test';
// The Reports Stock value card ranks only the SKUs that can reach its twelve-bar
// chart instead of grouping every SKU (3.3 s per first load on live at a million
// SKUs). It must show exactly what the inventory_valuation report grouped by SKU
// shows: the same twelve values in the same order (largest first, then SKU code)
// and the same whole-business total, whether the SKU cost summary is current,
// partly queued, or the business keeps no books.
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
test('the Stock value card equals the grouped valuation report while reading only the SKUs that reach its chart',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f,reports=require('../../src/reports/postgres-service');
 const card=require('../../src/reports/stock-value-card'),summaries=require('../../src/projections/postgres-cost-summaries'),actor={role:'owner'};
 const currency=(await db.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1 AND enabled=1',[ctx.workspaceId])).rows[0].base_currency;
 const spec={dataset:'inventory_valuation',groups:['sku'],aggregate:'sum',measure:'book_cost_minor',filters:[{field:'currency',operator:'equals',value:currency}],sort:'total',direction:'desc'};
 // 30 variants. Fifteen hold the same, largest value, so the twelfth place is a tie
 // that only the SKU code settles; the rest hold smaller, varied values.
 const item=await require('../../src/domain/postgres-catalog-service').createItem(db,ctx,{name:'Ranked stock value',baseCode:'RANKED-VALUE',trackingMode:'quantity',hasVariants:true,
  options:[{name:'Blend',values:Array.from({length:30},(_,i)=>'Blend '+String(i).padStart(2,'0')).join(',')}],purchaseCost:'2.50'});
 const quantities=item.skuIds.map((_,i)=>i%2===0&&i<32?8:1+(i%5));
 await db.transaction(async c=>{for(const [i,skuId] of item.skuIds.entries())await require('../../src/accounting/postgres-stock-receipt').receiveInTransaction(c,ctx,{skuId,locationId:f.location.id,quantity:quantities[i],idempotencyKey:'ranked-'+skuId});});
 const same=async label=>{
  const expected=await reports.run({...db},ctx,actor,spec,{limit:13,includeOverall:true});
  const actual=await card.trend(db,ctx.workspaceId,currency);
  assert.deepEqual(actual.rows.map(r=>[r.sku,String(r.total)]),expected.rows.map(r=>[r.sku,String(r.total)]),label+': the same twelve SKUs in the same order');
  assert.equal(actual.overall.value==null?null:String(actual.overall.value),expected.overall.value==null?null:String(expected.overall.value),label+': the same total');
  return {actual,expected};
 };
 // Every SKU still queued for the summary: values are read from the cost balances.
 assert((await db.query('SELECT count(*)::int n FROM stockchief_runtime.sku_cost_pending WHERE workspace_id=$1',[ctx.workspaceId])).rows[0].n>0);
 const queued=await same('queued');assert.equal(queued.actual.rows.length,12);assert(queued.expected.hasMore);
 assert.equal(new Set(queued.actual.rows.map(r=>String(r.total))).size,1,'the chart is all tied values, ordered by SKU code');
 // Summary built, then a few SKUs change again and are queued while the rest stay summarized.
 assert.equal((await summaries.refresh(db,ctx.workspaceId)).done,true);
 await same('summarized');
 await db.transaction(async c=>{for(const skuId of item.skuIds.slice(25))await require('../../src/accounting/postgres-stock-receipt').receiveInTransaction(c,ctx,{skuId,locationId:f.location.id,quantity:20,idempotencyKey:'ranked-more-'+skuId});});
 const mixed=await same('partly queued');assert(mixed.actual.rows.slice(0,5).every(r=>Number(r.total)>2000),'the changed SKUs lead the chart');
 // Only SKUs at or above the twelfth value are looked up by SKU code.
 const plan=(await db.query('EXPLAIN (ANALYZE,FORMAT JSON) '+card.rankedSql(),[ctx.workspaceId,card.CHART_ROWS])).rows[0]['QUERY PLAN'][0].Plan;
 const nodes=[];(function walk(p){nodes.push(p);for(const child of p.Plans||[])walk(child);})(plan);
 const reaching=Number((await db.query(`SELECT count(*)::int n FROM (${summaries.source()}) c WHERE c.total_cost_minor>=(SELECT min(total) FROM (SELECT total_cost_minor total FROM (${summaries.source()}) x ORDER BY 1 DESC LIMIT 12) top)`,[ctx.workspaceId])).rows[0].n);
 const read=nodes.filter(p=>p['Relation Name']==='skus').reduce((n,p)=>n+Number(p['Actual Rows'])*Number(p['Actual Loops']),0);
 assert(read<=reaching,`SKU codes read for ${read} SKUs; only ${reaching} reach the chart`);
 // A business that keeps no books has no book value, as in the report.
 const other=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Other',businessName:'No books',email:randomUUID()+'@example.test',password:randomUUID()+'!A'});
 const none=await card.trend(db,other.workspaceId,currency);assert.deepEqual(none,{rows:[],overall:{value:null}});
 const noneReport=await reports.run({...db},{workspaceId:other.workspaceId,actorId:other.userId},actor,spec,{limit:13,includeOverall:true});
 assert.deepEqual(noneReport.rows,[]);assert.equal(noneReport.overall.value,null);
 t.diagnostic(JSON.stringify({skus:item.skuIds.length,tiedAtTop:quantities.filter(q=>q===8).length,skuCodesRead:read,reaching}));
});
