'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const qualification=require('../../src/payments/cardknox-sandbox-qualification');
function fixture(){const now=Date.parse('2026-12-02T01:00:00Z'),key='isolated-not-a-real-merchant-key',pin='key:'+crypto.createHash('sha256').update(key).digest('hex');
 const account={workspace_id:'owned-qa',provider_account_id:pin,livemode:0};
 const rule={version:1,workspaceId:'owned-qa',merchantFingerprint:pin,maximumAmountMinor:100,noSandboxFeeConfirmed:true,
  validFrom:new Date(now-1000).toISOString(),expiresAt:new Date(now+3600000).toISOString(),feeEvidence:'Owner confirmed sandbox has no API or transaction fee, 2026-12-01; live fees excluded.'};
 const options={now,env:{STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION:JSON.stringify(rule)}};
 const context={scope:{workspaceId:'owned-qa'},cardknoxSandboxAccount:account,cardknoxSandboxAmountMinor:100};
 const body={xKey:key,xCommand:'cc:sale',xAmount:'1.00',xCurrency:'USD',xVersion:'5.0.0',xAllowDuplicate:'FALSE',xAllowPartialAuth:'FALSE',xCustReceipt:'FALSE'};
 return {now,key,pin,account,rule,options,context,body};}
test('temporary sandbox permission is pinned to the exact workspace, key, mode, amount and expiry',()=>{
 const f=fixture();assert.equal(qualification.evidence(f.account,100,f.options).sandbox,true);
 for(const account of [{...f.account,workspace_id:'other'},{...f.account,provider_account_id:'key:'+'a'.repeat(64)},{...f.account,livemode:1},{...f.account,livemode:null}])assert.equal(qualification.evidence(account,100,f.options),null);
 assert.equal(qualification.evidence(f.account,101,f.options),null);assert.equal(qualification.evidence(f.account,1,{...f.options,now:f.now+3600000}),null);
 for(const change of [{noSandboxFeeConfirmed:false},{maximumAmountMinor:101},{expiresAt:new Date(f.now+7*3600000).toISOString()},{validFrom:new Date(f.now+1).toISOString()}])assert.equal(qualification.evidence(f.account,1,{...f.options,env:{STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION:JSON.stringify({...f.rule,...change})}}),null);
});
test('sandbox fee classification applies only to the bound exact sale request and actual key',()=>{
 const f=fixture(),url='https://x1.cardknox.com/gatewayjson',input=body=>({method:'POST',body:JSON.stringify(body)});
 assert.equal(qualification.requestCost(f.context,url,input(f.body),f.options).confidence,'MEDIUM');
 for(const change of [{xKey:'another-key'},{xCommand:'cc:refund'},{xAmount:'0.99'},{xCurrency:'CAD'},{xAllowPartialAuth:'TRUE'},{xCustReceipt:'TRUE'}])assert.equal(qualification.requestCost(f.context,url,input({...f.body,...change}),f.options),null);
 for(const target of ['https://x1.cardknox.com/reportjson','https://x2.cardknox.com/gatewayjson','https://x1.cardknox.com.evil.invalid/gatewayjson','http://x1.cardknox.com/gatewayjson'])assert.equal(qualification.requestCost(f.context,target,input(f.body),f.options),null);
 assert.equal(qualification.requestCost({},url,input(f.body),f.options),null);
 assert.equal(qualification.requestCost({...f.context,scope:{workspaceId:'other'}},url,input(f.body),f.options),null);
 assert.equal(qualification.requestCost({...f.context,cardknoxSandboxAccount:{...f.account,livemode:1}},url,input(f.body),f.options),null);
});
