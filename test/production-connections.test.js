import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createEnvironmentTools } from '../src/runner/environment-tools.js';
import { mysqlRead } from '../src/runner/environment-connector.js';

const db={kind:'mysql',tier:'prd',projectId:'demo',host:'db.example',port:3306,database:'demo'};
const q={mode:'investigate',tables:['orders'],maxRows:5,timeoutMs:1000,exportMaxRows:'all',exportTimeoutMs:3000};
const cred={username:'fake-user',password:'fake-secret'};
const grant=[{Grants:'GRANT SELECT ON demo.* TO reader'}];
const rows=[{table_name:'orders',column_name:'id',data_type:'varchar',engine:'InnoDB'}];
const signal=()=>Promise.withResolvers();
const fixture=async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'aos-db-'));
  t.after(()=>rm(dataDir,{force:true,recursive:true}));
  const seen={live:0,peak:0,opened:0,closed:0,rollbacks:0,trace:[]};
  const driver=(read=async()=>[[]],overrides={})=>({createConnection:async()=>{
    const id=++seen.opened;
    seen.live++;seen.peak=Math.max(seen.live,seen.peak);
    let closed=false;
    return {
      query:async s=>{const sql=s.sql??s;seen.trace.push([id,sql]);return [sql.startsWith('SHOW GRANTS')?grant:[]];},
      execute:async (s,p)=>{assert(!closed);seen.trace.push([id,s.sql]);return s.sql.includes('information_schema.COLUMNS')?[rows]:read(s,p,id);},
      rollback:async()=>{seen.rollbacks++;},
      destroy:()=>{assert(!closed);closed=true;seen.live--;seen.closed++;},
      ...overrides
    };
  }});
  const open=async (id,opts={},env=db,query=q)=>{
    const tools=await createEnvironmentTools(env,query,cred,{dataDir,mysql:driver(),reportJob:{id,projectId:'demo',questionId:id},...opts});
    t.after(()=>tools.close({abort:true}));
    return tools;
  };
  return {dataDir,seen,driver,open};
};
test('production releases the connection between model turns and never reuses a result across transactions',async t=>{
  const {seen,open,driver}=await fixture(t);
  const reader=await open('one',{mysql:driver(async (s,p,id)=>[[{id:String(id)}]])});
  assert.equal(seen.live,0);
  await reader.run('connection');
  assert.equal(seen.live,0);
  await reader.run('schema',{table:'orders'});
  assert.equal(seen.live,0);
  const request={table:'orders',columns:['id'],filters:[]};
  const a=await reader.run('select',request);
  assert.equal(seen.live,0);
  const b=await reader.run('select',request);
  assert.notEqual(a.rows[0].id,b.rows[0].id);
  assert.equal(seen.opened,4);
  assert.equal(seen.trace.filter(([,sql])=>sql==='START TRANSACTION READ ONLY').length,4);
  assert.equal(seen.rollbacks,seen.closed);
  await reader.close();await reader.close();
  assert.equal(seen.closed,seen.opened);
});
test('all export pages share one repeatable read, released before local persistence. Reconnect gets a new snapshot',async t=>{
  const {dataDir,seen,driver,open}=await fixture(t);
  const ids=[],afterRead=[];
  const reader=await open('export',{exportDirectory:path.join(dataDir,'export'),
    onProgress:async e=>{if(e.phase==='collected')afterRead.push(seen.live);},
    mysql:driver(async ({sql},params,id)=>{
      ids.push(id);
      const [,limit,offset]=sql.match(/LIMIT (\d+) OFFSET (\d+)/);
      return [Array.from({length:Math.max(0,Math.min(+limit,1001-Number(offset)))},(_,i)=>({id:String(i+Number(offset)),n:'1'}))];
    })});
  await reader.run('schema',{table:'orders'});
  const args={table:'orders',groupColumns:['id'],aggregates:[{op:'count',as:'n'}]};
  const a=await reader.run('group_dataset',args);
  assert.equal(a.rowCount,1001);assert(a.complete);
  assert.deepEqual(afterRead,[0]);
  assert.equal(new Set(ids).size,1);assert(ids.length>=3);
  const b=await reader.run('group_dataset',args);
  assert.notEqual(a.snapshotId,b.snapshotId);assert.notEqual(a.datasetRef,b.datasetRef);
  assert.equal(new Set(ids).size,2);
  const opens=seen.opened;
  await reader.run('inspect_dataset',{datasetRef:a.datasetRef});
  assert.equal(seen.opened,opens);assert.equal(seen.live,0);
});
test('fixed checks, independent cards and aliases of the same endpoint share production capacity',async t=>{
  const {dataDir,open,driver,seen}=await fixture(t);
  const block=signal(),entered=signal();
  const mysql=driver(async ()=>{if(seen.live>=2)entered.resolve();await block.promise;return [[]];});
  const readers=await Promise.all(['a','b','c'].map((id,i)=>open(id,{mysql},{...db,host:i?'DB.Example.':'db.example',database:'db'+i})));
  const tasks=readers.map(x=>x.run('tables',{}));
  tasks.push(mysqlRead(db,{...q,sql:'SELECT 1',outputColumns:['id']},[],cred,{mysql,dataDir,reportJob:{id:'fixed'}}));
  try{await entered.promise;await delay(100);assert.equal(seen.live,2);}finally{block.resolve();await Promise.all(tasks);}
  assert.equal(seen.opened,4);assert.equal(seen.peak,2);assert.equal(seen.live,0);
});
test('one card with multiple jobs reads one source at a time. Other endpoints progress within the shared budget',async t=>{
  const {open,driver,seen}=await fixture(t);
  const mysql=driver(async()=>{await delay(70);return [[]];});
  const forCard=async (questionId,i)=>open('J'+i,{mysql,reportJob:{id:'J'+i,questionId}},{...db,host:'source'+i});
  const same=await Promise.all([0,1,2].map(i=>forCard('Q',i)));
  await Promise.all(same.map(r=>r.run('tables',{})));
  assert.equal(seen.peak,1);assert.equal(seen.live,0);
  const many=await Promise.all(Array.from({length:9},(_,i)=>forCard('Q'+i,i)));
  await Promise.all(many.map(r=>r.run('tables',{})));
  assert.equal(seen.peak,4);assert.equal(seen.live,0);
});

