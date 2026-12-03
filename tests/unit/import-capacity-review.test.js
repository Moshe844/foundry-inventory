'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ejs=require('ejs');
const {check,review:capacity}=require('../../src/imports/postgres-capacity-review'),approval=require('../../src/imports/approval-review');
const plan={id:'large',status:'READY',approvalStatus:'AWAITING_APPROVAL',recordsDetected:800000,recordsValid:800000,recordsInvalid:0,fieldMappings:{name:0,code:1,quantity:2},transformations:{},conflicts:[]};

test('an 800k-row / 750k-SKU preview exposes the separate product blocker before approval',()=>{
 const checks=[check('import_rows','Rows per file',800000,{hardLimit:1000000},{perFile:true}),check('products','Products',750000,{used:35,hardLimit:250000}),check('active_skus','SKUs',750000,{used:97,hardLimit:1000000})];
 assert.deepEqual(checks.map(r=>r.blocked),[false,true,false]);assert.equal(checks[1].projected,750035);
 const capacityReview={state:'blocked',checks,newProducts:750000,newSkus:750000},review=approval.review(plan,{capacityReview});
 assert.equal(review.canApprove,false);assert.equal(review.needsCapacity,true);assert.deepEqual(review.blockers.map(r=>r.code),['capacity-products']);
 assert.match(review.blockers[0].detail,/750,000.*35.*750,035.*250,000/);
 const filename=path.join(__dirname,'../../src/web/views/imports/_capacity-review.ejs'),html=ejs.render(fs.readFileSync(filename,'utf8'),{capacityReview,plan},{filename});
 assert.match(html,/data-capacity-meter="products" data-capacity-status="blocked"/);assert.match(html,/750,035/);assert.match(html,/250,000/);assert.match(html,/This file cannot be approved/);
 assert.match(html,/data-capacity-meter="active_skus" data-capacity-status="fits"/);assert.match(html,/data-capacity-meter="import_rows" data-capacity-status="fits"/);
});

test('grouped variants, reservations, exact limits and unlimited grants retain their distinct capacities',()=>{
 assert.equal(check('products','Products',200000,{used:50000,hardLimit:250000}).blocked,false);
 assert.equal(check('active_skus','SKUs',750000,{used:5,hardLimit:1000000}).blocked,false);
 assert.equal(check('active_skus','SKUs',4,{used:5,capacityUsed:7,hardLimit:10}).blocked,true);
 assert.equal(check('products','Products',750000,{used:35,hardLimit:null}).blocked,false);
 for(const invalid of [-1,NaN,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>check('products','Products',invalid,{used:35,hardLimit:250000}));
 const unavailable=approval.review(plan,{capacityReview:{state:'unavailable',checks:[],reason:'Refresh the capacity check.'}});
 assert.equal(unavailable.canApprove,false);assert.equal(unavailable.blockers[0].href,'#import-capacity');
});

test('a bounded count timeout cannot advertise approval or cache a failed result',async()=>{
 let attempts=0;const database={transaction:async()=>{attempts++;throw Object.assign(new Error('statement timeout'),{code:'57014'});}};
 for(let i=0;i<2;i++){
  const result=await capacity(database,'owned', {...plan,integrityHash:'frozen'});
  assert.equal(result.state,'unavailable');assert.equal(approval.review(plan,{capacityReview:result}).canApprove,false);
 }
 assert.equal(attempts,2);
});
