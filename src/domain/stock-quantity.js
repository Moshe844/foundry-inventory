'use strict';
const exact=require('./exact-quantity'),{ValidationError}=require('./errors'),identity=require('./catalog-identity');
// Loaded once: resolving it inside validate() cost a module lookup for every stock row saved.
const {MAX_QUANTITY}=require('./physical-stock-input');
// These are pure stocking-unit definitions, never quantities, business data or
// permissions. An import repeats the same definition for many source rows.
const profileFields=['unit_label','quantity_precision','quantity_increment','secondary_unit_label','secondary_precision','secondary_increment','tracking_mode'];
const profileCache=new Map();
function currentProfile(item){
 const key=JSON.stringify(profileFields.map(field=>typeof item[field]+':'+String(item[field])));
 if(profileCache.has(key))return profileCache.get(key);
 const value=Object.freeze(profile({},item));
 if(profileCache.size>=128)profileCache.delete(profileCache.keys().next().value);
 profileCache.set(key,value);return value;
}
function precision(value,label){const text=String(value);if(!/^[0-6]$/.test(text))throw new ValidationError(label+' must be from zero to six decimal places.');return Number(text);}
function profile(input={},current={}){
 const primary=precision(input.quantityPrecision??current.quantity_precision??0,'Quantity precision');
 const secondary=precision(input.secondaryPrecision??current.secondary_precision??3,'Weight precision');
 const changed=input.quantityPrecision!==undefined&&primary!==Number(current.quantity_precision??0),secondaryChanged=input.secondaryPrecision!==undefined&&secondary!==Number(current.secondary_precision??3);
 const primaryIncrement=exact.canonical(input.quantityIncrement??(!changed&&current.quantity_increment!=null?current.quantity_increment:String(10**-primary)),{label:'Quantity increment',scale:primary});
 const secondaryIncrement=exact.canonical(input.secondaryIncrement??(!secondaryChanged&&current.secondary_increment!=null?current.secondary_increment:String(10**-secondary)),{label:'Weight increment',scale:secondary});
 if(exact.atoms(primaryIncrement,primary)<=0||exact.atoms(secondaryIncrement,secondary)<=0)throw new ValidationError('Stock increments must be positive.');
 const secondaryLabel=Object.hasOwn(input,'secondaryUnitLabel')?String(input.secondaryUnitLabel||'').trim()||null:current.secondary_unit_label||null;
 const unitLabel=identity.unitLabel(input.unitLabel??current.unit_label);
 if(secondaryLabel){identity.unitLabel(secondaryLabel);if(primary!==0)throw new ValidationError('Catch-weight stock counts whole pieces and records a separate exact weight.');if(secondaryLabel.toLowerCase()===unitLabel.toLowerCase())throw new ValidationError('Use different labels for pieces and their measured weight.');}
 if((input.trackingMode??current.tracking_mode)==='serial'&&primary!==0)throw new ValidationError('Serialized pieces must use whole quantities.');
 return {unitLabel,quantityPrecision:primary,quantityIncrement:primaryIncrement,secondaryUnitLabel:secondaryLabel,secondaryPrecision:secondary,secondaryIncrement};
}
function validate(item,value,{label='Quantity',positive=true,signed=false,total=false,secondary=false}={}){
 const p=currentProfile(item),digits=secondary?p.secondaryPrecision:p.quantityPrecision,step=secondary?p.secondaryIncrement:p.quantityIncrement;
 if(digits===0&&!Number.isInteger(Number(value)))throw new ValidationError(label+' must be a whole number for this product.');
 let n;
 if(digits===0){
  // A validated zero-decimal profile has an exact positive integer step.
  // safeNumber retains the notation, sign, positivity and safe-range checks.
  n=exact.safeNumber(value,{precision:0,signed,positive,label});
  if(n%Number(step)!==0)throw new ValidationError(label+' must use increments of '+step+' '+(secondary?p.secondaryUnitLabel:p.unitLabel)+'.');
 }else{
  const text=exact.canonical(value,{label,signed,scale:digits}),atoms=exact.atoms(text,digits,{label,signed,positive}),increment=exact.atoms(step,digits);
  if(atoms%increment!==0)throw new ValidationError(label+' must use increments of '+step+' '+(secondary?p.secondaryUnitLabel:p.unitLabel)+'.');
  n=exact.safeNumber(text,{precision:digits,signed,positive,label});
 }
 if(!total&&Math.abs(n)>MAX_QUANTITY)throw new ValidationError(label+' exceeds the supported per-movement maximum.');return n;
}
async function forSku(c,ctx,skuId){const row=(await c.query('SELECT i.* FROM items i JOIN skus s ON s.workspace_id=i.workspace_id AND s.item_id=i.id WHERE s.workspace_id=$1 AND s.id=$2 FOR SHARE OF i',[ctx.workspaceId,skuId])).rows[0];if(!row)throw new ValidationError('That product is not in this inventory.');return row;}
function secondary(item,value,{label='Actual weight',positive=true,signed=false,total=false}={}){const p=profile({},item);if(!p.secondaryUnitLabel){if(value!=null&&Number(value)!==0)throw new ValidationError('This product does not have a second stocking measure.');return null;}if(value===null||value===undefined||String(value).trim()==='')throw new ValidationError('Enter the actual '+p.secondaryUnitLabel+' for this catch-weight stock.');return validate(item,value,{label,positive,signed,total,secondary:true});}
async function save(c,ctx,itemId,input,{current}={}){current=current||(await c.query('SELECT * FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,itemId])).rows[0];if(!current)throw new ValidationError('That product is not in this inventory.');const desired=profile(input,current);if(desired.unitLabel===current.unit_label&&desired.quantityPrecision===Number(current.quantity_precision)&&desired.quantityIncrement===exact.canonical(current.quantity_increment)&&desired.secondaryUnitLabel===(current.secondary_unit_label||null)&&desired.secondaryPrecision===Number(current.secondary_precision)&&desired.secondaryIncrement===exact.canonical(current.secondary_increment))return current;const actor=(await c.query('SELECT role,permissions FROM users WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];require('../actions/permissions').assertCan(actor,require('../actions/permissions').ADMIN,'configure stock units');current=current||(await c.query('SELECT * FROM items WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[ctx.workspaceId,itemId])).rows[0];if(!current)throw new ValidationError('That product is not in this inventory.');const p=profile(input,current);return (await c.query('UPDATE items SET unit_label=$3,quantity_precision=$4,quantity_increment=$5,secondary_unit_label=$6,secondary_precision=$7,secondary_increment=$8 WHERE workspace_id=$1 AND id=$2 RETURNING *',[ctx.workspaceId,itemId,p.unitLabel,p.quantityPrecision,p.quantityIncrement,p.secondaryUnitLabel,p.secondaryPrecision,p.secondaryIncrement])).rows[0];}
function parseSerialWeights(value){if(value==null||String(value).trim()==='')return undefined;const result=Object.create(null);for(const line of String(value).split(/\r?\n/)){if(!line.trim())continue;const match=/^(.+?)\s*=\s*(\d+(?:\.\d+)?)$/.exec(line.trim());if(!match||Object.hasOwn(result,match[1].trim()))throw new ValidationError('Use one unique serial = actual weight per line.');result[match[1].trim()]=match[2];}return result;}
module.exports={parseSerialWeights,profile,validate,forSku,secondary,save};
