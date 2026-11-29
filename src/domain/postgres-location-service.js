'use strict';

const { ValidationError,InvariantError,NotFoundError }=require('./errors');
const { LOCATION_KIND_IDS }=require('./constants');
const { newId,nowIso,requireText,requireOneOf,trimOrNull }=require('../lib/util');
const entitlements=require('../entitlements/postgres-service');

function pickSequence(value){
  if(value===undefined || value===null || value==='')return 0;
  const number=Number(value);
  if(!Number.isInteger(number)||number<0||number>999999)throw new ValidationError('Pick sequence must be a whole number from 0 to 999999.');
  return number;
}

function shippingEmail(value){
  const email=trimOrNull(value);
  if(email&&(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
    throw new ValidationError('Enter a valid shipping contact email address, up to 254 characters.');
  return email;
}

async function requireLocation(client,workspaceId,id,label='location'){
  const result=await client.query('SELECT * FROM locations WHERE workspace_id=$1 AND id=$2',[workspaceId,id]);
  if(!result.rows.length)throw new NotFoundError(`That ${label} could not be found.`);
  return result.rows[0];
}

// Whole units add up. Something measured (kilograms, metres) is never added to them.
// Per-product location totals (a maintained rollup) give the same sums as
// joining every stock position to its product, without reading every position.
const STOCK_BY_UNIT=`,COALESCE((SELECT SUM(r.on_hand) FROM item_location_balances r JOIN items i ON i.workspace_id=r.workspace_id AND i.id=r.item_id
      WHERE r.workspace_id=tree.workspace_id AND r.location_id=tree.id AND i.quantity_precision=0),0) AS whole_units,
      (SELECT jsonb_agg(jsonb_build_object('unit',measured.unit,'quantity',measured.quantity) ORDER BY measured.unit) FROM (SELECT coalesce(i.unit_label,'measured') AS unit,SUM(r.on_hand) AS quantity
        FROM item_location_balances r JOIN items i ON i.workspace_id=r.workspace_id AND i.id=r.item_id
        WHERE r.workspace_id=tree.workspace_id AND r.location_id=tree.id AND i.quantity_precision>0 AND r.on_hand<>0 GROUP BY coalesce(i.unit_label,'measured')) measured) AS measured_stock`;
async function listHierarchy(database,workspaceId,{includeInactive=false,includeStock=true,stockByUnit=false}={}){
  const stockColumns=includeStock?`,COALESCE((SELECT SUM(b.on_hand) FROM balances b WHERE b.workspace_id=tree.workspace_id
      AND b.location_id=tree.id),0) AS on_hand,COALESCE((SELECT COUNT(DISTINCT b.sku_id) FROM balances b
      WHERE b.workspace_id=tree.workspace_id AND b.location_id=tree.id AND b.on_hand<>0),0) AS sku_count`:'';
  const result=await database.query(`WITH RECURSIVE tree AS (
    SELECT l.*,0 AS depth,LPAD(l.pick_sequence::text,8,'0') || ':' || l.name AS sort_path,l.name AS display_path
      FROM locations l WHERE l.workspace_id=$1 AND l.parent_location_id IS NULL
    UNION ALL
    SELECT child.*,tree.depth+1,tree.sort_path || '/' || LPAD(child.pick_sequence::text,8,'0') || ':' || child.name,
      tree.display_path || ' / ' || child.name
      FROM locations child JOIN tree ON child.parent_location_id=tree.id WHERE child.workspace_id=$1)
    SELECT tree.*${stockColumns}${includeStock&&stockByUnit?STOCK_BY_UNIT:''}
    FROM tree WHERE ($2::boolean OR is_active=1) ORDER BY sort_path`,[workspaceId,includeInactive]);
  return result.rows.map(row=>({...row,is_active:Number(row.is_active)}));
}

async function createLocationInTransaction(client,ctx,input){
  const name=requireText(input.name,'Location name',{max:120});
  const kind=requireOneOf(input.kind,LOCATION_KIND_IDS,'Location type');
    await require('../commercial/location-capacity').assertChange(client,ctx,null,{kind,parentLocationId:input.parentLocationId,is_active:1});
    const parent=input.parentLocationId?await requireLocation(client,ctx.workspaceId,input.parentLocationId,'parent location'):null;
    if(parent && !Number(parent.is_active))throw new ValidationError(`${parent.name} is archived and cannot contain another location.`);
    const barcode=trimOrNull(input.barcode);
    const clash=await client.query(`SELECT name FROM locations WHERE workspace_id=$1
      AND (name=$2 OR ($3::text IS NOT NULL AND barcode=$3)) LIMIT 1`,[ctx.workspaceId,name,barcode]);
    if(clash.rows.length)throw new ValidationError(`A location called "${name}" or using that scan code already exists.`);
    const id=newId('loc');
    await client.query(`INSERT INTO locations(id,workspace_id,name,kind,parent_location_id,barcode,pick_sequence,
      note,address,phone,is_active,created_at,shipping_email) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11,$12)`,
    [id,ctx.workspaceId,name,kind,parent?.id || null,barcode,pickSequence(input.pickSequence),trimOrNull(input.note),
      trimOrNull(input.address),trimOrNull(input.phone),nowIso(),shippingEmail(input.shippingEmail)]);
    return requireLocation(client,ctx.workspaceId,id);
}

async function createLocation(database,ctx,input){
  return database.transaction((client)=>createLocationInTransaction(client,ctx,input),{isolation:'SERIALIZABLE'});
}

async function updateLocation(database,ctx,id,input){
  return database.transaction(async(client)=>{
    const current=await requireLocation(client,ctx.workspaceId,id);
    const name=requireText(input.name,'Location name',{max:120});
    const kind=requireOneOf(input.kind,LOCATION_KIND_IDS,'Location type');
    const parentId=trimOrNull(input.parentLocationId);
    if(parentId===id)throw new ValidationError('A location cannot contain itself.');
    if(parentId){
      const parent=await requireLocation(client,ctx.workspaceId,parentId,'parent location');
      if(!Number(parent.is_active))throw new ValidationError(`${parent.name} is archived and cannot contain another location.`);
      const descendants=await client.query(`WITH RECURSIVE d(id) AS (SELECT id FROM locations WHERE workspace_id=$1
        AND parent_location_id=$2 UNION ALL SELECT l.id FROM locations l JOIN d ON l.parent_location_id=d.id
        WHERE l.workspace_id=$1) SELECT id FROM d WHERE id=$3`,[ctx.workspaceId,id,parentId]);
      if(descendants.rows.length)throw new ValidationError('That would create a loop in the warehouse layout.');
    }
    const barcode=input.barcode===undefined?current.barcode:trimOrNull(input.barcode);
    await require('../commercial/location-capacity').assertChange(client,ctx,current,{...current,kind,parent_location_id:parentId});
    const clash=await client.query(`SELECT 1 FROM locations WHERE workspace_id=$1 AND id<>$2
      AND (name=$3 OR ($4::text IS NOT NULL AND barcode=$4)) LIMIT 1`,[ctx.workspaceId,id,name,barcode]);
    if(clash.rows.length)throw new ValidationError('Another location already uses that name or scan code.');
    await client.query(`UPDATE locations SET name=$3,kind=$4,parent_location_id=$5,barcode=$6,pick_sequence=$7,
      note=$8,address=$9,phone=$10,shipping_email=$11 WHERE workspace_id=$1 AND id=$2`,[ctx.workspaceId,id,name,kind,parentId,barcode,
      input.pickSequence===undefined?Number(current.pick_sequence||0):pickSequence(input.pickSequence),
      input.note===undefined?current.note:trimOrNull(input.note),input.address===undefined?current.address:trimOrNull(input.address),
      input.phone===undefined?current.phone:trimOrNull(input.phone),input.shippingEmail===undefined?current.shipping_email:shippingEmail(input.shippingEmail)]);
    return requireLocation(client,ctx.workspaceId,id);
  },{isolation:'SERIALIZABLE'});
}

async function setLocationActive(database,ctx,id,isActive){
  return database.transaction(async(client)=>{
    const location=await requireLocation(client,ctx.workspaceId,id);
    if(isActive&&!Number(location.is_active))await require('../commercial/location-capacity').assertChange(client,ctx,location,{...location,is_active:1});
    if(!isActive){
      const children=await client.query('SELECT name FROM locations WHERE workspace_id=$1 AND parent_location_id=$2 AND is_active=1 LIMIT 1',[ctx.workspaceId,id]);
      if(children.rows.length)throw new InvariantError(`${location.name} still contains ${children.rows[0].name}. Move or archive its sublocations first.`,'location_has_children');
      const stock=await client.query('SELECT COALESCE(SUM(on_hand),0) AS total FROM balances WHERE workspace_id=$1 AND location_id=$2',[ctx.workspaceId,id]);
      if(Number(stock.rows[0].total)!==0)throw new InvariantError(`${location.name} still holds ${stock.rows[0].total} units. Move the stock elsewhere before archiving it.`,'location_has_stock');
    }
    await client.query('UPDATE locations SET is_active=$3 WHERE workspace_id=$1 AND id=$2',[ctx.workspaceId,id,isActive?1:0]);
    return requireLocation(client,ctx.workspaceId,id);
  },{isolation:'SERIALIZABLE'});
}

module.exports={listHierarchy,createLocation,createLocationInTransaction,updateLocation,setLocationActive,requireLocation};
require('../commercial/enforcement').guardExports(module.exports,0,1,{createLocation:'inventory.multi_location',
 createLocationInTransaction:'inventory.multi_location',updateLocation:'inventory.multi_location',setLocationActive:'inventory.multi_location'});