import {acquireProductionRead,productionReadLimits,productionReadStatus} from '../src/shared/production-read-slots.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeFile,symlink} from 'node:fs/promises';

test('cancelled waiters and expired authorization do not connect after a slot becomes free',async t=>{
  const {open,dataDir,seen}=await fixture(t);
  const hold=await acquireProductionRead(db,{dataDir,reportJob:{questionId:'held'}});
  const waiting=signal(),reauth=signal();
  let allowed=true;
  const a=await open('held',{onDatabaseWait:()=>waiting.resolve()});
  const b=await open('held',{onDatabaseWait:()=>reauth.resolve(),authorize:async()=>{if(!allowed)throw new Error('scope changed');}});
  const cancelled=assert.rejects(a.run('connection'));
  const expired=assert.rejects(b.run('connection'));
  try {
    await Promise.all([waiting.promise,reauth.promise]);
    allowed=false;
    await a.close({abort:true});
    await cancelled;
    assert.equal(seen.opened,0);
  } finally {hold();}
  await expired;
  assert.equal(seen.opened,0);
  assert.equal((await productionReadStatus(dataDir)).active,0);
  const fresh=await open('held');
  await fresh.run('connection');assert.equal(seen.closed,1);
});
test('the fixed-query timeout does not run during admission, even for a small budget',async t=>{
  const {dataDir,driver,seen}=await fixture(t);
  const waiting=signal(),reportJob={id:'queued'};
  const hold=await acquireProductionRead(db,{dataDir,reportJob});
  const task=mysqlRead(db,{...q,timeoutMs:50,sql:'SELECT 1',outputColumns:['id']},[],cred,{
    mysql:driver(),dataDir,reportJob,onDatabaseWait:()=>waiting.resolve()
  });
  await waiting.promise;await delay(100);
  assert.equal(seen.opened,0);hold();await task;
  assert.equal(seen.opened,1);assert.equal(seen.closed,1);
});
test('handshake, grants, query, mid-export failure and rollback errors always release the production slot',async t=>{
  const {open,driver,seen,dataDir}=await fixture(t);
  const fail=async()=>{throw Object.assign(new Error('synthetic timeout'),{code:'ETIMEDOUT'});};
  for(const mysql of [{createConnection:fail},driver(fail,{query:async()=>[[{Grants:'GRANT ALL ON demo.* TO writer'}]]}),driver(fail,{rollback:fail})]){
    const reader=await open('same',{mysql});
    await assert.rejects(reader.run('tables'));
    assert.equal(seen.live,0);assert.equal((await productionReadStatus(dataDir)).active,0);
  }
  let pages=0;
  const reader=await open('same',{mysql:driver(async()=>{
    if(++pages===2)return fail();
    return [Array.from({length:500},(_,i)=>({id:String(i),n:'1'}))];
  }),exportDirectory:path.join(dataDir,'export')});
  await reader.run('schema',{table:'orders'});
  await assert.rejects(reader.run('group_dataset',{table:'orders',groupColumns:['id'],aggregates:[{as:'n',op:'count'}]}));
  assert.equal(pages,2);assert.equal(seen.live,0);assert.equal((await productionReadStatus(dataDir)).active,0);
  await reader.run('connection');
  assert.equal(seen.opened,seen.closed);
});
test('a hung rollback cannot pin a production connection', {timeout:8000}, async t=>{
  const {open,driver,seen,dataDir}=await fixture(t);
  const reader=await open('stuck',{mysql:driver(undefined,{rollback:()=>new Promise(()=>{})})});
  await reader.run('connection');
  assert.equal(seen.closed,1);assert.equal((await productionReadStatus(dataDir)).active,0);
});
test('a late connection after abort is destroyed before the next job can claim the card',async t=>{
  const {open,driver,seen,dataDir}=await fixture(t);
  const start=signal(),done=signal(),waiting=signal(),mysql=driver();
  const hanging=await open('late',{mysql:{createConnection:async()=>{start.resolve();await done.promise;return mysql.createConnection();}}});
  const normal=await open('late',{onDatabaseWait:()=>waiting.resolve()});
  const pending=assert.rejects(hanging.run('connection'));await start.promise;
  const close=hanging.close({abort:true});
  const next=normal.run('connection');await waiting.promise;
  assert.equal(seen.opened,0);assert.equal((await productionReadStatus(dataDir)).active,1);
  done.resolve();await Promise.all([pending,next,close]);
  assert.equal(seen.peak,1);assert.equal(seen.closed,2);assert.equal(seen.trace[0][0],2);
});
test('cancelling during an active query destroys the client once and releases the reservation',async t=>{
  const {open,driver,seen,dataDir}=await fixture(t);
  const started=signal(),block=signal(),ac=new AbortController();
  const mysql=driver(async()=>{started.resolve();await block.promise;return [[]];},{
    destroy:()=>{seen.closed++;seen.live--;block.reject(new Error('closed'));}
  });
  const reader=await open('cancel',{mysql,signal:ac.signal});
  const pending=assert.rejects(reader.run('tables'));await started.promise;
  ac.abort();await pending;await reader.close({abort:true});
  assert.equal(seen.closed,1);assert.equal(seen.live,0);
  assert.equal((await productionReadStatus(dataDir)).active,0);
});
test('a Mongo cursor failure closes the client, one pool for the full cursor and no socket between calls',async t=>{
  const {open,dataDir}=await fixture(t);
  let opened=0,closed=0;
  const reader=await open('mongo',{mongoConnection:async()=>{
    opened++;
    return {request:async op=>{
      if(op==='read')return {rows:[{id:'a'}],complete:false,nextCursor:'ref'};
      if(op==='cursor_next')throw Object.assign(new Error('timeout'),{code:'ETIMEDOUT'});
      return {connected:true};
    },destroy:()=>closed++};
  }},{...db,kind:'mongodb',port:27017},{...q,collections:['Evidence']});
  await assert.rejects(reader.run('select',{collection:'Evidence',columns:['id'],filters:[]}));
  assert.equal(opened,1);assert.equal(closed,1);
  await reader.run('connection');assert.equal(opened,2);assert.equal(closed,2);
  assert.equal((await productionReadStatus(dataDir)).active,0);
});


