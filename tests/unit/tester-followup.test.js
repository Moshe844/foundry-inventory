'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
test('generic physical unit questions use the aggregate without swallowing a product or location',()=>{
 const {classify}=require('../../src/assistant/direct-business-reads');
 for(const q of ['How many units do I have on hand?','How many units do we have?','How many units are on hand?','How many units in stock?','Show my total stock','What is our total inventory?','What is the total on-hand units?','How much stock do I have?','How many units do I have on hand across all products?','How many total units do we have in total today?'])assert.equal(classify(q)?.kind,'summary',q);
 for(const q of ['How many units of Blue Shirt do I have on hand?','How many units are on hand at Main?','How many units are available?','How many units did I sell yesterday?','How many units do I have on order?','Show total stock by location','How much is my inventory worth?','How many units do I have and archive them?'])assert.notEqual(classify(q)?.kind,'summary',q);
});
test('display copy removes imported provider identities and formats dates in the business timezone',()=>{
 const {ownerCardText}=require('../../src/web/presentation/owner-card-text');
 for(const text of ['Imported from Shopify shop; gid://shopify/Location/123456789','Imported from Square shop; L123ABCD987654','Imported from Clover shop; AB123456789XY'])assert.equal(ownerCardText(text),text.split(';')[0]);
 assert.equal(ownerCardText('Imported from Acme; handle with care'),'Imported from Acme; handle with care');
 assert.equal(ownerCardText('Imported from Acme; fragile'),'Imported from Acme; fragile');
 assert.equal(ownerCardText('Square-location:ABC123456789'),'Square location');
 const shown=ownerCardText('Due 2026-11-28. Added 2026-11-28T02:15:00.000Z. Order SO-1005 has 14 units, $12.50.','America/New_York');
 assert(shown.includes('Nov 28, 2026'));assert(shown.includes('Nov 27, 2026'));assert(shown.includes('9:15 PM'));assert(!shown.includes('T02:15'));assert(shown.includes('SO-1005 has 14 units, $12.50'));
 assert.equal(ownerCardText('Open https://example.test/2026-11-28'),'Open https://example.test/2026-11-28');
});
test('commercial summaries use saved terms, zero limits and the recorded currency precision',()=>{
 const {summary}=require('../../src/web/presentation/customer-commercial-summary');
 assert.deepEqual(summary({terms_kind:'ON_ACCOUNT',net_days:17,credit_limit_minor:123456,credit_currency:'USD'},'USD'),{paymentTerms:'Net 17 days',creditLimit:'$1,234.56'});
 assert.equal(summary({terms_kind:'ON_ACCOUNT',net_days:0,credit_limit_minor:0,credit_currency:'JPY'},'USD').creditLimit,'¥0');
 assert.equal(summary({terms_kind:'DEPOSIT',deposit_minor:1234,deposit_currency:'JPY',credit_limit_minor:null},'USD').paymentTerms,'¥1,234 deposit before fulfillment');
 assert.equal(summary({},'USD').creditLimit,'No saved limit');
});
test('QuickBooks customer OAuth requires explicit approval for the exact live application',async t=>{
 const names=['STOCKCHIEF_RUNTIME_ENV','QUICKBOOKS_ENVIRONMENT','QUICKBOOKS_CLIENT_ID','QUICKBOOKS_CLIENT_SECRET','STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID','STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_APPROVED'],prior=Object.fromEntries(names.map(n=>[n,process.env[n]]));
 t.after(()=>{for(const [n,v]of Object.entries(prior))v===undefined?delete process.env[n]:process.env[n]=v;});
 Object.assign(process.env,{STOCKCHIEF_RUNTIME_ENV:'production',QUICKBOOKS_ENVIRONMENT:'production',QUICKBOOKS_CLIENT_ID:'approved-app',QUICKBOOKS_CLIENT_SECRET:'fixture-secret',STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID:'approved-app',STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_APPROVED:'0'});
 const rollout=require('../../src/connections/quickbooks-customer-rollout'),policy=require('../../src/connections/launch-policy');assert.equal(rollout.enabled(),false);assert(policy.reason('quickbooks'));
 process.env.STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_APPROVED='1';assert.equal(rollout.enabled(),true);assert.equal(policy.reason('quickbooks'),null);policy.assertCallbackProvider('quickbooks');
 const connection={provider_type:'quickbooks',workspace_id:'tenant-a',provider_account_id:'realm-a',authorized_by_user_id:'owner-a'},result={accountId:'realm-a',credentials:{realmId:'realm-a'},verifiedFact:{externalId:'realm-a'},capabilities:['accounting:read']};
 const proof=rollout.evidence(connection,'owner-a',result);connection.config={quickbooksCustomerEvidence:proof};assert(rollout.certified(connection));assert(!rollout.certified({...connection,workspace_id:'tenant-b'}));
 assert.throws(()=>rollout.evidence(connection,'owner-a',{...result,credentials:{realmId:'realm-b'}}),/did not confirm/);
 assert.equal(await rollout.permitsCapability(null,{workspaceId:'tenant-a'},{plan_id:'starter'},'accounting.sync'),true);
 assert.equal(await rollout.permitsCapability(null,{workspaceId:'tenant-a'},{plan_id:'starter'},'payments.customer'),false);
 process.env.STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID='another-app';assert.equal(rollout.enabled(),false);assert(!rollout.certified(connection));
 process.env.STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID='approved-app';process.env.QUICKBOOKS_ENVIRONMENT='sandbox';assert.equal(rollout.enabled(),false);
});
