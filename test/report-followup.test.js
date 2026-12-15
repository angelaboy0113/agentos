import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {createEnvironmentTools} from '../src/runner/environment-tools.js';
import {bindReattachedReports,deliveredReportInputs,boundReportInput} from '../src/shared/report-followup.js';
import {reportCsv,projectReport,reviseReportFile,inspectRevision} from '../src/shared/report-revision.js';
import {inspectReport,reportReviewEvidence} from '../src/shared/report-inspection.js';
import {recordReportFiles,assessReportDelivery,recordReportReview} from '../src/shared/report-acceptance.js';
import {reportFile} from '../src/shared/report-files.js';
import {reportLineage} from '../src/shared/report-lineage.js';
import {checkEnumSources} from '../src/shared/report-enum.js';
import {downloadAttachments,taskInputNotice} from '../src/runner/codex-executor.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
import {createControlPlane} from '../src/control-plane/server.js';
import {pruneHistory} from '../src/shared/retention.js';

async function fixture(t,projectId='one',profile='bot',environment='prd',notes=['第一行\n"引号"','','重复金额']){
 const root=await mkdtemp(path.join(os.tmpdir(),'report-followup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const id='JOB-original',d=new ReportDatasets({maxRows:'all',directory:path.join(root,'exports',id),scope:'synthetic',originalQuestion:'全部对象金额'});
 const rows=[{id:'00001',amount:'9007199254740993.01',note:notes[0]},{id:'00002',amount:'0.10',note:notes[1]},{id:'00003',amount:'0.10',note:notes[2]}];
 const get=async name=>d.collect({sql:'SELECT '+name,params:[],columns:['id','amount','note'],numericColumns:['amount']},async()=>[rows]);
 const source=await get('detail'),reference=await get('independent');
 const draft=await d.compose({sources:[{name:'s1',datasetRef:source.datasetRef,keyColumn:'id'}],columns:[{label:'编号',value:{op:'key'}},{label:'金额',value:{op:'field',source:'s1',column:'amount'}},{label:'说明',value:{op:'field',source:'s1',column:'note'}}]});
 const final=await d.finalize({datasetRef:draft.datasetRef,requirement:'全部对象金额',expectedColumns:draft.columns,scopeEvidence:'完整合成对象',populationRef:source.datasetRef,populationKey:'id',columnRules:draft.columns.map(label=>({label,definition:'完整原始值',evidence:'合成来源'})),checks:[{source:'s1',column:'amount',referenceRef:reference.datasetRef,referenceColumn:'amount',evidence:'独立合成聚合'}]});
 const item={...final.exportFile,sourceJobId:id,questionGeneration:1},job={id,projectId,originProfile:profile,chatId:'group',questionId:'q',sourceEnvironment:environment,senderId:'u',status:'completed',instruction:'原文件',reportFiles:[item],reportReviews:{[item.id]:{status:'accepted',verificationHash:item.verificationHash}},result:{outcome:'ready'},taskIntent:'analysis'};
 const state={jobs:[job],questions:{q:{id:'q',projectId,profile,chatId:'group',senderId:'u',generation:1,messageId:'origin'}},reportDeliveries:{[id+':'+item.id]:{sourceJobId:id,item,messageId:'file-delivered',questionId:'q',deliveredAt:'2026-01-02T00:00:00Z'}}};
 const actor={id:'turn',questionId:'q',projectId,profile,chatId:'group',senderId:'u',attachments:[]};
 return {root,state,actor,job,item,rows};
}

test('delivered CSV survives next-generation followup, actual runner download and restart, not just prior reply text',async t=>{
 const f=await fixture(t);f.state.questions.q.generation=2;
 const {inputs}=await deliveredReportInputs(f.state,f.actor,'one',f.root);assert.equal(inputs.length,1);
 const next={...f.job,id:'JOB-followup',reportFiles:[],attachments:inputs};
 const config={serverUrl:'http://controller.invalid',runnerToken:'synthetic'},fetchInput=async()=>new Response(await readFile((await boundReportInput({read:async()=>f.state},next,inputs[0],f.root)).file));
 const files=await downloadAttachments(next,config,path.join(f.root,'runner'),{fetchInput});
 assert.deepEqual(reportCsv(await readFile(files[0].path)).rows.map(r=>r[0]),['00001','00002','00003']);
 assert.match(taskInputNotice(files),/delivered-report|originalDelivery/);
 const restored=await downloadAttachments(JSON.parse(JSON.stringify(next)),config,path.join(f.root,'runner'),{fetchInput:()=>{throw Error('should reuse verified input');}});assert.equal(restored[0].cached,true);
});

test('scope and receipts reject other system, bot, group, unrelated thread and private requester, while public same-thread member can read',async t=>{
 const f=await fixture(t);
 for(const change of [{profile:'other'},{chatId:'other'},{questionId:'unrelated'}])assert.equal((await deliveredReportInputs(f.state,{...f.actor,...change},'one',f.root)).inputs.length,0);
 assert.equal((await deliveredReportInputs(f.state,f.actor,'two',f.root)).inputs.length,0);
 assert.equal((await deliveredReportInputs(f.state,{...f.actor,senderId:'other'},'one',f.root)).inputs.length,1);
 f.job.visibility='requester';f.state.questions.q.visibility='requester';
 assert.equal((await deliveredReportInputs(f.state,{...f.actor,visibility:'requester',senderId:'other'},'one',f.root)).inputs.length,0);
 assert.equal((await deliveredReportInputs(f.state,{...f.actor,visibility:'requester'},'one',f.root)).inputs.length,1);
 delete f.state.reportDeliveries[Object.keys(f.state.reportDeliveries)[0]].messageId;
 assert.equal((await deliveredReportInputs(f.state,{...f.actor,visibility:'requester'},'one',f.root)).inputs.length,0);
});

test('reattached verified CSV matches by bytes across threads only in the same public assistant and group',async t=>{
 const f=await fixture(t),store={read:async()=>f.state},turn={...f.actor,questionId:'new-question'};
 Object.values(f.state.reportDeliveries)[0].destination={profile:'bot'};
 const upload={id:'attached-current',type:'file',path:path.join(f.root,'reattached.csv')};
 await writeFile(upload.path,(await reportFile(f.root,f.job.id,f.item)).content);
 const bind=(actor=turn)=>bindReattachedReports(store,actor,actor.projectId,f.root,[upload]);
 const [bound]=await bind();
 assert.equal(bound.id,upload.id);
 assert.equal(bound.source?.uploadedCopy,true);
 assert.equal(bound.source.report.id,f.item.id);
 const {file}=await boundReportInput(store,{...f.job,questionId:turn.questionId},bound,f.root);
 assert.deepEqual(await readFile(file),await readFile(upload.path));
 for(const changes of [{profile:'other'},{chatId:'other'},{projectId:'other'}])assert.deepEqual(await bind({...turn,...changes}),[upload]);
 f.state.questions.q.visibility='requester';
 assert.deepEqual(await bind(),[upload]);
 f.state.questions.q.visibility=null;
 await writeFile(upload.path,'new text');
 assert.deepEqual(await bind(),[upload]);
 await assert.rejects(boundReportInput(store,{...f.job,questionId:turn.questionId},bound,f.root),/摘要/);
});

test('real conversation intake exposes generated files even without any uploaded attachment/history; selected file enters followup job',async t=>{
 const f=await fixture(t),app=await createControlPlane({dataDir:f.root,storeFile:path.join(f.root,'state.json'),projects:{projects:{one:{repoPath:f.root,analysisSourceMode:'isolated',analysisEnvironments:{prd:{repositories:[]}}}},chatProjectMap:{group:'one'}},agents:{agents:{developer:{profile:'bot'}}},feishuClient:{enabled:false},conversationResponder:async()=>{throw Error('no model invoked');}});
 t.after(()=>app.conversations.stop());await app.store.transact(s=>Object.assign(s,f.state,{conversations:[{...f.actor,role:'developer',content:'把上面的文件只保留编号和金额，输出 XLSX',status:'queued'}]}));
 const turn={...f.actor,role:'developer',content:'把上面的文件只保留编号和金额，输出 XLSX'};
 const input=await app.conversations.buildInput(turn);assert.equal(input.deliveredFiles.files.length,1);assert.equal(input.attachments.length,1);
 if(process.env.AGENTOS_FOLLOWUP_MODEL_TEST==='1'){
  const {CodexConversationEngine}=await import('../src/control-plane/codex-conversation.js');
  const engine=new CodexConversationEngine({dataDir:path.join(f.root,'model-test')});
  try{const selected=await engine.decide(input,{sessionKey:'synthetic-file-followup'});assert.equal(selected.action,'create_task');assert.equal(selected.intent,'analysis');assert.ok(selected.attachmentIds.includes(input.attachments[0].id));console.log('Real model selected original file: '+JSON.stringify({action:selected.action,intent:selected.intent,attachmentCount:selected.attachmentIds.length,timing:selected.timing}));}finally{await engine.close();}
 }
 const decision={action:'create_task',intent:'analysis',instruction:'读取已交付文件；保留编号和金额',attachmentIds:[input.attachments[0].id],sourceEnvironment:'',requiresSourceInspection:false,reply:'',jobId:''};
 const outcome=await app.conversations.apply({...turn,decision,attachmentPool:input.attachments});
 const created=await app.store.getJob(outcome.jobId);assert.equal(created.attachments[0].source.kind,'delivered-report');assert.equal(created.sourceEnvironment,'prd');assert.equal(created.documentOnly,true);
});

test('modify actual delivered CSV, independently inspect every output cell, deliver revised version with retry and follow up again',async t=>{
 const f=await fixture(t),attachment=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0];
 const job={...f.job,id:'JOB-revised',stage:'developer',reportFiles:[],reportReviews:{},attachments:[attachment]};
 const tools=await createEnvironmentTools({kind:'mysql',projectId:'one',tier:'prd',database:'synthetic'}, {mode:'investigate',tables:[],exportMaxRows:'all',maxRows:20,timeoutMs:1000}, {}, {dataDir:f.root,exportDirectory:path.join(f.root,'exports',job.id),reportJob:job,readTaskInput:async()=>readFile((await boundReportInput({read:async()=>f.state},job,attachment,f.root)).file),connect:()=>{throw Error('no database query allowed');}});
 t.after(()=>tools.close());assert.ok(tools.spec.some(x=>x.tool==='revise_report_file'));
 const revised=await tools.run('revise_report_file',{attachmentId:attachment.id,requirement:'保留前两列，金额改名为原金额，只要00001',columns:[{from:'编号',label:'编号'},{from:'金额',label:'原金额'}],filters:[{column:'编号',op:'eq',value:'00001'}]});
 recordReportFiles(job,[revised.exportFile],1);job.reportEvidence=await reportReviewEvidence(f.root,job);
 const review=assessReportDelivery(job,{outcome:'ready',summary:'原用户所需两列与指定对象逐格核对通过',handoffGate:{passed:true},reportAssessment:{fileId:revised.exportFile.id,decision:'deliver',coverage:'complete',issues:[]},investigation:{status:'complete',goals:[{id:'original-question',required:true,status:'verified',evidence:'原文件完整读取，按用户选择两列和00001生成新版本'}]}});
 assert.equal(review.outcome,'ready');recordReportReview(job,review);assert.equal(job.reportReviews[revised.exportFile.id].status,'accepted');
 const inspected=await inspectReport(f.root,job,{fileId:revised.exportFile.id,section:'rows',limit:20});assert.deepEqual(inspected.headers,['编号','原金额']);assert.deepEqual(inspected.items[0].values,['00001','9007199254740993.01']);assert.equal(inspected.calculationAudit.status,'passed');
 assert.equal(reportCsv((await reportFile(f.root,f.job.id,f.item)).content).rows.length,3);
 f.state.jobs.push(job);let attempt=0;const keys=[];
 const delivery=new ReportDelivery({store:{read:async()=>structuredClone(f.state),transact:async fn=>fn(f.state)},config:{dataDir:f.root},feishu:{replyFile:async(message,file,options)=>{assert.equal(message,'origin');assert.deepEqual(reportCsv(await readFile(file)).headers,['编号','原金额']);keys.push(options.idempotencyKey);if(!attempt++)throw Error('temporary network');return {data:{message_id:'revised-delivered'}};}}});
 await delivery.enqueue(job);const key=job.id+':'+revised.exportFile.id;f.state.reportDeliveries[key].retryAt=0;await delivery.retry();await delivery.close();assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(f.state.reportDeliveries[key].messageId,'revised-delivered');
 const next=(await deliveredReportInputs(JSON.parse(JSON.stringify(f.state)),f.actor,'one',f.root)).inputs;assert.equal(next.length,2);
 const second=await reviseReportFile(f.root,{...job,id:'JOB-second'},next.at(-1),{attachmentId:next.at(-1).id,requirement:'改标题',columns:[{from:'编号',label:'经销商编号'},{from:'原金额',label:'金额'}]});
 assert.equal((await inspectReport(f.root,{id:'JOB-second',reportFiles:[second.exportFile]},{fileId:second.exportFile.id})).calculationAudit.status,'passed');
});

test('verified CSV timestamp revision preserves all other values and replays from source',async t=>{
 const time=['2026-11-30T16:01:02.999Z','','2024-02-29T00:05:06+01:00'];
 const f=await fixture(t,'one','bot','prd',time);
 const [attachment]=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs;
 const job={...f.job,id:'JOB-timestamps',reportFiles:[],attachments:[attachment]};
 const tools=await createEnvironmentTools({kind:'mysql',projectId:'one',tier:'prd',database:'synthetic'},
  {mode:'investigate',tables:[],exportMaxRows:'all',maxRows:20,timeoutMs:1000},{},
  {dataDir:f.root,exportDirectory:path.join(f.root,'exports',job.id),reportJob:job,
   readTaskInput:async()=>readFile((await boundReportInput({read:async()=>f.state},job,attachment,f.root)).file),
   connect:()=>{throw Error('no database query allowed');}});
 t.after(()=>tools.close());
 const format={kind:'datetime',timeZone:'Asia/Shanghai',pattern:'YYYY-MM-DD HH:mm:ss'};
 const args={attachmentId:attachment.id,requirement:'把时间换成北京时间',
  columns:[{from:'编号',label:'编号'},{from:'金额',label:'金额'},{from:'说明',label:'处理时间',format}]};
 const result=await tools.run('revise_report_file',args);
 assert.equal(result.revision.version,4);
 const inspected=await inspectReport(f.root,{...job,reportFiles:[result.exportFile]},{fileId:result.exportFile.id,section:'rows'});
 assert.deepEqual(inspected.items.map(x=>x.values),[
  ['00001','9007199254740993.01','2026-12-01 00:01:02'],
  ['00002','0.10',''],
  ['00003','0.10','2024-02-29 07:05:06']
 ]);
 assert.deepEqual(reportCsv((await reportFile(f.root,f.job.id,f.item)).content).rows.map(row=>row[2]),time);
});

test('CSV timestamp formatting rejects ambiguous dates and supports explicit time-only and DST output',()=>{
 const format={kind:'datetime',timeZone:'America/New_York',pattern:'HH:mm:ss'};
 const run=(values,override={})=>projectReport({headers:['完成时间'],rows:values.map(value=>[value])},
  {requirement:'只显示时分秒',columns:[{from:'完成时间',label:'完成时间',format:{...format,...override}}]});
 assert.deepEqual(run(['2026-03-08T06:59:59Z','2026-03-08T07:00:00Z','']).rows,[['01:59:59'],['03:00:00'],['']]);
 for(const value of ['2026-02-29T00:00:00Z','2026-11-30T00:00:00','2026-11-30T00:00:00-00:00','2026-11-30T24:00:00Z']){
  assert.throws(()=>run([value]),/无效或时区不明确/);
 }
 assert.throws(()=>run(['2026-03-08T06:59:59+01:00'],{inputTimeZone:'UTC'}),/无效或时区不明确/);
 assert.throws(()=>run([''],{timeZone:'Invalid/Zone'}),/目标时区无效/);
});

test('malformed/linked/missing files retain explicit failure; revisions cannot mutate amounts, change environment, use paths or forged references',async t=>{
 const f=await fixture(t),a=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0],job={...f.job,id:'JOB-next',attachments:[a]};
 await assert.rejects(reviseReportFile(f.root,{...job,sourceEnvironment:'sit'},a,{attachmentId:a.id,requirement:'改表头'}),/环境/);
 await assert.rejects(boundReportInput({read:async()=>f.state},job,{...a,source:{...a.source,sourceJobId:'foreign'}},f.root),/不再属于/);
 const parsed=reportCsv((await reportFile(f.root,f.job.id,f.item)).content);
 for(const args of [{requirement:'改值',script:'x'},{requirement:'改值',columns:[{from:'不存在',label:'金额'}]},{requirement:'筛选',filters:[{column:'金额',op:'gt',value:1}]}])assert.throws(()=>projectReport(parsed,args));
 for(const bad of ['"a"x\r\n','"a","a"\r\n','"a"\r\n"broken','"a","b"\r\n"1"\r\n'])assert.throws(()=>reportCsv(Buffer.from(bad)));
 await writeFile(a.path,'corrupt');let state=await deliveredReportInputs(f.state,f.actor,'one',f.root);assert.equal(state.inputs.length,0);assert.equal(state.unavailable.length,1);
 await rm(a.path);await symlink('/etc/hosts',a.path);state=await deliveredReportInputs(f.state,f.actor,'one',f.root);assert.equal(state.inputs.length,0);assert.equal(state.unavailable.length,1);
});

