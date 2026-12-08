'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),quantity=require('../../src/domain/stock-quantity');
test('reused stocking-unit definitions still validate each quantity and immediately honor changed metadata',()=>{
 const item={unit_label:'unit',quantity_precision:0,quantity_increment:'1',secondary_unit_label:null,secondary_precision:3,secondary_increment:'0.001',tracking_mode:'quantity'};
 for(let i=0;i<10;i++){assert.equal(quantity.validate({...item},10),10);assert.throws(()=>quantity.validate({...item},1.25),/whole|decimal/);}
 assert.equal(quantity.validate(item,' +00012 '),12);assert.equal(quantity.validate(item,'12.000'),12);assert.throws(()=>quantity.validate(item,'1e3'),/decimal notation/);assert.throws(()=>quantity.validate(item,true));assert.throws(()=>quantity.validate(item,1000000001),/maximum/);assert.throws(()=>quantity.validate(item,'9007199254740992',{total:true}),/exact range/);assert.equal(quantity.validate(item,'-12',{signed:true,positive:false}),-12);
 item.quantity_increment='5';assert.equal(quantity.validate(item,10),10);assert.throws(()=>quantity.validate(item,3),/increment|multiple/);
 item.quantity_precision=2;item.quantity_increment='0.25';assert.equal(quantity.validate(item,1.25),1.25);assert.throws(()=>quantity.validate(item,1.1),/increment|multiple/);
 item.tracking_mode='serial';assert.throws(()=>quantity.validate(item,1.25),/whole/);item.tracking_mode='quantity';
 item.unit_label='x'.repeat(41);assert.throws(()=>quantity.validate(item,1.25),/40 characters/);item.unit_label='m';assert.equal(quantity.validate(item,1.25),1.25);
 item.secondary_unit_label='kg';assert.throws(()=>quantity.validate(item,1.25),/whole/);item.quantity_precision=0;item.quantity_increment='1';assert.equal(quantity.validate(item,2),2);assert.equal(quantity.validate(item,'1.125',{secondary:true}),1.125);
 item.secondary_increment='0.5';assert.throws(()=>quantity.validate(item,'1.125',{secondary:true}),/increment|multiple/);
});
test('distinct unit profiles stay correct past the bounded cache size',()=>{
 for(let i=0;i<260;i++){const item={unit_label:'unit '+i,quantity_precision:0,quantity_increment:String(i%5+1),tracking_mode:'quantity'};assert.equal(quantity.validate(item,(i%5+1)*2),(i%5+1)*2);assert.throws(()=>quantity.validate(item,0),/above zero/);}
 assert.equal(quantity.validate({unit_label:'unit',quantity_precision:0,quantity_increment:'1',tracking_mode:'quantity'},7),7);
});
