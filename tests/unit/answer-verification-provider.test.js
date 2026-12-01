'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const verifier=require('../../src/assistant/answer-verification-provider');
const schema={type:'object',additionalProperties:false,required:['grounded','reason'],properties:{grounded:{type:'boolean'},reason:{type:'string',maxLength:200}}};
test('bounded independent verification keeps the standard model and returns a verdict without adaptive thinking',async t=>{
 const requests=[],responses=[{grounded:true,reason:'The sale, credit and current stock match the evidence.'},{grounded:false,reason:'The claimed payment is absent from the evidence.'}];
 const previous=global.fetch;global.fetch=async(url,init)=>{const body=JSON.parse(init.body);requests.push(body);return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[{type:'text',text:JSON.stringify(responses.shift())}],stop_reason:'end_turn',usage:{input_tokens:100,output_tokens:30}}),{status:200,headers:{'content-type':'application/json'}});};t.after(()=>{global.fetch=previous;});
 const config={ai:{configured:true,provider:'anthropic',tier(name){assert.equal(name,'standard');return {model:'fixture-standard-model',effort:'medium'};}}};
 const provider=verifier.create(config,(name,options)=>{assert.equal(name,'anthropic');return require('../../src/ai/providers/anthropic').create({...options,apiKey:'fixture-not-a-real-key',maxTokens:16000});});
 for(const grounded of [true,false]){const result=await provider.complete({commercial:true,system:'Verify every claim from the supplied evidence.',prompt:'Is the proposed answer grounded?',schema,maxOutputTokens:500});assert.equal(result.data.grounded,grounded);assert.equal(result.usage.outputTokens,30);}
 assert.equal(requests.length,2);for(const body of requests){assert.equal(body.model,'fixture-standard-model');assert.equal(body.max_tokens,500);assert.equal(body.thinking,undefined);assert.equal(body.output_config.effort,undefined);assert.ok(body.output_config.format.schema);}
});
test('no configured model means no verifier and no provider construction',()=>{assert.equal(verifier.create({ai:{configured:false}},()=>{throw Error('must not construct');}),null);});
test('truncation reports the actual bounded output size and retains the priced usage receipt',async t=>{
 const previous=global.fetch;let calls=0;global.fetch=async()=>{calls++;return new Response(JSON.stringify({id:'msg_truncated',type:'message',role:'assistant',model:'fixture-standard-model',content:[],stop_reason:'max_tokens',usage:{input_tokens:100,output_tokens:500}}),{status:200,headers:{'content-type':'application/json'}});};t.after(()=>{global.fetch=previous;});
 const provider=require('../../src/ai/providers/anthropic').create({apiKey:'fixture-not-a-real-key',model:'fixture-standard-model',effort:'none',maxTokens:16000});
 await assert.rejects(provider.complete({commercial:true,system:'Fixture',prompt:'Fixture',schema,maxOutputTokens:500}),error=>{assert.equal(error.code,'ai_invalid_output');assert.match(error.details.technical,/500 tokens/);assert.doesNotMatch(error.details.technical,/16000/);assert.equal(error.usage.outputTokens,500);return true;});assert.equal(calls,1);
});