test('parallel projects/environments keep filenames, source evidence and revisions separate',async t=>{
 await Promise.all([['one','bot-one','prd'],['two','bot-two','sit']].map(async ([project,profile,environment])=>{
  const f=await fixture(t,project,profile,environment),a=(await deliveredReportInputs(f.state,f.actor,project,f.root)).inputs[0];
  const revision=await reviseReportFile(f.root,{...f.job,id:'JOB-next'},a,{attachmentId:a.id,requirement:'重排',orderBy:[{column:'编号',direction:'desc'}]});
  const verified=await inspectReport(f.root,{id:'JOB-next',reportFiles:[revision.exportFile]},{fileId:revision.exportFile.id,section:'rows',limit:20});assert.equal(verified.items[0].values[0],'00003');assert.equal(verified.items.length,3);
 }));
});

test('real controller attachment endpoint serves the bound file, enforces runner authentication and rechecks revocation',async t=>{
 const f=await fixture(t),a=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0];
 const app=await createControlPlane({dataDir:f.root,storeFile:path.join(f.root,'http.json'),runnerToken:'synthetic-runner',projects:{projects:{one:{}},chatProjectMap:{}},agents:{agents:{}},feishuClient:{enabled:false},conversationResponder:async()=>{throw Error('no model');}});
 const job={...f.job,id:'JOB-next',attachments:[{...a,path:'/etc/hosts'}]};
 await app.store.transact(s=>Object.assign(s,f.state,{jobs:[f.job,job]}));
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));t.after(async()=>{await app.conversations.stop();app.server.closeAllConnections();await new Promise(r=>app.server.close(r));});
 const url='http://127.0.0.1:'+app.server.address().port+'/api/v1/jobs/'+job.id+'/attachments/'+a.id;
 assert.equal((await fetch(url)).status,401);
 const response=await fetch(url,{headers:{authorization:'Bearer synthetic-runner'}});assert.equal(response.status,200);
 assert.deepEqual(reportCsv(Buffer.from(await response.arrayBuffer())).rows.map(r=>r[0]),['00001','00002','00003']);
 await app.store.transact(s=>{s.jobs.find(j=>j.id===job.id).originProfile='foreign';});
 assert.notEqual((await fetch(url,{headers:{authorization:'Bearer synthetic-runner'}})).status,200);
});

