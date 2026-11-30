'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const childProcess=require('node:child_process');

test('RDS backup commands keep verify-full and use the app trust roots without exposing a password',async(context)=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'stockchief-backup-tls-'));
  const modulePath=require.resolve('../../src/operations/postgres-backup');
  let captured;
  context.mock.method(childProcess,'spawn',(command,args,options)=>{
    captured={command,args,options};
    const child=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{};
    process.nextTick(()=>{fs.writeFileSync(args[args.indexOf('--file')+1],'fixture dump');child.emit('close',0);});
    return child;
  });
  delete require.cache[modulePath];
  context.after(()=>{delete require.cache[modulePath];fs.rmSync(directory,{recursive:true,force:true});});
  const backups=require(modulePath);
  const queryable={query:async(statement)=>({rows:statement.includes('pg_export_snapshot')?[{id:'fixture-snapshot'}]:[]})};
  const database={transaction:async(callback)=>callback(queryable)};
  await backups.create(database,
    'postgresql://fixture:fixture-secret@fixture.us-east-2.rds.amazonaws.com/stockchief?sslmode=verify-full',
    {directory,name:'fixture.dump'});
  const address=new URL(captured.args.at(-1));
  assert.equal(address.searchParams.get('sslmode'),'verify-full');
  assert.equal(address.password,'');
  assert(!captured.args.join(' ').includes('fixture-secret'));
  assert.equal(captured.options.env.PGPASSWORD,'fixture-secret');
  assert.equal(captured.options.env.PGSSLROOTCERT,path.resolve(__dirname,'../../src/db/certificates/aws-rds-us-east-2.pem'));
  assert.match(fs.readFileSync(captured.options.env.PGSSLROOTCERT,'utf8'),/BEGIN CERTIFICATE/);
});
