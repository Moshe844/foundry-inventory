'use strict';

const registry=require('./postgres-capability-registry').registry;
const permissions=require('../actions/permissions');
const entitlements=require('../entitlements/postgres-service');

function humanize(name){return name.replaceAll('_',' ');}
function outcomeFromDescription(description){
  const clause=String(description||'').split(/[.;]/,1)[0].trim();
  if(!clause)return '';
  if(clause.length<=92)return clause;
  return `${clause.slice(0,89).replace(/\s+\S*$/,'')}…`;
}
const SUBJECT=Object.freeze({sales_order:'customer order',purchase_order:'purchase order',
  customer_return:'customer return',supplier_return:'supplier return',
  customer_payment:'customer payment',customer_invoice:'customer invoice',
  shipping:'shipment',warehouse:'warehouse work',catalog:'product',
  connection:'connection',autopilot:'automatic work',accounting:'accounting',
  settings:'settings',mail:'business message',inventory:'inventory',
  transfer:'inventory transfer',report:'report'});
function discoveryFor(contract){
  if(contract.discovery)return contract.discovery;
  if(contract.kind==='navigation'){
    const destination=require('../web/postgres-navigation').destinationById(contract.destinationId);
    if(destination)return {label:`Open ${destination.label}`,prompt:`Open ${destination.label}`,rank:300};
    if(contract.recordKind){const subject=SUBJECT[contract.recordKind]||humanize(contract.recordKind);
      return {label:`Open a ${subject} record`,prompt:`Open my ${subject} record`,rank:340};}
    return null;
  }
  if(contract.kind==='read'){
    const subject=SUBJECT[contract.view]||humanize(contract.view||contract.name.split('.').at(-1));
    return {label:`Review ${subject}`,prompt:`Show me ${subject}`,rank:150};
  }
  if(contract.kind!=='mutation')return null;
  const [domain,operation]=contract.name.split('.');
  const verb=humanize(operation),object=SUBJECT[domain]||humanize(contract.recordKind||domain);
  const label=outcomeFromDescription(contract.description)||`${verb[0].toUpperCase()+verb.slice(1)} ${object}`;
  return {label,prompt:`Help me ${label[0].toLowerCase()+label.slice(1)}`,
    rank:160,commercialCapability:contract.commercialCapability||null};
}

async function available(database,ctx){
  const actor=(await database.query(`SELECT u.role,u.permissions,w.owner_account_id FROM users u
    JOIN workspaces w ON w.id=u.workspace_id WHERE u.workspace_id=$1 AND u.id=$2`,
    [ctx.workspaceId,ctx.actorId])).rows[0];
  if(!actor)return [];
  const agent=require('../commercial/agent-plan');
  const scope={accountId:actor.owner_account_id,workspaceId:ctx.workspaceId};
  const [factsResult,agentState]=await Promise.all([database.query(`SELECT
    (SELECT COUNT(*)::int FROM items WHERE workspace_id=$1 AND is_active=1) AS products,
    (SELECT COUNT(*)::int FROM suppliers WHERE workspace_id=$1 AND status='active') AS suppliers,
    (SELECT COUNT(*)::int FROM workspace_connectors WHERE workspace_id=$1 AND status='connected'
      AND paused_at IS NULL AND provider_type IN ('gmail','microsoft365')) AS mailboxes`,
  [ctx.workspaceId]),agent.accountState(database,ctx.workspaceId)]);
  const facts=factsResult.rows[0];
  const readPermissions=require('./postgres-control-plane').READ_PERMISSIONS;
  const entries=[],permitted=[];
  for(const contract of registry.list()){
    if(contract.adaptiveOnly&&(!ctx.goalId||!require('./postgres-goal-store').enabled(ctx)))continue;
    const discovery=discoveryFor(contract);
    if(!discovery)continue;
    const permission=contract.kind==='read'?readPermissions[contract.view]||contract.permission:contract.permission;
    if(!permissions.can(actor,permission))continue;
    if(contract.ownerOnly&&actor.role!=='owner')continue;
    const job=agent.actionJob(contract.name,'draft');
    const tier=agent.actionPlan(agentState,contract.name);
    if(job&&tier!==undefined&&!agent.permits(tier,job,'draft'))continue;
    permitted.push({contract,discovery});
  }
  // Reuse the central service's fresh multi-capability snapshot for this one
  // page. Repeating the same subscription/override joins for each suggestion
  // adds database round trips and pool contention, not execution authority.
  const keys=new Set(['ask.prepare_actions',...permitted.flatMap(({contract,discovery})=>[
    contract.commercialCapability||discovery.commercialCapability,...(contract.additionalCommercialCapabilities||[])]).filter(Boolean)]);
  const states=await entitlements.capabilityStates(database,scope,[...keys]);
  const enabled=key=>states.get(require('../commercial/catalog').canonicalCapability(key)).enabled;
  for(const {contract,discovery} of permitted){
    if(['mutation','policy'].includes(contract.kind)&&!enabled('ask.prepare_actions'))continue;
    if((contract.commercialCapability||discovery.commercialCapability)&&
      !enabled(contract.commercialCapability||discovery.commercialCapability))continue;
    if((contract.additionalCommercialCapabilities||[]).length&&
      !contract.additionalCommercialCapabilities.map(enabled).every(Boolean))continue;
    if(discovery.requires==='mailbox'&&!Number(facts.mailboxes))continue;
    if(discovery.requires==='product'&&!Number(facts.products))continue;
    const emptyCatalog=Number(facts.products)===0;
    entries.push({name:contract.name,kind:contract.kind,label:discovery.label,prompt:discovery.prompt,
      recordKind:contract.recordKind||null,
      rank:discovery.rank+(emptyCatalog&&contract.name==='catalog.create_item'?-90:0)+
        (emptyCatalog&&/inventory|replenishment|purchase_order/.test(contract.name)?30:0),
      description:contract.description});
  }
  return entries.sort((a,b)=>a.rank-b.rank);
}