test('retention preserves original file evidence while a new task references it, then expires the whole closed dependency graph',async t=>{
 const f=await fixture(t),a=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0],old='2020-01-01T00:00:00Z';
 f.job.createdAt=old;f.job.updatedAt=old;f.state.questions.q.createdAt=old;
 const next={...f.job,id:'JOB-next',questionId:'next',status:'running',attachments:[a],reportFiles:[],createdAt:old,updatedAt:old};
 f.state.jobs.push(next);f.state.questions.next={...f.state.questions.q,id:'next',createdAt:old};
 const cutoff=Date.parse('2026-01-01');assert.equal(pruneHistory(f.state,cutoff).removed.size,0);
 next.status='completed';assert.ok(pruneHistory(f.state,cutoff).removed.has(f.job.id));
});

test('explicit text annotation columns preserve original exact cells, multiline quotes, order and large integer strings',()=>{const input={headers:['编号','金额'],rows:[['0001','9007199254740993.01'],['0002','0.10']]},args={requirement:'末尾新增验收标记，固定文字只读自测',columns:[{from:'编号',label:'编号'},{from:'金额',label:'金额'},{kind:'annotation',label:'验收标记',constant:'只读自测'}]};const out=projectReport(input,args);assert.deepEqual(out.rows.map(r=>r.slice(0,2)),input.rows);assert.deepEqual(out.rows.map(r=>r[2]),['只读自测','只读自测']);assert.deepEqual(input.headers,['编号','金额']);for(const c of [{kind:'annotation',label:'金额',constant:'0'},{kind:'annotation',label:'验收标记',constant:'=1+1'},{kind:'annotation',from:'编号',label:'验收标记',constant:'只读自测'}])assert.throws(()=>projectReport(input,{...args,columns:[c]}));});
test('actual delivered file annotation binds original user literal, version3 replays every cell and no database is needed',async t=>{const f=await fixture(t),attachment=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0],request='原文件所有列保持，末尾新增验收标记，每行填只读自测',job={...f.job,id:'JOB-annotation',originalQuestion:request},args={attachmentId:attachment.id,requirement:request,columns:[...['编号','金额','说明'].map(from=>({from,label:from})),{kind:'annotation',label:'验收标记',constant:'只读自测'}]};const revised=await reviseReportFile(f.root,job,attachment,args);assert.equal(revised.revision.version,3);const checked=await inspectReport(f.root,{id:job.id,reportFiles:[revised.exportFile]},{fileId:revised.exportFile.id});assert.equal(checked.calculationAudit.checkedCells,12);const bytes=await readFile(path.join(f.root,'exports',job.id,revised.exportFile.filename)),csv=reportCsv(bytes);assert.deepEqual(csv.rows.map(r=>r.slice(0,3)),f.rows.map(r=>[r.id,r.amount,r.note]));assert.ok(csv.rows.every(r=>r.at(-1)==='只读自测'));await assert.rejects(reviseReportFile(f.root,{...job,id:'JOB-not-authorized',originalQuestion:'只保留原文件'},attachment,args),/原始用户/);});

