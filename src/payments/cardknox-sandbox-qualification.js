'use strict';
const crypto=require('node:crypto');
// A temporary, exact merchant pin. This never enables another workspace, a
// rotated key, a live-mode account or a transaction above the reviewed amount.
function evidence(account,amountMinor=0,{env=process.env,now=Date.now()}={}){
 let q;try{q=JSON.parse(env.STOCKCHIEF_CARDKNOX_SANDBOX_QUALIFICATION||'null');}catch{return null;}
 if(!q||q.version!==1||q.noSandboxFeeConfirmed!==true||!account||
  ![0,'0'].includes(account.livemode)||q.workspaceId!==account.workspace_id||
  !/^key:[a-f0-9]{64}$/.test(q.merchantFingerprint||'')||
  q.merchantFingerprint!==(account.provider_account_id||account.merchant_account_id)||
  !Number.isSafeInteger(q.maximumAmountMinor)||q.maximumAmountMinor<1||q.maximumAmountMinor>100||
  !Number.isSafeInteger(amountMinor)||amountMinor<0||amountMinor>q.maximumAmountMinor||
  typeof q.feeEvidence!=='string'||q.feeEvidence.length<10||q.feeEvidence.length>300)return null;
 const from=Date.parse(q.validFrom),until=Date.parse(q.expiresAt);
 if(!Number.isFinite(from)||!Number.isFinite(until)||from>now||until<=now||until<=from||until-from>6*60*60*1000)return null;
 return {workspaceId:q.workspaceId,merchantFingerprint:q.merchantFingerprint,maximumAmountMinor:q.maximumAmountMinor,
  expiresAt:q.expiresAt,feeEvidence:q.feeEvidence,sandbox:true};
}
function requestCost(context,url,init,options={}){
 const q=evidence(context?.cardknoxSandboxAccount,context?.cardknoxSandboxAmountMinor,options);
 if(!q||context?.scope?.workspaceId!==q.workspaceId||String(init?.method||'GET').toUpperCase()!=='POST')return null;
 let target,body;try{target=new URL(url);body=JSON.parse(init.body);}catch{return null;}
 if(target.origin!=='https://x1.cardknox.com'||target.pathname!=='/gatewayjson'||target.search||
  body.xCommand!=='cc:sale'||body.xCurrency!=='USD'||body.xVersion!=='5.0.0'||
  body.xAllowDuplicate!=='FALSE'||body.xAllowPartialAuth!=='FALSE'||body.xCustReceipt!=='FALSE'||
  typeof body.xKey!=='string'||'key:'+crypto.createHash('sha256').update(body.xKey).digest('hex')!==q.merchantFingerprint||
  typeof body.xAmount!=='string'||!/^\d+\.\d{2}$/.test(body.xAmount))return null;
 const [whole,fraction]=body.xAmount.split('.'),amount=Number(whole)*100+Number(fraction);
 if(amount!==context.cardknoxSandboxAmountMinor||amount<1||amount>q.maximumAmountMinor)return null;
 return {basis:'OWNER_CONFIRMED_NO_SOLA_SANDBOX_PROVIDER_FEE',confidence:'MEDIUM',source:q.feeEvidence,
  scope:'Exact temporary sandbox merchant; live transaction fees and hosting are separate.'};
}
module.exports={evidence,requestCost};