async function suggestions(database,ctx,limit=4,page=null){
  const entries=await available(database,ctx);
  const path=page?.path||'';
  const contextKind=/^\/inventory\/[^/]+$/.test(path)?'inventory':
    /^\/(?:sales\/)?orders\/[^/]+$/.test(path)?'sales_order':
      /^\/purchasing\/orders\/[^/]+$/.test(path)?'purchase_order':
        /^\/transfers\/[^/]+$/.test(path)?'transfer':
          /^\/fulfilment\/[^/]+$/.test(path)?'shipment':
            /^\/returns\/[^/]+$/.test(path)?'customer_return':null;
  const contextual=contextKind?entries.map((entry)=>({...entry,
    rank:entry.rank+(contextKind==='inventory'&&/inventory\.|read\.replenishment/.test(entry.name)?-70:0)+
      (contextKind==='sales_order'&&entry.name==='read.sales_orders'?-70:0)+
      (contextKind==='purchase_order'&&entry.name==='read.purchase_orders'?-70:0)+
      (entry.recordKind===contextKind?-120:0)}))
    .sort((left,right)=>left.rank-right.rank):entries;
  return contextual.slice(0,Math.max(0,limit)).map((entry)=>entry.prompt);
}

async function describe(database,ctx){
  const entries=await available(database,ctx);
  const selected=entries.filter((entry)=>entry.name!=='read.capabilities');
  const actions=selected.some((entry)=>entry.kind==='mutation'||entry.kind==='policy');
  const canCreateProduct=selected.some((entry)=>entry.name==='catalog.create_item');
  const productCount=canCreateProduct?(await database.query(
    'SELECT COUNT(*)::int AS total FROM items WHERE workspace_id=$1 AND is_active=1',[ctx.workspaceId]
  )).rows[0].total:null;
  const seenDomains=new Set();
  const representativeActions=selected.filter((entry)=>entry.kind==='mutation').filter((entry)=>{
    const domain=entry.name.split('.')[0];
    if(seenDomains.has(domain))return false;
    seenDomains.add(domain);return true;
  }).slice(0,7);
  const highlights=[...selected.filter((entry)=>entry.kind==='read').slice(0,2),
    ...representativeActions,...selected.filter((entry)=>entry.kind==='policy').slice(0,1),
    ...selected.filter((entry)=>entry.kind==='navigation').slice(0,1)];
  const answer=selected.length
    ?`I can help you ${highlights.map((entry)=>entry.label.toLowerCase()).join(', ')}. `+
      (actions?'I will show you any change for approval before making it.':'I can show you the records you are allowed to see.')+
      (productCount===0?' You have no products yet; I can help add your first one.':'')
    :'I can help explain this inventory, but no additional actions are available to your account here.';
  return {status:'ANSWERED',answer,rows:selected.map((entry)=>({help:entry.label,
    howItWorks:entry.kind==='mutation'||entry.kind==='policy'?'Prepared for your approval':
      entry.kind==='navigation'?'Opens the relevant page':'Reads verified business records'})),
  columns:['help','howItWorks'],general:false};
}

module.exports={available,suggestions,describe};