test('verified delivered input report permits pending tool continuation, never pretends to be new output or crosses scope',async t=>{const{validateHandoff}=await import('../src/runner/harness.js');const f=await fixture(t),attachment=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs[0],job={...f.job,id:'JOB-input-proof',reportFiles:[],attachments:[attachment],stage:'developer',tabularDelivery:true},result={outcome:'needs_clarification',handoff:{artifacts:[{kind:'report',path:f.item.id}],checks:[{id:'input',required:true,status:'passed',evidence:'实际输入已核验'}],risks:['新文件尚待生成'],returnTo:'none'}};const gate=await validateHandoff(job,result,f.root,{dataDir:f.root});assert.deepEqual(gate.issues,[]);assert.equal(gate.verifiedArtifacts[0].kind,'report-input');assert.ok((await validateHandoff(job,{...result,outcome:'ready'},f.root,{dataDir:f.root})).issues.some(i=>i.includes('仅是输入')));for(const change of [{projectId:'other'},{originProfile:'other'},{sourceEnvironment:'uat'},{chatId:'other'}])assert.ok((await validateHandoff({...job,...change},result,f.root,{dataDir:f.root})).issues.length);});
test('annotation-only operation defaults to appending after all original columns, not projecting them away',()=>{const input={headers:['客户','金额'],rows:[['001','9007199254740993.01']]},args={requirement:'追加验收标记只读自测',annotations:[{label:'验收标记',constant:'只读自测'}]};const out=projectReport(input,args);assert.deepEqual(out.headers,['客户','金额','验收标记']);assert.deepEqual(out.rows,[['001','9007199254740993.01','只读自测']]);assert.deepEqual(projectReport(input,out.recipe),out);});

