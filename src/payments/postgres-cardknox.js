'use strict';
const crypto=require('node:crypto'),{newId,nowIso,requireText}=require('../lib/util');
const {ValidationError,NotFoundError}=require('../domain/errors'),sealed=require('../connections/credentials'),credentials=require('../connections/postgres-credential-store');
const adapter=require('./providers/cardknox');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const sandboxQualification=require('./cardknox-sandbox-qualification');
function enabled(account,amountMinor=0){return process.env.STOCKCHIEF_CARDKNOX_PAYMENTS_ENABLED==='true'||Boolean(sandboxQualification.evidence(account,amountMinor));}
async function owner(db,ctx){if((await db.query('SELECT role FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0]?.role!=='owner')throw new ValidationError('Only an owner may change the merchant account.');}
async function describe(db,workspaceId){
 const r=(await db.query(`SELECT a.*,
   (SELECT max(e.processed_at) FROM cardknox_checkout_sessions s
     JOIN cardknox_payment_attempts t ON t.workspace_id=s.workspace_id AND t.session_id=s.id AND t.status='APPROVED'
     JOIN payment_provider_events e ON e.workspace_id=s.workspace_id AND e.request_id=s.request_id
       AND e.provider='cardknox' AND e.external_payment_id=t.external_payment_id
     JOIN accounting_payments p ON p.workspace_id=e.workspace_id AND p.id=e.payment_id AND p.status='POSTED'
     WHERE s.workspace_id=a.workspace_id AND s.connector_id=a.connector_id
       AND s.merchant_account_id=a.provider_account_id) AS verified_payment_at
   FROM payment_connect_accounts a JOIN workspace_connectors c ON c.workspace_id=a.workspace_id AND c.id=a.connector_id
   WHERE a.workspace_id=$1 AND a.provider='cardknox' AND c.status='connected'`,[workspaceId])).rows[0];
 return {connected:Boolean(r),connectorId:r?.connector_id||null,provider:'cardknox',
   chargesEnabled:Boolean(r&&Number(r.charges_enabled)&&enabled(r)),liveMode:r?Boolean(Number(r.livemode)):false,
   lastVerifiedPaymentAt:r?.verified_payment_at||null};
}
async function connect(db,ctx,input,options={}){
 await owner(db,ctx);
 const apiKey=requireText(input.apiKey,'Sola API key',{max:250}),ifieldsKey=requireText(input.ifieldsKey,'Public iFields key',{max:250});
 if(apiKey===ifieldsKey)throw new ValidationError('The private API key and public iFields key must be different.');
 // Transaction and Reporting API permissions are independent. Saving keys
 // cannot establish transaction authority without an actual authorized payment.
 // Do not issue a report, tokenization or authorization as a connection probe.
 return db.transaction(async client=>{
  const user=(await client.query('SELECT role FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];if(user?.role!=='owner')throw new ValidationError('Only an owner may connect the merchant account.');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['cardknox:'+ctx.workspaceId]);
  const prior=(await client.query("SELECT connector_id FROM payment_connect_accounts WHERE workspace_id=$1 AND provider='cardknox' FOR UPDATE",[ctx.workspaceId])).rows[0],id=prior?.connector_id||newId('con'),at=nowIso();
  if(!prior){const scope=await require('../commercial/entitlements').ownerScopeForWorkspace(client,ctx.workspaceId);await require('../commercial/entitlements').assertMeterCapacity(client,scope,'connections',1);
   await client.query(`INSERT INTO workspace_connectors(id,workspace_id,connector_key,display_name,provider_type,provides,config,status,capabilities,setup_status,authorized_by_user_id,created_at,updated_at) VALUES($1,$2,$3,'Sola / Cardknox','cardknox','["customer payments"]','{}','connected','["CUSTOMER_PAYMENTS"]','CONNECTED',$4,$5,$5)`,[id,ctx.workspaceId,'cardknox:'+id,ctx.actorId,at]);
  }else await client.query("UPDATE workspace_connectors SET status='connected',setup_status='CONNECTED',updated_at=$3 WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,id,at]);
  await credentials.put(client,ctx.workspaceId,id,'provider',{apiKey,ifieldsKey});
  await client.query(`INSERT INTO payment_connect_accounts(id,workspace_id,provider,provider_account_id,connector_id,charges_enabled,livemode,created_at,updated_at) VALUES($6,$1,'cardknox',$2,$3,1,$4,$5,$5) ON CONFLICT(workspace_id,provider) DO UPDATE SET provider_account_id=EXCLUDED.provider_account_id,connector_id=EXCLUDED.connector_id,charges_enabled=1,livemode=EXCLUDED.livemode,updated_at=EXCLUDED.updated_at`,[ctx.workspaceId,'key:'+hash(apiKey),id,input.testMode==='true'?0:1,at,newId('payaccount')]);
  return {connected:true,credentialsSaved:true,transactionVerified:false};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
async function context(db,account){const held=await credentials.get(db,account.workspace_id,account.connector_id,'provider');if(!held?.apiKey||!held.ifieldsKey)throw new ValidationError('Reconnect this business’s Sola account.');if(account.provider_account_id&&account.provider_account_id!=='key:'+hash(held.apiKey))throw new ValidationError('The merchant account changed. Prepare a new payment link.');return {database:db,workspaceId:account.workspace_id,cardknoxApiKey:held.apiKey,ifieldsKey:held.ifieldsKey,publicOrigin:require('../config').connections.publicOrigin};}
async function disconnect(db,ctx){return db.transaction(async client=>{await owner(client,ctx);const rows=(await client.query("SELECT connector_id FROM payment_connect_accounts WHERE workspace_id=$1 AND provider='cardknox' FOR UPDATE",[ctx.workspaceId])).rows;for(const row of rows){await credentials.remove(client,ctx.workspaceId,row.connector_id);await client.query("UPDATE workspace_connectors SET status='disconnected',updated_at=now() WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,row.connector_id]);}await client.query("UPDATE payment_connect_accounts SET charges_enabled=0 WHERE workspace_id=$1 AND provider='cardknox'",[ctx.workspaceId]);});}
async function createSession(db,workspaceId,requestId,{origin}={}){
 let url;try{url=new URL(origin);}catch{throw new ValidationError('The public payment address is not configured.');}if(url.protocol!=='https:'&&process.env.NODE_ENV!=='test')throw new ValidationError('Customer payments need a secure public address.');
 return db.transaction(async client=>{const r=(await client.query("SELECT r.*,a.connector_id,a.provider_account_id FROM payment_requests r JOIN payment_connect_accounts a ON a.workspace_id=r.workspace_id AND a.provider=r.provider WHERE r.workspace_id=$1 AND r.id=$2 AND r.provider='cardknox' AND a.charges_enabled=1 FOR UPDATE OF r",[workspaceId,requestId])).rows[0];if(!r||r.currency!=='USD')throw new ValidationError('Sola requires a connected merchant and a USD payment request.');
 const prior=(await client.query('SELECT * FROM cardknox_checkout_sessions WHERE workspace_id=$1 AND request_id=$2',[workspaceId,requestId])).rows[0];let token;
 if(prior)token=sealed.decrypt(prior.token_cipher).token;else{token=crypto.randomBytes(32).toString('base64url');const cipher=sealed.encrypt({token});await client.query(`INSERT INTO cardknox_checkout_sessions(id,workspace_id,request_id,connector_id,merchant_account_id,token_hash,token_cipher,expires_at) VALUES($1,$2,$3,$4,$7,$5,$6::jsonb,now()+interval '30 days')`,[newId('cksession'),workspaceId,requestId,r.connector_id,hash(token),JSON.stringify({ciphertext:cipher.ciphertext,iv:cipher.iv,auth_tag:cipher.authTag}),r.provider_account_id]);}
 return {externalInvoiceId:requestId,hostedUrl:new URL('/pay/cardknox/'+token,url.origin).href,status:'OPEN'};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
async function session(db,token){if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new NotFoundError('This payment link is not available.');const row=(await db.query(`SELECT s.*,r.amount_minor,r.paid_minor,r.currency,r.status AS request_status,r.sales_order_id,w.name AS business_name,a.charges_enabled,a.livemode FROM cardknox_checkout_sessions s JOIN payment_requests r ON r.workspace_id=s.workspace_id AND r.id=s.request_id JOIN workspaces w ON w.id=s.workspace_id JOIN payment_connect_accounts a ON a.workspace_id=s.workspace_id AND a.provider='cardknox' AND a.connector_id=s.connector_id AND a.provider_account_id=s.merchant_account_id JOIN workspace_connectors c ON c.workspace_id=s.workspace_id AND c.id=s.connector_id WHERE s.token_hash=$1 AND s.expires_at>now() AND c.status='connected'`,[hash(token)])).rows[0];if(!row)throw new NotFoundError('This payment link expired or the merchant disconnected it.');return row;}
async function reconcile(db,s,attempt){return require('./postgres-collection').receiveVerifiedEvent(db,s.workspace_id,'cardknox',{id:'cardknox:'+attempt.external_payment_id,stockchiefVerified:true,providerAccountId:s.merchant_account_id,read:{kind:'PAID',externalInvoiceId:s.request_id,externalPaymentId:attempt.external_payment_id,amountMinor:Number(attempt.amount_minor),currency:attempt.currency,method:'cardknox',paidAt:nowIso()}},{provider:adapter});}
async function pay(db,token,input,options={}){
 const s=await session(db,token);
 const retained=(await db.query('SELECT * FROM cardknox_payment_attempts WHERE workspace_id=$1 AND session_id=$2',[s.workspace_id,s.id])).rows[0];
 if(retained)return retained.status==='APPROVED'?reconcile(db,s,retained):{status:retained.status,replayed:true};
 if(!enabled(s,Number(s.amount_minor))&&!(options.testOnly&&process.env.NODE_ENV==='test'))throw new ValidationError('Sola payments are not enabled for this merchant and amount.');
if(!Number(s.charges_enabled)||!['OPEN','PAID'].includes(s.request_status))throw new ValidationError('This merchant is not accepting this payment request.');
 const held=await context(db,{workspace_id:s.workspace_id,connector_id:s.connector_id,provider_account_id:s.merchant_account_id});
 const planned=await db.transaction(async client=>{const locked=(await client.query('SELECT * FROM payment_requests WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[s.workspace_id,s.request_id])).rows[0];
  if(!locked||Number(locked.amount_minor)!==Number(s.amount_minor)||locked.currency!==s.currency||!['OPEN','PAID'].includes(locked.status))throw new ValidationError('This payment request changed. Reopen its original link before paying.');
  const prior=(await client.query('SELECT * FROM cardknox_payment_attempts WHERE workspace_id=$1 AND session_id=$2',[s.workspace_id,s.id])).rows[0];if(prior)return {attempt:prior,fresh:false};
  if(!/^\d{4}$/.test(input.expiry||''))throw new ValidationError('Enter the expiry as MMYY.');if(Number(s.paid_minor)!==0)throw new ValidationError('This request already has a recorded payment.');const request=(await client.query('SELECT invoice_id,opened_at FROM payment_requests WHERE workspace_id=$1 AND id=$2',[s.workspace_id,s.request_id])).rows[0];if(request.invoice_id){const invoice=(await client.query('SELECT balance_minor FROM accounting_customer_invoices WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[s.workspace_id,request.invoice_id])).rows[0];if(!invoice||Number(invoice.balance_minor)!==Number(s.amount_minor))throw new ValidationError('The invoice balance changed. Ask the business for an updated payment link.');}else{const paid=(await client.query("SELECT 1 FROM accounting_payments WHERE workspace_id=$1 AND sales_order_id=$2 AND direction='CUSTOMER_RECEIPT' AND status='POSTED' AND created_at>$3 LIMIT 1",[s.workspace_id,s.sales_order_id,request.opened_at])).rows;if(paid.length)throw new ValidationError('A payment was already recorded after this link was prepared. Ask the business to review its remaining balance.');}adapter.sut(input.cardToken,'Card token');adapter.sut(input.cvvToken,'Security token');
  const attempt=(await client.query(`INSERT INTO cardknox_payment_attempts(id,workspace_id,session_id,status,amount_minor,currency) VALUES($1,$2,$3,'PENDING',$4,$5) RETURNING *`,[newId('ckattempt'),s.workspace_id,s.id,s.amount_minor,s.currency])).rows[0];return {attempt,fresh:true};
 },{isolation:'SERIALIZABLE',retrySafe:true});
 if(!planned.fresh){if(planned.attempt.status==='APPROVED')return reconcile(db,s,planned.attempt);return {status:planned.attempt.status,replayed:true};}
 let result;
 try{result=await require('../commercial/operations').run(db,s.workspace_id,{capability:'payments.customer',provider:'cardknox',operation:'payment_capture',key:'cardknox-capture:'+planned.attempt.id},()=>{
  const context=require('../commercial/context');return context.run({...context.current(),cardknoxSandboxAccount:s,cardknoxSandboxAmountMinor:Number(s.amount_minor)},()=>
   (process.env.NODE_ENV==='test'&&options.sale||adapter.sale)(held,{...input,amountMinor:Number(s.amount_minor),currency:s.currency,reference:s.request_id}));
 });}
 catch{await db.query("UPDATE cardknox_payment_attempts SET status='UNKNOWN',updated_at=now() WHERE id=$1",[planned.attempt.id]);return {status:'UNKNOWN'};}
 if(result.xResult==='A'&&result.xRefNum){
  let exact=false;try{const amount=result.xAuthAmount??result.xAmount;exact=amount!=null&&require('../domain/currency').toMinor(amount,s.currency)===Number(s.amount_minor);if(result.xAuthAmount!=null&&result.xAmount!=null&&require('../domain/currency').toMinor(result.xAmount,s.currency)!==Number(s.amount_minor))exact=false;if(result.xCurrency&&result.xCurrency!==s.currency)exact=false;if(result.xInvoice&&String(result.xInvoice)!==s.request_id)exact=false;}catch{exact=false;}
  if(!exact){await db.query("UPDATE cardknox_payment_attempts SET status='UNKNOWN',external_payment_id=$2,updated_at=now() WHERE id=$1",[planned.attempt.id,String(result.xRefNum)]);return {status:'UNKNOWN'};}
  const attempt=(await db.query("UPDATE cardknox_payment_attempts SET status='APPROVED',external_payment_id=$2,updated_at=now() WHERE id=$1 RETURNING *",[planned.attempt.id,String(result.xRefNum)])).rows[0];return reconcile(db,s,attempt);
 }
 const status=result.xResult==='D'?'DECLINED':'UNKNOWN';await db.query('UPDATE cardknox_payment_attempts SET status=$2,updated_at=now() WHERE id=$1',[planned.attempt.id,status]);return {status};
}
module.exports={enabled,describe,connect,disconnect,context,createSession,session,pay};
