'use strict';
const test=require('node:test'),assert=require('node:assert/strict');

test('push transport pricing is explicit for FCM and never inferred for another service',()=>{
 const {pushTransportCost}=require('../../src/notifications/alert-providers');
 const cost=pushTransportCost('https://fcm.googleapis.com/fcm/send/fixture');
 assert.equal(cost.amountMinor,0);assert.equal(cost.costBasis,'VERIFIED_PUBLIC');
 assert.match(cost.costSource,/firebase.google.com\/pricing/);
 for(const endpoint of ['https://push.services.mozilla.com/wpush/fixture','https://web.push.apple.com/fixture',
   'https://notify.windows.com/fixture','https://fcm.googleapis.com.evil.test/fixture','http://fcm.googleapis.com/fixture'])
   assert.equal(pushTransportCost(endpoint),null);
});
test('idle carrier connections retain real faults without inventing a catalogue-sync outage',()=>{
 const {publicHealth}=require('../../src/connections/postgres-service'),p=require('../../src/web/presentation/connections');
 const now=Date.parse('2026-12-01T12:00:00Z'),row={id:'parcel-account',status:'connected',setup_status:'CONNECTED',provider_type:'shippo',created_at:'2026-11-01T12:00:00Z',expected_interval_minutes:1,config:JSON.stringify({shippingAccountMode:'TEST'})};
 for(const provider_type of ['shippo','shipengine','shipstation','easypost','shipstation_custom_store']){
  const c={...row,provider_type};assert.equal(publicHealth(c,now).status,'Connected');
  assert(!publicHealth(c,now).reasons.includes('ACTIVITY_OVERDUE'));
  assert.equal(publicHealth({...c,last_error:'provider refused'},now).status,'Needs attention');
  assert.equal(publicHealth({...c,open_issues:1},now).status,'Needs attention');
  assert.equal(publicHealth({...c,paused_at:row.created_at},now).status,'Paused');
  assert.equal(p.manageHref(c),'/settings/shipping');
  assert.doesNotMatch(p.activityLabel(c,()=> 'yesterday'),/first sync/);
 }
 assert.equal(p.activityLabel(row,()=> 'yesterday'),'Test account connected');
 assert.equal(p.activityLabel({...row,last_activity_at:row.created_at},()=> 'yesterday'),'Last shipment update yesterday');
 assert(publicHealth({...row,provider_type:'square'},now).reasons.includes('ACTIVITY_OVERDUE'));
 assert.equal(p.manageHref({...row,provider_type:'square'}),'/settings/connections/parcel-account');
});
test('Xero demo exemption requires matching authenticated organisation evidence and a strict boolean',t=>{
 const before={...process.env};t.after(()=>{process.env={...before};});
 Object.assign(process.env,{STOCKCHIEF_RUNTIME_ENV:'production',XERO_CLIENT_ID:'demo-cap-fixture',XERO_CLIENT_SECRET:'fixture',STOCKCHIEF_XERO_STARTER_CLIENT_ID:'demo-cap-fixture'});
 const rollout=require('../../src/connections/xero-customer-rollout'),fact={source:'XERO_ORGANISATION_API_V1',clientId:'demo-cap-fixture',externalId:'demo-company',isDemoCompany:true};
 const connection={provider_type:'xero',provider_account_id:'demo-company',provider_account_name:'A real-looking company',config:{verifiedFact:fact}};
 assert.equal(rollout.verifiedDemo(connection),true);
 for(const change of [{isDemoCompany:'true'},{isDemoCompany:false},{isDemoCompany:null},{externalId:'other-company'},{source:'user-entered'},{clientId:'other-app'}])
  assert.equal(rollout.verifiedDemo({...connection,config:{verifiedFact:{...fact,...change}}}),false);
 assert.equal(rollout.verifiedDemo({...connection,provider_type:'quickbooks'}),false);
 assert.equal(rollout.verifiedDemo({...connection,provider_account_name:'Demo Company',config:{}}),false);
 process.env.XERO_CLIENT_ID='other-app';assert.equal(rollout.verifiedDemo(connection),false);
});