const labelRule=(shape,entries)=>({kind:'enum',shape,evidence:'任务环境的字典定义与版本号',entries:entries.map(([code,label])=>({code,label}))});
test('CSV display revision keeps ordered multi-value labels, precise totals and source bindings, with no empty duplicate registration',async t=>{
 const values=['["B","A","A",null]','[null]','[]'];
 const f=await fixture(t,'two','ops','sit',values);
 const [attachment]=(await deliveredReportInputs(f.state,f.actor,'two',f.root)).inputs;
 const job={...f.job,id:'JOB-labels',reportFiles:[],attachments:[attachment]};
 const tools=await createEnvironmentTools({kind:'mysql',projectId:'two',tier:'sit',database:'synthetic'},
  {mode:'investigate',tables:[],exportMaxRows:'all',maxRows:20,timeoutMs:1000},{},
  {dataDir:f.root,exportDirectory:path.join(f.root,'exports',job.id),reportJob:job,
   readTaskInput:async()=>readFile((await boundReportInput({read:async()=>f.state},job,attachment,f.root)).file),
   connect:()=>{throw Error('must not query');}});
 t.after(()=>tools.close());
 const args={attachmentId:attachment.id,requirement:'显示中文说明'};
 const same=await tools.run('revise_report_file',args);
 assert.equal(same.changed,false);
 assert.equal(same.exportFile,undefined);
 assert.match(same.note,/enum/);
 const renamed=await reviseReportFile(f.root,{...job,currentQuestion:'文件名改为巡查明细.csv'},attachment,{...args,requirement:'仅改文件名'});
 assert.equal(renamed.changed,false);
 assert.equal(renamed.exportFile.sha256,attachment.source.sha256);
 const format=labelRule('json_array',[['A','待确认'],['B','已登记']]);
 const columns=[{from:'编号',label:'编号'},{from:'金额',label:'原金额'},{from:'说明',label:'说明',format}];
 await assert.rejects(reviseReportFile(f.root,{...job,sourceEnvironment:'prd'},attachment,{...args,columns}),/环境/);
 const result=await tools.run('revise_report_file',{...args,columns});
 assert.equal(result.revision.version,5);
 assert.match(tools.spec.find(tool=>tool.tool==='revise_report_file').description,/json_array/);
 const reopened={...job,reportFiles:[result.exportFile]},fileId=result.exportFile.id;
 const view=await inspectReport(f.root,reopened,{fileId,section:'rows'});
 assert.deepEqual(view.items.map(x=>x.values),[
  ['00001','9007199254740993.01','["已登记","待确认","待确认",null]'],['00002','0.10','[null]'],['00003','0.10','[]']]);
 assert.equal(view.calculationAudit.checkedCells,9);
 assert.equal(view.calculationAudit.enumMappings[0].mappedValues,3);
 assert.equal(view.calculationAudit.enumMappings[0].changedCells,1);
 assert.equal(view.calculationAudit.enumMappings[0].nullItems,2);
 assert.deepEqual(reportCsv((await reportFile(f.root,f.job.id,f.item)).content).rows.map(r=>r[2]),values);
 const next={...attachment,source:{...attachment.source,sourceJobId:job.id,report:result.exportFile,sha256:result.exportFile.sha256}};
 const proof=await reportFile(f.root,job.id,result.exportFile,{includeReceipt:true});
 const lineage=await reportLineage(f.root,{...result.exportFile,sourceJobId:job.id},async x=>x);
 assert.equal(lineage.totalCount,2);
 assert.equal(JSON.parse(lineage.items[0].transformation)[0].enumMappings[0].mappedValues,3);
 await assert.rejects(checkEnumSources(f.root,proof.receipt,['原金额'],message=>{throw Error(message);}),/合计|计算/);
 const forged=structuredClone(proof.receipt);
 forged.revision.version=4;
 await assert.rejects(inspectRevision(f.root,job,result.exportFile,forged,{}),/版本/);
 forged.revision.version=5;
 forged.revision.enumMappings[0].changedCells++;
 await assert.rejects(inspectRevision(f.root,job,result.exportFile,forged,{}),/核验记录/);
 const second=await reviseReportFile(f.root,{...job,id:'later'},next,{...args,columns:[{from:'说明',label:'新名'}]});
 assert.equal((await inspectReport(f.root,{id:'later',reportFiles:[second.exportFile]},{fileId:second.exportFile.id})).calculationAudit.checkedRows,3);
 await writeFile(attachment.path,'source changed');
 await assert.rejects(inspectReport(f.root,reopened,{fileId}));
});

