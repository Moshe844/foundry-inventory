'use strict';
const {AuthorizationError,ValidationError,NotFoundError}=require('../domain/errors');
const options=Object.freeze([
 Object.freeze({key:'packaging',label:'Packaging wholesale'}),
 Object.freeze({key:'hardware',label:'Hardware & industrial supply'}),
 Object.freeze({key:'wholesale',label:'Other wholesale & distribution'}),
]);
async function get(db,workspaceId){
 const row=(await db.query(`SELECT w.name,p.legal_name,p.industry_key,p.revision FROM workspaces w
  LEFT JOIN workspace_company_profiles p ON p.workspace_id=w.id WHERE w.id=$1`,[workspaceId])).rows[0];
 if(!row)throw new NotFoundError('That inventory was not found.');
 return {key:row.industry_key||null,revision:row.revision||0,legalName:row.legal_name||row.name};
}
async function save(db,ctx,input){
 if(!options.some(option=>option.key===input.industryKey))throw new ValidationError('Choose your business industry.');
 const revision=Number(input.revision);
 if(!Number.isSafeInteger(revision)||revision<0)throw new ValidationError('Reload the industry settings before saving.');
 return db.transaction(async c=>{
  const actor=(await c.query('SELECT role FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
  if(actor?.role!=='owner')throw new AuthorizationError('Only an inventory owner can change the industry.');
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['company-profile:'+ctx.workspaceId]);
  const before=await get(c,ctx.workspaceId);
  if(before.revision!==revision)throw new ValidationError('Business details changed. Reload this page before saving.');
  if(before.key===input.industryKey)return {key:before.key,revision};
  const row=(await c.query(`INSERT INTO workspace_company_profiles(workspace_id,legal_name,industry_key)
   VALUES($1,$2,$3) ON CONFLICT(workspace_id) DO UPDATE SET industry_key=EXCLUDED.industry_key,
   revision=workspace_company_profiles.revision+1,updated_at=now() RETURNING revision`,
  [ctx.workspaceId,before.legalName,input.industryKey])).rows[0];
  const after={key:input.industryKey,revision:row.revision};
  await require('./postgres-security-audit').record(c,ctx,{action:'Business industry changed',
   before:{key:before.key,revision},after});
  return after;
 },{isolation:'SERIALIZABLE',retrySafe:true});
}
module.exports={options,get,save};
