'use strict';const test=require('node:test'),assert=require('node:assert/strict'),planned=require('../../src/imports/planned-locations');
test('location proposals weigh each distinct place once and keep every rule',()=>{
 const context={locationByName:new Map([['nj-main',[{id:'loc_1',name:'NJ-Main'}]]])},mappings={location:0};
 const rows=[...Array.from({length:5000},(_,i)=>({sourceRow:i+2,cells:[i%2?'NJ-Main':'nj-main ']})),
  ...['New Room','New Room','new room',' Annex ','Annex','',' '.repeat(3),'x'.repeat(121)].map((place,i)=>({sourceRow:6000+i,cells:[place]}))];
 assert.deepEqual(planned.proposals({rows},mappings,context),[{source:'New Room',name:'New Room',kind:'other'},{source:'Annex',name:'Annex',kind:'other'}]);
 // Two different source texts still cannot silently become one location.
 assert.throws(()=>planned.proposals({rows:[{sourceRow:2,cells:['Back']},{sourceRow:3,cells:['Front']},{sourceRow:4,cells:['Back']}]},mappings,context,
  {proposedLocations:{Back:{name:'Store'},Front:{name:'Store'}}}),/cannot silently become one location/);
 // A proposal named like an existing place is refused, however often it repeats.
 assert.throws(()=>planned.proposals({rows:[{sourceRow:2,cells:['Main hall']},{sourceRow:3,cells:['Main hall']}]},mappings,context,
  {proposedLocations:{'Main hall':{name:'NJ-Main'}}}),/already belongs to a location/);
});
test('location proposals in slices match the single pass and let other work run',async()=>{
 const context={locationByName:new Map([['nj-main',[{id:'loc_1',name:'NJ-Main'}]]])},mappings={location:0};
 const rows=Array.from({length:20000},(_,i)=>({sourceRow:i+2,cells:[['NJ-Main','Dock '+i%7,'dock '+i%7,''][i%4]]}));
 let turns=0,finished=false;const spin=()=>{turns+=1;if(!finished)setImmediate(spin);};setImmediate(spin);
 const sliced=await planned.proposalsInSlices({rows},mappings,context,{},{slice:1000});finished=true;
 assert.deepEqual(sliced,planned.proposals({rows},mappings,context));assert.equal(sliced.length,7);assert(turns>=10,'other work ran between slices: '+turns);
 assert.deepEqual(await planned.proposalsInSlices({rows},{},context),[]);
});