test('enum and time formats compose after exact raw filters, retaining unmodified cells and numeric string identity',()=>{
 const format=labelRule('scalar',[['01','在途'],['1','入库']]);
 const input={headers:['编号','节点','时间'],rows:[['00','1',''],['02','01','2027-01-01T16:00:00Z'],['01','',''],['03','unmapped','']]};
 const args={requirement:'节点转中文并按时区显示',columns:[{from:'编号',label:'编号'},{from:'节点',label:'阶段',format},
  {from:'时间',label:'时间',format:{kind:'datetime',timeZone:'Asia/Shanghai',pattern:'HH:mm:ss'}}],
  filters:[{column:'编号',op:'ne',value:'03'}],orderBy:[{column:'编号',direction:'asc'}]};
 assert.deepEqual(projectReport(input,args).rows,[['00','入库',''],['01','',''],['02','在途','00:00:00']]);
 assert.throws(()=>projectReport(input,args,{typed:true}),/CSV/);
 const invalid={...args,filters:[]};
 assert.throws(()=>projectReport(input,invalid),e=>e.code==='REPORT_INPUT'&&e.message.includes('节点')&&!e.message.includes('unmapped'));
});

test('enum revision never guesses unknown values, accepts duplicate label text, rejects duplicate codes, malformed JSON and unsafe labels',()=>{
 const entries=[['A','申请中'],['B','申请中'],['1','已完成']];
 const run=(value,format=labelRule('json_array',entries))=>projectReport({headers:['流程'],rows:[[value]]},
  {requirement:'显示流程',columns:[{from:'流程',label:'节点',format}]}).rows[0][0];
 assert.equal(run('[1,"A","B","",null]'),'["已完成","申请中","申请中","",null]');
 assert.equal(run(''),'');
 assert.equal(run('[9007199254740993]',labelRule('json_array',[['9007199254740993','已确认']])),'["已确认"]');
 for(const bad of ['[1.00000000000000001]','[1e0]','["missing"]','[{}]','[true]','[[]]','A','null','"[1]"','["A",]','{"A":"B"}']){
  assert.throws(()=>run(bad),e=>e.code==='REPORT_INPUT');
 }
 for(const bad of [[],[['','空']],[[1,'完成']],[['A','完成'],['A','重复']],[['A',' =formula()']],[['A','+test']],[['A','123']],[['A','a\nb']],[['A','']],[['A','A']]]){
  assert.throws(()=>run('',labelRule('scalar',bad)),e=>e.code==='REPORT_INPUT');
 }
 for(const bad of [{evidence:' '},{shape:'guess'},{fallback:'未知'},{entries:[{code:'A',label:'待办',other:true}]}]){
  assert.throws(()=>run('',{...labelRule('scalar',entries),...bad}),e=>e.code==='REPORT_INPUT');
 }
});

