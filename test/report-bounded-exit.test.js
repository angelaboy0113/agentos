import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {TaskDatasetStore} from '../src/runner/task-dataset-store.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {runWorkspace} from '../src/shared/report-workspace.js';

const moduleUrl=new URL('../src/runner/report-datasets.js',import.meta.url).href;
async function fixture(t,count=31118){
 const dataDir=await mkdtemp(path.join(tmpdir(),'local-sealed-'));
 t.after(()=>rm(dataDir,{force:true,recursive:true}));
 const job={id:'JOB-progress',projectId:'p',chatId:'c',originProfile:'a',questionId:'q',questionGeneration:2,senderId:'original',originMessageId:'t',sourceEnvironment:'sit'};
 const directory=path.join(dataDir,'exports',job.id),scope='test';
 const options={directory,scope,dataDir,reportJob:job,maxRows:'all',forceExternal:true};
 const datasetRef='dataset-'+randomUUID(),storage=new TaskDatasetStore(directory,scope);
 await storage.saveQueryRows(datasetRef,(function*(){
  for(let n=0;n<count;n++)yield {id:String(n).padStart(9,'0'),name:n%2?'甲\n乙':'"1,2"',date:'2025-01-01'};
 })(),'snapshot',()=>({rows:[],columns:['id','name','date'],complete:true,queryHash:'local',queryDefinition:{sql:'SELECT * FROM items',params:[]}}));
 const args={sources:[{datasetRef,name:'s1',keyColumn:'id'}],rowOrder:'source',
  columns:[{label:'编号',value:{op:'key'}},{label:'名称',value:{op:'field',column:'name',source:'s1'}}]};
 const verify=d=>({datasetRef:d.datasetRef,populationRef:datasetRef,populationKey:'id',
  expectedColumns:d.columns,columnRules:d.columns.map(label=>({label,definition:'原表对应值',evidence:'原始数据字段'})),
  checks:[],requirement:'完整范围数据',scopeEvidence:'任务指定的实际范围'});
 return {storage,directory,options,datasetRef,args,verify,job};
}
async function exitAt(options,task,args){
 const script=`
  import {ReportDatasets} from ${JSON.stringify(moduleUrl)};
  const {options,args,task}=JSON.parse(process.argv[1]);
  const reports=new ReportDatasets({...options,onProgress:async p=>{
    if(p.phase==='local-checkpoint'&&p.committed===2)process.kill(process.pid,'SIGKILL');
  }});
  await reports[task](args);
  if(task==='finalize')process.kill(process.pid,'SIGKILL');
  process.exitCode=12;`;
 const child=spawn(process.execPath,['--max-old-space-size=128','--input-type=module','-e',script,JSON.stringify({options,task,args})],{stdio:['ignore','ignore','pipe']});
 let log='';child.stderr.on('data',b=>{log+=b;});
 const exit=await new Promise((resolve,reject)=>{
  child.on('error',reject);child.on('close',(code,signal)=>resolve({code,signal}));
 });
 assert.equal(exit.signal,'SIGKILL',log);
}
test('real child exit after partition commit and after receipt before registration reuses exact authorized data',async t=>{
 const {options,args,verify,storage,directory,job}=await fixture(t);
 await exitAt(options,'compose',args);
 assert.equal((await storage.list()).length,1);
 const r=new ReportDatasets(options),d=await r.compose(args);
 assert.equal(d.resumedPartitions,2);
 assert.equal(d.rowCount,31118);
 const full=createHash('sha256').update(await readFile(path.join(directory,d.draftFile.filename))).digest('hex');
 assert.equal(d.draftFile.sha256,full);
 const expected=await new ReportDatasets({...options,reportJob:null}).compose(args);
 assert.equal(expected.draftFile.sha256,full);
 assert.equal(expected.dataHash,d.dataHash);
 const a=verify(d);
 await exitAt(options,'finalize',a);
 const again=new ReportDatasets(options),reports=await again.recoverReports();
 assert.equal(reports.length,1);
 assert.equal(reports[0].sha256,full);
 const retried=await again.finalize(a);
 assert.equal(retried.reused,true);
 assert.deepEqual(reports,[retried.exportFile]);
 const proof=await inspectReport(options.dataDir,{...job,reportFiles:reports},{fileId:reports[0].id,section:'rows',offset:31116,limit:2});
 assert.equal(proof.calculationAudit.checkedCells,62236);
 assert.deepEqual(proof.items.map(x=>x.key),['000031116','000031117']);
 assert.deepEqual(await new ReportDatasets({...options,reportJob:{...job,reportFiles:reports}}).recoverReports(),[]);
 for(const flags of [{withdrawnAt:'today'},{status:'cancelling'},{reportGeneration:3},{reportRecoveryDisabled:true}]){
  assert.deepEqual(await new ReportDatasets({...options,reportJob:{...job,...flags}}).recoverReports(),[]);
 }
 const marker=path.join(directory,reports[0].id+'.verification.json');
 const bytes=await readFile(marker);bytes[0]^=1;await writeFile(marker,bytes);
 assert.deepEqual(await r.recoverReports(),[]);
});
test('same-size tampering in retained blocks is rejected, generation isolation and capacity exhaustion preserve the source',async t=>{
 const {options,args,storage,datasetRef}=await fixture(t);
 await exitAt(options,'compose',args);
 const files=await readdir(storage.root);
 const keyFile=path.join(storage.root,files.find(f=>f.endsWith('.keys-000000.json')));
 const bytes=await readFile(keyFile);bytes[3]^=1;await writeFile(keyFile,bytes);
 await assert.rejects(new ReportDatasets(options).compose(args),/分块|摘要/);
 assert.equal((await storage.list()).length,1);
 const other={...options,reportJob:{...options.reportJob,questionGeneration:3}};
 await assert.rejects(new ReportDatasets({...other,dataBudgetBytes:1}).compose(args),{code:'DATASET_CAPACITY'});
 const d=await new ReportDatasets(other).compose(args);
 assert.equal(d.resumedPartitions,undefined);assert.equal(d.rowCount,31118);
 assert.equal((await storage.get(datasetRef,{metadataOnly:true})).storedRowCount,31118);
});
test('local index work queues independently, aborts waiters and releases both slots',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'local-slot-'));
 t.after(()=>rm(dataDir,{force:true,recursive:true}));
 const options={external:true,dataDir,operation:'batch'};
 const exits=[],started=[];
 const pending=[0,1].map(n=>new Promise((resolve,reject)=>{
  started.push(runWorkspace(options,()=>new Promise(done=>{exits[n]=done;resolve();})).catch(reject));
 }));
 await Promise.all(pending);
 const signal=new AbortController();
 try{
  await assert.rejects(runWorkspace({...options,signal:signal.signal,onProgress:async e=>{
   if(e.phase==='local-waiting')signal.abort();
  }},()=>assert.fail('no third slot')),{name:'AbortError'});
 }finally{for(const exit of exits)exit();await Promise.all(started);}
 assert.equal(await runWorkspace(options,async()=>42),42);
 assert.deepEqual(await readdir(dataDir),['report-work-slots']);
});
