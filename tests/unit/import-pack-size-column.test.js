'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {assess}=require('../../src/imports/agent-column-mapping');

// A wholesaler's "Pack size" column with one typo used to make StockChief
// doubt the whole column and stop the import with a column question, although
// the bad row is already stopped on its own with a clear correction.
const columns=[{index:0,name:'SKU'},{index:1,name:'Pack size'}];
const rows=values=>values.map((value,i)=>({cells:['SKU-'+i,value]}));

test('one bad pack size does not cast doubt on the whole column',()=>{
  const found=assess({columns,rows:rows(['24','Case of 36','100/box','12x10x8']),mappings:{code:0,unitsPerCase:1},confident:['code','unitsPerCase']});
  assert.deepEqual(found.unclear,[]);
  assert.equal(found.columns.find(c=>c.index===1).field,'unitsPerCase');
});

test('a column that is mostly not pack sizes is still asked about',()=>{
  const found=assess({columns,rows:rows(['Blue','Red','Green','24']),mappings:{code:0,unitsPerCase:1},confident:['code','unitsPerCase']});
  assert.equal(found.unclear.length,1);
  assert.equal(found.unclear[0].field,'unitsPerCase');
  assert.match(found.unclear[0].reason,/do not look like pack sizes/);
});

test('other columns keep the stricter check, since their rows are not each stopped',()=>{
  const found=assess({columns:[{index:0,name:'SKU'},{index:1,name:'Cost'}],rows:rows(['1.00','2.00','3.00','n/a']),mappings:{code:0,unitCost:1},confident:['code','unitCost']});
  assert.equal(found.unclear.length,1);
  assert.equal(found.unclear[0].field,'unitCost');
});