test('only the reviewed label revision enters the original thread outbox after a blocked attempt and repeated callbacks',async t=>{
 const f=await fixture(t,'one','bot','prd',['A','P','']);
 const [attachment]=(await deliveredReportInputs(f.state,f.actor,'one',f.root)).inputs;
 const job={...f.job,id:'JOB-label-review',stage:'developer',status:'running',reportFiles:[],reportReviews:{},attachments:[attachment]};
 const args={attachmentId:attachment.id,requirement:'把代码显示为中文'};
 const earlier=await reviseReportFile(f.root,job,attachment,{...args,columns:[{from:'说明',label:'代码'}]});
 recordReportFiles(job,[earlier.exportFile],1);
 const file=await reviseReportFile(f.root,job,attachment,{...args,columns:[{from:'说明',label:'说明',format:labelRule('scalar',[['A','已通过'],['P','待审']])}]});
 recordReportFiles(job,[file.exportFile],1);
 job.reportEvidence=await reportReviewEvidence(f.root,job);
 const review=assessReportDelivery(job,{outcome:'ready',summary:'原列按字典核对通过',handoffGate:{passed:true},
  reportAssessment:{fileId:file.exportFile.id,decision:'deliver',coverage:'complete',issues:[]},
  investigation:{status:'complete',goals:[{id:'original-question',required:true,status:'verified',evidence:'字典、空值和行序均核对'}]}});
 assert.equal(review.outcome,'ready');
 f.state.jobs.push(job);job.status='completed';job.result=review;
 const sent=[];
 const delivery=new ReportDelivery({store:{read:async()=>structuredClone(f.state),transact:async fn=>fn(f.state)},config:{dataDir:f.root},
  feishu:{replyFile:async(message,payload)=>{sent.push({message,rows:reportCsv(await readFile(payload)).rows});return {data:{message_id:'only-labels'}};}}});
 t.after(()=>delivery.close());
 await delivery.enqueue(job);
 assert.equal(sent.length,0);
 recordReportReview(job,review);
 assert.equal(job.reportReviews[file.exportFile.id].status,'accepted');
 await delivery.enqueue(job);await delivery.enqueue(job);await delivery.retry();
 assert.deepEqual(sent,[{message:'origin',rows:[['已通过'],['待审'],['']]}]);
 assert.equal(f.state.reportDeliveries[job.id+':'+earlier.exportFile.id],undefined);
});
