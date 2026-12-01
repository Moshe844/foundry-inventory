'use strict';
const crypto=require('node:crypto');
const {newId}=require('../lib/util');
const {ValidationError,AuthorizationError}=require('../domain/errors');
const control=require('./control-service');
const CATEGORIES=Object.freeze(['hosting','database','storage','backups','network','builds','workspace','other']);
const text=value=>typeof value==='string'?value.trim():'';
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function timestamp(value,label){const date=new Date(value);if(!value||!Number.isFinite(date.getTime()))throw new ValidationError(`Enter ${label}.`);return date.toISOString();}
function list(value,label,max){if(!Array.isArray(value)||value.length>max)throw new ValidationError(`Provide ${label} as a bounded list.`);return value;}
function objects(value,label,max){const rows=list(value,label,max);if(rows.some(row=>!row||typeof row!=='object'||Array.isArray(row)))throw new ValidationError(`Provide ${label} as objects.`);return rows;}
function unique(rows,key,label){if(rows.some(row=>!row[key])||new Set(rows.map(row=>row[key])).size!==rows.length)throw new ValidationError(`${label} need unique identities.`);}
function amount(value){if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new ValidationError('Cost amounts must be explicit non-negative whole cents.');return value;}
function normalize(input){
 if(!input||typeof input!=='object'||Array.isArray(input)||JSON.stringify(input).length>256000)throw new ValidationError('Provide a cost evidence object up to 256 KB.');
 const sources=objects(input.sources,'provider sources',100).map(row=>({id:text(row.id),provider:text(row.provider).toLowerCase(),scope:text(row.scope),
  classification:text(row.classification),currency:text(row.currency).toUpperCase(),amountMinor:amount(row.amountMinor),
  periodStart:timestamp(row.periodStart,'the source period start'),periodEnd:timestamp(row.periodEnd,'the source period end'),
  observedAt:timestamp(row.observedAt,'the source observation time'),evidenceReference:text(row.evidenceReference),evidenceSha256:text(row.evidenceSha256).toLowerCase(),
  primary:row.primary===true,grossBeforeCredits:row.grossBeforeCredits===true,lines:objects(row.lines,'source cost lines',1000).map(line=>({id:text(line.id),description:text(line.description),amountMinor:amount(line.amountMinor)}))}));
 unique(sources,'id','Provider sources');for(const source of sources){unique(source.lines,'id','Source lines');if(!source.provider||!source.scope||!['FINAL_INVOICE','PROVIDER_ESTIMATE'].includes(source.classification)||!/^([A-Z]{3})$/.test(source.currency)||!source.evidenceReference||!/^[a-f0-9]{64}$/.test(source.evidenceSha256)||!(new Date(source.periodEnd)>new Date(source.periodStart)))throw new ValidationError('Each source needs its scope, classification, amount, currency, period and dated evidence with SHA-256.');}
 const resources=objects(input.resources,'active resources',200).map(row=>({id:text(row.id),provider:text(row.provider).toLowerCase(),sourceIds:list(row.sourceIds,'resource sources',100).map(text)}));unique(resources,'id','Active resources');
 const coverage=objects(input.coverage,'cost categories',CATEGORIES.length).map(row=>({category:text(row.category),treatment:text(row.treatment),sourceIds:list(row.sourceIds,'category sources',100).map(text),rateReference:text(row.rateReference),usageReference:text(row.usageReference)}));unique(coverage,'category','Cost categories');
 if(coverage.some(row=>!CATEGORIES.includes(row.category)||!['COVERED','NOT_USED'].includes(row.treatment)))throw new ValidationError('Choose a known cost category and explicit covered/not-used treatment.');
 const differences=objects(input.differences||[],'unresolved differences',100).map(row=>({description:text(row.description),amountMinor:amount(row.amountMinor)}));
 return {currency:text(input.currency).toUpperCase(),observedAt:timestamp(input.observedAt,'the inventory observation time'),validUntil:timestamp(input.validUntil,'the review expiry'),
  inventoryReference:text(input.inventoryReference),sources,resources,coverage,differences};
}
async function evaluate(db,snapshot,{now=new Date(),reviewedAt=null,lightweight=false}={}){
 const gaps=[],time=new Date(now).getTime(),reviewTime=reviewedAt?new Date(reviewedAt).getTime():time,sourceIds=new Set(snapshot.sources.map(row=>row.id));
 if(!/^[A-Z]{3}$/.test(snapshot.currency))gaps.push('Choose the review currency.');
 if(!snapshot.inventoryReference)gaps.push('Provide dated evidence for the complete active resource and billable-service inventory.');
 // Evidence must be fresh when approved. An approved snapshot remains valid
 // until its chosen expiry; it does not require a new sign-in every48hours.
 const fresh=value=>new Date(value).getTime()<=reviewTime+300000&&new Date(value).getTime()>=reviewTime-48*3600000;
 if(!fresh(snapshot.observedAt))gaps.push('The resource inventory must have been observed within 48 hours.');
 const expires=new Date(snapshot.validUntil).getTime();if(expires<=time||expires>reviewTime+35*86400000)gaps.push('Choose a review expiry within35days, covering at most one billing cycle.');
 if(!snapshot.sources.length||!snapshot.sources.some(row=>row.primary))gaps.push('Provide primary provider billing/usage sources.');
 const primary=new Set(),comparisons=new Map();for(const source of snapshot.sources){
  if(source.currency!==snapshot.currency)gaps.push(`Source ${source.id} uses a different currency.`);
  if(!source.grossBeforeCredits)gaps.push(`Source ${source.id} must show costs before credits and refunds; a zero amount due is not a cost rate.`);
  if(!fresh(source.observedAt))gaps.push(`Source ${source.id} needs a current observation.`);
  // Providers can publish a pending estimate after the billing period ends.
  // Keep its provisional classification and the independent recency checks.
  if(source.classification==='PROVIDER_ESTIMATE'&&new Date(source.observedAt)<new Date(source.periodStart))gaps.push(`Source ${source.id} observation predates its reporting period.`);
  if(source.classification==='FINAL_INVOICE'&&new Date(source.periodEnd)>new Date(source.observedAt))gaps.push(`Source ${source.id} cannot be final before its billing period ends.`);
  if(source.primary&&new Date(source.periodEnd).getTime()<reviewTime-48*3600000)gaps.push(`Primary source ${source.id} did not cover current usage when reviewed.`);
  if(source.lines.reduce((sum,line)=>sum+BigInt(line.amountMinor),0n)!==BigInt(source.amountMinor))gaps.push(`Source ${source.id} lines do not reconcile to its displayed total.`);
  if(source.primary){const key=source.provider+':'+source.scope;if(primary.has(key))gaps.push(`More than one primary source would double count ${key}.`);primary.add(key);}
  const comparisonKey=[source.provider,source.scope,source.currency,source.periodStart,source.periodEnd].join(':');
  if(comparisons.has(comparisonKey)&&comparisons.get(comparisonKey)!==source.amountMinor)gaps.push(`Provider totals for ${source.provider}/${source.scope} disagree for the same period.`);comparisons.set(comparisonKey,source.amountMinor);
 }
 for(const category of CATEGORIES){const row=snapshot.coverage.find(item=>item.category===category);if(!row){gaps.push(`Review ${category} costs.`);continue;}
  if(!row.rateReference||!row.usageReference)gaps.push(`${category} needs both pricing and measured-usage evidence, including an explicit not-used finding.`);
  if(!row.sourceIds.length||row.sourceIds.some(id=>!sourceIds.has(id)))gaps.push(`${category} must reference saved provider sources.`);
 }
 if(!snapshot.resources.length)gaps.push('List the active resources covered by the provider sources.');
 for(const resource of snapshot.resources){if(!resource.provider||!resource.sourceIds.length||resource.sourceIds.some(id=>!snapshot.sources.some(row=>row.id===id&&row.provider===resource.provider))||!resource.sourceIds.some(id=>snapshot.sources.some(row=>row.id===id&&row.provider===resource.provider&&row.primary)))gaps.push(`Resource ${resource.id} is not covered by its provider's primary source.`);}
 // Walk distinct resource keys using the existing resource/time index. A public
 // pricing read must not scan millions of request-measurement rows.
 const observed=(await db.query(`WITH RECURSIVE resources(resource_id) AS (
   (SELECT resource_id FROM commercial_resource_measurements ORDER BY resource_id LIMIT 1)
   UNION ALL SELECT (SELECT m.resource_id FROM commercial_resource_measurements m
     WHERE m.resource_id>r.resource_id ORDER BY m.resource_id LIMIT 1)
   FROM resources r WHERE r.resource_id IS NOT NULL)
   SELECT r.resource_id FROM resources r WHERE r.resource_id IS NOT NULL AND EXISTS(
     SELECT 1 FROM commercial_resource_measurements m WHERE m.resource_id=r.resource_id
       AND m.started_at>=now()-interval '24 hours') ORDER BY r.resource_id`)).rows.map(row=>row.resource_id);
 for(const id of observed)if(!snapshot.resources.some(row=>row.id===id))gaps.push(`Observed resource ${id} is absent from this review.`);
 if(snapshot.differences.length)gaps.push('Resolve and document all reported billing differences before verification.');
 // Public checkout has already checked the durable missing-rate warnings.
 // Full evidence review independently checks the underlying cost ledger too.
 const missing=lightweight?0:Number((await db.query('SELECT count(*)::int AS n FROM commercial_cost_events WHERE amount_minor IS NULL')).rows[0].n);
 if(missing)gaps.push(`${missing} observed provider cost events still lack rates.`);
 const primaryTotal=snapshot.sources.filter(row=>row.primary).reduce((sum,row)=>sum+BigInt(row.amountMinor),0n);if(primaryTotal>BigInt(Number.MAX_SAFE_INTEGER))gaps.push('The combined amount exceeds the supported whole-cent range.');
 return {ready:gaps.length===0,gaps,observedResources:observed,primaryTotalMinor:primaryTotal.toString(),
  hasEstimates:snapshot.sources.some(row=>row.classification==='PROVIDER_ESTIMATE'),completeTenantProfitability:false};
}
async function owner(db,id){const actor=await require('../platform-owner/auth').operator(db,id);if(actor?.role!=='OWNER'||!actor.storedRole||actor.active!==true)throw new AuthorizationError('Only an active private-console Owner can review infrastructure costs.');}
async function save(db,input,actorId,reason){await owner(db,actorId);const snapshot=normalize(input);reason=text(reason);if(reason.length<8||reason.length>1000)throw new ValidationError('Enter a review reason of 8–1,000 characters.');
 return db.transaction(async c=>{await owner(c,actorId);const validation=await evaluate(c,snapshot),id=newId('infracost'),hash=digest(snapshot);
  await c.query('INSERT INTO commercial_infrastructure_reviews(id,actor_account_id,snapshot,evidence_hash,validation,reason,valid_until) VALUES($1,$2,$3::jsonb,$4,$5::jsonb,$6,$7)',[id,actorId,JSON.stringify(snapshot),hash,JSON.stringify(validation),reason,snapshot.validUntil]);
  await control.audit(c,{actorAccountId:actorId,subjectType:'infrastructure_cost_review',subjectId:id,action:'evidence_saved',afterState:{evidenceHash:hash,validation},reason});return {id,hash,validation};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
async function approve(db,id,actorId,{evidenceHash,confirmed}){await owner(db,actorId);if(confirmed!=='yes')throw new ValidationError('Explicitly confirm the reviewed infrastructure evidence.');
 return db.transaction(async c=>{await c.query("SELECT pg_advisory_xact_lock(hashtextextended('infrastructure-cost-review',0))");await owner(c,actorId);const row=(await c.query('SELECT * FROM commercial_infrastructure_reviews WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row||row.evidence_hash!==evidenceHash)throw new ValidationError('This review changed. Read its saved evidence again.');
  if(row.status==='SUPERSEDED')throw new ValidationError('A newer verified review replaced this evidence.');
  const validation=await evaluate(c,row.snapshot);if(!validation.ready)throw new ValidationError(validation.gaps.join(' '));
  if(row.status==='VERIFIED')return {id,replayed:true};
  const latest=(await c.query('SELECT id FROM commercial_infrastructure_reviews ORDER BY created_at DESC,id DESC LIMIT 1')).rows[0];if(latest?.id!==id)throw new ValidationError('Review the newest saved evidence before verification.');
  await c.query("UPDATE commercial_infrastructure_reviews SET status='SUPERSEDED' WHERE status='VERIFIED'");
  await c.query("UPDATE commercial_infrastructure_reviews SET status='VERIFIED',verified_at=now(),validation=$2::jsonb WHERE id=$1",[id,JSON.stringify(validation)]);
  await c.query("UPDATE commercial_critical_warnings SET status='RESOLVED',detail=detail||$1::jsonb WHERE fingerprint='infrastructure-cost-contracts'",[JSON.stringify({reviewId:id,evidenceHash,validUntil:row.snapshot.validUntil,hasEstimates:validation.hasEstimates})]);
  await control.audit(c,{actorAccountId:actorId,subjectType:'infrastructure_cost_review',subjectId:id,action:'evidence_verified',afterState:{evidenceHash,validation,validUntil:row.snapshot.validUntil},reason:row.reason});
  return {id,replayed:false};
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
async function current(db,options={}){const row=(await db.query("SELECT * FROM commercial_infrastructure_reviews WHERE status='VERIFIED' ORDER BY verified_at DESC,id DESC LIMIT 1")).rows[0];if(!row)return {status:'MISSING',review:null,validation:null};const validation=await evaluate(db,row.snapshot,{...options,reviewedAt:row.verified_at});return {status:validation.ready?'CURRENT':'STALE',review:row,validation};}
async function page(db){const rows=(await db.query('SELECT * FROM commercial_infrastructure_reviews ORDER BY created_at DESC,id DESC LIMIT 10')).rows;if(rows[0]?.status==='DRAFT')rows[0].validation=await evaluate(db,rows[0].snapshot);return {reviews:rows,current:await current(db),categories:CATEGORIES};}
module.exports={CATEGORIES,normalize,evaluate,save,approve,current,page};
