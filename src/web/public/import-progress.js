'use strict';
(()=>{
 if(window.StockChiefImportProgressLoaded)return;
 window.StockChiefImportProgressLoaded=true;
 document.querySelectorAll('[data-direct-import-upload]').forEach(form=>{
  let running=false,saved;
  const notice=document.createElement('p');notice.setAttribute('role','status');form.append(notice);
  form.addEventListener('submit',async event=>{
   if(form.querySelector('[name=readingMode]')?.value!=='standard'||!/\.(csv|tsv|txt|xlsx|xlsm|xlsb|xls|ods|json|xml|html?|docx)$/i.test(form.querySelector('[type=file]')?.files?.[0]?.name||''))return;
   event.preventDefault();event.stopImmediatePropagation();if(running)return;running=true;
   const button=form.querySelector('[type=submit]'),label=button?.textContent;
   if(button)button.disabled=true;
   const json=async(url,body)=>{
    const response=await fetch(url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
    const result=await response.json().catch(()=>null);
    if(!response.ok)throw new Error(response.status<500&&(result?.error?.message||result?.message)||'The upload could not be confirmed. Your file is safe; try again.');
    return result;
   };
   try{
    const file=form.querySelector('[type=file]')?.files?.[0];if(!file)throw new Error('Choose a file first.');
    const fields=Object.fromEntries([...form.querySelectorAll('input[type=hidden]')].map(input=>[input.name,input.value]));
    const requestKey=fields.uploadKey;
    if(!saved||saved.requestKey!==requestKey){
     notice.textContent='Checking your file before a secure upload…';
     const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
     const sha256=[...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
     const intent=await json('/imports/direct-upload',{...fields,filename:file.name,bytes:file.size,sha256,requestKey,readingMode:'standard'});
     const upload=new FormData();for(const [key,value]of Object.entries(intent.upload.fields))upload.append(key,value);upload.append('file',file);
     notice.textContent='Uploading your file securely. Keep this tab open until the upload finishes.';
     const response=await fetch(intent.upload.url,{method:'POST',body:upload,credentials:'omit',signal:AbortSignal.timeout(600000)});
     if(!response.ok)throw new Error('The file upload was interrupted. Select the file again to retry.');
     saved={id:intent.id,requestKey};
    }
    notice.textContent='File uploaded. Saving its place in the import queue…';
    const result=await json('/imports/direct-upload/'+encodeURIComponent(saved.id)+'/complete',fields);
    const destination=new URL(result.location,location.origin);
    if(destination.origin!==location.origin||!destination.pathname.startsWith('/imports/uploads/'))throw new Error('Open Imports to review the saved file.');
    location.assign(destination.href);
   }catch(error){notice.textContent=error.message||'The upload could not finish. Please try again.';}
   finally{running=false;if(button){button.disabled=false;button.textContent=label;}}
  },true);
 });
 // A large spreadsheet can take minutes to upload on a slow connection. Text
 // files are compressed in the browser first (product exports shrink about ten
 // times; the server restores the exact original before checking or saving
 // it), and the upload shows real progress instead of an endless spinner.
 // Registered after the direct-upload handler, which stops this one for files
 // it sends straight to storage.
 document.querySelectorAll('[data-import-file-upload]').forEach(form=>{
  const input=form.querySelector('input[type=file][name=file]'),button=form.querySelector('[type=submit]'),panel=form.querySelector('[data-import-upload-progress]');
  if(!input||!button||!panel||typeof XMLHttpRequest!=='function'||typeof FormData!=='function')return;
  const title=panel.querySelector('[data-import-upload-title]'),count=panel.querySelector('[data-import-upload-count]'),detail=panel.querySelector('[data-import-upload-detail]');
  const track=panel.querySelector('[data-import-upload-track]'),fill=track?.firstElementChild,problem=form.querySelector('[data-import-upload-error]');
  const size=value=>value>=1048576?(value/1048576).toFixed(1)+' MB':Math.max(1,Math.round(value/1024))+' KB';
  const remaining=seconds=>seconds>=90?'about '+Math.round(seconds/60)+' min left':'about '+Math.max(1,Math.round(seconds))+' s left';
  const meter=percent=>{if(!track||!fill)return;track.classList.toggle('is-indeterminate',percent===null);fill.style.width=(percent===null?32:percent)+'%';};
  let running=false;
  form.addEventListener('submit',async event=>{
   const file=input.files?.[0];
   if(event.defaultPrevented||!file)return;
   event.preventDefault();event.stopImmediatePropagation();if(running)return;running=true;
   const label=button.innerHTML,payload=new FormData(form);
   button.disabled=true;button.setAttribute('aria-busy','true');button.textContent='Uploading…';
   if(problem)problem.hidden=true;panel.hidden=false;count.textContent='';meter(null);
   const fail=message=>{running=false;panel.hidden=true;button.disabled=false;button.removeAttribute('aria-busy');button.innerHTML=label;
    if(problem){problem.textContent=message;problem.hidden=false;}};
   let sent=file;
   const compressFrom=Number(form.dataset.compressFrom||1048576);
   if(file.size>=compressFrom&&/\.(csv|tsv|txt|json|xml|html?)$/i.test(file.name)&&typeof CompressionStream==='function'){
    title.textContent='Preparing your file';detail.textContent='Compressing '+size(file.size)+' so it uploads faster. Nothing is changed in your file.';
    try{const packed=await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob();
     if(packed.size<file.size*0.9){sent=new File([packed],file.name,{type:file.type||'application/octet-stream'});payload.set('file',sent,file.name);payload.set('fileEncoding','gzip');payload.set('fileBytes',String(file.size));}}
    catch{sent=file;}
   }
   const compressed=sent!==file,started=performance.now(),request=new XMLHttpRequest();
   title.textContent='Uploading your file';detail.textContent=compressed?'Sending '+size(sent.size)+' (compressed from '+size(file.size)+'). Keep this page open until the upload finishes.':'Keep this page open until the upload finishes.';
   request.open('POST',form.action);request.setRequestHeader('Accept','application/json');request.setRequestHeader('X-Requested-With','XMLHttpRequest');
   request.upload.addEventListener('progress',progress=>{
    if(!progress.lengthComputable||!progress.total)return;
    const percent=Math.min(100,Math.floor(progress.loaded/progress.total*100)),seconds=(performance.now()-started)/1000;
    meter(percent);count.textContent=percent+'% · '+size(progress.loaded)+' of '+size(progress.total);
    if(progress.loaded>=progress.total){title.textContent='Saving your file';meter(null);count.textContent='';detail.textContent='Upload complete. Opening the reading progress…';return;}
    if(seconds>=3&&progress.loaded>0)detail.textContent=remaining((progress.total-progress.loaded)/(progress.loaded/seconds))+(compressed?' · compressed from '+size(file.size):'')+'. Keep this page open until the upload finishes.';
   });
   request.addEventListener('load',()=>{
    let result=null;try{result=JSON.parse(request.responseText);}catch{}
    if(request.status>=200&&request.status<300&&result?.location){const destination=new URL(result.location,location.origin);if(destination.origin===location.origin){location.assign(destination.href);return;}}
    const message=result?.error?.message||result?.message;
    fail(typeof message==='string'&&message.trim()?message:request.status===413?'This file is larger than the upload limit shown on this page.':request.status===401||request.status===403?'Your upload was not accepted. Reload this page, sign in if asked, and choose Read the file again.':'StockChief could not save this upload. Choose Read the file again.');
   });
   request.addEventListener('error',()=>fail('The upload was interrupted. Check your connection and choose Read the file again.'));
   request.addEventListener('abort',()=>fail('The upload was stopped. Choose Read the file again.'));
   request.send(payload);
  },true);
 });
 function nextStep(){
  const query=new URL(location.href).searchParams;if(query.has('page')||query.has('rows'))return;
  const active=document.querySelector('[data-preview-revision][data-revision-active="yes"]')||document.querySelector('[data-import-current-step] [data-import-detail]');
  const approved=document.querySelector('[data-import-current-step] form[action$="/run"], [data-import-current-step] form[action$="/retry"]');
  const result=document.querySelector('[data-import-current-step] .badge--ok');
  const target=active||((approved||result)?document.querySelector('[data-import-current-step]'):null)||document.querySelector('#import-approval-review a[href^="#"]');
  if(!target)return;
  const step=target.matches('a')?document.querySelector(target.getAttribute('href')):target;
  if(!step)return;
  if(approved||result||active){
   document.querySelectorAll('[data-import-source-details]').forEach(details=>details.open=false);
   const current=active?.closest('[id]')||document.querySelector('[data-import-current-step]');
   if(current?.id)history.replaceState(history.state,'',location.pathname+location.search+'#'+current.id);
  }
  // A former question's hash must not keep a completed or running import
  // scrolled to an obsolete step after a redirect or progress refresh.
  if(step.closest('details'))step.closest('details').open=true;
  step.setAttribute('tabindex','-1');step.focus({preventScroll:true});
  // A question already on screen stays where it is; only one further down is brought up.
  const top=step.getBoundingClientRect().top;if(top<0||top>innerHeight*0.6)step.scrollIntoView({block:'start',behavior:'instant'});
 }
 const advance=()=>requestAnimationFrame(()=>requestAnimationFrame(nextStep));
 if(document.readyState==='complete')advance();else window.addEventListener('load',advance,{once:true});
 const clock=window.StockChiefFormat.create(document.documentElement.dataset.timeZone);const format=value=>clock.dateTime(value);
 document.querySelectorAll('[data-import-time]').forEach(time=>{if(Number.isFinite(Date.parse(time.dateTime))){time.textContent=format(time.dateTime);time.title=time.dateTime;}});
 document.querySelectorAll('[data-import-file-upload]').forEach(form=>form.querySelector('[type=file]')?.addEventListener('change',()=>{const key=form.querySelector('[name=uploadKey]');if(key)key.value=crypto.randomUUID();}));
 const sourceGroups=new Map();
 document.querySelectorAll('[data-source-hide]').forEach(button=>button.addEventListener('click',()=>{
   const panel=button.closest('[data-source-upload]');
   // A completed/stopped global notice is presentation only. Its saved file,
   // plan refusal, job and source bytes remain untouched in import history.
   if(panel&&panel.dataset.sourceActive!=='yes')panel.remove();
 }));
 document.querySelectorAll('[data-source-upload][data-source-active="yes"]').forEach(panel=>{const url=new URL(panel.dataset.sourceUpload,location.origin);if(url.origin!==location.origin)return;const entry=sourceGroups.get(url.pathname)||{panels:[],finished:false};entry.panels.push(panel);sourceGroups.set(url.pathname,entry);});
 if(sourceGroups.size){let pending=false;
  const refresh=async()=>{if(pending||document.hidden)return;pending=true;
   try{await Promise.all([...sourceGroups].filter(([,entry])=>!entry.finished).map(async([endpoint,entry])=>{
    try{const response=await fetch(endpoint,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'},signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('unavailable');const state=await response.json();
     for(const panel of entry.panels){const set=(selector,text)=>{const node=panel.querySelector(selector);if(node)node.textContent=text;};set('[data-source-label]',state.label);
      panel.dataset.sourceActive=state.active?'yes':'no';
      set('[data-source-rows]',!state.active&&!state.ready?'Reading has stopped. No products or stock were imported.':(state.worksheets>1?state.worksheets+' sheets read · ':'')+(state.totalRows===null?'Counting the rows in your file…':(state.processedRows??0).toLocaleString()+' / '+state.totalRows.toLocaleString()+' rows checked and prepared'));
      const plan=panel.querySelector('[data-source-plan]');if(plan)plan.hidden=!state.planBlocked;
      const meter=panel.querySelector('[data-source-meter]');if(meter){meter.max=state.totalRows||1;if(state.processedRows===null)meter.removeAttribute('value');else meter.value=state.processedRows;meter.hidden=!state.active&&!state.ready;}
      // The four plain steps a person sees, from the worker's finer stages.
      const rank={queued:-1,reading:0,matching:0,understanding:1,checking:2,saving:3,ready:4}[state.stage]??-1,stages=panel.querySelector('[data-source-stages]');
      if(stages){stages.hidden=!state.active&&!state.ready;[...stages.children].forEach((step,index)=>{step.classList.toggle('is-done',index<rank);step.classList.toggle('is-now',index===rank);});}
      const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(state.createdAt))/1000));set('[data-source-timing]','Started '+format(state.createdAt)+(state.active?' · '+(seconds>=60?Math.floor(seconds/60)+'m ':'')+seconds%60+'s':''));
      set('[data-source-live]','Last update '+format(state.lastUpdateAt));set('[data-source-reason]',state.reason||'');
      for(const [selector,visible] of [['[data-source-reading]',state.active],['[data-source-stopped]',!state.active&&!state.ready],['[data-source-ready]',state.ready],['[data-source-hide]',!state.active]]){const element=panel.querySelector(selector);if(element)element.hidden=!visible;}
      const link=panel.querySelector('[data-source-result]');if(link){link.href=state.previewHref||state.href;if(link.hasAttribute('hidden')||panel.hasAttribute('data-source-detail'))link.hidden=!state.ready;else link.textContent=state.ready?'Review preview':'Open saved progress';}const retry=panel.querySelector('[data-source-retry]');if(retry)retry.hidden=!state.canRetry;
     }
     if(!state.active){entry.finished=true;if(state.ready&&entry.panels.some(panel=>panel.hasAttribute('data-source-detail'))&&/^\/imports\/imp_[a-z0-9]+$/.test(state.previewHref))location.assign(state.previewHref);}
    }catch{for(const panel of entry.panels){const live=panel.querySelector('[data-source-live]');if(live){live.hidden=false;live.textContent=' · Progress connection interrupted. Your file is saved; refresh this page to reconnect.';}}}
   }));if([...sourceGroups.values()].every(entry=>entry.finished))clearInterval(timer);}finally{pending=false;}
  };
  const timer=setInterval(refresh,2500);document.addEventListener('visibilitychange',refresh);refresh();
 }
 document.querySelectorAll('[data-tracking-review]').forEach(form=>form.addEventListener('invalid',()=>{const error=form.querySelector('[data-tracking-answer-error]');if(error)error.hidden=false;},true));
 document.querySelectorAll('[data-import-preview-revise]').forEach(form=>form.addEventListener('submit',event=>{
  if(form.dataset.submitting==='yes'){event.preventDefault();return;}form.dataset.submitting='yes';form.setAttribute('aria-busy','true');
  // Disabled submitters are omitted from the browser's form payload. Preserve
  // the exact named decision before showing its busy state, including the
  // explicit confirmation; never infer a choice from merely opening the form.
  if(event.submitter?.name){const decision=document.createElement('input');decision.type='hidden';decision.name=event.submitter.name;decision.value=event.submitter.value;form.appendChild(decision);}
  form.querySelectorAll('button[type="submit"]').forEach(button=>{button.disabled=true;button.textContent=button.dataset.busyLabel||'Updating saved preview…';});
  const status=form.querySelector('[data-import-preview-status]');if(status){status.hidden=false;status.textContent='StockChief is checking your saved rows again. No stock or value is being imported.';}
 }));
 document.querySelectorAll('[data-preview-revision][data-revision-active="yes"]').forEach(panel=>{
  const endpoint=new URL(panel.dataset.previewRevision,location.origin);if(endpoint.origin!==location.origin)return;
  document.querySelectorAll('form').forEach(form=>{if(/\/imports\/[^/]+\/(?:revise|approve)$/.test(new URL(form.action,location.origin).pathname))form.querySelectorAll('button,input,select,textarea').forEach(field=>field.disabled=true);});
  let pending=false;
  const refresh=async()=>{if(pending||document.hidden)return;pending=true;
   try{const response=await fetch(endpoint.pathname,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'},signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('unavailable');const state=await response.json();if(!state)throw new Error('missing');
    panel.querySelector('[data-revision-label]').textContent=state.label;
    panel.querySelector('[data-revision-count]').textContent=(state.attempt>1?'Attempt '+state.attempt+' · ':'')+state.processedRows.toLocaleString()+(state.totalRows===null?'':' / '+state.totalRows.toLocaleString())+' rows checked';
    const meter=panel.querySelector('[data-revision-meter]');meter.max=state.totalRows||1;meter.value=state.processedRows;
    panel.querySelector('[data-revision-live]').textContent='Last update '+format(state.lastUpdateAt)+' · You can leave and return to this saved update.';
    panel.querySelector('[data-revision-reason]').textContent=state.reason||'';
    if(!state.active){clearInterval(timer);location.reload();}
   }catch{panel.querySelector('[data-revision-live]').textContent='Connection to progress interrupted. This update is saved; refresh this page to reconnect.';}
   finally{pending=false;}
  };
  const timer=setInterval(refresh,2500);document.addEventListener('visibilitychange',refresh);refresh();
 });
 const groups=new Map();
 document.querySelectorAll('[data-import-progress]').forEach(panel=>{const url=new URL(panel.dataset.importProgress,window.location.origin);if(url.origin!==window.location.origin)return;const entry=groups.get(url.pathname)||{panels:[],finished:false};entry.panels.push(panel);groups.set(url.pathname,entry);});
 if(!groups.size)return;
 let pending=false,timer;
 function updateMeter(panel,state){
  const meter=panel.querySelector('[data-import-meter]');if(!meter)return;meter.dataset.state=state.state.toLowerCase();
  meter.querySelector('[data-import-stage]').textContent=state.stageLabel;
   const estimate=meter.querySelector('[data-import-estimate]');if(estimate)estimate.textContent=state.state==='QUEUED'?state.queueLabel||'Waiting for an available worker.':state.working?state.estimateLabel||'Estimating time remaining.':'';
  meter.querySelector('[data-import-count]').textContent=state.stage==='preparing'&&state.preparedRows!==null&&state.preparedRows!==undefined?state.preparedRows.toLocaleString()+' / '+(state.preparedTotal??state.readyRows).toLocaleString()+(state.preparedTotal!=null?' new SKUs prepared':' approved rows prepared'):state.stage==='preparing'||state.processedRows===null?'':(state.attempt>1?'Attempt '+state.attempt+': ':'')+state.processedRows.toLocaleString()+' / '+state.readyRows.toLocaleString()+(state.durable?' rows saved':' rows processed');
  const bar=meter.querySelector('[data-import-bar]');bar.classList.toggle('is-indeterminate',state.progressPercent===null);
  if(state.progressPercent===null)bar.removeAttribute('aria-valuenow');else bar.setAttribute('aria-valuenow',String(state.progressPercent));
  bar.firstElementChild.style.width=(state.progressPercent===null?32:state.progressPercent)+'%';
  const stages=['preparing','processing','verifying','complete'],index=stages.indexOf(state.stage);
  meter.querySelectorAll('[data-import-step]').forEach(step=>{const n=stages.indexOf(step.dataset.importStep);step.classList.toggle('is-current',n===index);step.classList.toggle('is-done',index>n);});
  meter.querySelector('[data-import-summary]').textContent=state.state==='UPDATING_PREVIEW'?'Checking preview choices only. No stock or Money is being imported.':state.verified?'Products, stock and accounting checks passed.':state.durable?state.savedRows.toLocaleString()+' approved rows saved with stock, accounting and extra fields. You can leave and return; saved batches will not be repeated.':state.detailsPending?'Stock rows are prepared. Extra fields and reorder settings are still being applied before final verification. Inventory is not saved yet.':state.processedRows===null?'Exact row progress is not available for this run. Inventory appears after verification.':'Processed rows are being prepared; inventory is saved together after verification.';
  const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(state.lastUpdateAt))/1000));
  meter.querySelector('[data-import-live]').textContent=state.active?'Worker update '+(seconds<2?'just now':seconds+'s ago'):state.verified?'Verified '+format(state.completedAt):'Saved status';
 }
 async function refresh(){
  if(pending||document.hidden)return;pending=true;
  try{await Promise.all([...groups].filter(([,entry])=>!entry.finished).map(async([endpoint,entry])=>{
   try{const response=await fetch(endpoint,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'},signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('progress_unavailable');const state=await response.json();
    for(const panel of entry.panels){
     updateMeter(panel,state);
     const heading=panel.querySelector('[data-import-status]');if(heading)heading.textContent=state.label||(state.working?'Importing your inventory':'Import queued');
     const timing=panel.querySelector('[data-import-timing]'),at=state.completedAt||state.startedAt||state.queuedAt;
     if(timing&&at){const elapsed=Math.max(0,Math.floor((Date.now()-Date.parse(at))/1000)),minutes=Math.floor(elapsed/60);timing.textContent=(state.completedAt?'Finished ':state.startedAt?'Started ':'Queued ')+format(at)+(state.active?' · '+(minutes?minutes+'m ':'')+(elapsed%60)+'s elapsed':'');}
     if(state.finished){const note=panel.querySelector('[data-import-note]');if(note)note.textContent=state.verified?'The saved inventory and accounting checks passed.':state.state==='APPROVED'?'Your approval is saved. Open the import to start it.':'Open the saved import to review its current state.';const link=panel.querySelector('[data-import-result]');if(link)link.textContent=state.verified?'View verified result':'Review import';}
    }
    if(state.finished){entry.finished=true;if(entry.panels.some(panel=>panel.hasAttribute('data-import-detail')))window.location.reload();}
   }catch{for(const panel of entry.panels){const meter=panel.querySelector('[data-import-meter]');if(meter)meter.dataset.state='disconnected';const live=panel.querySelector('[data-import-live]');if(live)live.textContent='Reconnecting to progress… Refresh if this continues.';}}
  }));if([...groups.values()].every(entry=>entry.finished))window.clearInterval(timer);
  }finally{pending=false;}
 }
 timer=window.setInterval(refresh,5000);document.addEventListener('visibilitychange',refresh);refresh();
})();
