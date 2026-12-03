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
 assert.equal(buy.supplierReturnSteps({status:'AUTHORIZED',created_at:at,authorized_at:at},'America/New_York')[1].note,'Dec 2');
});

test('unsaved customer-term wording agrees with the existing invoice due date without changing money rules',()=>{
 assert.equal(terms.describe(null,'USD'),'Default: net 30 days (no saved customer terms)');
 assert.equal(terms.dueFrom(null,'2026-12-02'),'2027-01-01');
 assert.equal(terms.dueFrom({kind:'ON_ACCOUNT',net_days:14},'2026-12-02'),'2026-12-16');
 assert.equal(terms.dueFrom({kind:'BEFORE_FULFILMENT'},'2026-12-02'),'2026-12-02');
});
