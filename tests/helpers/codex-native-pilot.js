'use strict';
// Explicit native SDK regressions retain the pre-hosted conversation mode.
// Real creation, commercial admission, leases, approval and execution stay in use.
const pilot=require('../../src/assistant/postgres-codex-pilot');
const store=require('../../src/assistant/postgres-goal-store');
const {randomUUID}=require('node:crypto');
async function retain(database,ctx,id){
 const goal=await store.get(database,ctx,id);
 if(!goal||goal.status!=='READY')return;
 if(goal.checkpoint.runtime&&!['codex-staging','hosted-business'].includes(goal.checkpoint.runtime))throw Error('Unexpected native fixture runtime');
 await database.transaction(async client=>{
  await client.query("UPDATE stockchief_runtime.assistant_goals SET checkpoint=jsonb_set(checkpoint-'boundedRead','{runtime}',to_jsonb('codex-staging'::text)) WHERE workspace_id=$1 AND actor_user_id=$2 AND id=$3 AND status='READY'",[ctx.workspaceId,ctx.actorId,id]);
  await client.query("UPDATE stockchief_runtime.jobs SET kind='assistant.run-codex-goal' WHERE workspace_id=$1 AND payload->>'goalId'=$2 AND payload->>'actorId'=$3 AND status='PENDING' AND kind IN ('assistant.run-codex-read','assistant.run-goal')",[ctx.workspaceId,id,ctx.actorId]);
 });
}
async function start(database,ctx,message,options={}){
 const input={...options,budgetMinor:Math.min(options.budgetMinor||100,100),usageKey:options.usageKey||'offline-native-'+randomUUID()};
 const goal=await store.create(database,ctx,message,input);
 await database.query("UPDATE stockchief_runtime.assistant_goals SET checkpoint=jsonb_set(checkpoint,'{runtime}',to_jsonb('codex-staging'::text)) WHERE workspace_id=$1 AND actor_user_id=$2 AND id=$3 AND checkpoint->>'runtime' IS NULL",[ctx.workspaceId,ctx.actorId,goal.id]);
 const started=await pilot.start(database,ctx,message,input);await retain(database,ctx,started.goalId);return started;
}
async function run(database,ctx,id,options){await retain(database,ctx,id);return pilot.run(database,ctx,id,options);}
module.exports={...pilot,start,run};
