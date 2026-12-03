'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const script=fs.readFileSync(path.join(__dirname,'../../src/web/public/document-file-picker.js'),'utf8');
function setup(picker){
 const fixtures=[0,1].map(()=>{const events={},changes=[],input={files:[{name:'previous.xlsx'}],dispatchEvent:e=>changes.push(e)},fallback={files:[],clicks:0,click(){this.clicks++;},addEventListener:(name,fn)=>events['fallback:'+name]=fn},status={textContent:''};const form={querySelector:selector=>({'[data-device-file-picker]':input,'[data-document-fallback]':fallback,'[data-document-picker-status]':status})[selector]},button={form,disabled:false,addEventListener:(name,fn)=>events[name]=fn};return {input,fallback,status,button,events,changes};});
 class Transfer{constructor(){this.files=[];this.items={add:file=>this.files.push(file)};}}
 vm.runInNewContext(script,{window:picker?{showOpenFilePicker:picker}:{},document:{querySelectorAll:()=>fixtures.map(f=>f.button)},DataTransfer:Transfer,Event:class{constructor(type,options){this.type=type;this.bubbles=options.bubbles;}}});
 return fixtures;
}
test('document browse requests one Downloads file and hands exact selection to the existing upload input only',async()=>{
 let options,calls=0;const file={name:'Downloaded inventory.xlsx',bytes:Buffer.from([80,75,3,4,0,9])};
 const [f,other]=setup(async input=>{calls++;options=input;return [{getFile:async()=>file}];});
 await f.events.click();assert.equal(calls,1);assert.equal(options.startIn,'downloads');assert.equal(options.multiple,false);assert.equal(options.excludeAcceptAllOption,false);assert.equal(options.mode,undefined,'No directory or write permission request');assert(options.types[0].accept['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes('.xlsx'));
 assert.equal(f.input.files[0],file);assert.deepEqual(f.input.files[0].bytes,Buffer.from([80,75,3,4,0,9]));assert.equal(f.changes.length,1);assert.equal(f.changes[0].type,'change');assert.equal(f.changes[0].bubbles,true);assert.match(f.status.textContent,/Downloaded inventory.xlsx/);assert.equal(f.button.disabled,false);assert.equal(other.input.files[0].name,'previous.xlsx');assert.equal(f.fallback.clicks,0);
});
test('cancelling Downloads keeps the previous selection and does not open another chooser',async()=>{
 const [f]=setup(async()=>{throw Object.assign(new Error('cancelled'),{name:'AbortError'});});
 await f.events.click();assert.equal(f.input.files[0].name,'previous.xlsx');assert.equal(f.changes.length,0);assert.equal(f.fallback.clicks,0);assert.equal(f.status.textContent,'');assert.equal(f.button.disabled,false);
});
test('older browsers use the separate document-only selector without changing the original media-capable input',async()=>{
 const [f]=setup();await f.events.click();assert.equal(f.fallback.clicks,1);const file={name:'Downloads.csv',bytes:'SKU,Qty\nTEST,0'};f.fallback.files=[file];f.fallback.value='selected';f.events['fallback:change']();assert.equal(f.input.files[0],file);assert.equal(f.changes.length,1);assert.equal(f.fallback.value,'');
});
test('permission failure is reported without retries, another prompt or replacing an existing file',async()=>{
 let calls=0;const [f]=setup(async()=>{calls++;throw Object.assign(new Error('denied'),{name:'SecurityError'});});await f.events.click();assert.equal(calls,1);assert.equal(f.fallback.clicks,0);assert.equal(f.changes.length,0);assert.equal(f.input.files[0].name,'previous.xlsx');assert.match(f.status.textContent,/permissions/);assert.equal(f.button.disabled,false);
});
test('an unsupported native document picker requires a fresh explicit click before fallback',async()=>{
 let calls=0;const [f]=setup(async()=>{calls++;throw Object.assign(new Error('unsupported'),{name:'NotSupportedError'});});await f.events.click();assert.equal(calls,1);assert.equal(f.fallback.clicks,0);assert.match(f.status.textContent,/Click Browse files again/);await f.events.click();assert.equal(calls,1);assert.equal(f.fallback.clicks,1);assert.equal(f.changes.length,0);
});
