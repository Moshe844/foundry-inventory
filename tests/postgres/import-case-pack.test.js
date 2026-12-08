'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');

// A wholesaler's price list says how many units come in one supplier case.
// "Pack size" used to be read as a product variant, so a 24-unit carton
// became a variant called "24" and the supplier link stayed one-by-one.
test('a pack size column sets units per case on the supplier link, never a variant',{timeout:180000},async t=>{
  const cluster=await require('../helpers/postgres-cluster').startCluster(),db=require('../../src/db/postgres').openPostgres(cluster.connectionString);
  t.after(async()=>{await db.close();await cluster.stop();});
  await require('../../src/db/migrate-postgres').migratePostgres(db);
  const auth=require('../../src/domain/postgres-auth-service'),imports=require('../../src/imports/postgres-service');
  const business=async name=>{const owner=await auth.createBusiness(db,{name:'Owner',businessName:name,email:randomUUID()+'@example.test',password:randomUUID()+'!A'});return {workspaceId:owner.workspaceId,actorId:owner.userId};};
  const count=async(sql,args)=>Number((await db.query(sql,args)).rows[0].n);

  await t.test('with a supplier column, the pack lands on the supplier link',async()=>{
    const ctx=await business('Case pack wholesaler');
    const text='SKU,Name,Pack size,Cost,Quantity,Supplier,Location\nBOX-12,Shipping carton 12in,24,0.85,480,Northern Packaging,Main warehouse\nTAPE-48,Packing tape 48mm,Case of 36,1.10,360,Northern Packaging,Main warehouse\nBAG-6,Poly mailer 6x9,100/box,0.07,1000,Northern Packaging,Main warehouse';
    const plan=await imports.analyse(db,ctx,{text,allowModel:false});
    assert.equal(plan.fieldMappings.unitsPerCase,2,'Pack size must map to units per case');
    assert.equal(plan.fieldMappings.variant,undefined,'Pack size must not be read as a variant');
    assert.equal(plan.fieldMappings.supplierName,5);
    assert.equal(plan.recordsInvalid,0);
    assert(!plan.warnings.some(w=>/Units per case/.test(w)),'No pack warning when a supplier is mapped');
    await imports.approve(db,ctx,plan.id,plan.integrityHash);
    assert((await imports.execute(db,ctx,plan.id)).verified);

    assert.equal(await count('SELECT count(*)::int AS n FROM items WHERE workspace_id=$1',[ctx.workspaceId]),3);
    assert.equal(await count('SELECT count(*)::int AS n FROM skus WHERE workspace_id=$1',[ctx.workspaceId]),3,'One SKU per product: no pack-size variants');
    const links=(await db.query(`SELECT s.code,si.purchase_unit,si.units_per_purchase_unit
      FROM supplier_items si JOIN skus s ON s.workspace_id=si.workspace_id AND s.id=si.sku_id
      WHERE si.workspace_id=$1 ORDER BY s.code`,[ctx.workspaceId])).rows.map(r=>[r.code,r.purchase_unit,Number(r.units_per_purchase_unit)]);
    assert.deepEqual(links,[['BAG-6','box',100],['BOX-12','case',24],['TAPE-48','case',36]]);
    // Opening stock is still counted in single units, not cases.
    assert.equal(await count(`SELECT coalesce(sum(b.on_hand),0)::int AS n FROM balances b JOIN skus s ON s.workspace_id=b.workspace_id AND s.id=b.sku_id WHERE b.workspace_id=$1 AND s.code='BOX-12'`,[ctx.workspaceId]),480);
  });

  await t.test('without a supplier column, the pack stays a product detail and the preview says so',async()=>{
    const ctx=await business('Case pack without supplier');
    const plan=await imports.analyse(db,ctx,{text:'SKU,Name,Pack size,Cost,Quantity,Location\nBOX-12,Shipping carton 12in,24,0.85,480,Main warehouse',allowModel:false});
    assert.equal(plan.fieldMappings.unitsPerCase,2);
    assert.equal(plan.fieldMappings.variant,undefined);
    assert(plan.warnings.some(w=>/Units per case is saved on each product.s supplier link/.test(w)),'The preview explains where the pack size went');
    await imports.approve(db,ctx,plan.id,plan.integrityHash);
    assert((await imports.execute(db,ctx,plan.id)).verified);
    assert.equal(await count('SELECT count(*)::int AS n FROM skus WHERE workspace_id=$1',[ctx.workspaceId]),1);
    assert.equal(await count('SELECT count(*)::int AS n FROM supplier_items WHERE workspace_id=$1',[ctx.workspaceId]),0);
    const facts=await require('../../src/domain/postgres-catalog-facts').exportRows(db,ctx.workspaceId);
    assert(facts.some(f=>f.name==='Units per case'&&f.value==='24'),'The pack size is kept as a product detail');
  });

  await t.test('a value that is not one count of units is flagged for correction',async()=>{
    const ctx=await business('Case pack bad value');
    const plan=await imports.analyse(db,ctx,{text:'SKU,Name,Pack size,Supplier\nBOX-12,Shipping carton 12in,12x10x8,Northern Packaging\nBOX-14,Shipping carton 14in,25,Northern Packaging',allowModel:false});
    assert.equal(plan.fieldMappings.unitsPerCase,2);
    assert.equal(plan.recordsInvalid,1);
    const rows=await imports.rowsFor(db,ctx.workspaceId,plan.id);
    assert(rows.some(r=>r.problems.some(p=>p.code==='invalid_pack_size')));
  });
});
