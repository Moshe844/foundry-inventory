'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {presentation}=require('../../src/commercial/plan-fit');

test('plan outcomes follow the actual displayed capability contract rather than the tier name',()=>{
 const growth={id:'growth',features:[{capability:'authority.advanced'},{capability:'planning.transfer_before_buy'}]};
 assert.deepEqual(presentation(growth).outcomes.map(o=>o.capability),['authority.advanced','planning.transfer_before_buy']);
 assert(!presentation(growth).outcomes.some(o=>o.capability.startsWith('automation.')));
 assert.deepEqual(presentation({...growth,features:[]}).outcomes,[],'A tier name alone cannot advertise a disabled capability');
 const pro=presentation({id:'pro',features:[{capability:'automation.transfers'}]});
 assert.deepEqual(pro.outcomes.map(o=>o.capability),['automation.transfers'],'Unavailable purchasing and migration assistance are omitted');
 assert.match(pro.outcomes[0].text,/eligible.*approved limits/);
});

test('custom or unknown plans make no standard automation or capacity promise',()=>{
 for(const id of ['enterprise','other']){
  const plan={id,features:[],monthly_amount_minor:null},before=JSON.stringify(plan),copy=presentation(plan);
  assert.deepEqual(copy.outcomes,[]);assert.match(copy.audience,/agreed/);assert.match(copy.decision,/agreeing a custom scope/);
  assert.equal(JSON.stringify(plan),before);
 }
});
