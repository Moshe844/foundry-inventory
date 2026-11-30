'use strict';
const {ValidationError}=require('../domain/errors');
const {LOCATION_KIND_IDS}=require('../domain/constants');
function collector(mappings,context,input={}){
 const proposed=new Map(),names=new Set(),overrides=input.proposedLocations||{},seen=new Set();
 return {add(row){
  const source=String(row.cells[mappings.location]??'').trim();
  if(!source||source.length>120)return;
  // Every decision below depends only on the location text, so each distinct
  // text is weighed once (a million rows usually name a handful of places).
  if(seen.has(source))return;seen.add(source);
  if(input.locationMappings?.[source]||context.locationByName.has(source.toLowerCase()))return;
  const key=source.toLowerCase();
  if(proposed.has(key))return;
  const choice=overrides[source]||{},name=String(choice.name||source).trim(),kind=choice.kind||'other';
  if(!name||name.length>120||!LOCATION_KIND_IDS.includes(kind))throw new ValidationError('Each proposed location needs a name of at most 120 characters and a supported location type.');
  if(names.has(name.toLowerCase()))throw new ValidationError('Two source locations cannot silently become one location. Match them explicitly to an existing location instead.');
  if(context.locationByName.has(name.toLowerCase()))throw new ValidationError('This proposed name already belongs to a location. Choose its existing match instead.');
  proposed.set(key,{source,name,kind});
  names.add(name.toLowerCase());
 },finish:()=>[...proposed.values()]};
}
function proposals(sheet,mappings,context,input={}){
 if(mappings.location===undefined)return [];
 const found=collector(mappings,context,input);for(const row of sheet.rows)found.add(row);return found.finish();
}
// Same answer as proposals(). Rows of a large file are decoded on access, so a
// single pass over a million of them held the worker for about two seconds;
// this hands the event loop back between slices.
async function proposalsInSlices(sheet,mappings,context,input={},{slice=2000}={}){
 if(mappings.location===undefined)return [];
 const found=collector(mappings,context,input),rows=sheet.rows;
 for(let start=0;start<rows.length;start+=slice){for(let i=start;i<Math.min(start+slice,rows.length);i++)found.add(rows[i]);await new Promise(resolve=>setImmediate(resolve));}
 return found.finish();
}
function withProposals(context,proposed){
 const locationByName=new Map(context.locationByName);
 for(const row of proposed)locationByName.set(row.source.toLowerCase(),[{id:null,name:row.name,proposed:true}]);
 return {...context,locationByName};
}
async function assertOwner(database,ctx,proposed){
 if(!proposed.length)return;
 const user=(await database.query('SELECT role FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];
 if(user?.role!=='owner')throw new (require('../domain/errors').AuthorizationError)('An owner must approve imports that create new locations.');
}
async function materialize(database,ctx,proposed){
 await assertOwner(database,ctx,proposed);const ids=new Map();
 for(const row of proposed){
  const current=await database.query('SELECT id FROM locations WHERE workspace_id=$1 AND lower(name)=lower($2)',[ctx.workspaceId,row.name]);
  if(current.rows.length)throw new ValidationError('A proposed location was created or renamed after approval. Recalculate and review the import again.');
  const location=await require('../domain/postgres-location-service').createLocationInTransaction(database,ctx,{name:row.name,kind:row.kind});
  ids.set(row.name,location.id);
 }
 return ids;
}
module.exports={proposals,proposalsInSlices,withProposals,assertOwner,materialize};
