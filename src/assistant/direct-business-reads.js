'use strict';
// A small, conservative language grammar selects existing read contracts. It
// cannot mutate business state or generate SQL. Unrecognized/compound work
// continues through the agent under its normal authority and spending checks.
const permissions=require('../actions/permissions'),reports=require('../reports/postgres-service'),pages=require('../web/presentation/search-pages'),registry=require('./postgres-capability-registry').registry;
const clean=s=>String(s||'').trim().replace(/[?.!]+$/,'').trim();
const {standalone}=require('../web/public/ask-request-kind');
function stockSubject(value){let text=clean(value)
 .replace(/[, ]+(?:by\s+(?:(?:each|every)\s+)?|(?:across|at|in)\s+(?:all(?:\s+(?:our|my|the))?|every|each)\s+)(?:warehouse|location)s?(?:\s+(?:right now|today))?$/i,'')
 .replace(/\s+(?:are\s+)?(?:on hand|in stock)$/i,'').replace(/\s+do\s+(?:i|we)\s+have$/i,'').trim();
 const parts=/^(.+?)\s+units?\s+of\s+(.+)$/i.exec(text);
 return parts?parts[2]+' '+parts[1]:text;
}
// "What's my profit this month" is one fixed calculation. Questions that slice or explain it are not.
function profitQuestion(text){return /\b(?:profit|profits|earnings)\b/i.test(text)&&!/\b(?:why|change[ds]?|compared?|versus|vs|trend|by|per|each|every|top|best|worst|most|least|which|who|highest|lowest|on\s+(?:the\s+)?[a-z0-9-]+\s+(?:product|item|order))\b/i.test(text);}
function profitPeriod(text){for(const [pattern,period] of [[/\byesterday\b/i,'yesterday'],[/\btoday\b/i,'today'],[/\b(?:last|past)\s+7\s+days\b/i,'last_7_days'],[/\b(?:last|past)\s+30\s+days\b/i,'last_30_days'],[/\b(?:last|past)\s+90\s+days\b/i,'last_90_days'],[/\bthis\s+week\b/i,'this_week'],[/\blast\s+month\b/i,'last_month'],[/\bthis\s+month\b/i,'this_month'],[/\b(?:this\s+year|year\s+to\s+date|ytd)\b/i,'year_to_date']])if(pattern.test(text))return period;
 // A period this does not know is left for the planner rather than quietly answered for another one.
 return /\b(?:last|past|since|between|from|before|after|during|in|for|week|month|year|quarter|q[1-4]|\d{4})\b/i.test(text)?null:'this_month';}
// The dates a question names, in the shapes direct-sales-read.period() reads.
// No dates named means this month, as Reports opens. A period this cannot read
// returns null, so the planner answers rather than another period quietly.
const MONTH=/\b(?:in|for|during|of)?\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?\s*$/i;
function askedPeriod(text){
 const range=/\bfrom\s+(.+?)\s+(?:to|through|until)\s+(.+)$/i.exec(text);if(range)return {range:{from:range[1],to:range[2]}};
 // "Since March", "before Friday", "between ...": open or relative bounds this does not read.
 if(/\b(?:since|before|after|until|till|between)\b/i.test(text))return null;
 const month=MONTH.exec(text);if(month)return {month:{name:month[1].toLowerCase(),year:month[2]?Number(month[2]):null}};
 if(/\b(?:last|past|previous)\s+week\b/i.test(text))return {lastWeek:true};
 if(/\b(?:last|previous)\s+year\b/i.test(text))return {lastYear:true};
 const period=profitPeriod(text);return period?{period}:null;}
