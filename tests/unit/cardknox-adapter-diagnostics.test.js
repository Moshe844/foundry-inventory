'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const adapter=require('../../src/payments/providers/cardknox');
test('actual Sola adapter records parsed gateway errors without changing its reply or repeating HTTP',async()=>{
 const saved=console.info,logs=[];console.info=(...args)=>logs.push(args);
 let calls=0;const reply={xResult:'E',xErrorCode:'01479',xRefNum:'9223372036854775807',xError:'secret-key raw-card-data',xToken:'secret-token'};
 try{
  const actual=await adapter.call('test-private-key','cc:sale',{xCardNum:'test-SUT',xCVV:'test-CVV-SUT'},{fetch:async()=>{calls++;return {ok:true,status:200,json:async()=>reply};}});
  assert.equal(actual,reply);assert.equal(calls,1);assert.equal(logs.length,1);
  const diagnostic=JSON.parse(logs[0][1]);assert.equal(diagnostic.result,'E');assert.equal(diagnostic.errorCode,'01479');assert.equal(diagnostic.reference,reply.xRefNum);
  assert.equal(logs[0][1].includes('secret'),false);assert.equal(logs[0][1].includes('test-SUT'),false);
 }finally{console.info=saved;}
});
test('actual Sola adapter diagnoses unreadable HTTP200 and retains uncertain failure without retry',async()=>{
 const saved=console.info,logs=[];console.info=(...args)=>logs.push(args);let calls=0;
 try{
  await assert.rejects(adapter.call('test-private-key','cc:sale',{}, {fetch:async()=>{calls++;return {ok:true,status:200,json:async()=>{throw new Error('secret body');}};}}),e=>e.providerOutcomeUncertain===true);
  assert.equal(calls,1);assert.equal(logs.length,1);assert.equal(JSON.parse(logs[0][1]).responseReadable,false);assert.equal(logs[0][1].includes('secret'),false);
 }finally{console.info=saved;}
});
