'use strict';const test=require('node:test'),assert=require('node:assert/strict'),fields=require('../../src/imports/fields');
test('column profiles in slices match the single pass, feed the same mapping guess and let other work run',async()=>{
 const columns=['Product','SKU','Quantity','Active','Location'].map((name,index)=>({name,index}));
 const rows=Array.from({length:25000},(_,i)=>({sourceRow:i+2,cells:['Item '+i%900,'SKU-'+i,i%7?String(i%40):'',i%2?'Yes':'No',['Main','Back',''][i%3]]}));
 let turns=0,finished=false;const spin=()=>{turns+=1;if(!finished)setImmediate(spin);};setImmediate(spin);
 const sliced=await fields.profileColumnsInSlices(rows,columns.map(c=>c.index),{slice:1000});finished=true;
 assert.deepEqual(sliced,fields.profileColumns(rows,columns.map(c=>c.index)));assert(turns>=20,'other work ran between slices: '+turns);
 assert.deepEqual(fields.guessMappings(columns,rows,{profiles:sliced}),fields.guessMappings(columns,rows));
 assert.deepEqual(await fields.profileColumnsInSlices([],[0,1]),fields.profileColumns([],[0,1]));
});