// Who owes whom, right now. Asking about a period or a reason is a different question and stays with the planner.
function balanceQuestion(raw){
 const text=raw.replace(/\b(?:ows|oews|owse|ownes)\b/gi,'owes').replace(/\b(?:ow|oew)\s+(me|us)\b/gi,'owe $1');
 // A question about both sides needs both answers, and this read covers one list at a time.
 if(/\b(?:bills?|payables?|ap|suppliers?|vendors?)\b/i.test(text)&&/\b(?:invoices?|receivables?|ar|customers?)\b/i.test(text))return null;
 if(/\b(?:why|compared?|versus|vs|trend|last|since|before|after|between|during|history|paid|by\s+(?:month|week|year|quarter|product|item))\b/i.test(text))return null;
 const late=/\b(?:late|overdue|past\s+due)\b/i.test(text);let m;
 if((m=/^how\s+much\s+(?:does|do|did)\s+(.+?)\s+owes?\s+(?:me|us)(?:\s+money)?$/i.exec(text)))return {kind:'balances',side:'invoices',party:clean(m[1]),late};
 if((m=/^how\s+much\s+do\s+(?:i|we)\s+owe\s+(?!suppliers?\b|vendors?\b|anyone\b|everyone\b|in\s+total\b)(.+)$/i.exec(text)))return {kind:'balances',side:'bills',party:clean(m[1]),late};
 if(/\b(?:who|what|which|how\s+much)\b.*\b(?:do|does)\s+(?:i|we)\s+owe\b|\bwho\s+(?:do|should)\s+(?:i|we)\s+(?:owe|pay)\b|\b(?:suppliers?|vendors?)\b.*\b(?:i|we)\s+owe\b|\b(?:unpaid|outstanding|open|overdue|late)\s+(?:supplier\s+|vendor\s+)?bills?\b|\bbills?\s+to\s+pay\b|\b(?:accounts?\s+)?payables?\b/i.test(text))return {kind:'balances',side:'bills',late};
 if(/\bowes?\s+(?:me|us)\b|\b(?:am\s+i|are\s+we)\s+owed\b|\b(?:unpaid|outstanding|open|overdue|late)\s+(?:customer\s+)?invoices?\b|\b(?:accounts?\s+)?receivables?\b/i.test(text))return {kind:'balances',side:'invoices',late};
 return null;
}
async function balances(db,ctx,query){
 const calendar=await require('../lib/business-time').forWorkspace(db,ctx.workspaceId),moneyBooks=require('../accounting/customer-money'),format=require('../domain/currency').format;
 const needle=query.party?query.party.toLowerCase():null,bills=query.side==='bills';
 const open=(await moneyBooks.documents(db,ctx.workspaceId,query.side,calendar.calendarDate)).filter(r=>(!query.late||r.daysLate>0)&&(!needle||String(r.party_name).toLowerCase().includes(needle)));
 const href='/money/'+query.side+(query.late?'?aging=late':''),label=bills?'See bills to pay':'See who owes you';
 const nothing=query.party?(bills?'You have no unpaid bills from ':'You have no unpaid invoices for ')+query.party+'.':bills?(query.late?'You have no late bills.':'You have no unpaid bills.'):(query.late?'Nobody is late paying you.':'Nobody owes you money right now.');
 if(!open.length)return {answer:nothing,rows:[],columns:[],handoff:{href,label}};
 const byParty=new Map();
 for(const r of open){const key=r.currency+'|'+r.party_id,p=byParty.get(key)||{name:r.party_name,partyId:r.party_id,currency:r.currency,totalMinor:0,count:0,lateMinor:0};p.totalMinor+=Number(r.balance_minor);p.count++;if(r.daysLate>0)p.lateMinor+=Number(r.balance_minor);byParty.set(key,p);}
 const currencies=[...new Set(open.map(r=>r.currency))],parties=[...byParty.values()].sort((a,b)=>b.totalMinor-a.totalMinor||a.name.localeCompare(b.name));
 const sentences=currencies.map(currency=>{const list=parties.filter(p=>p.currency===currency),total=list.reduce((n,p)=>n+p.totalMinor,0),late=list.reduce((n,p)=>n+p.lateMinor,0),names=list.map(p=>p.name+' '+format(p.totalMinor,currency)).join(', '),who=bills?'supplier':'customer';
  const lead=list.length>3?(query.late?list.length+(bills?' suppliers are overdue':' customers are late'):bills?list.length+' suppliers to pay':list.length+' customers owe you'):names;
  return lead+'.\n'+(query.late?'Total late: ':bills?'Total you owe: ':'Total owed: ')+format(total,currency)+(late&&!query.late?'\n'+format(late,currency)+' of that is late.':'');});
 const named=parties.length<=3;return {answer:(query.late&&named?(bills?'Late bills: ':'Late to pay you: '):bills&&named?'You owe: ':'')+sentences.join('\n\n'),
  // Job 153: each name opens exactly the open documents it counted.
  rows:parties.map(p=>({[bills?'supplier':'customer']:p.name,documents:p.count,amount:format(p.totalMinor,p.currency),late:p.lateMinor?format(p.lateMinor,p.currency):'None',
   href:'/money/'+query.side+'?'+new URLSearchParams({party:p.partyId,...(query.late?{aging:'late'}:{})})})),
  columns:[bills?'supplier':'customer','documents','amount','late'],handoff:{href,label}};
}
// "Give me a table" with nothing else named means the answer just given.
const asTableRequest=text=>/^(?:(?:i\s+(?:asked\s+for|want|need|said)|give\s+(?:me|it)|show\s+(?:me|it|this|that|them)|put\s+(?:it|this|that|them)|make\s+(?:it|this|that)|turn\s+(?:it|this|that)|display\s+(?:it|this|that)|send\s+(?:me|it))\s+)?(?:(?:it|this|that|them)\s+)?(?:(?:as|in|into|to)\s+)?(?:a\s+|an?\s+)?(?:proper\s+|real\s+|nice\s+)?(?:table|table\s+format|table\s+view)(?:\s+(?:please|instead|form|format))?[.!?]*$/i.test(text.trim());
// Generic physical-quantity questions have no product to resolve. Keep this
// anchored so named products, locations, availability and forecasts stay scoped.
function inventoryTotalQuestion(text){
 const value=text.replace(/\bon-hand\b/gi,'on hand').replace(/\s+(?:right now|currently|today|now|at the moment)$/i,'').trim();
 const scope='(?:\\s+(?:in total|altogether|overall|across (?:all|my|our|the) (?:products|items|inventory|business)))?';
 return new RegExp('^how many (?:total |stock |inventory )?units? (?:(?:do (?:i|we) have)(?: (?:on hand|in stock))?|(?:are )?(?:on hand|in stock))'+scope+'$','i').test(value)
  ||new RegExp('^how much (?:stock|inventory) do (?:i|we) have(?: (?:on hand|in stock))?'+scope+'$','i').test(value)
  ||new RegExp('^(?:what(?:\\x27s| is)|show(?: me)?|check|calculate) (?:(?:my|our|the|current) )?(?:total (?:stock|inventory)(?: units?)?|(?:total )?(?:on hand|in stock) (?:units?|total)|total units?(?: on hand| in stock)?)'+scope+'$','i').test(value);
}
function classify(message){const text=clean(message).replace(/^(?:please|can you|could you|would you)\s+/i,'').replace(/,?\s+and\s+how\s+much(?:\s+(?:each|in\s+total|(?:do|does)\s+(?:they|each(?:\s+one)?)\s+owes?(?:\s+(?:me|us))?))?$/i,'');if(!text||text.length>500||/[;\n]|\b(?:and then|after that|also|instead of)\b/i.test(text)||/(?:,|\s+and)\s+(?:and\s+)?(?:how|what|which|where|when|who|why)\b/i.test(text.replace(/^and\s+/i,''))||text.replace(/^and\s+/i,'').split(/\band\b/i).slice(1).some(standalone))return null;
 if(asTableRequest(text))return {kind:'as_table'};
 // "Same as last month for Acme" (job 53): only a repeat request, in any supported language.
 const repeat=require('../sales/repeat-order-sentence').read(text);if(repeat)return {kind:'repeat_order',period:repeat.period,found:repeat,text};
 // "Send Acme their statement" (job 81): only a statement request.
 const statement=require('../accounting/statement-request').askRequest(text);if(statement)return {kind:'customer_statement',...statement,text};
 const owed=balanceQuestion(text);if(owed)return owed;
 if(inventoryTotalQuestion(text))return {kind:'summary'};
 if(/^(?:how many|(?:what(?:'s| is)\s+)?(?:the\s+)?(?:total\s+)?(?:number|count) of)\s+(?:(?:active|total|catalogue|catalog)\s+)*(?:products?|items?|skus?|variants?)(?:\s+(?:are there|do (?:i|we)(?:\s+currently)? have|in total|(?:are\s+)?(?:currently\s+)?in (?:(?:my|our|the|this)\s+)?(?:inventory|catalogue|catalog|business)(?:\s+in total)?))?(?:\s+(?:currently|right now|now|today|at the moment))?$/i.test(text))return {kind:'summary'};
 if(/^(?:(?:what(?:'s| is)|show(?: me)?|calculate|how much is)\s+)?(?:(?:my|our|the|total|current)\s+)*(?:inventory|stock)(?:\s+(?:book|total))?\s+(?:value|worth)(?:\s+(?:in total|today))?$/i.test(text)||/^how much (?:is|are) (?:my|our|the) (?:inventory|stock) worth$/i.test(text))return {kind:'valuation'};
 if(/^(?:draft|prepare|create)\s+(?:a\s+)?(?:po|purchase order)\s+for\s+(?:the\s+)?lowest(?:[- ]stock)?\s+(?:item|product)(?:\s+in\s+(?:my|our|the)\s+inventory)?$/i.test(text))return {kind:'lowest_po'};
 // "How many X did we sell" is a sales question, not a stock count.
 let m;if(!/\b(?:sell|sold|sales?|revenue|profit)\b/i.test(text)&&(m=/^(?:how many|what(?:'s| is) the (?:quantity|stock count) of)\s+(?:units\s+(?:of\s+)?)?(.+?)(?:\s+(?:are|do (?:we|i) have)(?:\s+(?:on hand|in stock))?|\s+(?:on hand|in stock))?$/i.exec(text)))return {kind:'stock',search:clean(m[1]),explicitStock:/\b(?:units?|stock|inventory|quantity)\b/i.test(text)};
 if((m=/^(?:check|show(?: me)?|what(?:'s| is))\s+(?:the\s+)?(?:stock|quantity|inventory)(?:\s+(?:count|level))?\s+(?:for|of)\s+(.+)$/i.exec(text)))return {kind:'stock',search:clean(m[1])};
 if(/^(?:and\s+)?(?:where|which location)\b.*\b(?:they|it|those|them)\b/i.test(text))return {kind:'stock_followup'};

 if(/^(?:what|which|show|list|check)\b.*\b(?:low(?:est)?(?:[- ]stock)?|reorder)\b/i.test(text))return {kind:'low'};
 if(/^(?:open|show(?: me)?|list)\s+(?:the\s+)?open\s+(?:purchase orders|pos)$/i.test(text)||/^open\s+(?:purchase orders|pos)$/i.test(text))return {kind:'open_pos'};
 if(/^(?:what|which|who|show|list)\b.*\b(?:top|biggest|largest|best|highest)\b.*\bcustomers?\b/i.test(text))return {kind:'customer_ranking',limit:/\b(?:biggest|largest|highest)\b/i.test(text)?1:Math.min(20,Number(/\btop\s+(\d+)/i.exec(text)?.[1])||5)};
 if(/^(?:(?:what|which|show|list)\b.*\b)?(?:(?:my|the)\s+)?(?:top\s+\d+\s+)?(?:top sellers?|best sellers?|best[- ]selling|top[- ]selling)\b/i.test(text)||/^(?:which|what)\s+(?:variant|product|item)s?\s+sells?\s+(?:the\s+)?best$/i.test(text)){const asked=askedPeriod(text.replace(/[?.!]+$/,'').trim());if(!asked)return null;return {kind:'product_ranking',limit:Math.min(20,Number(/\btop\s+(\d+)/i.exec(text)?.[1])||5),...asked};}
 if(/^(?:what|show|how much|yesterday|today)\b.*\b(?:sales|sell|sold)\b|^sales\b/i.test(text)){
  // "Sales of CLAUDE-HW-100 today" names a product or customer; the planner filters it, the business-wide total would not.
  if(/\b(?:sales|sold|sell)\s+(?:of|for)\s+(?!(?:today|yesterday|this|last|past|previous|the\s+(?:last|past|previous|day|week|month|year)|all|everything|my|our|us)\b)\w/i.test(text))return null;
  const range=/\bfrom\s+(.+?)\s+(?:to|through|until)\s+(.+)$/i.exec(text),profit=/\bprofit\b/i.test(text);if(range)return {kind:'sales',range:{from:range[1],to:range[2]},...(profit?{profit:true}:{})};if(/\b(?:from|between|since)\b/i.test(text))return null;const period=/\byesterday\b/i.test(text)?'yesterday':/\btoday\b/i.test(text)?'today':/\blast\s+7\s+days\b/i.test(text)?'last_7_days':/\bthis\s+week\b/i.test(text)?'this_week':/\bthis\s+month\b/i.test(text)?'this_month':null;if(period)return {kind:'sales',period,...(profit?{profit:true}:{})};}
 if(profitQuestion(text)){const named=/\bfrom\s+(.+?)\s+(?:to|through|until)\s+(.+)$/i.exec(text);if(named)return {kind:'sales',profit:true,range:{from:named[1],to:named[2]}};const named2=/\b(?:in|for|during|of)?\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?\s*$/i.exec(text);if(named2)return {kind:'sales',profit:true,month:{name:named2[1].toLowerCase(),year:named2[2]?Number(named2[2]):null}};if(/\b(?:last|past|previous)\s+week\b/i.test(text))return {kind:'sales',profit:true,lastWeek:true};if(/\b(?:last|previous)\s+year\b/i.test(text))return {kind:'sales',profit:true,lastYear:true};const period=profitPeriod(text);if(period)return {kind:'sales',profit:true,period};return null;}
 if((m=/^(?:where\s+(?:(?:do|can|should)\s+i|to)|how\s+do\s+i)\s+(.+)$/i.exec(text)))return {kind:'where',target:m[1].replace(/\b(?:a|an|the)\b/gi,' ').trim()};
 if((m=/^(?:open|take me to|go to|navigate to)\s+(?:(?:sales? order|purchase order|order|return|transfer|shipment)\s+)?([A-Z]+[- ]*\d+)$/i.exec(text)))return {kind:'record',reference:m[1]};
 if((m=/^(?:open|take me to|go to|navigate to|bring up)\s+(.+)$/i.exec(text)))return {kind:'page',target:m[1].replace(/\b(?:the|page|screen|section|tab)\b/gi,' ').trim()};return null;}
// What the last answer in this conversation was, so a short follow-up can build on it.
async function lastDirect(db,ctx,options){
 const chat=options.conversationId||'';if(!chat)return null;
 const previous=(await db.query("SELECT message,intent,created_at FROM stockchief_runtime.assistant_interactions WHERE workspace_id=$1 AND actor_user_id=$2 AND intent->>'chatId'=$3 AND status='ANSWERED' ORDER BY created_at DESC,id DESC LIMIT 1",[ctx.workspaceId,ctx.actorId,chat])).rows[0];
 if(!previous)return null;
 const newerGoal=(await db.query("SELECT 1 FROM stockchief_runtime.assistant_goals WHERE workspace_id=$1 AND actor_user_id=$2 AND checkpoint->>'chatId'=$3 AND created_at>$4 LIMIT 1",[ctx.workspaceId,ctx.actorId,chat,previous.created_at])).rows.length;
 if(newerGoal)return null;
 const query=previous.intent?.directQuery||classify(previous.message);
 return query&&query.kind!=='as_table'?{message:previous.message,query}:null;
}
const PERIOD=/^(?:(?:what|how)\s+about|and|for|in|just|only|same\s+for|now)?\s*(?:for\s+|in\s+)?(last\s+month|this\s+month|today|yesterday|this\s+week|last\s+week|last\s+7\s+days|this\s+year|last\s+year|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;
// "Just the late ones", "what about last month", "and Nike": the same question, one thing changed.
// A follow-up may also ask for the answer as a table ("all of them, give me a table").
// The table part changes only how the answer is shown, so read the rest on its own.
const tablePart=/(?:^|[,;]\s*|\s+(?:and\s+|then\s+)?)(?:(?:please\s+)?(?:give|show|put|make|turn|send|display)\s+(?:me\s+)?(?:(?:it|this|that|them)\s+)?(?:(?:as|in|into)\s+)?(?:a\s+)?(?:proper\s+|real\s+|nice\s+)?table|(?:as|in|into)\s+a\s+(?:proper\s+|real\s+|nice\s+)?table)(?:\s+(?:please|format|view))?$/i;
function followUpQuery(message,earlier){
 const text=clean(message).replace(/[.!?]+$/,'').trim().replace(tablePart,'').replace(/[,;\s]+$/,'').trim();if(!text)return earlier;if(text.split(/\s+/).length>8)return null;
 if(earlier.kind==='balances'){
  if(/^(?:(?:only|just|show(?:\s+me)?|and|(?:what|how)\s+about)\s+)*(?:the\s+)?(?:late|overdue|past\s+due)(?:\s+(?:ones?|only|invoices?|bills?|customers?|suppliers?))?$/i.test(text)||/^(?:how\s+much|what)\s+(?:of\s+(?:that|it)\s+)?is\s+(?:late|overdue|past\s+due)$/i.test(text))return {...earlier,late:true};
  if(/^(?:(?:show(?:\s+me)?|and|(?:what|how)\s+about)\s+)?(?:all|everyone|everybody|all\s+of\s+them)$/i.test(text))return {kind:'balances',side:earlier.side,late:false};
  if(/^(?:(?:what|how)\s+about|and)\s+(?:the\s+|my\s+)?(?:bills?|suppliers?|vendors?|payables?)$/i.test(text))return {kind:'balances',side:'bills',late:false};
  if(/^(?:(?:what|how)\s+about|and)\s+(?:the\s+|my\s+)?(?:invoices?|customers?|receivables?)$/i.test(text))return {kind:'balances',side:'invoices',late:false};
  const name=/^(?:(?:what|how)\s+about|and|just|only)\s+(.+)$/i.exec(text);
  if(name&&!/\b(?:month|week|year|today|yesterday|stock|sales?|profit|products?|orders?|them|that|those|it)\b/i.test(name[1]))return {kind:'balances',side:earlier.side,party:name[1].trim(),late:false};
  return null;
 }
 if(earlier.kind==='sales'){const period=PERIOD.exec(text);return period?classify((earlier.profit?'profit ':'sales ')+period[1]):null;}
 if(earlier.kind==='product_ranking'){const period=PERIOD.exec(text);return period?classify('show top '+earlier.limit+' best sellers '+period[1]):null;}
 if(earlier.kind==='stock'){const name=/^(?:(?:what|how)\s+about|and)\s+(?:the\s+)?(.+)$/i.exec(text);return name&&!/\b(?:month|week|year|today|yesterday|it|them|that|those)\b/i.test(name[1])?{kind:'stock',search:name[1].trim()}:null;}
 return null;
}
async function run(service,db,ctx,message,options={}){
 let query=classify(message);
 if(!query||query.kind==='as_table'){
  const earlier=await lastDirect(db,ctx,options);
  if(query?.kind==='as_table'){if(!earlier)return null;query=earlier.query;}
  else if(earlier)query=followUpQuery(message,earlier.query);
  if(!query)return null;
 }
 const done=await answerQuery(service,db,ctx,message,options,query);
 // Remembered with the answer, so the next follow-up builds on this one.
 if(done?.result)done.result.carryForward={...done.result.carryForward,directQuery:query};
 return done;
}
async function answerQuery(service,db,ctx,message,options,query){const actor=(await db.query('SELECT u.role,u.permissions,w.answer_language,w.answer_style FROM users u JOIN workspaces w ON w.id=u.workspace_id WHERE u.workspace_id=$1 AND u.id=$2',[ctx.workspaceId,ctx.actorId])).rows[0];if(!actor)return null;await require('../commercial/enforcement').workspace(db,ctx.workspaceId,'ask.lookup');
 if(!['page','where','record'].includes(query.kind))await require('../operations/postgres-warehouse-access').assertInventoryWide(db,ctx);
 const read=async(spec,limit=101)=>reports.run(db,ctx,actor,spec,{limit}),contract=name=>registry.get(name),answer=(result,name='read.custom_report',args={})=>({result:{status:'ANSWERED',...result},step:{contract:contract(name),args,dependsOn:[]},args,provenance:{source:'canonical_direct_read',modelCalls:0},
  answerPreferences:{answerLanguage:actor.answer_language,answerStyle:actor.answer_style}});
 if(['page','where'].includes(query.kind)){const matches=pages.search(query.target,{actor,limit:8}),page=matches[0];if(!page||matches[1]?.score===page.score)return null;return answer({answer:query.kind==='where'?'Use '+page.title+'.':'Opening '+page.title+'.',rows:[],columns:[],handoff:{href:page.href,label:page.title},...(query.kind==='page'?{navigation:{href:page.href,label:page.title}}:{})},'navigate.settings');}
 if(query.kind==='record'){const types={PO:'purchase_order',SO:'sales_order',TR:'transfer',RMA:'customer_return',SHP:'shipment'},kind=types[/^[A-Z]+/i.exec(query.reference)?.[0].toUpperCase()],records=require('../web/postgres-record-destinations');if(!kind||!permissions.can(actor,records.RECORDS[kind].permission))return null;const result=await records.resolve(db,ctx,kind,query.reference);if(!result.href)return null;return answer({answer:'Opening '+result.label+'.',rows:[],columns:[],navigation:result,handoff:{href:result.href,label:result.label}},'navigate.settings');}
 if(query.kind==='customer_statement'){const result=await require('../accounting/agent-statement-requests').ask(service,db,ctx,message,query);return result?answer(result,'customer.statement'):null;}
 if(query.kind==='repeat_order'){const result=await require('../sales/agent-repeat-orders').ask(service,db,ctx,message,query);return result?answer(result,'sales_order.repeat'):null;}
 if(query.kind==='balances'){permissions.assertCan(actor,permissions.VIEW_ACCOUNTING,'view what is owed');return answer(await balances(db,ctx,query));}
 if(query.kind==='valuation'){permissions.assertCan(actor,permissions.VIEW,'view stock value');return answer({...await service.lookup(db,ctx,{view:'inventory_valuation',summaryOnly:true}),handoff:{href:'/reports/business/stock-value',label:'View stock value and cost coverage'}},'read.inventory_valuation');}
 if(query.kind==='lowest_po'){permissions.assertCan(actor,permissions.CREATE_PO,'prepare purchase orders');const draft=await require('../autopilot/postgres-service').lowestStockDraft(db,ctx.workspaceId);if(!draft)return answer({status:'CLARIFY',answer:'There are no active products to reorder.',rows:[],columns:[],handoff:{href:'/inventory/new',label:'Add a product'}});if(draft.question)return answer({status:'CLARIFY',answer:draft.question,rows:draft.rows||[],columns:['product','sku','onHand'],handoff:{href:'/purchasing/why/'+draft.skuId,label:'Review reorder settings'}},'read.replenishment');const result=await service.prepareAction(db,ctx,message,{action:'create_purchase_order',sku:draft.sku,supplier:draft.supplier,location:draft.location,quantity:draft.quantity,amount:draft.unitCost,currency:draft.currency,neededBy:draft.expectedDate});return answer(result,'purchase_order.create');}
 if(query.kind==='summary'){permissions.assertCan(actor,permissions.VIEW,'view stock');return answer(await service.lookup(db,ctx,{view:'inventory_summary'},{question:message}),'read.inventory_summary');}
 if(query.kind==='stock_followup'){const previous=(await db.query("SELECT intent->>'directSku' AS sku FROM stockchief_runtime.assistant_interactions WHERE workspace_id=$1 AND actor_user_id=$2 AND intent->>'chatId'=$3 ORDER BY created_at DESC,id DESC LIMIT 1",[ctx.workspaceId,ctx.actorId,options.conversationId||''])).rows[0];if(!previous?.sku)return null;query.kind='stock';query.search=previous.sku;}
 if(query.kind==='stock'){permissions.assertCan(actor,permissions.VIEW,'view stock');query.search=stockSubject(query.search);const stock=require('./postgres-variant-stock-read');
  const variant=await stock.read(db,ctx.workspaceId,query.search);
  if(variant)return answer(stock.present(variant,query.search),'read.inventory_positions',{search:query.search});
  const matched=await service.resolveSku(db,ctx.workspaceId,query.search);if(!matched.row&&!matched.ambiguous&&!query.explicitStock)return null;if(!matched.row)return answer({status:'CLARIFY',answer:matched.ambiguous?'More than one product matches. Which SKU should I check?':'I could not find that product. Check its name or SKU.',rows:matched.ambiguous||[],columns:['code','name']},'read.inventory_positions',{search:query.search});const sku=matched.row.code,result=await read({dataset:'stock',groups:['product','sku','location'],aggregate:'sum',measure:'on_hand',filters:[{field:'sku',operator:'equals',value:sku}]},20001);if(result.hasMore)return null;const rows=result.rows.map(r=>({product:r.product,sku:r.sku,location:r.location,onHand:Number(r.total)})),total=rows.reduce((n,r)=>n+r.onHand,0),places=rows.map(r=>r.location+': '+r.onHand).join('; ');return answer({answer:matched.row.name+' ('+sku+') has '+total+' units on hand'+(places?' — '+places:'')+'.',rows,columns:['product','sku','location','onHand'],carryForward:{directSku:sku},handoff:{href:'/inventory/'+matched.row.item_id,label:'Open product'}},'read.inventory_positions',{search:sku});}
 if(query.kind==='low'){permissions.assertCan(actor,permissions.VIEW_PURCHASING,'view reorder levels');const current=await service.lookup(db,ctx,{view:'replenishment'});if(current.rows.length)return answer(current,'read.replenishment');const low=await read({dataset:'stock',groups:['product','sku'],aggregate:'sum',measure:'on_hand',sort:'total',direction:'asc'},4),rows=low.rows.slice(0,3).map(r=>({product:r.product,sku:r.sku,onHand:Number(r.total)}));return answer({answer:'No stock position is at or below a saved reorder point. '+(rows.length?'The lowest physical stock is '+rows.map(r=>r.product+' ('+r.sku+'): '+r.onHand).join('; ')+'. Set reorder levels to define when to warn you.':'There are no recorded stock positions to rank.')+(current.inventoryWarnings?.length?' '+current.inventoryWarnings.length+' inventory warnings still need attention.':''),rows,columns:['product','sku','onHand'],handoff:{href:'/purchasing/setup',label:'Set reorder levels'}},'read.replenishment');}
 if(query.kind==='open_pos'){permissions.assertCan(actor,permissions.VIEW_PURCHASING,'view purchase orders');const result=await read({dataset:'purchase_orders',columns:['po_number','supplier','status','outstanding_units'],filters:[{field:'is_open',operator:'equals',value:'yes'}]});const rows=result.rows;return answer({answer:rows.length?'Open purchase orders: '+[...new Set(rows.map(r=>r.po_number))].join(', ')+(result.hasMore?' (more may match).':'.'):'There are no open purchase orders with outstanding units.',rows,columns:result.columns,handoff:{href:'/purchasing/orders',label:'Purchase orders'}},'read.purchase_orders');}
 // Best sellers are the Reports "Best & worst sellers" report for the asked dates
 // (this month when none are named), so the two can never disagree.
 if(query.kind==='product_ranking'){const calendar=await require('../lib/business-time').forWorkspace(db,ctx.workspaceId),asked=require('./direct-sales-read').period(query,calendar);if(!asked)return null;
  // A period still running ends today, as Reports shows it.
  const range={from:asked.from,to:asked.to>calendar.calendarDate&&asked.from<=calendar.calendarDate?calendar.calendarDate:asked.to};
  const business=require('../reports/business-reports'),sellers=business.definitions.find(d=>d.key==='sellers'),units=require('../lib/units');
  const result=await read(business.spec(sellers,range,null),query.limit+1);result.rows=result.rows.slice(0,query.limit);
  const day=value=>new Date(value+'T12:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'}),dates=range.from===range.to?day(range.from):day(range.from)+' – '+day(range.to);
  return answer({answer:result.rows.length?'Best sellers, '+dates+', by recorded fulfilled units on orders placed in those dates: '+result.rows.map(r=>r.product_variant+' ('+r.sku+'): '+units.wholeUnits(r.total)).join('; ')+'. Returns are tracked separately.':'No fulfilled product sales are recorded for orders placed '+dates+'.',
   rows:result.rows,columns:result.columns,scope:range,handoff:{href:'/reports/business/sellers?'+new URLSearchParams({from:range.from,to:range.to}),label:'Review product and variant sales for these dates'}});}
 if(query.kind==='sales'){permissions.assertCan(actor,permissions.VIEW_ACCOUNTING,'view posted sales and profit');const result=await require('./direct-sales-read').run(db,ctx,actor,query);return result?answer(result):null;}
 if(query.kind==='customer_ranking'){permissions.assertCan(actor,permissions.VIEW_ACCOUNTING,'view posted sales');let spec={dataset:'posted_sales_activity',groups:query.kind==='sales'?['currency']:['customer','currency'],aggregate:'sum',measure:'revenue_minor',sort:'total',direction:'desc'},currency=null;if(query.kind==='sales')spec.filters=[{field:'posting_date',operator:'relative',value:query.period}];else{currency=(await db.query('SELECT base_currency FROM accounting_settings WHERE workspace_id=$1 AND enabled=1',[ctx.workspaceId])).rows[0]?.base_currency;if(!currency)return answer({answer:'Set up accounting before ranking customers by posted revenue.',rows:[],columns:[],handoff:{href:'/accounting/setup',label:'Set up accounting'}});spec.filters=[{field:'currency',operator:'equals',value:currency}];}const result=await read(spec,query.kind==='sales'?101:query.limit+1);if(query.kind==='customer_ranking'){result.rows=result.rows.slice(0,query.limit);result.displayRows=result.displayRows.slice(0,query.limit);}return answer({answer:result.rows.length?(query.kind==='sales'?query.period.replaceAll('_',' ')+' posted net sales revenue: ':'Top customers by posted net revenue in '+currency+': ')+result.displayRows.map(r=>(r.customer?r.customer+': ':'')+r.total+' '+r.currency).join('; ')+'.':'No posted sales revenue is recorded'+(query.period?' for '+query.period.replaceAll('_',' '):' in '+currency)+'.',rows:result.displayRows,columns:result.columns,reportConfig:result.config,handoff:{href:'/money',label:'Review posted sales'}});}
 return null;}
module.exports={classify,standalone,run};
