'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const zlib=require('node:zlib');
const {restore}=require('../../src/imports/compressed-upload');

const original=Buffer.from('Product,SKU,Location,Quantity\n'+'Copper elbow,CE-050,Main Warehouse,140\n'.repeat(5000));
const packed=zlib.gzipSync(original);
const file=(buffer,filename='stock.csv')=>({field:'file',filename,mimeType:'text/csv',size:buffer.length,buffer});
const options=extra=>({encoding:'gzip',originalBytes:String(original.length),maxBytes:512*1048576,...extra});

test('a disconnected response cannot release expansion memory while its upload handler is still using it',async()=>{
  const {EventEmitter}=require('node:events'),{admitExpanded}=require('../../src/web/multipart');
  const response=new EventEmitter(),other=new EventEmitter();let complete;
  const pending=restore(file(packed),options({admit:bytes=>Boolean(complete=admitExpanded(response,bytes,original.length))}));
  response.emit('close');
  try{assert.equal(admitExpanded(other,original.length,original.length),false,'The first decompression still owns its memory after the connection closes');}
  finally{await pending;if(typeof complete==='function')complete();other.emit('close');}
});

test('expansion leases release once after work and response complete, in either order',()=>{
  const {EventEmitter}=require('node:events'),{admitExpanded}=require('../../src/web/multipart');
  for(const responseFirst of [false,true]){
    const response=new EventEmitter(),other=new EventEmitter(),complete=admitExpanded(response,100,100);
    assert.equal(typeof complete,'function');
    if(responseFirst)response.emit('finish');else complete();
    assert.equal(admitExpanded(other,1,100),false,'Either outstanding owner keeps its reservation');
    if(responseFirst)complete();else response.emit('finish');
    complete();response.emit('close');
    const done=admitExpanded(other,100,100);assert.equal(typeof done,'function');other.emit('close');done();
  }
  const closed=new EventEmitter();closed.destroyed=true;assert.equal(admitExpanded(closed,100,100),false);
  for(const limit of [NaN,Infinity,-1,0])assert.equal(admitExpanded(new EventEmitter(),1,limit),false);
});

test('a compressed text upload is restored to the exact original bytes',async()=>{
  assert.ok(packed.length*10<original.length,'The fixture compresses like a real product export');
  const restored=await restore(file(packed),options());
  assert.ok(restored.buffer.equals(original));
  assert.equal(restored.size,original.length);
  assert.equal(restored.filename,'stock.csv');
});

test('an upload without compression is returned untouched',async()=>{
  const plain=file(original);
  for(const encoding of [undefined,null,''])assert.equal(await restore(plain,{encoding,maxBytes:512*1048576}),plain);
  assert.equal(await restore(null,{maxBytes:512*1048576}),null,'Pasted rows have no file');
});

test('compressed uploads that do not match what the browser declared are refused',async()=>{
  await assert.rejects(restore(file(packed),options({encoding:'br'})),{code:'validation_error'});
  await assert.rejects(restore(file(packed,'stock.xlsx'),options()),/Only CSV, TSV, text, JSON, XML and HTML/);
  await assert.rejects(restore(file(original),options()),/compressed upload could not be read/,'Bytes that are not gzip are refused');
  await assert.rejects(restore(file(packed.subarray(0,packed.length-40)),options()),/compressed upload could not be read|arrived incomplete/);
  await assert.rejects(restore(file(packed),options({originalBytes:String(original.length-1)})),/larger than the size your browser reported/,
    'Decompression stops at the declared size instead of expanding further');
  await assert.rejects(restore(file(packed),options({originalBytes:String(original.length+1)})),/arrived incomplete/);
  for(const originalBytes of [undefined,'','0','-5','1.5','abc'])
    await assert.rejects(restore(file(packed),options({originalBytes})),/size of the selected file could not be confirmed/);
  await assert.rejects(restore(file(packed),options({maxBytes:original.length-1})),/exceeds the .* upload limit/);
  await assert.rejects(restore(null,options()),/Choose a file/);
});

test('restoring a compressed upload needs room in the upload memory budget',async()=>{
  const admitted=[];
  await restore(file(packed),options({admit:bytes=>{admitted.push(bytes);return true;}}));
  assert.deepEqual(admitted,[original.length]);
  await assert.rejects(restore(file(packed),options({admit:()=>false})),{code:'rate_limited',status:429});
});

