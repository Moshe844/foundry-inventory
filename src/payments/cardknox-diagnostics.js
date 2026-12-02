'use strict';
const RESULT_CODES=new Set(['A','D','E']);
function responseDiagnostic(command,httpStatus,result,requestId){
 if(!['cc:sale','cc:refund'].includes(command))return null;
 const readable=Boolean(result&&typeof result==='object'&&!Array.isArray(result));
 const numeric=value=>typeof value==='string'&&/^\d{1,24}$/.test(value)?value:null;
 return {command,httpStatus:Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599?httpStatus:null,
  responseReadable:readable,result:readable&&RESULT_CODES.has(result.xResult)?result.xResult:null,
  errorCode:readable&&typeof result.xErrorCode==='string'&&/^\d{1,8}$/.test(result.xErrorCode)?result.xErrorCode:null,
  reference:readable?numeric(result.xRefNum):null,
  requestKey:typeof requestId==='string'&&/^cardknox-capture:ckattempt_[a-z0-9]{8,64}$/.test(requestId)?requestId:null};
}
function recordResponse(command,httpStatus,result,requestId){
 const detail=responseDiagnostic(command,httpStatus,result,requestId);
 if(detail)try{console.info('[stockchief] Sola gateway response',JSON.stringify(detail));}catch{}
 return detail;
}
module.exports={responseDiagnostic,recordResponse};
