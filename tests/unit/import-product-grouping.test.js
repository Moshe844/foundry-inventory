'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),grouping=require('../../src/imports/product-grouping');
const parsed=(code,name='One family',extra={})=>({code,name,unitLabel:'unit',trackingMode:'quantity',variants:[],description:null,sourceFacts:{Category:'QA'},...extra});
test('flat-source grouping does not add questions to image, document or workbook-contract review',()=>{
 const available=require('../../src/imports/postgres-capacity-review').groupingAvailable,base={fieldMappings:{code:0,name:1},transformations:{}};
 for(const sourceKind of ['csv','xlsx','paste'])assert.equal(available({...base,sourceKind}),true);
 for(const sourceKind of ['image','pdf'])assert.equal(available({...base,sourceKind}),false);
 for(const transformations of [{workbook:{version:1}},{visualSource:true},{handwriting:{purpose:'inventory'}},{variantColumns:[{index:2}]}])assert.equal(available({...base,transformations}),false);
 assert.equal(available({...base,fieldMappings:{...base.fieldMappings,variant1:2}}),false);
});
test('explicit product grouping keeps SKU identity, saved parents and real option variants intact',()=>{
 grouping.validate(undefined,{});grouping.validate('sku',{});grouping.validate('name',{name:0,code:1});
 for(const mode of [null,'auto','product'])assert.throws(()=>grouping.validate(mode,{name:0,code:1}));
 assert.throws(()=>grouping.validate('name',{code:0}),/both/);
 const state={},problems=[],a=parsed('SKU-1'),b=parsed('SKU-2',' ONE FAMILY ');
 grouping.apply(a,state,problems);grouping.apply(b,state,problems);assert.equal(grouping.key(a),grouping.key(b));assert.equal(a.code,'SKU-1');assert.deepEqual(a.variants,[]);assert.deepEqual(problems,[]);
 for(const row of [parsed('SAVED','One',{existingSkuId:'native'}),parsed('OPTION','One',{variants:[{name:'Size',value:'L'}]})]){grouping.apply(row,state,problems);assert.equal(row.productGrouping,undefined);}
 assert.notEqual(grouping.key(a),grouping.key(parsed('OTHER','One family',{unitLabel:'box'})));
 assert.notEqual(grouping.key(a),grouping.key(parsed('OTHER','One family',{trackingMode:'serial'})));
 grouping.apply(parsed('SKU-1','Different family'),state,problems);assert.equal(problems.at(-1).code,'conflicting_product_group');
 const missing=[];grouping.apply(parsed(null),{},missing);assert.equal(missing[0].code,'invalid_identity');
});
test('cross-page shared-detail checks use the bounded scratch store without losing conflicts',()=>{
 const scratch=require('../../src/imports/validation-scratch').create();
 try{const problems=[];for(let i=0;i<6001;i++)grouping.apply(parsed('B-'+i,'Family '+Math.floor(i/3)),scratch.state,problems);
 assert.deepEqual(problems,[]);grouping.apply(parsed('NEW','Family 0',{description:'Conflicting description'}),scratch.state,problems);
 assert.equal(problems.at(-1).code,'conflicting_product_group');
 }finally{scratch.close();}
});
