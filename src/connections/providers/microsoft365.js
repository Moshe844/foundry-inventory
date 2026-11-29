'use strict';

const crypto = require('node:crypto');
const config = require('../../config');
const { ValidationError, AuthenticationError } = require('../../domain/errors');
const { jsonRequest, safeEqual } = require('./common');

const SCOPES = ['openid', 'profile', 'offline_access', 'User.Read', 'Mail.Read', 'Mail.Send'];
const tenantBase = () => `https://login.microsoftonline.com/${encodeURIComponent(config.connections.microsoft365.tenant)}/oauth2/v2.0`;

function metadata() {
  return { type: 'microsoft365', name: 'Microsoft 365', mark: 'M365', category: 'supplier', authMode: 'oauth',
    available: config.connections.microsoft365.configured,
    description: 'Watch approved supplier senders and send authorized purchasing messages through Outlook.',
    provides: ['supplier messages', 'purchasing documents', 'authorized supplier email'],
    unavailableReason: config.connections.microsoft365.configured ? null : 'Add the Microsoft 365 OAuth client ID and secret to this StockChief installation.' };
}

function authorizationUrl({ state, input }) {
  if (!config.connections.microsoft365.configured) throw new ValidationError('Microsoft 365 is not configured on this installation.');
  const url = new URL(`${tenantBase()}/authorize`);
  for (const [key, value] of Object.entries({ client_id: config.connections.microsoft365.clientId,
    redirect_uri: input.redirectUri, response_type: 'code', response_mode: 'query', scope: SCOPES.join(' '), state,
    prompt: 'select_account' }))
    url.searchParams.set(key, value);
  return { url: url.toString(), metadata: { redirectUri: input.redirectUri } };
}

async function token(body) {
  return (await jsonRequest(`${tenantBase()}/token`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })).body;
}

const usableToken = value => typeof value === 'string' && value.trim().length > 0;

function confirmedGrant(result, previous = {}) {
  const duration = result?.expires_in;
  const expiresAt = Date.now() + Number(duration) * 1000;
  const refreshToken = result?.refresh_token === undefined ? previous.refreshToken : result.refresh_token;
  if (!usableToken(result?.access_token) || !usableToken(refreshToken)
      || !['number','string'].includes(typeof duration) || Number(duration) <= 0
      || !Number.isFinite(expiresAt) || !Number.isFinite(new Date(expiresAt).getTime())
      || (result.token_type !== undefined && String(result.token_type).toLowerCase() !== 'bearer')) {
    // A partial 200 response is not a revoked grant. Fail before the encrypted
    // credential store replaces the saved authorization or asks for a new login.
    throw Object.assign(new Error('Microsoft did not confirm complete mailbox authorization. Try this check again.'),
      {code:'PROVIDER_REFRESH_UNCONFIRMED',status:503,transient:true});
  }
  return {...previous,accessToken:result.access_token,refreshToken,expiresAt};
}

async function exchangeAuthorization({ query, metadata: auth = {} }) {
  if (query.error) throw new ValidationError(query.error_description || 'Microsoft authorization was not completed.');
  if (!query.code) throw new ValidationError('Microsoft did not return an authorization code.');
  const result = await token({ client_id: config.connections.microsoft365.clientId,
    client_secret: config.connections.microsoft365.clientSecret, code: query.code,
    redirect_uri: auth.redirectUri, grant_type: 'authorization_code', scope: SCOPES.join(' ') });
  const credentials = confirmedGrant(result);
  const profile = (await graph(credentials, '/me?$select=id,displayName,mail,userPrincipalName')).body;
  const mailbox = profile?.mail || profile?.userPrincipalName;
  if (!usableToken(profile?.id) || !usableToken(mailbox))
    throw new ValidationError('Microsoft did not confirm the connected mailbox identity. Try connecting again.');
  credentials.mailbox = mailbox;
  return { credentials, accountId: profile.id, accountName: credentials.mailbox || profile.displayName,
    capabilities: ['MAIL_READ', 'MAIL_SEND', 'MAILBOX_WATCH'], expiresAt: new Date(credentials.expiresAt).toISOString() };
}

async function refreshCredentials(credentials, options = {}) {
  if (!options.force && usableToken(credentials.accessToken) && Number(credentials.expiresAt || 0) > Date.now() + 5 * 60_000) return { credentials, refreshed: false,
    expiresAt: new Date(credentials.expiresAt).toISOString() };
  if (!credentials.refreshToken) throw new ValidationError('Microsoft 365 access expired. Reconnect this mailbox.');
  const result = await token({ client_id: config.connections.microsoft365.clientId,
    client_secret: config.connections.microsoft365.clientSecret, refresh_token: credentials.refreshToken,
    grant_type: 'refresh_token', scope: SCOPES.join(' ') });
  const next = confirmedGrant(result, credentials);
  return { credentials: next, refreshed: true, expiresAt: new Date(next.expiresAt).toISOString() };
}

