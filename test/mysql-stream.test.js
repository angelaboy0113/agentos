import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {streamReader,readProgress} from '../src/runner/mysql-stream.js';
import {datasetHash} from '../src/shared/dataset-json.js';

const statement={sql:'SELECT id, amount, note FROM sales WHERE team=? ORDER BY id',params:['A'],
  columns:['id','amount','note'],numericColumns:['amount'],cursor:{columns:['id'],expressions:['id']},batchSize:50};
const row=i=>({id:String(9007199254740993n+BigInt(i)),amount:'0.120000',note:i?'中文,\n说明':null});
async function setup(t,options={}){
 const directory=await mkdtemp(path.join(os.tmpdir(),'aos-stream-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 return new ReportDatasets({directory,scope:'test',maxRows:'all',...options});
}
function reader(rows,calls=[],plan=[{rows:35000,filtered:90,Extra:'Using filesort'}]){
 return streamReader({execute:async ({sql},params)=>{assert.match(sql,/^EXPLAIN SELECT/);assert.deepEqual(params,['A']);return [plan];},
 connection:{execute:({sql,timeout},params)=>{
   calls.push(sql);assert.deepEqual(params,['A']);assert.equal(timeout,600000);
   return {stream:()=>Readable.from(rows),on(){}};
 }}},600000,new AbortController().signal);
}
const noPage=()=>assert.fail('unexpected repeated SQL');
test('one prepared scan with durable chunks, exact wide values and unchanged digest',async t=>{
 const progress=[],calls=[],d=await setup(t,{onProgress:p=>progress.push(p)});
 const rows=Array.from({length:32001},(_,i)=>row(i));
 let released=0;
 const res=await d.collect(statement,noPage,async()=>{released++;},reader(rows,calls));
 assert.deepEqual(calls,[statement.sql]);assert.equal(released,1);
 assert.equal(res.rowCount,rows.length);assert.equal(res.preview.length,20);
 assert.equal(res.complete,true);assert(!d.datasets.has(res.datasetRef));
 const stored=await d.storage.get(res.datasetRef);assert(stored.storage.parts.length>1);
 assert.deepEqual(stored.data.rows,rows);assert.equal(datasetHash(stored.data),res.dataHash);
 assert.equal(progress.at(-1).pagination,'stream');assert.equal(progress.at(-1).rows,32001);
 assert.equal(progress.at(-1).phase,'collected');
 assert.match(readProgress({pagination:'stream',rows:500,pages:1,total:1000,elapsedMs:12000,phase:'reading'}),/50%.*12 秒/);
});
test('stream cannot publish a partial prefix after a transport error, cancellation or disk failure',async t=>{
 for(const kind of ['network','abort','disk','duplicate','decimal']){
   let alive=true;
   const d=await setup(t,{active:()=>alive,dataBudgetBytes:kind==='disk'?500:1e8});
   d.storage.chunkBytes=256;
   async function* rows(){
    for(let i=0;i<2100;i++)yield row(i);
    if(kind==='network')throw Error('network');
    if(kind==='abort')alive=false;
    if(kind==='duplicate')yield row(2099);
    if(kind==='decimal')yield {...row(2100),amount:0.1};
   }
   await assert.rejects(d.collect(statement,noPage,undefined,reader(rows())),/network|已结束|容量不足|重复|精确字符串/);
   assert.deepEqual(await readdir(d.storage.root),[]);
 }
});
test('row cap uses one extra record, never promotes a prefix and keeps real zero rows',async t=>{
 for(const n of [0,5000,5001]){
   const calls=[],d=await setup(t,{maxRows:5000});
   const res=await d.collect(statement,noPage,null,reader(Array.from({length:n},(_,i)=>row(i)),calls));
   assert.equal(res.complete,n<=5000);assert.equal(res.rowCount,Math.min(5000,n));assert.match(calls[0],/ LIMIT 5001$/);
   assert.equal((await d.storage.list()).length,n<=5000?1:0);
 }
});

test('SSH worker pulls a single prepared SELECT with back pressure and explicit EOF; no tunnelling',async t=>{
 const {spawn}=await import('node:child_process');
 const {writeFile}=await import('node:fs/promises');
 const {sshMysqlConnection}=await import('../src/runner/ssh-mysql.js');
 const d=await setup(t),hook=path.join(d.directory,'mock.cjs');
 await writeFile(hook,`
 const Module=require('module'),load=Module._load;
 const {Readable}=require('node:stream');
 let scans=0;
 Module._load=function(name,...args){
  if(name!=='mysql2/promise')return load.call(this,name,...args);
  return {createConnection:async()=>({
   connection:{execute({sql},params){
    if(++scans!==1||params[0]!=='A'||!sql.startsWith('SELECT id'))throw Error();
    return {on(){},stream:()=>Readable.from(Array.from({length:6000},(_,i)=>({id:String(i),amount:'0.01',note:null})))};
   }},
   execute:async()=>[[{rows:6000}]],destroy(){}
  })};
 };`);
 const e={transport:{host:'demo.example',port:22,mode:'ssh-remote-execution',knownHostsFile:hook,credentialRef:'demo'}};
 const c=await sshMysqlConnection(e,{timeoutMs:5000},{username:'reader'},{
  archive:async()=>Buffer.from('x'),credential:async()=>({username:'fake'}),
  spawn:()=>spawn(process.execPath,['--require',hook,'--input-type=commonjs','-e',`
   let buffer=Buffer.alloc(0);
   process.stdin.on('data',function unpack(chunk){
    buffer=Buffer.concat([buffer,chunk]);if(buffer.length<3)return;
    process.stdin.pause();process.stdin.off('data',unpack);
    process.stdin.unshift(buffer.subarray(3));require('./src/runner/ssh-mysql-worker.cjs');
   });`],{stdio:['pipe','pipe','pipe']})
 });
 t.after(()=>c.destroy());
 await assert.rejects(c.request({method:'scan',sql:'DELETE FROM t',params:[]}),{code:'REMOTE_READONLY_SQL'});
 const res=await d.collect(statement,noPage,null,streamReader(c,5000,new AbortController().signal));
 assert.equal(res.rowCount,6000);assert.equal(res.complete,true);
 assert.equal((await d.restore(res.datasetRef)).rows.at(-1).id,'5999');
 await assert.rejects(c.request({method:'pull'}),{code:'REMOTE_STREAM_STATE'});
});
test('short/invalid remote response or query failure does not retry in another transaction',async t=>{
 const d=await setup(t);
 const failure=Object.assign(Error('db timeout'),{code:'ETIMEDOUT'});
 const client={execute:async()=>[[]],async *streamBatches(){yield [row(0)];throw failure;}};
 await assert.rejects(d.collect(statement,noPage,null,streamReader(client,5000,new AbortController().signal)),/db timeout/);
 assert.equal((await d.storage.list()).length,0);
});


test('CSV and chunked draft have identical values, byte digest, order and totals, without holding the draft twice',async t=>{
 const d=await setup(t);
 const rows=Array.from({length:20010},(_,i)=>({...row(i),note:'=公式,"内容"\n换行'.repeat(3)}));
 const res=await d.collect(statement,noPage,null,reader(rows));
 const args={sources:[{name:'s1',datasetRef:res.datasetRef,keyColumn:'id'}],rowOrder:'source',columns:[
  {label:'编号',value:{op:'key'}},{label:'金额',total:true,value:{op:'field',source:'s1',column:'amount'}},
  {label:'描述',value:{op:'field',source:'s1',column:'note'}}]};
 const out=await d.compose(args);
 const stored=await d.storage.get(out.datasetRef);
 assert(stored.storage.parts.length>1);
 assert.equal(out.rowCount,rows.length);assert.equal(out.totals['金额'],'2401.2');
 assert.equal(stored.data.rows.at(-1)['编号'],rows.at(-1).id);
 assert(!d.datasets.has(out.datasetRef));
 const {streamReportCsv}=await import('../src/shared/report-csv-stream.js');
 const hash=await streamReportCsv(out.columns,rows.map(r=>[r.id,r.amount,r.note]));
 assert.equal(hash.sha256,out.draftFile.sha256);
 const {readThroughAt,reportDraft,authorizedDatasetScopes,...base}=stored.data;
 assert.equal(out.dataHash,datasetHash(base));
});

test('real mysql2 binary protocol reads through EOF with one statement and releases on mid-stream loss',async t=>{
 const {default:mysql}=await import('mysql2');
 const peers=new Set();
 let executes=0;
 const server=mysql.createServer(c=>{
  c.on('error',()=>{});peers.add(c);
  c.serverHandshake({protocolVersion:10,serverVersion:'8.0.0',connectionId:1,characterSet:45,statusFlags:2,
   capabilityFlags:0x00088201,authPluginName:'mysql_native_password',authCallback:(_,accept)=>{accept();c._resetSequenceId();}});
  c.on('stmt_prepare',()=>{
   const buffer=Buffer.alloc(16);buffer.writeUInt32LE(1,5);
   c.writePacket({buffer,length:()=>12,writeHeader:i=>{buffer.writeUIntLE(12,0,3);buffer[3]=i;}});
   c._resetSequenceId();
  });
  c.on('stmt_execute',()=>{
   executes++;
   c.writeColumns([{catalog:'def',schema:'',table:'',orgTable:'',name:'id',orgName:'id',characterSet:45,columnLength:32,columnType:mysql.Types.VAR_STRING,flags:0,decimals:0}]);
   for(let i=0;i<5001;i++)c.writeBinaryRow([String(i)]);
   if(executes===2){c.stream.end();return;}
   c.writeEof();c._resetSequenceId();
  });
  c.on('quit',()=>c.stream.end());
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{for(const p of peers)p.stream.destroy();await new Promise(r=>server.close(r));});
 for(const dropped of [false,true]){
  const c=mysql.createConnection({host:'127.0.0.1',port:server._server.address().port,user:'reader'});
  c.on('error',()=>{});
  const read=async()=>{
   let count=0;
   for await(const rows of streamReader(c.promise(),3000,new AbortController().signal).batches('SELECT id FROM sales',[])){
    for(const x of rows)assert.equal(x.id,String(count++));
   }
   return count;
  };
  try{
   if(dropped)await assert.rejects(read());
   else assert.equal(await read(),5001);
  }finally{c.destroy();}
 }
 assert.equal(executes,2);
});
