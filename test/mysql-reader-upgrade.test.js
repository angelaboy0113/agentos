import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,copyFile,readdir,rename,symlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Readable} from 'node:stream';
import {createEnvironmentTools} from '../src/runner/environment-tools.js';
import {productionReadStatus} from '../src/shared/production-read-slots.js';
import {readProgress} from '../src/runner/mysql-stream.js';

// Give a real, already imported reader a new on-disk release without changing
// the checkout used by concurrent tests. No SQL or module address comes from chat.
const digest=b=>createHash('sha256').update(b).digest('hex');
async function releaseFixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'reader-generation-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'package.json'),'{"type":"module"}');
 const code=path.join(root,'mysql-stream.js'),marker=path.join(root,'mysql-stream.release.json');
 const loader=path.join(root,'mysql-reader-upgrade.js');
 await copyFile(new URL('../src/runner/mysql-reader-upgrade.js',import.meta.url),loader);
 const original=await readFile(new URL('../src/runner/mysql-stream.js',import.meta.url),'utf8');
 async function install(revision,mode='stream',patch={}){
  let source=original.replace(/export const mysqlReaderRevision = \d+;/,'export const mysqlReaderRevision = '+revision+';');
  if(mode==='page')source=source.replace('export function streamReader(', 'export function streamReader(){return null;}\nfunction prior(');
  await writeFile(code+'.next',source);await rename(code+'.next',code);
  await writeFile(marker,JSON.stringify({protocol:1,revision,sha256:digest(source),...patch}));
 }
 await install(1);
 const lib=await import(pathToFileURL(loader));
 return {root,code,marker,install,lib};
}
test('release detection rejects unrelated releases, rollback, partial copy, redirection and incompatible readers',async t=>{
 const {lib,install,code}=await releaseFixture(t);
 const next=lib.mysqlReaderUpdates();
 assert.equal(await next(),null);
 await install(2,'stream',{sha256:'0'.repeat(64)});assert.equal(await next(),null);
 await install(2,'stream',{protocol:2});assert.equal(await next(),null);
 await install(2,'stream',{revision:3});assert.equal(await next(),null);
 await install(2);assert.equal((await next()).mysqlReaderRevision,2);
 assert.equal(await next(),null);
 await install(1);assert.equal(await next(),null);
 await install(3);await rename(code,code+'.other');await symlink(code+'.other',code);
 assert.equal(await next(),null);
 await install(3);assert.equal((await next()).mysqlReaderRevision,3);
});
const query={mode:'investigate',tables:['orders','payments'],maxRows:5,timeoutMs:2000,exportMaxRows:'all'};
const cred={username:'test-user',password:'test-secret'};
const grant=[{Grants:'GRANT SELECT ON demo.* TO reader'}];
async function runFixture(t,{mode='page',revoke=false,cancel=false,tier='prd',linked=false,transport=false,signalOnly=false}={}){
 const {root,install,lib}=await releaseFixture(t);
 await install(2,mode);
 const stats={live:0,peak:0,events:[],sql:[],progress:[],scans:0,slots:[],oldReads:0};
 let invalid=false,swapped=false;
 const stop=new AbortController();
 const swap=async()=>{
  if(swapped)return;
  swapped=true;
  await install(3);
 };
 const driver={async createConnection(){
  stats.events.push('open');
  stats.peak=Math.max(stats.peak,++stats.live);
  const rows=async function*(){
   const pass=++stats.scans;
   for(let i=0;i<9000;i++){
    if(mode==='stream'&&pass===1&&i===5500)await swap();
    yield {id:String(i),n:'1',...(linked?{code:'p'+i}:{}),label:(pass===1&&mode==='stream'?'discard-':'current-')+'x'.repeat(1100)};
   }
  };
  const conn={
   query:async s=>[s.sql.startsWith('SHOW GRANTS')?grant:[]],rollback:async()=>{},
   destroy:async()=>{stats.events.push('close');stats.live--;},
   execute:async(s,p)=>{
    if(s.sql.includes('information_schema.COLUMNS'))return [['orders','payments'].flatMap(table_name=>['id','label','code'].map(column_name=>({table_name,column_name,data_type:'varchar',engine:'InnoDB'})))];
    if(s.sql.startsWith('EXPLAIN'))return [[{rows:9000}]];
    stats.oldReads++;stats.sql.push([s.sql,p]);
    await swap();
    const [,limit,offset]=s.sql.match(/LIMIT (\d+) OFFSET (\d+)/);
    return [Array.from({length:Math.min(+limit,Math.max(0,9000-Number(offset)))},(_,k)=>({id:String(+offset+k),label:'discard',n:'1'}))];
   },
   connection:{execute(s,p){stats.sql.push([s.sql,p]);return {on(){},stream:()=>Readable.from(rows())};}}
  };
  if(transport)conn.streamBatches=async function*(s,p){
   stats.sql.push([s.sql,p]);let batch=[];
   for await(const row of rows()){batch.push(row);if(batch.length===512){yield batch;batch=[];}}
   if(batch.length)yield batch;
  };
  return conn;
 }};
 const dataDir=path.join(root,'data'),out=path.join(dataDir,'exports','JOB-demo');
 const tools=await createEnvironmentTools({kind:'mysql',tier,projectId:'demo',host:'demo.invalid',database:'demo'},query,cred,{
  dataDir,exportDirectory:out,reportJob:{id:'JOB-demo',questionId:'QST-demo',sourceEnvironment:tier,projectId:'demo'},
  mysql:driver,signal:stop.signal,readerUpdates:lib.mysqlReaderUpdates(),
  authorize:async()=>{if(invalid)throw Error('scope revoked');},
  onProgress:async p=>{
   stats.progress.push(p);
   if(p.phase==='upgrading'){
    stats.slots.push((await productionReadStatus(dataDir)).active);
    if(revoke)invalid=true;if(cancel)stop.abort();
    if(signalOnly)throw Error('card unavailable');
   }
  }});
 t.after(()=>tools.close({abort:true}));
 for(const table of linked?['orders','payments']:['orders'])await tools.run('schema',{table});
 const args=linked?{leftTable:'orders',rightTable:'payments',join:{leftColumn:'id',rightColumn:'id'},groupColumns:[{table:'orders',column:'id'},{table:'orders',column:'label'},{table:'payments',column:'code'}],filters:[],aggregates:[{op:'count',table:'orders',as:'n'}]}:
 {table:'orders',filters:[{column:'label',op:'contains',value:'wide'}],groupColumns:['id','label'],aggregates:[{op:'count',as:'n'}]};
 const request=()=>tools.run(linked?'linked_group_dataset':'group_dataset',args);
 const files=async()=>readdir(path.join(out,'datasets')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
 return {stats,request,files,tools,dataDir,out};
}
for(const options of [{mode:'page'},{mode:'stream',linked:true},{mode:'stream',transport:true,signalOnly:true}]){
 test('roll forward only the in-flight read on the original card '+JSON.stringify(options),async t=>{
  const {stats,request,files,dataDir,out}=await runFixture(t,options);
  const result=await request();
  assert.equal(result.complete,true);assert.equal(result.rowCount,9000);
  assert.equal(stats.progress.filter(p=>p.phase==='upgrading').length,1);
  const marker=stats.progress.find(p=>p.phase==='upgrading');
  assert.equal(marker.from,2);assert.equal(marker.to,3);assert.match(readProgress(marker),/重新/);
  assert.deepEqual(stats.slots,[0]);assert.equal(stats.live,0);assert.equal(stats.peak,1);
  assert.equal(stats.sql.length,2);assert.deepEqual(stats.sql[0][1],stats.sql[1][1]);
  assert.equal(stats.sql[0][0].replace(/ LIMIT \d+ OFFSET \d+$/,''),stats.sql[1][0]);
  assert.equal(result.preview[0].label.startsWith('current-'),true);
  assert((await files()).every(n=>n.startsWith(result.datasetRef)));
  const published=JSON.parse(await readFile(path.join(out,'datasets',result.datasetRef+'.json')));
  assert.equal(published.storage.rowCount,9000);
  assert.equal((await productionReadStatus(dataDir)).active,0);
 });
}
for(const flag of ['cancel','revoke'])test(flag+' between releases never opens a replacement connection',async t=>{
 const {stats,request,files,dataDir}=await runFixture(t,{[flag]:true});
 await assert.rejects(request());
 assert.equal(stats.live,0);assert.deepEqual(stats.slots,[0]);assert.equal(stats.sql.length,1);
 assert.deepEqual(await files(),[]);assert.equal((await productionReadStatus(dataDir)).active,0);
});
test('a shared non-production transaction is not split by release',async t=>{
 const {stats,request,tools}=await runFixture(t,{tier:'sit'});
 const result=await request();assert(result.complete);assert.equal(stats.progress.some(p=>p.phase==='upgrading'),false);
 await tools.close();assert.equal(stats.live,0);
});

test('physical TCP close precedes release and a replacement connection for the same card',async t=>{
 const {createServer,createConnection}=await import('node:net');
 const {once}=await import('node:events');
 const {DatabaseReadSession}=await import('../src/runner/database-read-session.js');
 const server=createServer(s=>s.on('error',()=>{}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const dataDir=await mkdtemp(path.join(tmpdir(),'reader-release-socket-'));
 t.after(async()=>{await new Promise(r=>server.close(r));await rm(dataDir,{recursive:true,force:true});});
 const session=new DatabaseReadSession({tier:'prd',kind:'mysql',host:'127.0.0.1',port:server.address().port},
   {dataDir,reportJob:{questionId:'one'}});
 let closed=false;
 await session.open(async()=>{
  const stream=createConnection(server.address().port,'127.0.0.1');await once(stream,'connect');
  stream.on('close',()=>{closed=true;});
  return {connection:{stream},destroy(){stream.destroy();}};
 });
 await session.finish(true);assert.equal(closed,true);
 assert.equal((await productionReadStatus(dataDir)).active,0);
});