test('unusable or redirected local lock storage fails closed without a remote connection',async t=>{
  const {dataDir,seen,open}=await fixture(t);
  const location=path.join(dataDir,'database-read-slots');
  const target=path.join(dataDir,'original');
  await writeFile(target,'preserve');
  await symlink(target,location);
  const reader=await open('id');
  await assert.rejects(reader.run('connection'),{code:'DB_ADMISSION_UNAVAILABLE'});
  assert.equal(seen.opened,0);assert.equal((await productionReadStatus(dataDir)).state,'unavailable');
  assert.equal(await readFile(target,'utf8'),'preserve');
  const uat=await open('test',{}, {...db,tier:'uat'});
  await uat.run('connection');await uat.close();
  assert.equal(seen.closed,1);
});
test('metadata has a bounded, private footprint and contains no plaintext card or endpoint',async t=>{
  const {dataDir}=await fixture(t);
  assert.deepEqual(await productionReadStatus(dataDir),{...productionReadLimits,active:0,state:'ready'});
  assert.deepEqual(await readdir(dataDir),[]);
  for(let i=0;i<25;i++){
    const release=await acquireProductionRead(db,{dataDir,reportJob:{id:'opaque-job-'+i,questionId:'private-card-'+i}});
    assert.equal((await productionReadStatus(dataDir)).active,1);
    release();release();
  }
  const dir=path.join(dataDir,'database-read-slots');
  const files=await readdir(dir);
  assert.equal(files.length,productionReadLimits.total+1);
  for(const file of files)assert.doesNotMatch((await readFile(path.join(dir,file))).toString(),/opaque-job|private-card|db\.example|fake-secret/);
  assert.equal((await productionReadStatus(dataDir)).active,0);
});
test('independent processes share all three limits and a killed worker immediately frees its slots',{timeout:15000},async t=>{
  const {dataDir}=await fixture(t);
  const moduleUrl=new URL('../src/shared/production-read-slots.js',import.meta.url).href;
  const code=[
    'import {acquireProductionRead} from '+JSON.stringify(moduleUrl)+';',
    'const [host,questionId]=process.argv.slice(1);',
    'const release=await acquireProductionRead({kind:"mysql",tier:"prd",host,port:3306},{reportJob:{questionId},onDatabaseWait:()=>process.send("waiting")});',
    'process.send("held");process.once("message",()=>{release();process.disconnect();});'
  ].join('\n');
  const children=[];
  const run=(host,card)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',code,host,card],{
      stdio:['ignore','ignore','ignore','ipc'],env:{AGENTOS_DATA_DIR:dataDir}
    });
    children.push(child);
    const joined=signal(),first=once(child,'message').then(([x])=>x);
    child.on('message',m=>{if(m==='held')joined.resolve();});
    const exited=once(child,'exit');
    return {first,held:joined.promise,kill:async()=>{child.kill('SIGKILL');await exited;},release:async()=>{child.send('done');await exited;}};
  };
  t.after(()=>{for(const c of children)if(c.exitCode===null&&!c.signalCode)c.kill('SIGKILL');});
  const a=run('prod','owner');await a.held;
  const b=run('prod','second');await b.held;
  const c=run('prod','next');assert.equal(await c.first,'waiting');
  assert.equal((await productionReadStatus(dataDir)).active,2);
  await b.kill();await c.held;
  const d=run('other','owner');assert.equal(await d.first,'waiting');
  await a.release();await d.held;
  const e=run('third','different');await e.held;
  const f=run('fourth','last');await f.held;
  const g=run('fifth','queue');assert.equal(await g.first,'waiting');
  assert.equal((await productionReadStatus(dataDir)).active,4);
  await c.kill();await g.held;
  await Promise.all([d.release(),e.release(),f.release(),g.release()]);
  assert.equal((await productionReadStatus(dataDir)).active,0);
});


test('invalid scope and local actions never open production connections. Parallel operations on one reader serialize',async t=>{
  const {open,driver,seen}=await fixture(t);
  const reader=await open('serial',{mysql:driver(async()=>{await delay(15);return [[]];})});
  await assert.rejects(reader.run('schema',{table:'unauthorized'}));
  await assert.rejects(reader.run('select',{table:'orders',columns:['password']}));
  assert.equal(seen.opened,0);
  await Promise.all(Array.from({length:6},()=>reader.run('tables')));
  assert.equal(seen.opened,6);assert.equal(seen.closed,6);assert.equal(seen.peak,1);
});
