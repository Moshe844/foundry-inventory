'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const presentation=require('../../src/web/proposal-presentation');
const currency=require('../../src/domain/currency');
const exact=require('../../src/domain/exact-quantity');
const fields=payload=>presentation.present({action_type:'purchase_order.create',summary:'Review purchase order',payload}).fields;

test('approval line prices retain the currency and product name',()=>{
 for(const [code,unitCost,formatted] of [['USD',0.02,'$0.02'],['JPY',150,'¥150']]){
  const shown=fields({currency:code,lines:[{product:'Hex bolt',quantityUnits:50,unitCost}]});
  assert(shown.some(row=>row.label==='Line 1 · Product'&&row.value==='Hex bolt'));
  assert(shown.some(row=>row.label==='Line 1 · Unit cost'&&row.value===formatted));
 }
});

test('a measured purchase approval does not invent a total from the stock-unit count',()=>{
 const line={quantityUnits:2,secondaryQuantity:100,unitCost:0.20};
 assert.equal(currency.format(exact.costMinor(line.secondaryQuantity,currency.toMinor(line.unitCost,'USD')),'USD'),'$20.00');
 const shown=fields({currency:'USD',lines:[line]});
 assert(!shown.some(row=>row.label==='Lines total'),'two stock units must not be presented as a $0.40 order total');
});

test('fractional purchase lines do not get a total with different rounding from the order',()=>{
 const lines=Array.from({length:3},()=>({quantityUnits:0.5,unitCost:0.01}));
 const total=currency.sum(lines.map(line=>exact.costMinor(line.quantityUnits,currency.toMinor(line.unitCost,'USD'))));
 assert.equal(currency.format(total,'USD'),'$0.03');
 assert(!fields({currency:'USD',lines}).some(row=>row.label==='Lines total'),'rounding the combined proposal would incorrectly show $0.02');
});
