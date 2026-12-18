import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {TaskDatasetStore} from '../src/runner/task-dataset-store.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {datasetHash} from '../src/shared/dataset-json.js';

const job={id:'JOB-local',projectId:'project',sourceEnvironment:'prd',originProfile:'sales',questionId:'question',questionGeneration:2,originMessageId:'source',chatId:'chat',senderId:'sender'};
const reportArgs=(ref,rowOrder='source')=>({sources:[{name:'s1',datasetRef:ref,keyColumn:'id'}],columns:[
 {label:'编号',value:{op:'key'}},
 {label:'区间',value:{op:'concat',args:[{op:'field',source:'s1',column:'start'},{op:'constant',value:' 至 '},{op:'field',source:'s1',column:'end'}]}}
],rowOrder});
const verify=(ref,draft)=>({datasetRef:draft.datasetRef,populationRef:ref,populationKey:'id',expectedColumns:draft.columns,requirement:'按明细原始粒度导出',scopeEvidence:'已按原始数据覆盖主键',columnRules:draft.columns.map(label=>({label,definition:'明细原始字段',evidence:'原表字段定义与明细'})),checks:[]});
async function fixture(t,n=257){
 const root=await mkdtemp(path.join(os.tmpdir(),'bounded-test-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'exports',job.id),scope='approved',events=[];
 const make=(opts={})=>new ReportDatasets({directory,scope,maxRows:'all',dataDir:root,reportJob:job,forceExternal:true,onProgress:async p=>events.push(p),...opts});
 const storage=new TaskDatasetStore(directory,scope,{chunkBytes:1300,chunkThresholdBytes:512});
 const add=async (rows,name='items')=>{
 const ref='dataset-'+randomUUID();
 await storage.save(ref,{columns:Object.keys(rows[0]),rows,complete:true,numericColumns:[],queryHash:datasetHash(name),queryDefinition:{sql:'SELECT * FROM '+name,params:[]}},'snap','2024-03-01T01:02:03Z');
 return ref;
 };
 const rows=Array.from({length:n},(_,i)=>({id:['零','Z','0006','😀','\uE000','A\0Z','a"b','A\\','\uD800','A\n'][i]??'k'+(n-i),start:'2024-01-01',end:i%3?'2024-02-29':'2024-03-31'}));
 return {root,directory,storage,rows,make,add,ref:await add(rows),events};
}
test('disk work preserves JS key order, CSV escaping and coverage, reads indexed keys, and never materializes restored arrays',async t=>{
 const {root,make,storage,ref,rows,directory,events}=await fixture(t);
 for(const order of ['source','key']){
  const r=make(),draft=await r.compose(reportArgs(ref,order));
  const d=(await storage.manifest(draft.datasetRef)).d.data.reportDraft;
  assert.equal(d.keys,undefined);assert.equal(d.keyIndex.format,'keys-chunks-v1');assert.equal(d.keyIndex.rowCount,rows.length);
  const normal=make({forceExternal:false,reportJob:null});
  const other=await normal.compose(reportArgs(ref,order));
  assert.equal(other.draftFile.sha256,draft.draftFile.sha256);
  assert.equal(draft.dataHash,other.dataHash);
  const args=verify(ref,draft),final=await make().finalize(args);
  const audit=await inspectReport(root,{...job,reportFiles:[final.exportFile]},{fileId:final.exportFile.id,section:'rows',offset:1,limit:4});
  assert.equal(audit.calculationAudit.checkedCells,2*rows.length);
  const keys=rows.map(r=>r.id);if(order==='key')keys.sort();
  assert.deepEqual(audit.items.map(i=>i.key),keys.slice(1,5));
  const retry=await make().finalize(args);assert.deepEqual(retry.exportFile,final.exportFile);assert(retry.reused);
  await assert.rejects(make().finalize({...args,requirement:'更换验收口径'}),/已定稿|口径/);
  const part=path.join(directory,'datasets',d.keyIndex.parts[0].name),b=await readFile(part);b[4]^=1;await writeFile(part,b);
  await assert.rejects(make().finalize(args),/校验|摘要|核验/);
  await assert.rejects(inspectReport(root,{...job,reportFiles:[final.exportFile]},{fileId:final.exportFile.id}));
 }
 assert(events.some(e=>e.strategy==='external'&&e.phase==='local-complete'&&e.peakRssBytes>0&&e.readBytes>0));
 assert(!JSON.stringify(events).includes(rows[0].start));
});
test('large join and summary handle a hot key, nulls, source order, exact money and a derived comparison',async t=>{
 const {make,storage,ref,rows,add}=await fixture(t);
 const right=await add(Array.from({length:2048},(_,i)=>({rid:String(i),fk:rows[0].id,value:i%3?'0.000000000001':null,marker:String(i%7)})),'detail');
 const rel={datasetRef:ref,keyColumns:['id'],scopeEvidence:'by source key',joins:[{datasetRef:right,leftKeys:['id'],rightKeys:['fk'],rightRowKey:['rid'],relationship:'expand',empty:'error',unmatched:'keep',fields:['rid','value','marker'].map(column=>({column,as:column}))}]};
 const run=async external=>{
  const d=make({forceExternal:external,reportJob:null});
  const r=await d.relate(rel);
  const summary=await d.summarize({datasetRef:r.datasetRef,groupColumns:['id'],aggregates:[{op:'count',as:'n'},{op:'count_distinct',column:'rid',as:'distinct_n'},{op:'sum',column:'value',nulls:'zero',as:'total'},{op:'collect_text',column:'marker',as:'labels',distinct:true,nulls:'exclude',order:'asc',format:'join',separator:'|'}]});
  const diff=await d.compare({leftRef:ref,leftKey:'id',rightRef:summary.datasetRef,rightKey:'id'});
  assert.equal(diff.matchedCount,rows.length);assert.equal(diff.onlyLeftCount,0);
  return {diff,rows:(await storage.get(summary.datasetRef)).data.rows,audit:r.audit};
 };
 const a=await run(true),b=await run(false);
 assert.deepEqual(a,b);assert.equal(a.rows[0].total,'0.000000001365');
});
test('scoped pending reports are recoverable after a fresh phase, with no authority to send, and no reuse after file tamper or generation changes',async t=>{
 const {make,ref,directory}=await fixture(t);
 const draft=await make().compose(reportArgs(ref)),v=verify(ref,draft);
 const f=await make().finalize(v);
 const recovered=await make().recoverReports();
 assert.equal(recovered.length,1);assert.equal(recovered[0].id,f.exportFile.id);assert.equal(recovered[0].accepted,undefined);
 for(const k of ['questionGeneration','questionId','projectId','senderId','chatId','originProfile','sourceEnvironment','originMessageId']){
  const other=make({reportJob:{...job,[k]:k==='questionGeneration'?99:'another'}});
  assert.deepEqual(await other.recoverReports(),[]);
 }
 await assert.rejects(make({authorize:async()=>{throw Error('withdrawn');}}).recoverReports(),/withdrawn/);
 const p=path.join(directory,f.exportFile.filename),b=await readFile(p);b[b.length-3]^=1;await writeFile(p,b);
 assert.deepEqual(await make().recoverReports(),[]);
 await assert.rejects(make().finalize(v));
 assert(!(await readdir(directory)).some(n=>n.endsWith('.tmp')));
});

test('interrupted draft resumes only sealed completed partitions, keeps order, validates inputs, no half manifest',async t=>{
 const f=await fixture(t,25410),args=reportArgs(f.ref);
 let cancelled=false;
 const stop=f.make({authorize:async()=>{if(cancelled)throw Error('interrupted after checkpoint');},
  onProgress:async e=>{if(e.phase==='local-checkpoint'&&e.committed===2)cancelled=true;}});
 await assert.rejects(stop.compose(args),/interrupted after checkpoint/);
 assert.equal((await f.storage.list()).filter(d=>d.kind==='report_draft').length,0);
 const counters=f.events.length;
 const out=await f.make().compose(args);
 assert.equal(out.rowCount,25410);
 assert(f.events.slice(counters).some(e=>e.phase==='local-complete'&&e.resumed===2));
 const check=await f.make().finalize(verify(f.ref,out));
 assert.equal(check.coverage.rowCount,25410);
 const bytes=await readFile(path.join(f.directory,check.exportFile.filename),'utf8');
 assert(bytes.indexOf('"零"')<bytes.indexOf('"Z"'));
 const again=f.make({reportJob:{...job,questionGeneration:7}});
 f.events.length=0;
 const fresh=await again.compose(args);
 assert.notEqual(fresh.datasetRef,out.datasetRef);
 assert.equal(fresh.draftFile.sha256,out.draftFile.sha256);
 assert(!f.events.some(e=>e.resumed));
});
test('catalog and preview do not parse other blocks, full consumption rejects an unrelated damaged block',async t=>{
 const f=await fixture(t,701);
 const {d}=await f.storage.manifest(f.ref),part=path.join(f.directory,'datasets',d.storage.parts.at(-1).name);
 const bytes=await readFile(part);bytes[2]^=1;await writeFile(part,bytes);
 const r=f.make();
 const entries=await r.list();
 assert.equal(entries.datasets.length,1);
 assert.equal(entries.datasets[0].verification,'manifest_only');
 const page=await r.inspect({datasetRef:f.ref,limit:1,sections:['preview']});
 assert.equal(page.verification,'selected_blocks');
 assert.equal(page.preview[0].id,f.rows[0].id);
 await assert.rejects(r.inspect({datasetRef:f.ref,offset:700,limit:1}),/校验|摘要/);
 await assert.rejects(r.compose(reportArgs(f.ref)),/校验|摘要/);
});
test('fresh authorized tools recover a phase file for inspection without a database read; changed grants do not recover',async t=>{
 const f=await fixture(t),{createEnvironmentTools}=await import('../src/runner/environment-tools.js');
 const env={kind:'mysql',tier:'prd',name:'offline'};
 const scoped=new TaskDatasetStore(f.directory,datasetHash(env));
 const ref='dataset-'+randomUUID();
 await scoped.save(ref,{columns:['id','start','end'],rows:f.rows,complete:true,queryHash:datasetHash('local'),queryDefinition:{sql:'SELECT * FROM local',params:[]}},'snapshot');
 const o=f.make({scope:datasetHash(env)});
 const draft=await o.compose(reportArgs(ref)),file=(await o.finalize(verify(ref,draft))).exportFile;
 const tools=await createEnvironmentTools(env,{maxRows:10,exportMaxRows:'all',timeoutMs:1000},{},{reportJob:job,dataDir:f.root,exportDirectory:f.directory,authorize:async()=>{},mysql:()=>assert.fail('a recovery must not connect')});
 try{
  assert.equal((await tools.recoverReports())[0]?.fileId,file.id);
  const inspection=await tools.run('inspect_report',{fileId:file.id});
  assert.equal(inspection.recoveredForReview,true);
  assert.deepEqual(inspection.exportFile,file);
 }finally{await tools.close();}
 assert.deepEqual(await f.make({scope:'not-same'}).recoverReports(),[]);
});

test('an independent total changed on disk invalidates inspection and any retained local cache',async t=>{
 const f=await fixture(t,101),r=f.make();
 const base=await f.add(f.rows.map(({id})=>({id,fee:'0.01'})),'charges');
 const independent=await f.add([{total:'1.01'}],'control_total');
 const args={sources:[{datasetRef:base,name:'s1',keyColumn:'id'}],rowOrder:'source',
  columns:[{label:'编号',value:{op:'key'}},{label:'费用',value:{op:'field',source:'s1',column:'fee'},total:true}]};
 const d=await r.compose(args);
 const v={...verify(base,d),checks:[{source:'s1',column:'fee',referenceRef:independent,referenceColumn:'total',evidence:'独立金额查询'}]};
 const f1=await r.finalize(v);
 const inspect=()=>inspectReport(f.root,{...job,reportFiles:[f1.exportFile]},{fileId:f1.exportFile.id});
 assert.equal((await inspect()).status,'verified');
 const file=path.join(f.directory,'datasets',independent+'.json');
 const changed=(await readFile(file,'utf8')).replace('1.01','1.02');
 await writeFile(file,changed);
 await assert.rejects(inspect(),/校验|绑定|核验/);
 await assert.rejects(r.finalize(v),/校验|摘要|核验/);
 assert.deepEqual(await r.recoverReports(),[]);
});
test('lists appended on disk support slice to current end and cooperative digests',async()=>{
 const {rowList,runWorkspace}=await import('../src/shared/report-workspace.js');
 const {datasetJsonStatsCooperative}=await import('../src/shared/dataset-json.js');
 await runWorkspace({external:true,operation:'summary'},async()=>{
  const rows=rowList();rows.push({key:'a'});rows.push({key:'b'});
  assert.deepEqual(rows.slice(1),[{key:'b'}]);
  let yielded=0;
  for(let i=0;i<2500;i++)rows.push({key:String(i)});
  assert.equal((await datasetJsonStatsCooperative({rows},async()=>{yielded++;})).hash,datasetHash({rows:Array.from(rows)}));
  assert(yielded>0);
 });
});

test('oversized MySQL binding sets stop safely on saved data and streamed SQL, and release their only connection',async t=>{
 const {createEnvironmentTools}=await import('../src/runner/environment-tools.js');
 const {fingerprint}=await import('../src/shared/environment-access.js');
 const f=await fixture(t,1);
 const e={kind:'mysql',projectId:'demo',tier:'prd',database:'demo',host:'test',port:3306};
 const table='objects',scope=fingerprint(e);
 const ref='dataset-'+randomUUID(),storage=new TaskDatasetStore(f.directory,scope);
 function* all(){for(let n=0;n<65536;n++)yield {id:String(n)};}
 await storage.saveQueryRows(ref,all(),'cohort',()=>({rows:[],columns:['id'],complete:true}));
 let opened=0,closed=0,streamed=0,buffered=0;
 const tools=await createEnvironmentTools(e,{tables:[table],exportMaxRows:'all',maxRows:5,timeoutMs:1000},{},
  {exportDirectory:f.directory,dataDir:f.root,reportJob:job,mysql:{createConnection:async()=>{
   opened++;
   return {query:async()=>[[{grant:'GRANT SELECT ON demo.* TO reader'}]],execute:async s=>{
    if(s.sql.includes('information_schema'))return [[{table_name:table,column_name:'id',data_type:'varchar',engine:'InnoDB'}]];
    buffered++;return [[]];
   },streamBatches:async function*(){
    streamed++;let group=[];
    for(const row of all()){group.push(row);if(group.length===512){yield group;group=[];}}
   },destroy:()=>{closed++;},rollback:async()=>{}};
  }}});
 try{
  const tooLarge=e=>e.code==='VALUE_SET_TOO_LARGE';
  await assert.rejects(tools.run('collect_dataset_values',{datasetRef:ref,columns:['id'],nulls:'error'}),tooLarge);
  assert.equal(opened,0);
  await tools.run('schema',{table});
  await assert.rejects(tools.run('collect_values',{table,columns:['id']}),tooLarge);
  assert.equal(streamed,1);assert.equal(buffered,0);
  assert.equal(opened,closed);assert.equal(opened,2);
 }finally{await tools.close();}
});
test('local resume offers retained receipts without starting an automatic connection or sending',async()=>{
 const {investigateEnvironment,reportProgress}=await import('../src/runner/environment-investigator.js');
 const {planQuery}=await import('../src/shared/environment-access.js');
 const entry={projectId:'demo',kind:'mysql',tier:'prd',host:'fixture',port:3306,database:'fixture',credentialRef:'fixture',membersRead:true,ownerOpenIdsByProfile:{demo:[]},queries:{investigate:{mode:'investigate',reviewed:true,description:'Synthetic read',tables:['objects'],maxRows:20,timeoutMs:1000,parameters:[{name:'purpose',type:'string'}]}}};
 const cfg={version:1,environments:{demo:entry}};
 const plan=planQuery(cfg,{environmentId:'demo',queryId:'investigate',parameters:['Review result']},'demo',{profile:'demo',senderId:'owner'});
 for(const recovery of ['receipt','worker','fresh']){
  const calls=[];let first,round=0;
  const r=await investigateEnvironment(plan,async()=>{},{
   load:async()=>cfg,credential:async()=>({}),reportJob:{...job,executorRecovery:{reviewPending:recovery==='worker'}},
   tools:async()=>({spec:[{tool:'connection'},{tool:'list_datasets'},{tool:'inspect_dataset'}],
    recoverReports:async()=>recovery==='receipt'?[{fileId:'verified-local',rowCount:2}]:[],
    run:async tool=>{calls.push(tool);return {datasets:[]};},close:async()=>{}}),
   planner:async()=>({next:async input=>{first??=input.results;
    if(++round===1)return {tool:'inspect_dataset',arguments:'{}'};
    assert.equal(round,2);return {tool:'finish',arguments:'{}',complete:false,summary:'Review pending'};},close:async()=>{}})
  });
  assert.deepEqual(calls,recovery==='fresh'?['connection','list_datasets','inspect_dataset']:['list_datasets','inspect_dataset']);
  assert.equal(JSON.stringify(first).includes('verified-local'),recovery==='receipt');
  assert.equal(r.evidence.exportFiles?.length??0,0);
 }
 assert.match(reportProgress({phase:'local-running',operation:'inspect',resumed:3,peakRssBytes:1048576,readBytes:2097152,scratchBytes:1048576}),/复核文件.*2 MiB.*已复用 3 块/);
});

test('even a small pair of tables can expand into a large relation',async t=>{
 const {reportPlan}=await import('../src/runner/report-cost.js');
 const {storage,ref}=await fixture(t,3);
 for(const join of [{relationship:'expand'},{relationship:'lookup',split:{delimiters:[',']}}]){
  assert.equal((await reportPlan(storage,'relate',{datasetRef:ref,joins:[{datasetRef:ref,...join}]})).external,true);
 }
});
test('large legacy inline draft keys round trip across multibyte boundaries and detect later mutation',async t=>{
 const {readManifest}=await import('../src/runner/report-chunks.js');
 const {isSequence}=await import('../src/shared/report-sequence.js');
 const {lstat,open}=await import('node:fs/promises');
 const {root}=await fixture(t,3);
 const keys=Array.from({length:70000},(_,i)=>'组],\\"☃\n,'+'单号'.repeat(10)+i);
 const file=path.join(root,'legacy.json'),data={data:{reportDraft:{keys,columns:['旧版']},rows:[]}};
 await writeFile(file,JSON.stringify(data));
 const st=await lstat(file);assert(st.size>4*1024*1024);
 const read=await readManifest(file,st);
 assert(isSequence(read.data.reportDraft.keys));
 assert.equal(datasetHash(read),datasetHash(data));
 const writer=await open(file,'r+');
 try{await writer.write(Buffer.from([0]),0,1,st.size-110);}finally{await writer.close();}
 assert.throws(()=>datasetHash(read),/校验/);
});

test('a newer cache date cannot replace the original source read time',async t=>{
 const f=await fixture(t,5),reports=f.make({forceExternal:false});
 const saved=await reports.restore(f.ref);
 saved.readAt=new Date(Date.parse(saved.readAt)+300000).toISOString();
 await assert.rejects(reports.compose(reportArgs(f.ref)),/取数时间/);
 const clean=await f.make().restore(f.ref);
 assert.notEqual(clean.readAt,saved.readAt);
});