function graph(credentials, path, options = {}) {
  return jsonRequest(`https://graph.microsoft.com/v1.0${path}`, { ...options, headers: {
    authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json',
    'content-type': 'application/json', ...(options.headers || {}) } });
}
async function discover() { return { products: [], locations: [] }; }

async function registerWebhooks({ credentials, webhookUrl }) {
  const clientState = crypto.randomBytes(24).toString('base64url');
  const expirationDateTime = new Date(Date.now() + 2.5 * 24 * 60 * 60 * 1000).toISOString();
  const result = (await graph(credentials, '/subscriptions', { method: 'POST', body: JSON.stringify({
    changeType: 'created', notificationUrl: webhookUrl, lifecycleNotificationUrl: webhookUrl,
    resource: "me/mailFolders('Inbox')/messages", expirationDateTime, clientState,
    latestSupportedTlsVersion: 'v1_2' }) })).body;
  return { credentials: { ...credentials, deliveryMode: 'push', subscriptionId: result.id,
    subscriptionExpiresAt: result.expirationDateTime, webhookClientState: clientState } };
}

async function renewWebhooks({ credentials, webhookUrl }) {
  if (!credentials.subscriptionId) return registerWebhooks({ credentials, webhookUrl });
  const expirationDateTime = new Date(Date.now() + 2.5 * 24 * 60 * 60 * 1000).toISOString();
  try {
    const result = (await graph(credentials, `/subscriptions/${encodeURIComponent(credentials.subscriptionId)}`, {
      method: 'PATCH', body: JSON.stringify({ expirationDateTime }),
    })).body;
    return { credentials: { ...credentials, deliveryMode: 'push',
      subscriptionExpiresAt: result.expirationDateTime || expirationDateTime } };
  } catch (error) {
    // Graph removes expired subscriptions. A missing old subscription is a
    // clean recreation case; authentication and other failures remain visible.
    if (error.status === 404) return registerWebhooks({ credentials: {
      ...credentials, subscriptionId: null, subscriptionExpiresAt: null,
    }, webhookUrl });
    // Graph also refuses to extend a subscription it no longer serves, for example
    // one whose notifications failed while StockChief was unreachable (HTTP 400
    // after the 21-hour outage on 28 Nov 2026). Waiting for it to expire left the
    // mailbox without instant alerts for hours. Remove it and start a fresh one:
    // the fresh client state is the only one saved, so a notification the old
    // subscription still sends is rejected, and if Graph refuses the new one too,
    // that refusal is the error reported. Authentication failures stay visible.
    if (error.status === 400) {
      try {
        await graph(credentials, `/subscriptions/${encodeURIComponent(credentials.subscriptionId)}`, { method: 'DELETE' });
      } catch { /* Already gone or unremovable: its old client state is discarded below. */ }
      return registerWebhooks({ credentials: {
        ...credentials, subscriptionId: null, subscriptionExpiresAt: null,
      }, webhookUrl });
    }
    throw error;
  }
}

const SELECT_FIELDS = 'id,conversationId,internetMessageId,internetMessageHeaders,subject,from,toRecipients,receivedDateTime,body,hasAttachments';
const TEXT_BODY = { Prefer: 'outlook.body-content-type="text"' };
const pollRequest={timeoutMs:15000,retries:0};

function continuation(value,expected){
  const url=new URL(value);
  if(url.origin!=='https://graph.microsoft.com'||url.pathname.toLowerCase()!==('/v1.0'+expected).toLowerCase())
    throw new ValidationError('Microsoft returned a page outside the connected mailbox folder.');
  return url.pathname.slice('/v1.0'.length)+url.search;
}

async function allAttachments(credentials,id,options){
  const endpoint='/me/messages/'+encodeURIComponent(id)+'/attachments';
  const rows=[],visited=new Set();
  for(let path=endpoint;path;){
    if(visited.has(path))throw new ValidationError('Microsoft returned the same attachment page.');
    visited.add(path);
    const page=(await graph(credentials,path,options)).body;
    rows.push(...(page.value||[]));
    path=page['@odata.nextLink']?continuation(page['@odata.nextLink'],endpoint):null;
  }
  return rows;
}

