'use strict';

const auth = require('../domain/postgres-auth-service');

function workspaceSummary(row, accountId) {
  return {
    workspaceId:row.id,
    name:row.name,
    role:row.role,
    membershipId:row.membership_id,
    isOwner:row.owner_account_id === accountId,
    createdAt:row.created_at,
    dataMode:row.data_mode || 'production',
    ...(row.item_count===undefined?{}:{itemCount:Number(row.item_count),
    locationCount:Number(row.location_count),
    unitsOnHand:Number(row.units_on_hand),
    memberCount:Number(row.member_count)}),
  };
}

function loadUser(database,{readonly=false}={}) {
  return async function postgresLoadUser(req, res, next) {
    try {
      res.locals.currentUser = null;
      res.locals.workspace = null;
      res.locals.workspaces = [];
      res.locals.account = null;
      res.locals.passwordUpgradeRequired=Boolean(req.session?.passwordUpgradeRequired&&!req.session.passwordUpgradeNoticeDismissed
        &&req.method==='GET'&&!req.path.startsWith('/api/')&&!req.path.endsWith('/progress')&&!String(req.get('accept')||'').includes('application/json'));
      if(res.locals.passwordUpgradeRequired)req.session.passwordUpgradeNoticeDismissed=true;
      if (!req.session?.accountId) return next();

      const account = await auth.getAccount(database, req.session.accountId);
      if (!account || !await require('../domain/postgres-business-sso').validateSession(database,account?.id,req.session.sso)) {
        return req.session.destroy((error) => error ? next(error) : next());
      }
      if(account.platform_access_disabled_at)return req.session.destroy(error=>next(error||new (require('../domain/errors').AuthorizationError)('Account access has been disabled by StockChief. Contact support@stockchiefhq.com for help.')));
      if(Number(req.session.accountAccessRevision||0)!==Number(account.platform_access_revision||0))return req.session.destroy(error=>next(error));
      if(req.session.reviewerAccess&&!await require('../domain/postgres-reviewer-access').validateSession(
        database,req.session.reviewerAccess,account.id,req.session.workspaceId))return req.session.destroy(error=>next(error));
      req.account = account;
      res.locals.account = { id:account.id,name:account.name,email:account.email,plan:account.plan,timeZone:account.time_zone||null };
      const accountFormatting=require('./presentation/formatting').forTimeZone(account.time_zone||'UTC');res.locals.helpers={...res.locals.helpers,shortDate:accountFormatting.date,timeAgo:iso=>require('./view-helpers').timeAgo(iso,accountFormatting.timeZone),dateTime:accountFormatting.dateTime,ownerCardText:value=>require('./presentation/owner-card-text').ownerCardText(value,accountFormatting.timeZone),dateInputValue:value=>value instanceof Date?require('../lib/business-time').context(account.time_zone||'UTC',value).calendarDate:require('./view-helpers').dateInputValue(value)};
      let memberships = await auth.listWorkspacesForAccount(database, account.id,{includeMetrics:req.method==='GET'&&req.path==='/inventories'});
      if(req.session.sso)memberships=memberships.filter(w=>w.owner_account_id===req.session.sso.ownerAccountId);
      res.locals.workspaces = memberships.map((row) => workspaceSummary(row, account.id));
      if (!memberships.length) return next();

      let workspaceId = req.session.workspaceId;
      if(req.session.sso&&!memberships.some(w=>w.id===workspaceId))workspaceId=memberships[0]?.id;
      let resolved = await auth.resolveForAccount(database, account.id, workspaceId);
      if (!resolved) {
        if(!['GET','HEAD','OPTIONS'].includes(req.method)&&workspaceId)
          throw new (require('../domain/errors').InvariantError)('This inventory is no longer available. Reload the page and choose an inventory before saving.','inventory_context_changed');
        workspaceId = req.session.sso?memberships[0]?.id:await auth.defaultWorkspaceFor(database, account.id);
        resolved = await auth.resolveForAccount(database, account.id, workspaceId);
        if (resolved) req.session.workspaceId = workspaceId;
      }
      if (!resolved) return next();
      if(req.session.sso&&resolved.workspace.owner_account_id!==req.session.sso.ownerAccountId)
        return req.session.destroy(error=>error?next(error):next());
      // Merely reading an older tab must not overwrite the inventory explicitly
      // selected in another session. Creation and the switch form persist that
      // preference; sign-in uses it through defaultWorkspaceFor.

      const { workspace,membership } = resolved;
      req.user = { ...membership,email:account.email,plan:account.plan };
      req.workspace = workspace;
      const businessClock=await require('../lib/business-time').forWorkspace(database,workspace.id);req.businessTimeZone=businessClock.timeZone;req.ctx = { workspaceId:workspace.id,actorId:membership.id,accountId:account.id,businessTimeZone:businessClock.timeZone };res.locals.account.timeZone=businessClock.timeZone;const businessFormatting=require('./presentation/formatting').forTimeZone(businessClock.timeZone);res.locals.helpers={...res.locals.helpers,shortDate:businessFormatting.date,timeAgo:iso=>require('./view-helpers').timeAgo(iso,businessClock.timeZone),dateTime:businessFormatting.dateTime,ownerCardText:value=>require('./presentation/owner-card-text').ownerCardText(value,businessClock.timeZone),dateInputValue:value=>value instanceof Date?require('../lib/business-time').context(businessClock.timeZone,value).calendarDate:require('./view-helpers').dateInputValue(value)};
      res.locals.currentUser = { id:membership.id,name:membership.name,email:account.email,role:membership.role };
      res.locals.workspace = workspace;
      res.locals.csrfToken=require('./middleware').scopedCsrfToken(req.session);
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { loadUser,workspaceSummary };
