'use strict';

const express=require('express');
const projections=require('../../projections/postgres-service');
const reports=require('../../accounting/postgres-reports');
const ledger=require('../../accounting/postgres-ledger');
const manualInvoices=require('../../accounting/postgres-manual-invoices');
const banking=require('../../accounting/postgres-banking');
const workflows=require('../../operations/postgres-business-workflows');
const presenters=require('../postgres-presenters');
const permissions=require('../../actions/permissions');
const { requireAuth,requirePermission,asyncRoute }=require('../middleware');
const { newId,nowIso,trimOrNull,requireText }=require('../../lib/util');
const { ValidationError }=require('../../domain/errors');

function period(query,calendarDate){
  const to=String(query.to || calendarDate);
  return {from:String(query.from || `${to.slice(0,7)}-01`),to};
}

function moneyMinor(value,label){const text=String(value??'').trim();if(!/^\d+(?:\.\d{1,2})?$/.test(text))
  throw new ValidationError(`${label} must be a positive money amount.`);const amount=Math.round(Number(text)*100);
  if(!Number.isSafeInteger(amount)||amount<=0)throw new ValidationError(`${label} must be above zero.`);return amount;}

function positivePage(value){const page=Number.parseInt(value,10);return Number.isInteger(page)&&page>0?page:1;}
function zeroBasedIndex(value){const index=Number.parseInt(value,10);return Number.isInteger(index)&&index>=0?index:0;}

function movementSentence(row){const quantity=Math.abs(Number(row.quantity_delta));const product=row.variant_label||row.item_name;
  if(row.operation==='receive')return `Received ${quantity} × ${product} into ${row.location_name}.`;
  if(row.operation==='issue')return `Issued ${quantity} × ${product} from ${row.location_name}.`;
  if(row.operation==='adjust')return `Corrected ${product} by ${Number(row.quantity_delta)>0?'+':''}${row.quantity_delta} at ${row.location_name}.`;
  if(row.operation==='transfer_out')return `Sent ${quantity} × ${product} from ${row.location_name}.`;
  if(row.operation==='transfer_in')return `Received ${quantity} × ${product} at ${row.location_name} from another location.`;
  return `${String(row.operation).replaceAll('_',' ')} ${quantity} × ${product} at ${row.location_name}.`;
}

async function businessActivity(database,workspaceId){
  const [sales,purchasing,exceptions,actions]=await Promise.all([
    database.query(`SELECT so.id,so.order_number,so.status,so.created_at,so.confirmed_at,so.completed_at,
      c.name AS customer_name FROM sales_orders so JOIN customers c ON c.id=so.customer_id
      WHERE so.workspace_id=$1 ORDER BY so.created_at DESC LIMIT 100`,[workspaceId]),
    database.query(`SELECT po.id,po.po_number,po.status,po.created_at,po.ordered_at,po.completed_at,
      s.name AS supplier_name FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id
      WHERE po.workspace_id=$1 ORDER BY po.created_at DESC LIMIT 100`,[workspaceId]),
    database.query(`SELECT id,title,concise_summary,first_detected_at,resolved_at FROM attention_items
      WHERE workspace_id=$1 ORDER BY first_detected_at DESC LIMIT 100`,[workspaceId]),
    database.query(`SELECT id,action_type,status,created_at,completed_at FROM action_proposals
      WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 100`,[workspaceId]),
  ]);
  const events=[];
  for(const row of sales.rows){
    const href=`/orders/${row.id}`;
    events.push({stream:'sales',at:row.created_at,title:`${row.order_number} created for ${row.customer_name}`,
      detail:'Order recorded; fulfillment is separate.',who:null,href});
    if(row.confirmed_at)events.push({stream:'sales',at:row.confirmed_at,title:`${row.order_number} confirmed`,
      detail:`Customer: ${row.customer_name}`,who:null,href});
    if(row.completed_at)events.push({stream:'sales',at:row.completed_at,title:`${row.order_number} fulfilled`,
      detail:`Customer: ${row.customer_name}`,who:null,href});
  }
  for(const row of purchasing.rows){
    const href=`/purchasing/orders/${row.id}`;
    events.push({stream:'purchasing',at:row.created_at,title:`${row.po_number} prepared for ${row.supplier_name}`,
      detail:'A prepared order is not yet placed.',who:null,href});
    if(row.ordered_at)events.push({stream:'purchasing',at:row.ordered_at,title:`${row.po_number} placed with ${row.supplier_name}`,
      detail:'Supplier order placed.',who:null,href});
    if(row.completed_at)events.push({stream:'purchasing',at:row.completed_at,title:`${row.po_number} received`,
      detail:'Purchase order completed.',who:null,href});
  }
  for(const row of exceptions.rows){
    events.push({stream:'exception',at:row.first_detected_at,title:row.title,detail:row.concise_summary,
      who:'StockChief',href:'/needs-you'});
    if(row.resolved_at)events.push({stream:'exception',at:row.resolved_at,title:`Resolved: ${row.title}`,
      detail:row.concise_summary,who:'StockChief',href:'/needs-you'});
  }
  for(const row of actions.rows){
    const actionName=String(row.action_type).replaceAll('_',' ').toLowerCase();
    events.push({stream:'foundry',at:row.created_at,title:`${actionName} prepared`,
      detail:`Status: ${row.status}`,who:'StockChief',href:`/actions/${row.id}`});
    if(row.completed_at)events.push({stream:'foundry',at:row.completed_at,title:`${actionName} ${row.status.toLowerCase()}`,
      detail:'Open the action for its evidence.',who:'StockChief',href:`/actions/${row.id}`});
  }
  return events;
}

