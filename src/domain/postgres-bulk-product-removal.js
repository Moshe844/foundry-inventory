'use strict';
// Bulk review uses the same history, open-work and accounting guards as a
// single product deletion. No alternative DELETE or stock-adjustment path.
const removal=require('./postgres-record-removal'),{ValidationError}=require('./errors');
const stamp=review=>({id:review.id,hash:review.hash,outcome:review.outcome,blockers:review.blockers,removalStatus:review.removal?.status||null});
const eligible=review=>!review.blockers.length&&review.outcome!=='archived'&&!review.removal;
async function describe(database,ctx,actor,items){
 const reviews=[];
 for(const item of items)reviews.push(await removal.review(database,ctx,actor,'product',item.id));
 return reviews;
}
async function approve(database,ctx,actor,prepared,confirmation={}){
 const fresh=await describe(database,ctx,actor,prepared);
 if(JSON.stringify(fresh.map(stamp))!==JSON.stringify(prepared.map(stamp)))throw new ValidationError('A selected product, its stock or its open work changed after this review. Cancel this review and select the current products again. Nothing was removed.');
 const selected=fresh.filter(eligible);
 if(!selected.length)throw new ValidationError('No selected product can be removed. Resolve the listed work first; nothing was removed.');
 if(selected.some(r=>r.outcome==='erase')&&confirmation.erase!==true)throw new ValidationError('Confirm that the listed unused products will be permanently deleted.');
 if(selected.some(r=>r.stock?.positions>0)&&confirmation.stock!==true)throw new ValidationError('Confirm the listed remaining stock and its recorded write-off before deleting.');
 const results=[];
 for(const review of fresh){
  if(!eligible(review)){results.push({id:review.id,name:review.name,outcome:'kept',reason:review.blockers.join(' ')||(review.removal?'An existing removal is retained; use its progress page.':'Already archived; its history is retained.')});continue;}
  const result=await removal.remove(database,ctx,actor,'product',review.id,{expectedHash:review.hash});
  results.push({id:review.id,name:review.name,outcome:result.outcome,removalId:result.removalId||null});
 }
 return results;
}
module.exports={describe,approve,eligible};
