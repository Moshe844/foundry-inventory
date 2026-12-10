'use strict';
// CI-only dependency preparation. Tests still run the immutable image without
// network, host mounts or credentials through the existing certified sandbox.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const policy=require('./environment-agent-demo/codex-wire'),version=policy.VERSION;
const root=path.resolve(__dirname,'..'),directory=path.join(root,'data/environment-agent-demo/offline-ci-build');
fs.mkdirSync(directory,{recursive:true});
const run=(args,options={})=>execFileSync('docker',args,{windowsHide:true,timeout:360000,encoding:'utf8',...options});
const platform=path.join(root,'node_modules/@openai/codex-linux-x64');
if(JSON.parse(fs.readFileSync(path.join(platform,'package.json'))).version!==version+'-linux-x64')throw Error('PINNED_CLI_REQUIRED');
if(JSON.parse(fs.readFileSync(path.join(root,'node_modules/@openai/codex-sdk/package.json'))).version!==version)throw Error('PINNED_SDK_REQUIRED');
fs.cpSync(path.join(platform,'vendor'),path.join(directory,'vendor'),{recursive:true});
fs.copyFileSync(path.join(root,'node_modules/@openai/codex-sdk/dist/index.js'),path.join(directory,'codex-sdk.mjs'));
for(const name of ['codex-container','codex-models'])fs.copyFileSync(path.join(__dirname,'environment-agent-demo',name+'.js'),path.join(directory,name+'.cjs'));
fs.writeFileSync(path.join(directory,'codex-operator-instructions.txt'),require('./environment-agent-demo/codex-operator-instructions'));
const base='node:22.23.4-bookworm-slim';
run(['pull',base],{stdio:'inherit'});
const baseId=JSON.parse(run(['image','inspect',base]))[0].Id;
if(!/^sha256:[a-f0-9]{64}$/.test(baseId))throw Error('IMMUTABLE_BASE_REQUIRED');
const localBase='stockchief-codex-offline-base:'+baseId.slice(7);run(['tag',baseId,localBase]);
fs.writeFileSync(path.join(directory,'Dockerfile'),'FROM '+localBase+'\nCOPY vendor /opt/codex/vendor\nCOPY codex-sdk.mjs codex-container.cjs codex-models.cjs codex-operator-instructions.txt /opt/stockchief/\nUSER 1000:1000\n');
const idfile=path.join(directory,'image-id');
run(['build','--network=none','--pull=false','--iidfile',idfile,directory],{stdio:'inherit'});
const image=fs.readFileSync(idfile,'utf8').trim();
if(!/^sha256:[a-f0-9]{64}$/.test(image))throw Error('IMMUTABLE_IMAGE_REQUIRED');
const cli=run(['run','--rm','--network','none','--read-only','--entrypoint','/opt/codex/vendor/x86_64-unknown-linux-musl/bin/codex',image,'--version']).trim();
if(!cli.endsWith(version))throw Error('CLI_VERSION_MISMATCH');
for(const name of ['codex-sdk-sol-high','codex-sdk-approval-handoff','codex-operator-context-20261015']){const manifest=path.join(root,'data/environment-agent-demo',name);fs.mkdirSync(manifest,{recursive:true});fs.writeFileSync(path.join(manifest,'runtime.json'),JSON.stringify({image,sdkVersion:version,cli,profile:policy.PROFILE.id,model:policy.MODEL,effort:policy.EFFORT}));}
if(process.env.GITHUB_ENV)fs.appendFileSync(process.env.GITHUB_ENV,'STOCKCHIEF_OFFLINE_CODEX_IMAGE='+image+'\nSTOCKCHIEF_DEMO_IMAGE='+image+'\n');
async function certify(){const sandbox=await require('./environment-agent-demo/sandbox').createSandbox({image,runtimeFiles:require('./environment-agent-demo/codex-image-contract').expectedFiles()});try{const proof=await sandbox.certify();fs.writeFileSync(path.join(root,'data/environment-agent-demo/sandbox-certificate.json'),JSON.stringify({...proof,sourceHash:require('./environment-agent-demo/certification').sourceHash(),testOnly:true}));console.log(JSON.stringify({image,sdkVersion:version,cli,isolationCertified:proof.passed,paidCalls:0}));}finally{await sandbox.close();}}
certify().catch(error=>{console.error(error);process.exitCode=1;});
