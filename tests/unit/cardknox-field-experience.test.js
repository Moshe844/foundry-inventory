'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../../src/web/public/cardknox-payment.js'),'utf8');

function fixture({sdk=true}={}){
 const callbacks={},timers=new Map(),styles={},calls={tokens:0,submitted:0,focus:[]};let nextTimer=0,tokenSuccess,tokenError;
 const document={activeElement:null};
 function element(value=''){
  const events={},classes=new Set();return {value,disabled:false,textContent:'',classList:{toggle(c,on){on?classes.add(c):classes.delete(c);},contains:c=>classes.has(c)},
   addEventListener(name,fn){events[name]=fn;},emit(name){events[name]?.({preventDefault(){}});},
   focus(){document.activeElement=this;this.emit('focus');},select(){this.selected=true;},setCustomValidity(message){this.validationMessage=message;}};
 }
 const button=element(),status=element(),expiry=element(),card=element(),cvv=element(),cardControl=element(),cvvControl=element();
 const form={dataset:{ifieldsKey:'public-fixture-only'},elements:{expiry},querySelector(s){return {button,'[data-ifields-id="card-number"]':card,'[data-ifields-id="cvv"]':cvv,'[data-secure-control="card-number"]':cardControl,'[data-secure-control="cvv"]':cvvControl}[s];},
  addEventListener(name,fn){this[name]=fn;},reportValidity(){return Boolean(expiry.value&&!expiry.validationMessage);}};
 document.querySelector=s=>s==='#cardknox-payment'?form:s==='#payment-status'?status:null;
 const context={document,Date,setTimeout(fn){const id=++nextTimer;timers.set(id,fn);return id;},clearTimeout(id){timers.delete(id);},
  HTMLFormElement:{prototype:{submit(){calls.submitted++;calls.expiryAtSubmission=expiry.value;}}},
  setIfieldStyle(name,style){styles[name]=style;},enableAutoFormatting(separator){calls.separator=separator;},
  focusIfield(name){calls.focus.push(name);(name==='cvv'?cvv:card).focus();},
  addIfieldCallback(name,fn){callbacks[name]=fn;},addIfieldKeyPressCallback(fn){callbacks.input=fn;}};
 if(sdk)Object.assign(context,{setAccount(...args){calls.account=args;},getTokens(ok,error){calls.tokens++;tokenSuccess=ok;tokenError=error;}});
 vm.runInNewContext(source,context);
 return {document,form,button,status,expiry,card,cvv,cardControl,cvvControl,styles,calls,
  input(data){callbacks.input({ifieldValueChanged:true,...data});},event(name,data){callbacks[name](data);},
  flush(){const tasks=[...timers.values()];timers.clear();tasks.forEach(fn=>fn());},pending:()=>timers.size,
  submit(){form.submit({preventDefault(){}});},tokenSuccess:()=>tokenSuccess(),tokenError:()=>tokenError()};
}
const validCard={triggeredByIfield:'card-number',cardNumberIsValid:true,cardNumberLength:16,issuer:'visa'};

test('provider inputs lose native borders and match expiry styling without collecting PAN or CVV',()=>{
 const f=fixture();assert.equal(f.calls.separator,' ');
 for(const field of ['card-number','cvv']){assert.equal(f.styles[field].border,'0');assert.equal(f.styles[field].appearance,'none');assert.equal(f.styles[field].height,'100vh');assert.equal(f.styles[field].fontSize,'16px');assert.equal(f.styles[field].boxSizing,'border-box');}
 f.event('focus',{triggeredByIfield:'card-number'});assert(f.cardControl.classList.contains('is-focused'));
 f.event('blur',{triggeredByIfield:'card-number'});assert(!f.cardControl.classList.contains('is-focused'));
 assert.equal(f.calls.tokens,0);assert.equal(f.calls.submitted,0);
});

test('only completed card input advances, waits for longer cards and never steals focus from another field',()=>{
 const f=fixture();f.card.focus();f.input({...validCard,cardNumberIsValid:false,cardNumberLength:12});f.flush();assert.equal(f.document.activeElement,f.card);
 f.input(validCard);assert.equal(f.document.activeElement,f.card);assert.equal(f.pending(),1);
 f.input({...validCard,cardNumberIsValid:false,cardNumberLength:17});assert.equal(f.pending(),0);
 f.input({...validCard,cardNumberLength:19});f.flush();assert.equal(f.document.activeElement,f.expiry);assert(f.expiry.selected);
 f.card.focus();f.input(validCard);f.input({...validCard,cardNumberLength:19});assert.equal(f.pending(),1);f.flush();assert.equal(f.document.activeElement,f.expiry,'pasting the rest of a valid longer card rearms the wait');
 f.card.focus();f.input(validCard);f.button.focus();f.flush();assert.equal(f.document.activeElement,f.button);
 f.card.focus();f.input(validCard);f.event('blur',{triggeredByIfield:'card-number'});assert.equal(f.pending(),0);
 f.input({...validCard,ifieldValueChanged:false});assert.equal(f.pending(),0);
});

test('a formatted valid expiry advances to protected CVV; incomplete, invalid and expired dates do not',()=>{
 const f=fixture();f.expiry.focus();
 for(const value of ['1','12','13/49','01/00']){f.expiry.value=value;f.expiry.emit('input');assert.equal(f.document.activeElement,f.expiry,value);}
 f.expiry.value='1249';f.expiry.emit('input');assert.equal(f.expiry.value,'12/49');assert.equal(f.document.activeElement,f.cvv);assert.equal(f.calls.focus.at(-1),'cvv');
 f.expiry.value='';f.expiry.focus();f.expiry.value='12/2049';f.expiry.emit('input');assert.equal(f.expiry.value,'12/49');assert.equal(f.document.activeElement,f.cvv);
});

test('three-digit CVV and four-digit Amex CVV focus Pay without submitting',()=>{
 for(const [issuer,length] of [['visa',3],['amex',4]]){
  const f=fixture();f.card.focus();f.input({...validCard,issuer,cardNumberLength:issuer==='amex'?15:16});f.flush();f.expiry.value='1249';f.expiry.emit('input');
  f.input({triggeredByIfield:'cvv',issuer,cvvLength:length-1,cvvIsValid:false});assert.equal(f.document.activeElement,f.cvv);
  f.input({triggeredByIfield:'cvv',issuer,cvvLength:length,cvvIsValid:true});assert.equal(f.document.activeElement,f.button);
  assert.equal(f.calls.tokens,0);assert.equal(f.calls.submitted,0);
 }
});

test('only an explicit submit tokenizes, preserves retry and sends the existing MMYY contract once',()=>{
 const f=fixture();f.expiry.value='12/49';f.submit();assert.equal(f.calls.tokens,1);assert(f.button.disabled);assert.equal(f.calls.submitted,0);
 f.submit();assert.equal(f.calls.tokens,1);f.tokenError();assert.equal(f.button.disabled,false);assert.equal(f.expiry.value,'12/49');
 f.submit();assert.equal(f.calls.tokens,2);f.tokenSuccess();assert.equal(f.calls.submitted,1);assert.equal(f.calls.expiryAtSubmission,'1249');
 const missing=fixture({sdk:false});assert(missing.button.disabled);assert.match(missing.status.textContent,/could not load/);
});