async function activityPage(database,workspaceId,query,includeSecurity=false,pageSize=50){const page=positivePage(query.page);
  const history=await require('../../commercial/agent-history').access(database,workspaceId);
  const filters={operation:trimOrNull(query.operation)||'',itemId:trimOrNull(query.item)||'',
    locationId:trimOrNull(query.location)||'',actorId:trimOrNull(query.user)||'',
    dateFrom:trimOrNull(query.from)||'',dateTo:trimOrNull(query.to)||''};const search=trimOrNull(query.q)||'';
  const values=[workspaceId];const clauses=['m.workspace_id=$1'];const add=(sql,value)=>{values.push(value);clauses.push(sql.replace('?',`$${values.length}`));};
  if(filters.operation)add('m.operation=?',filters.operation);if(filters.itemId)add('m.item_id=?',filters.itemId);
  if(filters.locationId)add('m.location_id=?',filters.locationId);if(filters.actorId)add('m.actor_user_id=?',filters.actorId);
  const clock=require('../../lib/business-time'),timeZone=(await clock.forWorkspace(database,workspaceId)).timeZone;
  if(history.activityAfter)add('m.occurred_at::timestamptz>=?::timestamptz',history.activityAfter);
  if(filters.dateFrom)add('m.occurred_at::timestamptz>=?::timestamptz',clock.dayBoundary(filters.dateFrom,timeZone));
  if(filters.dateTo)add('m.occurred_at::timestamptz<?::timestamptz',clock.dayBoundary(filters.dateTo,timeZone,{nextDay:true}));
  if(search){values.push(`%${search}%`);const index=values.length;clauses.push(`(i.name ILIKE $${index} OR s.code ILIKE $${index}
    OR COALESCE(m.reference,'') ILIKE $${index} OR COALESCE(m.notes,'') ILIKE $${index} OR l.name ILIKE $${index})`);}
  // Paging needs to know there is more, not the exact size of a large history:
  // count at most 10,001 rows, and join names only when searching by them.
  const where=clauses.join(' AND ');const count=(await database.query(`SELECT COUNT(*) AS count FROM (SELECT 1 FROM movements m
    ${search?`JOIN items i ON i.id=m.item_id AND i.workspace_id=m.workspace_id JOIN skus s ON s.id=m.sku_id AND s.workspace_id=m.workspace_id
    JOIN locations l ON l.id=m.location_id AND l.workspace_id=m.workspace_id`:''} WHERE ${where} LIMIT 10001) capped`,values)).rows[0];
  const movementFilters=[...values];const movementSelect=`SELECT m.*,i.name AS item_name,
    s.code,s.variant_label,l.name AS location_name,u.name AS actor_name FROM movements m
    JOIN items i ON i.id=m.item_id AND i.workspace_id=m.workspace_id JOIN skus s ON s.id=m.sku_id AND s.workspace_id=m.workspace_id
    JOIN locations l ON l.id=m.location_id AND l.workspace_id=m.workspace_id LEFT JOIN users u ON u.id=m.actor_user_id
    WHERE ${where} ORDER BY m.occurred_at DESC,m.seq DESC`;
  values.push(pageSize+1,(page-1)*pageSize);const rows=(await database.query(movementSelect+` LIMIT $${values.length-1} OFFSET $${values.length}`,values)).rows;
  const hasMore=rows.length>pageSize;const visible=rows.slice(0,pageSize);const groups=visible.map((row)=>({operation:row.operation,
    itemId:row.item_id,displayName:row.variant_label||row.item_name,sentence:movementSentence(row),actorName:row.actor_name||'StockChief',
    occurredAt:row.occurred_at,reasonLabel:null,reference:row.reference,notes:row.notes}));
  // Everything up to the end of this page, so it can be merged with other activity and cut once.
  const timeline=page===1?visible:(await database.query(movementSelect+` LIMIT $${movementFilters.length+1}`,[...movementFilters,Math.min(5000,page*pageSize)])).rows;
  const inventoryEvents=timeline.map((row)=>({stream:'inventory',at:row.occurred_at,title:movementSentence(row),
    detail:[row.reference&&`Reference ${row.reference}`,row.notes].filter(Boolean).join(' · '),who:row.actor_name||'StockChief',href:`/inventory/${row.item_id}`}));
  const streams=['inventory','sales','purchasing','foundry','exception',...(includeSecurity?['security']:[])];
  const stream=streams.includes(query.stream)?query.stream:'all';
  const stockOnly=Boolean(filters.operation||filters.itemId||filters.locationId||filters.actorId);
  const otherEvents=stockOnly?[]:await businessActivity(database,workspaceId);
  if(includeSecurity&&!filters.operation&&!filters.itemId&&!filters.locationId){const security=(await database.query(`SELECT e.*,u.name AS actor_name FROM security_event_history e LEFT JOIN users u ON u.workspace_id=e.workspace_id AND u.id=e.actor_id WHERE e.workspace_id=$1 AND ($2::text='' OR e.actor_id=$2) AND ($3::text='' OR e.action ILIKE '%'||$3||'%' OR coalesce(e.reference,'') ILIKE '%'||$3||'%') AND ($4::timestamptz IS NULL OR e.created_at>=$4) AND ($5::timestamptz IS NULL OR e.created_at<$5) ORDER BY e.created_at DESC,e.id DESC LIMIT 100`,[workspaceId,filters.actorId,search,filters.dateFrom?clock.dayBoundary(filters.dateFrom,timeZone):null,filters.dateTo?clock.dayBoundary(filters.dateTo,timeZone,{nextDay:true}):null])).rows;for(const row of security)otherEvents.push({stream:'security',at:new Date(row.created_at).toISOString(),title:row.action,detail:row.reference||'',who:row.actor_name||'Account member',href:'/audit?q='+encodeURIComponent(row.reference||row.action)});}
  const needle=search.toLowerCase();
  const events=[...inventoryEvents,...otherEvents].filter((event)=>(stream==='all'||event.stream===stream)
    &&(!history.activityAfter||Date.parse(event.at)>=Date.parse(history.activityAfter))
    &&(!needle||`${event.title} ${event.detail} ${event.who}`.toLowerCase().includes(needle))
    &&(!filters.dateFrom||String(event.at).slice(0,10)>=filters.dateFrom)
    &&(!filters.dateTo||String(event.at).slice(0,10)<=filters.dateTo))
    .sort((left,right)=>String(right.at).localeCompare(String(left.at)));
  const [locations,users,items]=await Promise.all([
    database.query(`SELECT id,name FROM locations WHERE workspace_id=$1 ORDER BY is_active DESC,name,id`,[workspaceId]),
    database.query(`SELECT id,name FROM users WHERE workspace_id=$1 ORDER BY name,id`,[workspaceId]),
    database.query(`SELECT id,name FROM items WHERE workspace_id=$1 ORDER BY is_active DESC,name,id LIMIT 200`,[workspaceId])]);
  const total=Number(count.count),beyondThisPage=Math.max(0,total-timeline.length),eventTotal=events.length+(['all','inventory'].includes(stream)?beyondThisPage:0);
  return {history,page,pageSize,hasMore,total,eventTotal,filters,groups,locations:locations.rows,users:users.rows,
    items:items.rows,stream,query:search,streams,
    streamLabels:{all:'All activity',inventory:'Inventory',sales:'Sales orders',purchasing:'Purchasing',foundry:'StockChief',exception:'Exceptions',security:'Access and settings',system:'System'},
    log:{events:events.slice((page-1)*pageSize,page*pageSize),counts:{},quietChecks:0}};}

function aging(rows){const today=Date.now();const buckets={current:0,days1to30:0,days31to60:0,days61to90:0,over90:0};let totalMinor=0;
  for(const row of rows){if(!['OPEN','PARTIALLY_PAID'].includes(row.status))continue;const balance=Number(row.balance_minor||0);totalMinor+=balance;
    const due=row.due_date?Math.floor((today-Date.parse(row.due_date))/86400000):-1;
    if(due<=0)buckets.current+=balance;else if(due<=30)buckets.days1to30+=balance;else if(due<=60)buckets.days31to60+=balance;
    else if(due<=90)buckets.days61to90+=balance;else buckets.over90+=balance;}
  return {totalMinor,buckets};}

