'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {keyer,hash}=require('../../src/imports/postgres-execution-identities');
const key=(row,text)=>'r'+String(row).padStart(12,'0')+'-'+hash(text).slice(0,16);

test('product keys follow the source: each product is keyed by the first row that names it',()=>{
 const keys=keyer();
 assert.equal(keys.product('variants:cap:quantity',2),key(2,'variants:cap:quantity'));
 assert.equal(keys.product('variants:cap:quantity',3),key(2,'variants:cap:quantity'));
 assert.equal(keys.product('variants:hat:quantity',4),key(4,'variants:hat:quantity'));
 assert.equal(keys.product('variants:cap:quantity',90),key(2,'variants:cap:quantity'),'a product named again later keeps its first key');
 const order=[2,4,7,11,250,1000000].map(row=>keys.product('code:item-'+row,row));
 assert.deepEqual([...order].sort(),order,'keys sort in source order, so the identity indexes fill in order');
});

test('two products first named by one source row get distinct keys, and new product text gets a new key',()=>{
 const keys=keyer();
 const a=keys.product('code:a',7),b=keys.product('code:b',7);
 assert.notEqual(a,b);assert(a.startsWith('r000000000007-')&&b.startsWith('r000000000007-'));
 assert.equal(keys.product('code:b',9),b);
 assert.notEqual(keyer().product('existing:sku_1',7),a,'the same row naming an existing SKU is another product');
});

test('a keyer can keep its keys in a scratch map and gives the same answers',()=>{
 const scratch=require('../../src/imports/validation-scratch').create();
 try{
  const stored=keyer(scratch.map('execution-product-keys')),memory=keyer();
  const rows=[['code:a',2],['code:b',3],['code:a',4],['code:c',4],['code:b',5]];
  assert.deepEqual(rows.map(([t,r])=>stored.product(t,r)),rows.map(([t,r])=>memory.product(t,r)));
 }finally{scratch.close();}
});

test('writing identities without the import-wide keyer is refused',async()=>{
 const {insertPage}=require('../../src/imports/postgres-execution-identities');
 await assert.rejects(insertPage({query:async()=>({rows:[]})},{workspaceId:'w'},{id:'p'},[],{productKey:()=>'',variantKey:()=>''}),TypeError);
});