async function mapMessage(credentials,row,folder='inbox',options){
  const headers=row.internetMessageHeaders||[];
  const providerJunk=folder==='junkemail';
  let attachments=[],sourceIssue=null;
  if(row.hasAttachments&&!providerJunk){
    const source=require('./mailbox-source');
    try{attachments=await allAttachments(credentials,row.id,options);}
    catch(error){if(!source.oversized(error))throw error;sourceIssue=source.originalReview;}
  }
  const html=String(row.body?.contentType||'').toLowerCase()==='html',body=row.body?.content;
  return {messageId:row.id,threadId:row.conversationId,internetMessageId:row.internetMessageId,
    stockChiefMessageId:headers.find(entry=>String(entry.name||'').toLowerCase()==='x-stockchief-message')?.value||null,
    sender:row.from?.emailAddress?.address||'Sender unavailable',
    recipients:(row.toRecipients||[]).map(entry=>entry.emailAddress?.address).filter(Boolean),
    subject:row.subject,bodyText:html?require('./mailbox-source').visibleHtml(body):body,
    triageBodyText:html?require('./mailbox-source').visibleHtml(body,{currentOnly:true}):undefined,
    receivedAt:row.receivedDateTime,providerJunk,sourceIssue,listMail:headers.some(entry=>['list-id','list-unsubscribe'].includes(String(entry.name||'').toLowerCase())),
    attachments:attachments.filter(entry=>entry.name).map(entry=>({id:entry.id,filename:entry.name,
      mimeType:entry.contentType,contentBase64:entry.contentBytes||undefined}))};
}

async function poll({ credentials, since }) {
  const from = new Date(new Date(since || Date.now() - 86400000).getTime() - 15 * 60_000).toISOString();
  let path = `/me/mailFolders/inbox/messages?$top=50&$orderby=receivedDateTime desc&$select=${SELECT_FIELDS}&$filter=receivedDateTime ge ${from}`;
  const messages = [];
  const visited = new Set();
  const seenMessages = new Set();
  while (path) {
    if (visited.has(path) || visited.size >= 100) {
      throw new ValidationError('Microsoft did not finish listing this mailbox. The check remains incomplete; no messages will be skipped on retry.');
    }
    visited.add(path);
    const page = (await graph(credentials, path, { headers: TEXT_BODY })).body;
    for (const row of page.value || []) {
      if (seenMessages.has(row.id)) continue;
      seenMessages.add(row.id);
      messages.push(await mapMessage(credentials, row));
    }
    path = null;
    if (page['@odata.nextLink']) {
      const next = new URL(page['@odata.nextLink']);
      if (next.origin !== 'https://graph.microsoft.com' || !next.pathname.startsWith('/v1.0/me/mailFolders/inbox/messages')) {
        throw new ValidationError('Microsoft returned an unexpected mailbox page. The check was stopped safely.');
      }
      path = next.pathname.slice('/v1.0'.length) + next.search;
    }
  }
  return { messages, cursor: messages[0]?.messageId || null };
}

const watchedFolders=['inbox','archive','junkemail'];
async function pollPage({credentials,since,until,cursor=null,accept=null}){
  const folder=cursor?.folder||watchedFolders[0],index=watchedFolders.indexOf(folder);
  if(index<0)throw new ValidationError('Choose a connected Microsoft mailbox folder.');
  const endpoint='/me/mailFolders/'+folder+'/messages';
  const from=new Date(Date.parse(since)-15*60_000).toISOString();
  const query=new URLSearchParams({'$top':'50','$orderby':'receivedDateTime desc','$select':SELECT_FIELDS,
    '$filter':'receivedDateTime ge '+from+' and receivedDateTime lt '+new Date(until).toISOString()});
  const path=cursor?.url?continuation(cursor.url,endpoint):endpoint+'?'+query;
  const page=(await graph(credentials,path,{...pollRequest,headers:TEXT_BODY})).body;
  const messages=[],seen=new Set();
  for(const row of page.value||[]){
    if(seen.has(row.id))continue;
    seen.add(row.id);
    const message=await mapMessage(credentials,row,folder,pollRequest);
    if(accept){if(await accept(message)===false)return {messages,stopped:true,next:null};}
    else messages.push(message);
  }
  const nextUrl=page['@odata.nextLink'];
  if(nextUrl&&continuation(nextUrl,endpoint)===path)throw new ValidationError('Microsoft returned the same mailbox page. Retry this check.');
  return {messages,next:nextUrl?{folder,url:nextUrl}:watchedFolders[index+1]?{folder:watchedFolders[index+1]}:null};
}

/*
 * One message, asked for by name — see the Gmail adapter. StockChief keeps only
 * the envelope of mail it set aside, so bringing one in goes back to Graph.
 */
async function fetchMessage({ credentials, messageId }) {
  const row = (await graph(credentials,
    `/me/messages/${encodeURIComponent(messageId)}?$select=${SELECT_FIELDS}`,
    { headers: TEXT_BODY })).body;
  return row && row.id ? mapMessage(credentials, row) : null;
}

