'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{readPackSize}=require('../../src/imports/pack-size');
test('supplier pack sizes keep clear quantities and reject negative or ambiguous counts',()=>{
 for(const [text,units,unit] of [['24',24,'case'],['case of 24',24,'case'],['100/box',100,'box'],['1,000',1000,'case'],['2.5 kg per bag',2.5,'bag']])assert.deepEqual(readPackSize(text),{units,unit},text);
 for(const text of ['-24','−24','case of -24','12x10x8','0','24%','$24','1/2','1000001'])assert.deepEqual(readPackSize(text),{invalid:true},text);
 assert.equal(readPackSize(''),null);
});
