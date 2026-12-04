'use strict';

// A large spreadsheet export can take many minutes to upload on a slow
// connection. The import page compresses text files (CSV, TSV, text, JSON, XML,
// HTML) in the browser first; product exports shrink about ten times. This
// restores the exact original bytes before anything reads them, so the saved
// source, its checksum, the size limits and every later step see the original
// file, exactly as an uncompressed upload.

const zlib=require('node:zlib');
const {promisify}=require('node:util');
const {ValidationError,RateLimitError}=require('../domain/errors');

const gunzip=promisify(zlib.gunzip);
const TEXT=/\.(csv|tsv|txt|json|xml|html?)$/i;

async function restore(file,{encoding,originalBytes,maxBytes,admit=()=>true}={}){
  if(encoding===undefined||encoding===null||encoding==='')return file;
  if(encoding!=='gzip')throw new ValidationError('This upload used a compression StockChief does not read. Choose Read the file again.');
  if(!file||!Buffer.isBuffer(file.buffer))throw new ValidationError('Choose a file, or paste your data.');
  if(!TEXT.test(String(file.filename||'')))throw new ValidationError('Only CSV, TSV, text, JSON, XML and HTML files can be sent compressed.');
  const expected=Number(originalBytes);
  if(!Number.isSafeInteger(expected)||expected<1)throw new ValidationError('The size of the selected file could not be confirmed. Choose Read the file again.');
  if(expected>maxBytes)throw new ValidationError('This file exceeds the '+Math.floor(maxBytes/1048576)+' MB upload limit. Split it into smaller files.');
  if(file.buffer.length<18||file.buffer[0]!==0x1f||file.buffer[1]!==0x8b)throw new ValidationError('The compressed upload could not be read. Choose Read the file again.');
  // The restored file needs its own memory, beyond the compressed request the
  // upload parser already counted.
  if(!admit(expected))throw new RateLimitError('Other files are being saved. Retry this upload shortly.');
  let buffer;
  try{buffer=await gunzip(file.buffer,{maxOutputLength:expected});}
  catch(error){
    throw new ValidationError(error?.code==='ERR_BUFFER_TOO_LARGE'
      ?'The file is larger than the size your browser reported. Choose Read the file again.'
      :'The compressed upload could not be read. Choose Read the file again.');
  }
  if(buffer.length!==expected)throw new ValidationError('The upload arrived incomplete. Choose Read the file again.');
  return {...file,buffer,size:buffer.length};
}

module.exports={restore,TEXT};