function createPostgresProjectionsRouter(database){
  const router=express.Router();router.use(require('./postgres-customer-money')(database));
  router.get(['/', '/overview'],requireAuth,asyncRoute(async(req,res)=>{
    const seesMoney=permissions.can(req.user,permissions.VIEW_ACCOUNTING);
    const sales=seesMoney?require('../../accounting/posted-sales').thisMonth(database,req.ctx.workspaceId):Promise.resolve(null);
    const home=presenters.home(database,req.ctx.workspaceId,req.ctx.actorId);
    const [result,available,homeSales,homeSummary,industry]=await Promise.all([home,
      require('../../assistant/postgres-discovery').available(database,req.ctx),sales,
      sales.then(current=>require('../../projections/postgres-home-summary').read(database,req.ctx.workspaceId,{seesMoney,sales:current,skuCount:home.then(result=>result.brief.stats.skuCount)})),
      require('../../operations/postgres-industry-profile').get(database,req.ctx.workspaceId)]);
    const askSuggestions=[];
    const offer=(entry)=>{if(entry&&!askSuggestions.some((current)=>current.name===entry.name))askSuggestions.push(entry);};
    offer(available.find((entry)=>entry.name==='read.custom_report'));
    for(const kind of ['read','mutation','mutation','policy']){
      offer(available.find((entry)=>entry.kind===kind&&!askSuggestions.some((current)=>current.name===entry.name)
        &&entry.name!=='read.capabilities'));
    }
    for(const entry of available){
      if(askSuggestions.length>=6)break;
      if(entry.kind!=='navigation'&&entry.name!=='read.capabilities')offer(entry);
    }
    res.locals.attentionCount=result.brief.needs.length;
    return res.page('foundry/brief',{industryProfile:require('../presentation/wholesale-dashboard').present(industry,{user:req.user}),homeSales,homeSummary,title:'Home',nav:'home',room:true,suppressBack:true,postgresAsk:true,...result,
      maintenanceProgress:await require('../../operations/postgres-maintenance-progress').read(database,req.ctx.workspaceId),
      askSuggestions:require('../presentation/action-destinations').home(askSuggestions),homeSuggestions:[...new Map(result.brief.needs.filter(item=>item.approval).map(item=>[item.approval.kind+':'+item.approval.proposalId,item])).values()],homeDecisions:require('../presentation/importance').mostImportantFirst(result.brief.needs.filter(item=>!item.approval)).slice(0,18),homeLevels:require('../presentation/importance').counts(result.brief.needs),
      stats:result.brief.stats,brief:{body:'',source:'deterministic',createdAt:null},activeMigration:null,
      routineProposal:null,financialPulse:null,observedBrief:'',canOperate:permissions.can(req.user,permissions.OPERATE)});
  }));
  router.get('/needs-you/questions/:id',requireAuth,asyncRoute(async(req,res)=>{const entries=await require('../../assistant/postgres-approval-projection').pending(database,req.ctx.workspaceId,req.ctx.actorId);const entry=entries.find(e=>e.question?.goalId===req.params.id);if(!entry){req.flash('info','That question is no longer waiting for an answer.');return res.redirect(303,'/needs-you');}return res.page('manager/question',{title:'Answer a question',nav:'home',entry});}));
  router.post('/needs-you/questions/:id/dismiss',requireAuth,asyncRoute(async(req,res)=>{
    await require('../../assistant/postgres-approval-projection').dismissQuestion(database,req.ctx,req.params.id);
    req.flash('success','Question dismissed. It stays in its conversation if you want to answer it later.');
    return res.redirect(303,String(req.body.returnTo||'')==='/'?'/':'/needs-you');
  }));
  router.post('/needs-you/dismiss/:key',requireAuth,asyncRoute(async(req,res)=>{
    const key=String(req.params.key||'');if(!/^[0-9a-f]{32}$/.test(key))throw new ValidationError('Choose the item you want to dismiss.');
    await database.query(`INSERT INTO needs_you_dismissals(id,workspace_id,entry_id,dismissed_by_user_id,dismissed_at) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(workspace_id,entry_id) DO UPDATE SET dismissed_by_user_id=EXCLUDED.dismissed_by_user_id,dismissed_at=EXCLUDED.dismissed_at`,[newId('nyd'),req.ctx.workspaceId,key,req.ctx.actorId,nowIso()]);
    req.flash('success','Dismissed. It comes back if the situation changes.');
    return res.redirect(303,String(req.body.returnTo||'')==='/'?'/':'/needs-you');
  }));
  router.get('/needs-you/work',requireAuth,asyncRoute(async(req,res)=>{
    permissions.assertCan(req.user,req.query.kind==='transfer'?permissions.VIEW_TRANSFERS:permissions.VIEW_PURCHASING,'review replenishment decisions');
    const size=require('../presentation/pagination').pageSize(req),found=await require('../../projections/postgres-work-inbox').page(database,req.ctx.workspaceId,{...req.query,pageSize:size});return res.page('manager/work-inbox',{title:'Replenishment decisions',nav:'attention',...found,pager:require('../presentation/pagination').pager(req,{page:found.page,size,total:found.total,shown:found.rows.length})});
  }));
  router.post('/needs-you/work/approve',requireAuth,asyncRoute(async(req,res)=>{
    const autonomy=require('../../autopilot/postgres-service'),kind=req.body.kind==='transfer'?'transfer':'purchase';
    const location=String(req.body.location||'').slice(0,160),currency=String(req.body.currency||'').slice(0,8);
    const ids=[...new Set([].concat(req.body.ids||[]).filter(id=>typeof id==='string'&&id))].slice(0,75);
    const back='/needs-you/work?'+new URLSearchParams({kind,location,currency});
    permissions.assertCan(req.user,kind==='transfer'?permissions.VIEW_TRANSFERS:permissions.VIEW_PURCHASING,'review replenishment decisions');
    if(!ids.length){req.flash('error','Choose at least one decision to approve.');return res.redirect(303,back);}
    const selected=await require('../../projections/postgres-work-inbox').selection(database,req.ctx.workspaceId,{kind,location,currency,ids});
    let approved=0;const problems=[];
    for(const id of ids){
      const action=selected.get(id);
      if(!action){problems.push('The decision changed or is outside this group.');continue;}
      const needsDestination=action.type==='purchase'&&action.quantityScope==='workspace'&&!action.destinationLocationId;
      try{
        await autonomy.approve(database,req.ctx,req.user,id,{destinationLocationId:needsDestination?req.body.destinationLocationId||null:null});
        approved++;
      }catch(error){if(error.code==='permission_denied'||error.status===403)throw error;problems.push(error.message);}
    }
    if(approved)req.flash('success',approved.toLocaleString()+(approved===1?' decision':' decisions')+' approved. StockChief will follow each one through.');
    if(problems.length)req.flash('error',problems.length.toLocaleString()+(problems.length===1?' decision':' decisions')+' could not be approved: '+[...new Set(problems)].slice(0,2).join(' '));
    return res.redirect(303,back);
  }));
  router.post('/needs-you/groups',requireAuth,asyncRoute(async(req,res)=>{
    const r=await require('../../autopilot/approval-groups').decide(database,req.ctx,req.body),verb=r.action==='decline'?'declined':'approved';
    if(r.done.length)req.flash('success',r.done.length+(r.done.length===1?' approval ':' approvals ')+verb+'. Each was checked on its own.');
    if(r.failed.length)req.flash('error',r.failed.length+(r.failed.length===1?' was':' were')+' not '+verb+' and still wait'+(r.failed.length===1?'s':'')+' for you. '+[...new Set(r.failed.map(f=>f.request.title+': '+f.reason))].slice(0,3).join(' '));
    if(!r.done.length&&!r.failed.length)req.flash('info','Those approvals are no longer waiting for you.');
    return res.redirect(303,'/needs-you');
  }));
  router.get('/needs-you/findings',requireAuth,requirePermission(permissions.VIEW,'review inventory findings'),asyncRoute(async(req,res)=>{const size=require('../presentation/pagination').pageSize(req),found=await require('../../projections/postgres-attention-inbox').page(database,req.ctx.workspaceId,{...req.query,pageSize:size});
    // Job 203: recorded stock value is a valuation, for people who see accounting.
    const valueShown=permissions.can(req.user,permissions.VIEW_ACCOUNTING);if(!valueShown)found.rows=found.rows.map(row=>({...row,stock_value:null}));
    return res.page('manager/inventory-findings',{title:'Inventory findings',nav:'attention',...found,valueShown,pager:require('../presentation/pagination').pager(req,{page:found.page,size,total:found.total,shown:found.rows.length})});}));
  router.get(['/needs-you','/needs-you/all'],requireAuth,asyncRoute(async(req,res)=>{
    // Job 214: a Custom manager's own choices here teach their Needs you.
    const prefs=require('../../reports/manager-presentation');
    if(typeof req.query.sort==='string')await prefs.note(database,req.ctx,'inbox_sort',req.query.sort);
    if(req.query.picked==='category'&&typeof req.query.category==='string')await prefs.note(database,req.ctx,'inbox_category',req.query.category);
    if(typeof req.query.groups==='string')await prefs.note(database,req.ctx,'approval_grouping',req.query.groups);
    const [items,failures,briefDate,managerView]=await Promise.all([projections.needs(database,req.ctx.workspaceId,req.ctx.actorId),
      req.user.role==='owner'?projections.runtimeFailures(database,req.ctx.workspaceId):null,
      req.user.role==='owner'?require('../../autopilot/daily-briefs').latest(database,req.ctx):null,
      prefs.personal(database,req.ctx)]);
    res.locals.attentionCount=items.length;
    items.coverageErrors=[];
    const grouping=['grouped','one_by_one'].includes(req.query.groups)?req.query.groups:managerView?.approval_grouping||'grouped';
    const defaultCategory=managerView?.inbox_category||'all',similar=require('../../autopilot/approval-groups').fromItems(items);
    return res.page('manager/needs-you-overview',
      {title:'Needs you',nav:'attention',room:true,suppressBack:true,
        // Job 174: similar approvals, approved or declined in one tap.
        approvalGroups:grouping==='one_by_one'?[]:similar,approvalGroupToken:newId('needsgroup'),
        groupedApprovals:similar.length,approvalGrouping:grouping,
        inbox:items,failures,briefDate,managerView,showAllDecisions:req.path==='/needs-you/all',desk:require('../needs-you-presentation').present(items,{sort:managerView?.inbox_sort,category:defaultCategory,...req.query},managerView?.inbox_sort,defaultCategory),at:zeroBasedIndex(req.query.at)});
  }));
  router.get('/activity',requireAuth,asyncRoute(async(req,res)=>{
    const size=require('../presentation/pagination').pageSize(req),found=await activityPage(database,req.ctx.workspaceId,req.query,req.user.role==='owner',size);
    return res.page('activity/list',{title:'Activity',nav:'history',backToFallback:{href:'/everything',label:'Everything else'},
      recentOnly:true,...found,pager:require('../presentation/pagination').pager(req,{page:found.page,size,total:found.eventTotal,shown:found.log.events.length})});
  }));
  router.get(['/money','/accounting'],requireAuth,asyncRoute(async(req,res)=>{
    const settings=(await database.query('SELECT * FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])).rows[0];
    if(!Number(settings?.enabled))return res.redirect(302,'/accounting/setup');
    const result=await presenters.money(database,req.ctx.workspaceId,period(req.query,await require('../../lib/business-time').today(database,req.ctx.workspaceId)),req.ctx.actorId);
    return res.page('accounting/money',{title:'Money',nav:'accounting',room:true,...result,
      configured:{enabled:true,currency:result.story.currency},period:{key:'custom',from:result.from,to:result.to,label:'Current period'}});
  }));
  router.get('/accounting/setup',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'set up Money'),asyncRoute(async(req,res)=>{
    const settings=(await database.query('SELECT * FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])).rows[0];
    const importId=String(req.query.import||'').slice(0,160),plan=importId?await require('../../imports/postgres-service').get(database,req.ctx.workspaceId,importId):null;
    return res.page('accounting/setup',{title:'Set up Money',nav:'accounting',settings,plan,today:await require('../../lib/business-time').today(database,req.ctx.workspaceId),currencies:Intl.supportedValuesOf('currency')});
  }));
  router.post('/accounting/setup',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'set up Money'),asyncRoute(async(req,res)=>{
    const settings=(await database.query('SELECT * FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])).rows[0];
    const importId=String(req.body.importId||'').slice(0,160),plan=importId?await require('../../imports/postgres-service').get(database,req.ctx.workspaceId,importId):null;
    if(!Number(settings?.enabled))await ledger.configure(database,req.ctx,{startDate:req.body.startDate,currency:req.body.currency});
    if(plan?.status==='READY'&&plan.approvalStatus==='AWAITING_APPROVAL')await require('../../imports/postgres-service').revise(database,req.ctx,plan.id,{expectedHash:plan.integrityHash});
    req.flash('success','Money is ready. Review the recalculated file before approving any stock or value.');return res.redirect(303,plan?'/imports/'+plan.id:'/money');
  }));
  router.get(['/accounting/books','/money/books'],requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view the books'),(req,res)=>res.page('accounting/books',{title:'Books & accounting detail',nav:'accounting'}));
  router.get('/accounting/transactions',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view accounting transactions'),asyncRoute(async(req,res)=>{const dates=period(req.query,await require('../../lib/business-time').today(database,req.ctx.workspaceId));
    const entries=(await database.query(`SELECT * FROM accounting_journal_entries WHERE workspace_id=$1 AND status='POSTED'
      AND posting_date BETWEEN $2 AND $3 ORDER BY posting_date DESC,entry_number DESC`,[req.ctx.workspaceId,dates.from,dates.to])).rows;
    const paged=require('../presentation/pagination').slice(req,entries);
    return res.page('accounting/transactions',{title:'Accounting transactions',nav:'accounting',from:dates.from,to:dates.to,
      rows:[],entries:paged.rows,entryTotal:entries.length,pager:paged.pager});
  }));
  router.get('/accounting/chart',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view the chart of accounts'),asyncRoute(async(req,res)=>res.page('accounting/chart',{
    title:'Chart of accounts',nav:'accounting',accounts:(await database.query(`SELECT * FROM accounting_accounts
      WHERE workspace_id=$1 ORDER BY code,id`,[req.ctx.workspaceId])).rows,
  })));
  router.post('/accounting/chart',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'add accounting accounts'),asyncRoute(async(req,res)=>{const code=trimOrNull(req.body.code);const name=trimOrNull(req.body.name);
    const type=String(req.body.type||'');const normal=String(req.body.normalBalance||'');
    if(!code||!name||!['ASSET','LIABILITY','EQUITY','INCOME','COGS','EXPENSE'].includes(type)||!['DEBIT','CREDIT'].includes(normal))
      throw new ValidationError('Enter a valid account code, name, type and normal balance.');const at=nowIso();
    await database.query(`INSERT INTO accounting_accounts(id,workspace_id,code,name,account_type,subtype,normal_balance,is_control,active,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,0,1,$8,$8)`,[newId('acct'),req.ctx.workspaceId,code,name,type,trimOrNull(req.body.subtype),normal,at]);
    req.flash('success','Account added to this inventory’s chart.');return res.redirect(303,'/accounting/chart');
  }));
  router.get('/accounting/periods',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view accounting periods'),asyncRoute(async(req,res)=>res.page('accounting/periods',{
    title:'Accounting periods',nav:'accounting',periods:(await database.query(`SELECT * FROM accounting_periods
      WHERE workspace_id=$1 ORDER BY starts_on DESC,id DESC`,[req.ctx.workspaceId])).rows,today:await require('../../lib/business-time').today(database,req.ctx.workspaceId),
  })));
  router.post('/accounting/periods/:id/close',requireAuth,requirePermission(permissions.CLOSE_ACCOUNTING_PERIOD,'close accounting periods'),asyncRoute(async(req,res)=>{const changed=await database.query(`UPDATE accounting_periods
      SET status='CLOSED',closed_by_user_id=$3,closed_at=$4,close_note=$5 WHERE workspace_id=$1 AND id=$2 AND status='OPEN' RETURNING id`,
    [req.ctx.workspaceId,req.params.id,req.ctx.actorId,nowIso(),trimOrNull(req.body.note)]);
    if(!changed.rows.length)throw new ValidationError('That period is already closed or unavailable.');
    req.flash('success','Period closed. Later corrections must preserve the posted history.');return res.redirect(303,'/accounting/periods');
  }));
  async function subledger(req,res,kind){const payable=kind==='payables';const table=payable?'accounting_supplier_bills':'accounting_customer_invoices';
    const party=payable?'suppliers':'customers';const partyKey=payable?'supplier_id':'customer_id';const partyName=payable?'supplier_name':'customer_name';
    const extra=payable?`,b.purchase_order_id,po.po_number,b.supplier_invoice_number,b.match_status`:'';
    const join=payable?'LEFT JOIN purchase_orders po ON po.id=b.purchase_order_id':'';
    const rows=(await database.query(`SELECT b.*,p.name AS ${partyName}${extra} FROM ${table} b JOIN ${party} p ON p.id=b.${partyKey}
      ${join} WHERE b.workspace_id=$1 ORDER BY COALESCE(b.due_date,'9999-12-31'),b.created_at DESC`,[req.ctx.workspaceId])).rows;
    const counterparties=(await database.query(`SELECT id,name FROM ${party} WHERE workspace_id=$1 ${payable?"AND status='active'":''} ORDER BY lower(name)`,
      [req.ctx.workspaceId])).rows;
    return res.page('accounting/subledger',{title:payable?'Bills to pay':'Money customers owe',nav:'accounting',kind,rows,
      aging:aging(rows),counterparties,canPay:permissions.can(req.user,permissions.RECORD_PAYMENTS),
      canReview:payable&&permissions.can(req.user,permissions.MANAGE_ACCOUNTING)});}
  router.get('/accounting/receivables',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view receivables'),asyncRoute((req,res)=>subledger(req,res,'receivables')));
  router.get('/accounting/payables',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view payables'),asyncRoute((req,res)=>subledger(req,res,'payables')));
  router.get('/accounting/payables/:id/review',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'review supplier invoices'),asyncRoute(async(req,res)=>{
    const service=require('../../purchasing/postgres-invoice-review'),bill=await service.get(database,req.ctx,req.params.id),canReview=permissions.can(req.user,permissions.MANAGE_ACCOUNTING);let review=null;
    if(canReview&&bill.invoice_input&&['DRAFT','DISPUTED'].includes(bill.status))review=await service.preview(database,req.ctx,bill.id);
    return res.page('accounting/supplier-invoice-review',{title:'Review supplier invoice',nav:'accounting',bill,review,canReview,differenceLabel:service.differenceLabel});
  }));
  router.post('/accounting/payables/:id/review',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'recheck supplier invoices'),asyncRoute(async(req,res)=>{
    const result=await require('../../purchasing/postgres-invoice-review').execute(database,req.ctx,req.params.id,{reason:requireText(req.body.reason,'Review note',{max:1000}),expectedBillRevision:Number(req.body.revision),expectedMatchFingerprint:requireText(req.body.matchFingerprint,'Reviewed evidence',{max:64}),idempotencyKey:'invoice-review:'+req.params.id+':'+req.body.revision+':'+req.body.matchFingerprint});
    req.flash('success',result.status==='OPEN'?'The existing matched invoice was posted. No stock or payment was changed.':'Review saved. The invoice remains disputed and unposted.');return res.redirect(303,'/accounting/payables/'+result.billId+'/review');
  }));
  async function manualDocument(req,res,kind){
    if(kind==='bill'&&req.query.purchaseOrderId)return res.redirect(302,
      `/purchasing/orders/${encodeURIComponent(req.query.purchaseOrderId)}`);
    const table=kind==='invoice'?'customers':'suppliers';
    const filter=kind==='invoice'?"record_state='ACTIVE'":"status='active'";
    const counterparties=(await database.query(`SELECT id,name FROM ${table} WHERE workspace_id=$1 AND ${filter}
      ORDER BY lower(name)`,[req.ctx.workspaceId])).rows;
    // Job 49: a freight, duty or fee bill can name the delivery it is for.
    const agentPlan=require('../../commercial/agent-plan'),account=kind==='bill'?await agentPlan.accountState(database,req.ctx.workspaceId):null;
    const deliveries=account&&agentPlan.usesAgentTerms(account)&&agentPlan.permits(account.plan,49,'draft')?(await database.query(`SELECT r.id,r.reference,r.received_at,po.po_number
      FROM purchase_order_receipts r JOIN purchase_orders po ON po.workspace_id=r.workspace_id AND po.id=r.purchase_order_id
      WHERE r.workspace_id=$1 ORDER BY r.received_at DESC,r.id DESC LIMIT 50`,[req.ctx.workspaceId])).rows.map(r=>({id:r.id,
      label:r.po_number+' · '+(r.reference||String(r.received_at).slice(0,10))})):null;
    return res.page('accounting/postgres-manual-document',{title:kind==='invoice'?'Record a customer invoice':'Record a supplier bill',
      nav:'accounting',kind,counterparties,deliveries,products:kind==='invoice'?await require('../../operations/postgres-commerce').catalogue(database,req.ctx.workspaceId):[],today:await require('../../lib/business-time').today(database,req.ctx.workspaceId),idempotencyKey:newId('manual-doc')});
  }
  router.get('/accounting/receivables/new',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create customer invoices'),
    asyncRoute((req,res)=>manualDocument(req,res,'invoice')));
  router.get('/accounting/payables/new',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create supplier bills'),
    asyncRoute((req,res)=>manualDocument(req,res,'bill')));
  router.post('/accounting/receivables',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create customer invoices'),asyncRoute(async(req,res)=>{
    const input={customerId:req.body.counterpartyId,
      documentNumber:req.body.documentNumber,issueDate:req.body.issueDate,dueDate:req.body.dueDate,
      description:req.body.description,quantity:req.body.quantity,unitAmount:req.body.unitAmount,
      tax:req.body.tax,notes:req.body.notes,idempotencyKey:req.body.idempotencyKey,skuId:req.body.skuId||null,priceOverride:req.body.priceOverride==='1',codes:String(req.body.couponCodes||'').split(',').map(s=>s.trim()).filter(Boolean)};
    const quote=await require('../../pricing/postgres-invoice-pricing').quote(database,req.ctx,input),promotions=require('../../pricing/postgres-promotions');
    input.idempotencyKey='invoice-form:'+promotions.hash({input,pricingQuoteHash:promotions.quoteHash(quote)});
    if(input.skuId||input.codes.length||quote.policyVersions.length){const reviewId=newId('invoicereview');req.session.invoicePriceReviews={...(req.session.invoicePriceReviews||{}),[reviewId]:{workspaceId:req.ctx.workspaceId,actorId:req.ctx.actorId,input,quoteHash:promotions.quoteHash(quote),expiresAt:Date.now()+15*60*1000}};for(const id of Object.keys(req.session.invoicePriceReviews).slice(0,-5))delete req.session.invoicePriceReviews[id];const customer=(await database.query('SELECT name FROM customers WHERE workspace_id=$1 AND id=$2',[req.ctx.workspaceId,input.customerId])).rows[0];return res.page('accounting/pricing-review',{title:'Review invoice pricing',nav:'accounting',reviewId,quote,description:input.description,customerName:customer.name,issueDate:input.issueDate,dueDate:input.dueDate});}
    const result=await manualInvoices.createCustomerInvoice(database,req.ctx,input);
    req.flash('success',`${result.invoice_number} recorded. Payment remains separate.`);
    return res.redirect(303,'/accounting/receivables');
  }));
  router.post('/accounting/receivables/price-reviews/:id/approve',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'approve invoice pricing'),asyncRoute(async(req,res)=>{const review=req.session.invoicePriceReviews?.[req.params.id];if(!review||review.workspaceId!==req.ctx.workspaceId||review.actorId!==req.ctx.actorId||review.expiresAt<Date.now())throw new ValidationError('This invoice pricing review expired. Prepare it again.');const result=await manualInvoices.createCustomerInvoice(database,req.ctx,{...review.input,pricingQuoteHash:review.quoteHash});req.flash('success',`${result.invoice_number} was posted at the reviewed amount. No payment, stock movement or email occurred.`);return res.redirect(303,'/accounting/receivables');}));
  router.post('/accounting/payables',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create supplier bills'),asyncRoute(async(req,res)=>{
    const supplierInvoiceNumber=requireText(req.body.documentNumber,'Supplier invoice number',{max:80});
    const prior=(await database.query(`SELECT id FROM accounting_supplier_bills WHERE workspace_id=$1 AND supplier_id=$2
      AND supplier_invoice_number=$3 AND status<>'VOID'`,[req.ctx.workspaceId,req.body.counterpartyId,supplierInvoiceNumber])).rows[0];
    if(prior){req.flash('warn','That supplier invoice is already recorded. No duplicate bill was created.');
      return res.redirect(303,'/accounting/payables');}
    const result=await workflows.recordSupplierInvoice(database,req.ctx,{supplierId:req.body.counterpartyId,
      supplierInvoiceNumber,issueDate:req.body.issueDate,dueDate:trimOrNull(req.body.dueDate),
      taxMinor:req.body.tax?moneyMinor(req.body.tax,'Tax'):0,
      idempotencyKey:requireText(req.body.idempotencyKey,'Bill request key',{max:160}),purchaseReceiptId:trimOrNull(req.body.purchaseReceiptId),
      notes:trimOrNull(req.body.notes),lines:[{description:requireText(req.body.description,'Description',{max:250}),
        quantity:req.body.quantity,unitCostMinor:moneyMinor(req.body.unitAmount,'Unit cost'),...(trimOrNull(req.body.landedCostKind)?{landedCostKind:trimOrNull(req.body.landedCostKind)}:{})}],});
    req.flash('success',`${result.billNumber} recorded. No physical stock or payment was changed.`);
    return res.redirect(303,'/accounting/payables');
  }));
  router.post('/accounting/receivables/:id/payment',requireAuth,requirePermission(permissions.RECORD_PAYMENTS,'record customer payments'),asyncRoute(async(req,res)=>{
    const invoice=(await database.query(`SELECT * FROM accounting_customer_invoices WHERE workspace_id=$1 AND id=$2`,
      [req.ctx.workspaceId,req.params.id])).rows[0];if(!invoice)throw new ValidationError('That customer invoice was not found.');
    await workflows.recordCustomerPayment(database,req.ctx,{customerId:invoice.customer_id,customerInvoiceId:invoice.id,
      paymentDate:req.body.paymentDate,amountMinor:moneyMinor(req.body.amount,'Payment amount'),method:trimOrNull(req.body.method),
      reference:trimOrNull(req.body.reference),idempotencyKey:trimOrNull(req.body.idempotencyKey)||newId('customer-payment')});
    req.flash('success',`Payment recorded against ${invoice.invoice_number}.`);return res.redirect(303,'/accounting/receivables');
  }));
  router.post('/accounting/payables/:id/payment',requireAuth,requirePermission(permissions.RECORD_PAYMENTS,'record supplier payments'),asyncRoute(async(req,res)=>{
    const bill=(await database.query(`SELECT * FROM accounting_supplier_bills WHERE workspace_id=$1 AND id=$2`,
      [req.ctx.workspaceId,req.params.id])).rows[0];if(!bill)throw new ValidationError('That supplier bill was not found.');
    await workflows.recordSupplierPayment(database,req.ctx,{supplierId:bill.supplier_id,supplierBillId:bill.id,
      paymentDate:req.body.paymentDate,amountMinor:moneyMinor(req.body.amount,'Payment amount'),method:trimOrNull(req.body.method),
      reference:trimOrNull(req.body.reference),idempotencyKey:trimOrNull(req.body.idempotencyKey)||newId('supplier-payment')});
    req.flash('success',`Payment recorded against ${bill.bill_number}.`);const returnTo=String(req.body.returnTo||'');
    return res.redirect(303,/^\/purchasing\/orders\/[A-Za-z0-9_-]+$/.test(returnTo)?returnTo:'/accounting/payables');
  }));
  router.get('/accounting/adjustments/new',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create accounting adjustments'),asyncRoute(async(req,res)=>{
    // Accounts kept by invoices, bills, payments or stock only change through those records.
    const kept=require('../../accounting/record-owned-accounts').keptBy;
    const accounts=(await database.query(`SELECT * FROM accounting_accounts WHERE workspace_id=$1 AND active=1 ORDER BY code,id`,
      [req.ctx.workspaceId])).rows.filter((account)=>!kept(account.system_key));
    return res.page('accounting/adjustment-new',{title:'New accounting adjustment',nav:'accounting',today:await require('../../lib/business-time').today(database,req.ctx.workspaceId),accounts});
  }));
  router.post('/accounting/adjustments',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'create accounting adjustments'),asyncRoute(async(req,res)=>{
    if(req.body.debitAccountId===req.body.creditAccountId)throw new ValidationError('Choose two different accounts for an adjustment.');
    const amountMinor=moneyMinor(req.body.amount,'Adjustment amount');const posted=await ledger.post(database,req.ctx,{
      postingDate:req.body.postingDate,description:req.body.description,sourceType:'manual_adjustment',sourceRecordType:'manual_adjustment',
      sourceKey:`manual-adjustment:${newId('form')}`,createdByType:'USER',metadata:{reason:trimOrNull(req.body.reason)},lines:[
        {accountId:req.body.debitAccountId,debitMinor:amountMinor,memo:trimOrNull(req.body.reason)},
        {accountId:req.body.creditAccountId,creditMinor:amountMinor,memo:trimOrNull(req.body.reason)}]});
    req.flash('success',`Adjustment #${posted.entry.entry_number} posted. It remains reversible and auditable.`);
    return res.redirect(303,`/accounting/entries/${posted.entry.id}`);
  }));
  router.get('/accounting/tax',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view tax accounting'),asyncRoute(async(req,res)=>{const [rates,balances,settings]=await Promise.all([
    database.query(`SELECT * FROM accounting_tax_rates WHERE workspace_id=$1 ORDER BY effective_from DESC,name`,[req.ctx.workspaceId]),
    database.query(`SELECT a.system_key,COALESCE(SUM(CASE WHEN e.id IS NOT NULL THEN l.debit_minor-l.credit_minor ELSE 0 END),0)::bigint AS balance FROM accounting_accounts a
      LEFT JOIN accounting_journal_lines l ON l.account_id=a.id AND l.workspace_id=a.workspace_id
      LEFT JOIN accounting_journal_entries e ON e.id=l.entry_id AND e.status='POSTED'
      WHERE a.workspace_id=$1 AND a.system_key IN ('SALES_TAX_PAYABLE','SALES_TAX_RECOVERABLE') GROUP BY a.system_key`,[req.ctx.workspaceId]),
    database.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',[req.ctx.workspaceId])]);
    const byKey=Object.fromEntries(balances.rows.map((row)=>[row.system_key,Number(row.balance)]));
    return res.page('accounting/tax',{title:'Sales-tax records',nav:'accounting',rates:rates.rows,
      payableMinor:Math.max(0,-Number(byKey.SALES_TAX_PAYABLE||0)),recoverableMinor:Math.max(0,Number(byKey.SALES_TAX_RECOVERABLE||0)),
      currency:settings.rows[0]?.base_currency||'USD',today:await require('../../lib/business-time').today(database,req.ctx.workspaceId)});
  }));
  router.post('/accounting/tax/rates',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'configure tax rates'),asyncRoute(async(req,res)=>{const percent=Number(req.body.ratePercent);
    if(!Number.isFinite(percent)||percent<0||percent>100)throw new ValidationError('Tax rate must be between 0 and 100 percent.');
    const at=nowIso();await database.query(`INSERT INTO accounting_tax_rates(id,workspace_id,name,jurisdiction,rate_millionths,
      applies_to,effective_from,effective_to,active,created_by_user_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,$10)`,[newId('tax'),req.ctx.workspaceId,trimOrNull(req.body.name),
      trimOrNull(req.body.jurisdiction),Math.round(percent*10000),req.body.appliesTo||'SALES',req.body.effectiveFrom,
      trimOrNull(req.body.effectiveTo),req.ctx.actorId,at]);req.flash('success','Dated tax rate saved.');return res.redirect(303,'/accounting/tax');
  }));
  router.get('/accounting/banking',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view banking and reconciliation'),asyncRoute(async(req,res)=>{const [banks,accounts,transactions,reconciliations,payments,journals,statements]=await Promise.all([
    database.query(`SELECT b.*,a.code AS ledger_account_code,a.name AS ledger_account_name,a.system_key AS ledger_system_key,
      a.active AS ledger_active,a.account_type AS ledger_type,a.normal_balance AS ledger_normal_balance
      FROM accounting_bank_accounts b JOIN accounting_accounts a ON a.workspace_id=b.workspace_id AND a.id=b.ledger_account_id WHERE b.workspace_id=$1 AND b.active=1 ORDER BY b.name`,[req.ctx.workspaceId]),
    database.query(`SELECT id,code,name FROM accounting_accounts WHERE workspace_id=$1 AND active=1 AND account_type IN ('ASSET','LIABILITY') ORDER BY code`,[req.ctx.workspaceId]),
    database.query(`SELECT t.*,b.name AS bank_name,b.currency,b.account_kind FROM accounting_bank_transactions t
      JOIN accounting_bank_accounts b ON b.workspace_id=t.workspace_id AND b.id=t.bank_account_id
      WHERE t.workspace_id=$1 ORDER BY t.transaction_date DESC,t.id DESC LIMIT 200`,[req.ctx.workspaceId]),
    database.query(`SELECT r.*,b.name AS bank_name FROM accounting_reconciliations r JOIN accounting_bank_accounts b ON b.id=r.bank_account_id
      WHERE r.workspace_id=$1 ORDER BY r.statement_end_date DESC,r.id DESC`,[req.ctx.workspaceId]),
    database.query(`SELECT p.*,COALESCE(c.name,s.name,'Unknown') AS counterparty FROM accounting_payments p LEFT JOIN customers c ON c.id=p.customer_id
      LEFT JOIN suppliers s ON s.id=p.supplier_id WHERE p.workspace_id=$1 ORDER BY p.payment_date DESC LIMIT 100`,[req.ctx.workspaceId]),
    database.query(`SELECT id,entry_number,posting_date,description FROM accounting_journal_entries WHERE workspace_id=$1 AND status='POSTED'
      ORDER BY posting_date DESC,entry_number DESC LIMIT 100`,[req.ctx.workspaceId]),
    database.query(`SELECT x.id,x.filename,x.row_count,x.imported_count,x.uploaded_at,b.name bank_name
      FROM stockchief_runtime.bank_statement_originals x JOIN accounting_bank_accounts b ON b.workspace_id=x.workspace_id AND b.id=x.bank_account_id
      WHERE x.workspace_id=$1 ORDER BY x.uploaded_at DESC,x.id DESC LIMIT 50`,[req.ctx.workspaceId])]);
    const receiptPolicy=require('../../commercial/agent-plan');
    const account=req.user.role==='owner'?await receiptPolicy.accountState(database,req.ctx.workspaceId):null;
    const canAttachRemittance=Boolean(account&&receiptPolicy.usesAgentTerms(account)&&receiptPolicy.permits(account.plan,103,'draft'));
    return res.page('accounting/banking',{title:'Banking and reconciliation',nav:'accounting',banks:banks.rows,accounts:accounts.rows,
      transactions:transactions.rows,reconciliations:reconciliations.rows,paymentMatches:payments.rows,journalMatches:journals.rows,
      statements:statements.rows,canImport:permissions.can(req.user,permissions.RECONCILE_ACCOUNTS),canVerify:req.user.role==='owner',canAttachRemittance,
      today:await require('../../lib/business-time').today(database,req.ctx.workspaceId)});
  }));
  router.post('/accounting/banking/accounts',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'add financial accounts'),asyncRoute(async(req,res)=>{
    const name=requireText(req.body.name,'Account name',{max:120});
    const kind=String(req.body.kind||'').toUpperCase();
    if(!['BANK','CREDIT_CARD'].includes(kind))throw new ValidationError('Choose bank or credit card.');
    const account=(await database.query(`SELECT id,account_type FROM accounting_accounts
      WHERE workspace_id=$1 AND id=$2 AND active=1`,[req.ctx.workspaceId,req.body.ledgerAccountId])).rows[0];
    const expectedType=kind==='BANK'?'ASSET':'LIABILITY';
    if(account?.account_type!==expectedType)throw new ValidationError(`A ${kind==='BANK'?'bank':'credit-card'} account must use an active ${expectedType.toLowerCase()} ledger account.`);
    const currency=(await database.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1',
      [req.ctx.workspaceId])).rows[0]?.base_currency||'USD';
    const at=nowIso();
    await database.query(`INSERT INTO accounting_bank_accounts
      (id,workspace_id,name,account_kind,currency,ledger_account_id,active,created_by_user_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$8)`,
    [newId('bank'),req.ctx.workspaceId,name,kind,currency,account.id,req.ctx.actorId,at]);
    req.flash('success','Financial account added. No bank transactions or accounting entries were created.');
    return res.redirect(303,'/accounting/banking');
  }));
  const bankStatements=require('../../accounting/postgres-bank-statements');
  router.post('/accounting/banking/:id/import-statement',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'import bank evidence'),
    require('../multipart').multipart({limit:bankStatements.MAX_BYTES,maxFiles:1}),asyncRoute(async(req,res)=>{
      const file=req.files?.find(f=>f.field==='statement');
      if(!file)throw new ValidationError('Choose a complete bank statement export.');
      const result=await bankStatements.importStatement(database,req.ctx,req.params.id,{
        buffer:file.buffer,filename:file.filename,dateFormat:String(req.body.dateFormat||'ISO'),
      });
      req.flash(result.replayed?'warn':'success',result.replayed?'This exact statement was already imported.'
        :result.imported+' of '+result.rows+' statement lines imported. Existing lines were preserved.');
      return res.redirect(303,'/accounting/banking');
    }));
  router.get('/accounting/banking/statements/:id/original',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'download the original bank statement'),asyncRoute(async(req,res)=>{
      const file=await bankStatements.original(database,req.ctx.workspaceId,req.params.id);
      return res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"sandbox; default-src 'none'"})
        .type('application/octet-stream').attachment(file.filename).send(file.original);
    }));
  router.post('/accounting/banking/transactions/:id/remittance',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'confirm customer remittance evidence'),
    require('../multipart').multipart({limit:bankStatements.MAX_BYTES,maxFiles:1}),asyncRoute(async(req,res)=>{
      const file=req.files?.find(f=>f.field==='remittance');
      if(!file)throw new ValidationError('Choose the complete customer remittance.');
      await bankStatements.attachRemittance(database,req.ctx,req.params.id,{buffer:file.buffer,filename:file.filename,confirmed:req.body.confirmed});
      req.flash('success','Customer remittance saved with the exact bank credit.');
      return res.redirect(303,'/accounting/banking');
    }));
  router.get('/accounting/banking/remittances/:id/original',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'download the original customer remittance'),asyncRoute(async(req,res)=>{
      const file=await bankStatements.original(database,req.ctx.workspaceId,req.params.id,{remittance:true});
      return res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"sandbox; default-src 'none'"})
        .type('application/octet-stream').attachment(file.filename).send(file.original);
    }));
  router.post('/accounting/banking/:id/verify-cash',requireAuth,asyncRoute(async(req,res)=>{
    const result=await banking.verifyReceiptAccount(database,req.ctx,req.params.id,req.body);
    req.flash('success',result.verified?'Bank cash account verified for receipt matching.':'Bank cash account verification removed.');
    return res.redirect(303,'/accounting/banking');
  }));
  router.post('/accounting/banking/:id/import',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'import bank evidence'),asyncRoute(async(req,res)=>{
      const result=await banking.importOne(database,req.ctx,req.params.id,req.body);
      req.flash(result.replayed?'warn':'success',result.replayed
        ?'This exact statement line was already imported. No duplicate was created.'
        :'Bank evidence imported as unmatched. No sale, expense or payment was posted.');
      return res.redirect(303,'/accounting/banking');
    }));
  router.post('/accounting/banking/transactions/:id/match',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'match bank evidence'),asyncRoute(async(req,res)=>{
      await banking.match(database,req.ctx,req.params.id,req.body.matchTarget);
      req.flash('success','Statement line matched to the existing posting. No new accounting entry was created.');
      return res.redirect(303,'/accounting/banking');
    }));
  router.post('/accounting/banking/:id/reconcile',requireAuth,
    requirePermission(permissions.RECONCILE_ACCOUNTS,'reconcile financial accounts'),asyncRoute(async(req,res)=>{
      const result=await banking.reconcile(database,req.ctx,req.params.id,{...req.body,complete:req.body.complete==='yes'});
      req.flash(result.status==='COMPLETED'?'success':'warn',result.status==='COMPLETED'
        ?'Statement reconciled exactly.':'Reconciliation saved for review; it is not complete.');
      return res.redirect(303,'/accounting/banking');
    }));
  router.get('/foundry/briefing',requireAuth,(req,res)=>res.redirect(302,'/'));
  router.get('/accounting/reports/:kind',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view financial reports'),asyncRoute(async(req,res)=>{
    const dates=period(req.query,await require('../../lib/business-time').today(database,req.ctx.workspaceId));let report;let title;
    if(req.params.kind==='profit-and-loss'){report=await reports.profitAndLoss(database,req.ctx.workspaceId,dates);title='Profit and loss';}
    else if(req.params.kind==='balance-sheet'){report=await reports.balanceSheet(database,req.ctx.workspaceId,{asOf:req.query.asOf || dates.to});title='Balance sheet';}
    else if(req.params.kind==='trial-balance'){report=await reports.trialBalance(database,req.ctx.workspaceId,dates);title='Trial balance';}
    else if(req.params.kind==='general-ledger'){report=await reports.generalLedger(database,req.ctx.workspaceId,dates);title='General ledger';}
    else return res.status(404).page('error',{title:'Report not found',status:404,message:'That report does not exist.'});
    let pager=null;if(req.params.kind==='general-ledger'){const paged=require('../presentation/pagination').slice(req,report.rows);report={...report,rows:paged.rows};pager=paged.pager;}
    return res.page('accounting/report',{title,nav:'accounting',kind:req.params.kind,report,from:dates.from,to:dates.to,pager,
      configured:{currency:report.currency || 'USD'}});
  }));
  router.get('/accounting/entries/:id',requireAuth,requirePermission(permissions.VIEW_ACCOUNTING,'view journal entries'),asyncRoute(async(req,res)=>{
    const entry=(await database.query(`SELECT * FROM accounting_journal_entries WHERE workspace_id=$1 AND id=$2`,
      [req.ctx.workspaceId,req.params.id])).rows[0];
    if(!entry)return res.status(404).page('error',{title:'Entry not found',status:404,message:'That journal entry does not exist.'});
    const lines=(await database.query(`SELECT l.*,a.code AS account_code,a.name AS account_name,a.system_key FROM accounting_journal_lines l
      JOIN accounting_accounts a ON a.id=l.account_id WHERE l.workspace_id=$1 AND l.entry_id=$2 ORDER BY l.line_number`,
    [req.ctx.workspaceId,entry.id])).rows;
    // Entries made by invoices, payments, bills or stock are corrected on those
    // records; a payment's entry offers the payment's own void instead.
    let blocker=require('../../accounting/record-owned-accounts').reversalBlocker(entry,lines),payment=null;
    if(blocker?.kind==='payment'){
      payment=(await database.query('SELECT id,payment_number,status,voided_at,source_key FROM accounting_payments WHERE workspace_id=$1 AND journal_entry_id=$2',[req.ctx.workspaceId,entry.id])).rows[0]||null;
      if(payment?.status==='VOID'){blocker={kind:'record',message:`${payment.payment_number} was voided${payment.voided_at?' on '+String(payment.voided_at).slice(0,10):''}. Its void entry undoes this one.`};payment=null;}
      else if(payment&&require('../../payments/postgres-collection').isProviderReceipt(payment.source_key)){blocker={kind:'record',message:`${payment.payment_number} was taken online through your payment provider. Refund it there.`};payment=null;}
    }
    entry.lines=lines;return res.page('accounting/entry',{title:`Entry #${entry.entry_number}`,nav:'accounting',entry,ownerExplanation:null,
      correction:{blocker,payment,formKey:newId('payment-void')}});
  }));
  router.post('/accounting/payments/:id/void',requireAuth,requirePermission(permissions.RECORD_PAYMENTS,'void payments'),asyncRoute(async(req,res)=>{
    const result=await workflows.voidPayment(database,req.ctx,req.params.id,{reason:req.body.reason,
      idempotencyKey:trimOrNull(req.body.idempotencyKey)||undefined});
    const reopened=result.reopened.map(row=>row.number).join(', ');
    req.flash('success',`${result.paymentNumber} is void.${reopened?` ${reopened} ${result.reopened.length===1?'is':'are'} open again.`:''}`);
    const returnTo=String(req.body.returnTo||'');
    return res.redirect(303,/^\/(orders|accounting\/entries)\/[A-Za-z0-9_-]+$/.test(returnTo)||/^\/accounting\/(receivables|payables)$/.test(returnTo)?returnTo:`/accounting/entries/${result.voidJournalEntryId}`);
  }));
  router.post('/accounting/entries/:id/reverse',requireAuth,requirePermission(permissions.MANAGE_ACCOUNTING,'reverse journal entries'),asyncRoute(async(req,res)=>{
    const entry=(await database.query(`SELECT * FROM accounting_journal_entries WHERE workspace_id=$1 AND id=$2`,
      [req.ctx.workspaceId,req.params.id])).rows[0];if(!entry)throw new ValidationError('That journal entry does not exist.');
    if(entry.reversal_of_entry_id)throw new ValidationError('A reversal entry cannot itself be reversed from this screen.');
    const lines=(await database.query(`SELECT l.* FROM accounting_journal_lines l WHERE l.workspace_id=$1 AND l.entry_id=$2 ORDER BY l.line_number`,
      [req.ctx.workspaceId,entry.id])).rows;const posted=await ledger.post(database,req.ctx,{postingDate:req.body.postingDate,
      description:`Reversal of entry #${entry.entry_number}: ${trimOrNull(req.body.reason)||entry.description}`,
      sourceType:'journal_reversal',sourceRecordType:'journal_entry',sourceRecordId:entry.id,sourceKey:`journal-reversal:${entry.id}`,
      createdByType:'USER',reversalOfEntryId:entry.id,metadata:{reversalOfEntryId:entry.id,reason:trimOrNull(req.body.reason)},lines:lines.map((line)=>({
        accountId:line.account_id,debitMinor:Number(line.credit_minor),creditMinor:Number(line.debit_minor),memo:`Reversal of entry #${entry.entry_number}`}))});
    req.flash('success',`Correction posted as entry #${posted.entry.entry_number}. The original remains unchanged.`);
    return res.redirect(303,`/accounting/entries/${posted.entry.id}`);
  }));
  return router;
}

module.exports={createPostgresProjectionsRouter};
