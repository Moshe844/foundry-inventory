'use strict';
(()=>{
 const form=document.querySelector('#cardknox-payment');if(!form)return;
 const button=form.querySelector('button'),status=document.querySelector('#payment-status'),expiry=form.elements.expiry;
 if(typeof setAccount!=='function'||typeof getTokens!=='function'){button.disabled=true;status.textContent='The secure payment fields could not load. Refresh the page or contact the business.';return;}
 setAccount(form.dataset.ifieldsKey,'StockChief','1.0.0');
 // Cardknox applies these to the actual protected input when its frame is ready.
 if(typeof setIfieldStyle==='function'){
  const style={fontFamily:'system-ui, -apple-system, sans-serif',fontSize:'16px',color:'#20243d',padding:'0 14px',
   width:'100%',height:'100vh',boxSizing:'border-box',display:'block',margin:'0',border:'0',borderRadius:'0',
   outline:'none',boxShadow:'none',appearance:'none',background:'transparent',lineHeight:'normal'};
  setIfieldStyle('card-number',style);setIfieldStyle('cvv',style);
 }
 if(typeof enableAutoFormatting==='function')enableAutoFormatting(' ');
 const frames={card:form.querySelector('[data-ifields-id="card-number"]'),cvv:form.querySelector('[data-ifields-id="cvv"]')};
 const controls={card:form.querySelector('[data-secure-control="card-number"]'),cvv:form.querySelector('[data-secure-control="cvv"]')};
 let sending=false,cardTimer,cardComplete=false,cvvComplete=false,expiryComplete=false;
 function validExpiry(){
  const digits=expiry.value.replace(/\D/g,'');if(digits.length!==4)return false;
  const month=Number(digits.slice(0,2)),year=2000+Number(digits.slice(2)),now=new Date();
  return month>=1&&month<=12&&(year>now.getFullYear()||year===now.getFullYear()&&month>=now.getMonth()+1);
 }
 function expiryValidity(){expiry.setCustomValidity(expiry.value&&!validExpiry()?'Enter a current or future expiry date as MM/YY.':'');}
 expiry.addEventListener('focus',()=>{expiryComplete=validExpiry();});
 expiry.addEventListener('input',()=>{
  const raw=expiry.value.replace(/\D/g,''),digits=raw.length===6?raw.slice(0,2)+raw.slice(-2):raw.slice(0,4);
  expiry.value=digits.length>2?digits.slice(0,2)+'/'+digits.slice(2):digits;
  const complete=validExpiry();expiryValidity();
  if(complete&&!expiryComplete&&document.activeElement===expiry&&typeof focusIfield==='function')focusIfield('cvv');
  expiryComplete=complete;
 });
 if(typeof addIfieldCallback==='function'){
  for(const event of ['focus','blur'])addIfieldCallback(event,data=>{
   const field=data.triggeredByIfield||data.lastIfieldChanged,key=field==='card-number'?'card':field==='cvv'?'cvv':null;
   if(key)controls[key].classList.toggle('is-focused',event==='focus');
   if(event==='blur'&&key==='card')clearTimeout(cardTimer);
  });
 }
 if(typeof addIfieldKeyPressCallback==='function')addIfieldKeyPressCallback(data=>{
  if(sending||!data.ifieldValueChanged)return;
  const field=data.triggeredByIfield||data.lastIfieldChanged;
  if(field==='card-number'){
   clearTimeout(cardTimer);cardComplete=data.cardNumberIsValid===true;
   if(cardComplete&&document.activeElement===frames.card){
    // A valid prefix can grow into a longer PAN. Further input or leaving the
    // field cancels this move, so pasting and 19-digit cards stay intact.
    cardTimer=setTimeout(()=>{if(!sending&&document.activeElement===frames.card){expiry.focus();expiry.select();}},350);
   }
  }else if(field==='cvv'){
   const complete=data.cvvIsValid===true&&data.cvvLength===(data.issuer==='amex'?4:3);
   if(complete&&!cvvComplete&&document.activeElement===frames.cvv&&cardComplete&&validExpiry())button.focus();
   cvvComplete=complete;
  }
 });
 form.addEventListener('submit',event=>{
  event.preventDefault();expiryValidity();if(sending||!form.reportValidity())return;
  sending=true;clearTimeout(cardTimer);button.disabled=true;status.textContent='Securing your payment…';
  getTokens(()=>{status.textContent='Confirming payment. Please keep this page open.';expiry.value=expiry.value.replace(/\D/g,'');HTMLFormElement.prototype.submit.call(form);},
   ()=>{sending=false;button.disabled=false;status.textContent='Check the secure card fields and try again.';},30000);
 });
})();
