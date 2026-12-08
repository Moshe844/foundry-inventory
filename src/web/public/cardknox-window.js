'use strict';
(()=>{
 function paymentUrl(value){try{const url=new URL(value,location.href);return url.origin===location.origin&&/^\/pay\/cardknox\/[A-Za-z0-9_-]{43}$/.test(url.pathname)&&!url.search&&!url.hash?url.href:null;}catch{return null;}}
 let dialog,frame,returnFocus;
 function open(url,opener){
  if(!dialog){
   dialog=document.createElement('dialog');dialog.className='sc-card-payment';dialog.setAttribute('aria-label','Secure card payment');
   const head=document.createElement('div');head.className='sc-card-payment__head';
   const title=document.createElement('div'),strong=document.createElement('strong'),note=document.createElement('small');strong.textContent='Take a card payment';note.textContent='Secure checkout · Sola / Cardknox';title.append(strong,note);
   const close=document.createElement('button');close.type='button';close.setAttribute('aria-label','Close payment');close.textContent='×';close.addEventListener('click',()=>dialog.close());
   head.append(title,close);frame=document.createElement('iframe');frame.title='Secure Sola card payment';frame.referrerPolicy='no-referrer';dialog.append(head,frame);document.body.append(dialog);
   dialog.addEventListener('close',()=>{frame.removeAttribute('src');returnFocus?.focus();location.reload();});
   frame.addEventListener('load',()=>{try{if(frame.contentDocument?.querySelector('[data-payment-state="PAID"]'))location.reload();}catch{}});
  }
  returnFocus=opener;frame.src=url;if(!dialog.open)dialog.showModal();
 }
 document.addEventListener('click',event=>{if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;const opener=event.target.closest('a[href],[data-pay-open]');if(!opener)return;const url=paymentUrl(opener.getAttribute('data-pay-open')||opener.getAttribute('href'));if(!url)return;event.preventDefault();event.stopImmediatePropagation();open(url,opener);},true);
 const ready=()=>{const candidate=document.querySelector('#pay-window[data-open-now]');const url=paymentUrl(candidate?.getAttribute('data-open-now'));if(url)open(url,null);};
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();
})();
