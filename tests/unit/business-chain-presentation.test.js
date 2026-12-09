'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {shortDay}=require('../../src/web/orders-view');
const buy=require('../../src/web/buy-view');
const terms=require('../../src/sales/customer-commercial-terms');

test('purchase instants use the business day while agreed calendar dates stay unchanged',()=>{
 assert.equal(shortDay('2026-12-03T00:43:00.000Z','America/New_York'),'Dec 2');
 assert.equal(shortDay(new Date('2026-12-03T00:43:00.000Z'),'America/New_York'),'Dec 2');
 assert.equal(shortDay('2026-12-03','America/New_York'),'Dec 3');
 assert.equal(shortDay('2026-12-02T23:43:00Z','Asia/Jerusalem'),'Dec 3');
 assert.equal(shortDay('not-a-date','America/New_York'),'');
});

test('purchase milestones and receipt history describe the same business-local event',async()=>{
 const at='2026-12-03T00:43:00Z',page={
  order:{id:'qa-po',createdAt:at,status:'RECEIVED',lines:[],currency:'USD',orderedUnits:4,receivedUnits:4,outstandingUnits:0,subtotal:5,supplierName:'Synthetic supplier'},
  receipts:[{receivedAt:at}],supplierBills:[],billSummary:{approvedTotalMinor:0,paidMinor:0,owedMinor:0},
  events:[{event:'approved',created_at:at},{event:'placed',created_at:at},{event:'received',created_at:at}]
 };
 const result=await buy.purchaseOrderView({query:async()=>({rows:[]})},'qa-workspace',page,{},'2026-12-02','America/New_York');
 assert.deepEqual(result.steps.slice(0,3).map(s=>s.note),['Dec 2','Dec 2','Dec 2']);
 assert.equal(result.steps[3].note,'4 / 4 · Dec 2');
 assert.ok(result.history.every(h=>h.when.includes('Dec 2')&&h.when.includes('7:43 PM')));
 // Two deliveries: the step names the later one, in either order.
 const later='2026-12-07T18:00:00Z';
 for(const receipts of [[{receivedAt:later},{receivedAt:at}],[{receivedAt:at},{receivedAt:later}]]){
  const split=await buy.purchaseOrderView({query:async()=>({rows:[]})},'qa-workspace',{...page,receipts},{},'2026-12-08','America/New_York');
  assert.equal(split.steps[3].note,'4 / 4 · Dec 7');assert.equal(split.steps[3].when,'Dec 7');
 }
 assert.equal(buy.supplierReturnSteps({status:'AUTHORIZED',created_at:at,authorized_at:at},'America/New_York')[1].note,'Dec 2');
});

test('unsaved customer-term wording agrees with the existing invoice due date without changing money rules',()=>{
 assert.equal(terms.describe(null,'USD'),'Default: net 30 days (no saved customer terms)');
 assert.equal(terms.dueFrom(null,'2026-12-02'),'2027-01-01');
 assert.equal(terms.dueFrom({kind:'ON_ACCOUNT',net_days:14},'2026-12-02'),'2026-12-16');
 assert.equal(terms.dueFrom({kind:'BEFORE_FULFILMENT'},'2026-12-02'),'2026-12-02');
});

test('Ask synthesis and independent verification share exact business-local timestamp evidence',async()=>{
 const preferences={timeZone:'America/New_York'},answerPreferences=require('../../src/assistant/postgres-answer-preferences');
 const row={at:'2026-12-03T02:12:53.030Z',agreedDate:'2026-12-03',change:1},evidence=[{rows:[row]}];
 assert.deepEqual(answerPreferences.evidenceClock(evidence,preferences),{timeZone:'America/New_York',
  instants:[{recorded:row.at,businessLocal:'2026-12-02 21:12:53'}]});
 assert.match(answerPreferences.instructions(preferences),/Business time zone: America\/New_York/);
 assert.match(answerPreferences.instructions(preferences),/Preserve date-only business dates unchanged/);
 const schemas=[],provider={async complete(input){schemas.push(input.schemaName);const payload=JSON.parse(input.prompt);
  assert.equal(payload.businessClock.instants[0].businessLocal,'2026-12-02 21:12:53');
  return {data:{answer:'One unit was added on December 2 at 9:12 PM America/New_York.',supported:true,usedSteps:[0]}};},
  async verifyComplete(input){schemas.push(input.schemaName);const payload=JSON.parse(input.prompt);
   assert.equal(payload.businessClock.timeZone,'America/New_York');
   assert.equal(payload.businessClock.instants[0].recorded,row.at);
   return {data:{grounded:true,reason:''}};}};
 const registry=require('../../src/assistant/postgres-capability-registry').registry;
 const result=await require('../../src/assistant/postgres-control-plane').synthesizeReads(provider,'When did stock change?',
  [{step:{contract:registry.get('read.inventory_cost_movements')},args:{},result:{status:'ANSWERED',answer:'One recorded change.',rows:[row],columns:['at','change']}}],{preferences});
 assert.equal(result[0].result.status,'ANSWERED');
 assert.deepEqual(schemas,['stockchief_capability_answer','stockchief_capability_answer_fit']);
 assert.equal(row.at,'2026-12-03T02:12:53.030Z','source timestamps remain immutable');
 assert.equal(row.agreedDate,'2026-12-03','date-only agreements are not shifted');
});