async function findSent({credentials,id,recipient,since}) {
  if (!id || !recipient || !Number.isFinite(Date.parse(since))) throw new ValidationError('Use the saved Microsoft dispute identity and send time.');
  const folder='/me/mailFolders/sentitems/messages';
  const fields='id,conversationId,sentDateTime,toRecipients,internetMessageHeaders';
  const query=new URLSearchParams({'$filter':'sentDateTime ge '+new Date(since).toISOString(),
    '$orderby':'sentDateTime desc','$select':fields,'$top':'100'});
  const visited=new Set();
  let path=folder+'?'+query, matched=null;
  while (path) {
    if (visited.has(path)) throw new ValidationError('Microsoft repeated a Sent Items page.');
    visited.add(path);
    const page=(await graph(credentials,path)).body;
    for (const row of page?.value||[]) {
      const marker=(row.internetMessageHeaders||[]).filter(h=>String(h.name).toLowerCase()==='x-stockchief-message');
      if (!marker.some(h=>h.value===id)) continue;
      const destinations=(row.toRecipients||[]).map(a=>a.emailAddress?.address?.toLowerCase());
      if (matched || marker.length!==1 || destinations.length!==1 || destinations[0]!==recipient.toLowerCase()
          || !row.id || !row.conversationId || !Number.isFinite(Date.parse(row.sentDateTime))) {
        throw new ValidationError('Microsoft Sent Items has conflicting dispute evidence.');
      }
      matched={externalMessageId:row.id,externalThreadId:row.conversationId,sentAt:new Date(row.sentDateTime).toISOString()};
    }
    const next=page?.['@odata.nextLink'] ? new URL(page['@odata.nextLink']) : null;
    if (next && (next.origin!=='https://graph.microsoft.com' || next.pathname.toLowerCase()!==('/v1.0'+folder).toLowerCase())) {
      throw new ValidationError('Microsoft returned an unexpected Sent Items page.');
    }
    path=next?next.pathname.slice('/v1.0'.length)+next.search:null;
  }
  return matched;
}

async function send({ credentials, message }) {
  const attachments=require('./photo-attachments').graph(message.attachments);
  if(message.externalReplyToMessageId&&!attachments.length){
    const path='/me/messages/'+encodeURIComponent(message.externalReplyToMessageId);
    const original=(await graph(credentials,path+'?$select=id,conversationId,from,replyTo')).body;
    const recipient=String(message.recipient).toLowerCase();
    const from=original.from?.emailAddress?.address?.toLowerCase();
    const replyTo=(original.replyTo||[]).map(row=>row.emailAddress?.address?.toLowerCase());
    if(!original.id||!original.conversationId||from!==recipient||replyTo.some(address=>address!==recipient)||
      message.externalThreadId&&original.conversationId!==message.externalThreadId)
      throw new ValidationError('Review the original Outlook email and its reply address before sending.');
    await graph(credentials,path+'/reply',{method:'POST',body:JSON.stringify({message:{
      subject:message.subject,body:{contentType:'Text',content:message.body},
      toRecipients:[{emailAddress:{address:message.recipient}}]
    }})});
    return {externalMessageId:`m365:${message.id}`,externalThreadId:original.conversationId};
  }
  await graph(credentials, '/me/sendMail', { method: 'POST', body: JSON.stringify({ message: {
    subject: message.subject, body: { contentType: 'Text', content: message.body },
    ...(attachments.length?{attachments}:{}),
    toRecipients: [{ emailAddress: { address: message.recipient } }],
    internetMessageHeaders: message.id
      ? [{ name: 'X-StockChief-Message', value: String(message.id) }] : undefined }, saveToSentItems: true }) });
  if (message.verifySentFrom) {
    try {
      const verified=await findSent({credentials,id:message.id,recipient:message.recipient,since:message.verifySentFrom});
      if (verified) return verified;
    } catch (error) {
      throw Object.assign(new Error('Microsoft accepted the request but Sent Items could not verify the dispute.'),{providerOutcomeUncertain:true,cause:error});
    }
    throw Object.assign(new Error('Microsoft accepted the request but has not confirmed the dispute in Sent Items.'),{providerOutcomeUncertain:true});
  }
  return { externalMessageId: `m365:${message.id}` };
}

function verifyWebhook({ body, credentials }) {
  for (const notification of body?.value || []) {
    if (!safeEqual(notification.clientState, credentials.webhookClientState)) throw new AuthenticationError('Microsoft webhook client state is invalid.');
  }
}

module.exports = { metadata, authorizationUrl, exchangeAuthorization, refreshCredentials, discover,
  registerWebhooks, renewWebhooks, poll, pollPage, fetchMessage, send, findSent, verifyWebhook, graph };
