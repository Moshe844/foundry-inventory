'use strict';

const express = require('express');
const paths = require('../../onboarding/postgres-paths');
const auth = require('../../domain/postgres-auth-service');
const exploration = require('../../onboarding/postgres-exploration');
const { requireAuth, requireOwner, asyncRoute } = require('../middleware');
const { trimOrNull } = require('../../lib/util');

function createPostgresOnboardingRouter(database) {
  const router = express.Router();
  router.use('/onboarding', requireAuth);
  router.get('/onboarding', asyncRoute(async (req,res) => {
    // Browsing previews the default state; authorized POST choices persist it.
    const state = await paths.get(database,req.ctx.workspaceId)||paths.hydrate({
      workspace_id:req.ctx.workspaceId,path:'undecided',status:'choosing'});
    const products = await database.query('SELECT 1 FROM items WHERE workspace_id=$1 AND is_active=1 LIMIT 1',
      [req.ctx.workspaceId]);
    if(state.isComplete && products.rows.length && req.query.add!=='1')return res.redirect(303,'/inventory');
    const entry=await exploration.state(database,req.ctx.workspaceId,req.account.id);
    const agent=require('../../commercial/agent-plan');
    const account=req.user?.role==='owner'?await agent.accountState(database,req.ctx.workspaceId):null;
    const showCatalogHealth=account&&agent.usesAgentTerms(account)&&agent.permits(account.plan,200,'suggest');
    const industryProfile=require('../presentation/wholesale-dashboard').present(await require('../../operations/postgres-industry-profile').get(database,req.ctx.workspaceId));
    return res.page('onboarding/start',{industryProfile,title:'Get your inventory into StockChief',nav:'inventory',state,
      showCatalogHealth,uploadPolicy:await require('../../imports/plan-upload-policy').presentation(database,req.ctx.workspaceId),
      paths:paths.PATHS,sourceOptions:paths.SOURCE_OPTIONS,canOperate:true,suppressBack:true,onboardingEntry:entry,
      importAction:'/imports',importFieldName:'file',importMultiple:false,importOptionsHref:'/imports'});
  }));
  router.post('/onboarding/time-zone',requireOwner,asyncRoute(async(req,res)=>{
    const timeZone=require('../../lib/business-time').zone(req.body.timeZone);
    await require('../../assistant/postgres-answer-preferences').save(database,req.ctx,{timeZone});await database.query('UPDATE workspaces SET time_zone_confirmed_at=now() WHERE id=$1',[req.ctx.workspaceId]);
    req.flash('success','Business time zone confirmed. New posting dates and activity times use '+timeZone+'. Existing posted entries retain their audit history.');
    return res.redirect(303,'/onboarding');
  }));
  router.post('/onboarding/name',requireOwner,asyncRoute(async(req,res)=>{
    await auth.renameWorkspace(database,req.ctx,req.body.name);
    req.flash('success','Inventory name saved.');
    return res.redirect(303,'/onboarding');
  }));
  router.post('/onboarding/choose',asyncRoute(async(req,res)=>{
    const state=await paths.choose(database,req.ctx.workspaceId,trimOrNull(req.body.path),{
      chosenBy:'customer',reason:req.body.reason,describedAs:req.body.describedAs,
    });
    return res.redirect(303,state.step);
  }));
  router.post('/onboarding/skip',asyncRoute(async(req,res)=>{
    await paths.setStatus(database,req.ctx.workspaceId,'abandoned');
    await exploration.skip(database,req.ctx.workspaceId);
    return res.redirect(303,'/inventory');
  }));
  router.post('/onboarding/sample/dismiss',requireOwner,asyncRoute(async(req,res)=>{
    await exploration.dismiss(database,req.ctx.workspaceId);
    const destination=String(req.body.returnTo || '/inventory');
    return res.redirect(303,/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/.test(destination)?destination:'/inventory');
  }));
  router.post('/onboarding/sample/load',requireOwner,asyncRoute(async(req,res)=>{
    req.session.workspaceId=await exploration.load(database,req.ctx,req.user,req.account.id);
    return req.session.save(()=>res.redirect(303,'/inventory'));
  }));
  router.post('/onboarding/sample/clear',requireOwner,asyncRoute(async(req,res)=>{
    const originId=await exploration.clear(database,req.ctx,req.user,req.account.id);
    req.session.workspaceId=originId;
    req.flash('success','Sample inventory cleared. Your real inventory is unchanged.');
    return req.session.save(()=>res.redirect(303,'/inventory'));
  }));
  // Old open tabs return to the three direct setup choices.
  router.post('/onboarding/describe',(req,res)=>res.redirect(303,'/onboarding'));
  router.get('/onboarding/system',requireOwner,(req,res)=>res.redirect(303,'/settings/connections?setup=inventory'));
  router.get('/onboarding/files',requireOwner,(req,res)=>res.redirect(303,'/imports/start'));
  router.get('/onboarding/migrations/new',(req,res)=>res.redirect(303,'/imports'));
  return router;
}

module.exports = { createPostgresOnboardingRouter };
