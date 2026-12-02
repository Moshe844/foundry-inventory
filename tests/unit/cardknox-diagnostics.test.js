'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {responseDiagnostic,recordResponse}=require('../../src/payments/cardknox-diagnostics');
const requestKey='cardknox-capture:ckattempt_abcdefghijklmnopqrstuvwx';
test('gateway diagnostic retains approval and 64-bit reference strings without payment data',()=>{
 const input={xResult:'A',xErrorCode:'00000',xRefNum:'9223372036854775807',xToken:'secret-token',xKey:'secret-key',xCardNum:'4444333322221111',xCVV:'123',xExp:'1230',xEmail:'private@example.test'};
 assert.deepEqual(responseDiagnostic('cc:sale',200,input,requestKey),{command:'cc:sale',httpStatus:200,responseReadable:true,result:'A',errorCode:'00000',reference:'9223372036854775807',requestKey});
 assert.equal(input.xToken,'secret-token');
});
test('gateway errors retain their numeric support code but never free-text errors',()=>{
 const out=responseDiagnostic('cc:sale',200,{xResult:'E',xErrorCode:'01479',xRefNum:'123456',xError:'Invalid data secret-key 4444333322221111'},requestKey);
 assert.equal(out.result,'E');assert.equal(out.errorCode,'01479');assert.equal(out.reference,'123456');assert.equal(JSON.stringify(out).includes('secret'),false);
});
test('untrusted gateway fields cannot inject secrets or newlines into logs',()=>{
 const out=responseDiagnostic('cc:sale',200,{xResult:'E\nsecret',xErrorCode:'01479\nsecret',xRefNum:'secret-key',xStatus:'secret',xError:'secret'},'secret-request-key');
 assert.equal(out.result,null);assert.equal(out.errorCode,null);assert.equal(out.reference,null);assert.equal(out.requestKey,null);assert.equal(JSON.stringify(out).includes('secret'),false);
});
test('unreadable and unrecognized replies stay distinguishable without weakening payment state',()=>{
 for(const input of [null,undefined,'not JSON',[]])assert.equal(responseDiagnostic('cc:sale',200,input,requestKey).responseReadable,false);
 const out=responseDiagnostic('cc:sale',200,{unrecognized:'secret'},requestKey);
 assert.equal(out.responseReadable,true);assert.equal(out.result,null);assert.equal(out.reference,null);
});
test('only payment commands are logged and invalid statuses are excluded',()=>{
 assert.equal(responseDiagnostic('report:all',200,{xResult:'A'},requestKey),null);
 assert.equal(responseDiagnostic('cc:sale','secret',{xResult:'D'},requestKey).httpStatus,null);
});
test('logging stays best effort and only emits the sanitized structure',()=>{
 const saved=console.info,calls=[];console.info=(...args)=>calls.push(args);
 try{
  const out=recordResponse('cc:refund',200,{xResult:'D',xErrorCode:'01334',xToken:'secret'},requestKey);
  assert.equal(calls.length,1);assert.equal(calls[0][0],'[stockchief] Sola gateway response');
  assert.deepEqual(JSON.parse(calls[0][1]),out);assert.equal(calls[0][1].includes('secret'),false);
  console.info=()=>{throw new Error('log destination unavailable');};
  assert.doesNotThrow(()=>recordResponse('cc:sale',200,{xResult:'E'},requestKey));
 }finally{console.info=saved;}
});
