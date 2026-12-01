'use strict';
process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');

test('stock evidence probes only the selected business import rows and retains exact source classification',{timeout:180000},async t=>{
 const f=await require('../helpers/postgres-shipping-fixture').fixture(t),{db,ctx}=f;
 const imports=require('../../src/imports/postgres-service'),assistant=require('../../src/assistant/postgres-service');
 const other=await require('../../src/domain/postgres-auth-service').createBusiness(db,{name:'Other owner',businessName:'Unrelated import archive',email:randomUUID()+'@example.test',password:'Fixture!'+randomUUID()});
 const foreign={workspaceId:other.workspaceId,actorId:other.userId};
 const ownPlan=await imports.analyse(db,ctx,{text:'Product,SKU\nLocal source,LOCAL-SOURCE',allowModel:false});
 const foreignPlan=await imports.analyse(db,foreign,{text:'Product,SKU\nForeign source,FOREIGN-SOURCE',allowModel:false});
 const physical=await require('../../src/domain/postgres-inventory-engine').receive(db,ctx,{skuId:f.item.skuIds[0],locationId:f.location.id,quantity:2,idempotencyKey:'locality-import-movement'});
 await db.query('UPDATE import_rows SET movement_ids=$1 WHERE workspace_id=$2 AND import_id=$3',[JSON.stringify([physical.movementId]),ctx.workspaceId,ownPlan.id]);
 const purchase=(await db.query("SELECT id FROM movements WHERE workspace_id=$1 AND id<>$2 ORDER BY seq LIMIT 1",[ctx.workspaceId,physical.movementId])).rows[0];
 assert(purchase,'The normal fixture purchase receipt must have a physical movement');
 // Deliberately conflicting foreign JSON evidence must never classify our receipt.
 await db.query('UPDATE import_rows SET movement_ids=$1 WHERE workspace_id=$2 AND import_id=$3',[JSON.stringify([purchase.id]),foreign.workspaceId,foreignPlan.id]);
 await db.query(`INSERT INTO import_rows(id,import_id,workspace_id,row_number,raw,parsed,status,created_at)
   SELECT 'unrelated-movement-source-'||n,$1,$2,n+10,json_build_object('note',repeat('unrelated source ',240))::text,'{}','VALID',$3
   FROM generate_series(1,20000) n`,[foreignPlan.id,foreign.workspaceId,new Date().toISOString()]);
 await db.query('ANALYZE import_rows');
 const before=await f.balance(),plans=[];
 const result=await db.transaction(async c=>{
   const scoped={...c,query:async(sql,values)=>{
     if(sql.includes('AS source_kind'))plans.push((await c.query('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,values)).rows[0]['QUERY PLAN'][0]);
     return c.query(sql,values);
   }};
   return assistant.lookup(scoped,ctx,{view:'inventory_movements'},{nativeFacts:true});
 },{readOnly:true,statementTimeoutMs:3000,lockTimeoutMs:1000,retries:0});
 assert.equal(result.rows.length,2);
 assert.equal(result.rows.find(r=>r.change===2).sourceKind,'inventory_import');
 assert.equal(result.rows.find(r=>r.change===4).sourceKind,'supplier_purchase_receipt','Foreign import evidence cannot override the actual purchase source');
 assert.equal(await f.balance(),before,'Evidence reading never changes physical stock');
 const nodes=[];function visit(n){nodes.push(n);for(const p of n.Plans||[])visit(p)}
 assert.equal(plans.length,1);visit(plans[0].Plan);
 const sourceNodes=nodes.filter(n=>n['Relation Name']==='import_rows');
 assert(sourceNodes.length>0);
 assert(sourceNodes.every(n=>n['Node Type']!=='Seq Scan'),'A selected-business provenance read must not scan the global import archive');
 const examined=sourceNodes.reduce((sum,n)=>sum+(Number(n['Actual Rows'])+Number(n['Rows Removed by Filter']||0))*Number(n['Actual Loops']||1),0);
 assert(examined<=10,'Foreign import rows must not be visited by each movement probe');
 t.diagnostic(JSON.stringify({foreignRows:20001,returnedRows:result.rows.length,importRowsExamined:examined,executionMs:plans[0]['Execution Time']}));
});
