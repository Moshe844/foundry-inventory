'use strict';process.env.NODE_ENV='test';
const test=require('node:test'),assert=require('node:assert/strict');
const plain=html=>html.replace(/<script[\s\S]*?<\/script>/g,' ').replace(/<[^>]+>/g,' ').replace(/&[a-z#0-9]+;/gi,' ').replace(/\s+/g,' ');

// "Manage supplier links" used to open a blank "unit / 1" form. Saving it for
// a supplier already linked by the case overwrote the case size and cost. The
// page now lists the saved links, and changing one starts from its saved terms
// and keeps which supplier is preferred. The product page shows the case size.
test('supplier links show and keep their case size',{timeout:180000},async t=>{
  const f=await require('../helpers/agent-workflow-fixture').fixture(t);
  const commerce=require('../../src/operations/postgres-commerce'),skuId=f.item.skuIds[0],at=new Date().toISOString();
  await f.db.query(`INSERT INTO suppliers(id,workspace_id,name,status,currency,created_at,updated_at) VALUES('second-source',$1,'Second source','active','USD',$2,$2)`,[f.ctx.workspaceId,at]);
  await commerce.linkSupplierItem(f.db,f.ctx,{supplierId:'fixture-supplier',skuId,purchaseUnit:'case',unitsPerPurchaseUnit:24,lastUnitCost:0.85,isPreferred:true});
  await commerce.linkSupplierItem(f.db,f.ctx,{supplierId:'second-source',skuId,purchaseUnit:'case',unitsPerPurchaseUnit:12,lastUnitCost:1.1,minimumOrderQuantity:5,isPreferred:false});
  const link=async id=>(await f.db.query('SELECT purchase_unit,units_per_purchase_unit::float AS units,last_unit_cost::float AS cost,is_preferred::int AS is_preferred FROM supplier_items WHERE workspace_id=$1 AND sku_id=$2 AND supplier_id=$3',[f.ctx.workspaceId,skuId,id])).rows[0];

  await t.test('the product page says how each supplier sells it',async()=>{
    const page=await f.browser.get(`/inventory/${f.item.itemId}?tab=suppliers`);
    assert.equal(page.status,200);
    const text=plain(page.text);
    assert.match(text,/Bought in/);
    assert.match(text,/Fixture parts .*case of 24/);
    assert.match(text,/Second source .*case of 12/);
    assert.match(page.text,new RegExp(`/suppliers/for/${skuId}\\?supplier=second-source`),'each row can be changed');
  });

  await t.test('the link page lists the saved links instead of a blank form only',async()=>{
    const page=await f.browser.get(`/suppliers/for/${skuId}`);
    assert.equal(page.status,200);
    const text=plain(page.text);
    assert.match(text,/Linked suppliers/);
    assert.match(text,/Link another supplier/);
    assert.match(text,/Fixture parts · preferred case of 24/);
    assert.match(text,/Second source case of 12/);
  });

  await t.test('changing a link starts from its saved terms and keeps the preferred supplier',async()=>{
    const page=await f.browser.get(`/suppliers/for/${skuId}?supplier=second-source`);
    assert.equal(page.status,200);
    assert.match(plain(page.text),/Change supplier link/);
    for(const [name,value]of [['purchaseUnit','case'],['unitsPerPurchaseUnit','12'],['lastUnitCost','1.1'],['minimumOrderQuantity','5'],['supplierId','second-source'],['keepPreferred','1']])
      assert.match(page.text,new RegExp(`name="${name}"[^>]*value="${value}"|value="${value}"[^>]*name="${name}"`),`${name} is filled in with ${value}`);
    const saved=await f.browser.post(`/purchasing/supplier-for/${skuId}`).type('form').send({_csrf:f.csrf(page.text),supplierId:'second-source',keepPreferred:'1',
      supplierSku:'',lastUnitCost:'1.1',purchaseUnit:'case',unitsPerPurchaseUnit:'10',minimumOrderQuantity:'5'});
    assert.equal(saved.status,303);
    assert.equal(saved.headers.location,`/inventory/${f.item.itemId}?tab=suppliers`);
    assert.deepEqual(await link('second-source'),{purchase_unit:'case',units:10,cost:1.1,is_preferred:0});
    assert.deepEqual(await link('fixture-supplier'),{purchase_unit:'case',units:24,cost:0.85,is_preferred:1},'the preferred supplier did not move');
    // A minimum cleared on the change form is cleared, not silently kept.
    const again=await f.browser.get(`/suppliers/for/${skuId}?supplier=second-source`);
    await f.browser.post(`/purchasing/supplier-for/${skuId}`).type('form').send({_csrf:f.csrf(again.text),supplierId:'second-source',keepPreferred:'1',
      supplierSku:'',lastUnitCost:'1.1',purchaseUnit:'case',unitsPerPurchaseUnit:'10',minimumOrderQuantity:''});
    assert.equal((await f.db.query('SELECT minimum_order_quantity FROM supplier_items WHERE workspace_id=$1 AND sku_id=$2 AND supplier_id=$3',[f.ctx.workspaceId,skuId,'second-source'])).rows[0].minimum_order_quantity,null);
  });

  await t.test('linking a supplier from the blank form still makes it preferred',async()=>{
    const page=await f.browser.get(`/suppliers/for/${skuId}`);
    const saved=await f.browser.post(`/purchasing/supplier-for/${skuId}`).type('form').send({_csrf:f.csrf(page.text),supplierId:'second-source',
      lastUnitCost:'1.1',purchaseUnit:'box',unitsPerPurchaseUnit:'6'});
    assert.equal(saved.status,303);
    assert.equal(saved.headers.location,'/purchasing');
    assert.deepEqual(await link('second-source'),{purchase_unit:'box',units:6,cost:1.1,is_preferred:1});
    assert.equal((await link('fixture-supplier')).is_preferred,0);
  });
});
