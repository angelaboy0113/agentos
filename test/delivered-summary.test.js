import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,appendFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
import {reportFile} from '../src/shared/report-files.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {deliveredCsvDataset} from '../src/shared/report-append.js';

const rules=cols=>cols.map(label=>({label,definition:'按原文件核对',evidence:'合成样本可复算'}));
const field=(column,total=false)=>({label:column,value:{op:'field',source:'s1',column},total});
async function scenario(t,{swap=false,drop=false,second=false}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'verified-group-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const dir=id=>path.join(root,'exports',id),old='JOB-previous';
 const d=new ReportDatasets({maxRows:'all',directory:dir(old),scope:'test'});
 const rows=[['1','','','-0.125'],['2','A','a,1','9007199254740993.0001'],['3','A','a,1','0.0029'],['4','B','文\n本','0.125']];
 const columns=['id','team','area','amount'];
 const raw=await d.collect({sql:'SELECT synthetic',params:[],columns},async()=>[rows.map(r=>Object.fromEntries(r.map((v,i)=>[columns[i],v])))]);
 const original=await d.compose({sources:[{name:'s1',datasetRef:raw.datasetRef,keyColumn:'id'}],columns:columns.map(c=>field(c))});
 const {exportFile:file}=await d.finalize({datasetRef:original.datasetRef,requirement:'合成明细导出',scopeEvidence:'完整明细表',columnRules:rules(columns),expectedColumns:columns,populationRef:raw.datasetRef,populationKey:'id',checks:[]});
 const prev=await reportFile(root,old,file);
 const scope={originProfile:'test',projectId:'demo',chatId:'chat',sourceEnvironment:'sit'};
 const a={id:'input',source:{...scope,sourceJobId:old,report:file,kind:'delivered-report',deliveredAt:new Date().toISOString(),sha256:file.sha256}};
 const job={...scope,id:'JOB-followup',senderId:'operator',questionId:'q',questionGeneration:1,attachments:[a],currentQuestion:'请将上份文件按团队和区域汇总并保留英文表头'};
 const book=new ReportDatasets({reportJob:job,scope:'test',dataDir:root,directory:dir(job.id),maxRows:'all',originalQuestion:job.currentQuestion,forceExternal:true});
 async function build(extra){
  const data=deliveredCsvDataset(a,prev.content,{attachmentId:a.id,columns:columns.map((as,index)=>({index,as})).slice(extra?0:1)},job);
  if(swap)[data.rows[0].amount,data.rows[3].amount]=[data.rows[3].amount,data.rows[0].amount];
  if(drop)data.rows.pop();
  const {datasetRef}=await book.importInput(data);
  return book.summarize({datasetRef,groupColumns:['team','area'],aggregates:[{op:'sum',as:'sales',column:'amount',nulls:'error'},{op:'count',as:'n'},...(extra?[{op:'count_distinct',column:'id',as:'different'}]:[])]});
 }
 const summary=await build(false),base=second?await build(true):summary;
 const draft=await book.compose({sources:[{name:'s1',datasetRef:summary.datasetRef,keyColumn:'group_key'}],rowOrder:'source',columns:[field('team'),field('area'),field('sales',true),field('n',true)]});
 const args={datasetRef:draft.datasetRef,requirement:job.currentQuestion,scopeEvidence:'基于原附件全量汇总',expectedColumns:draft.columns,columnRules:rules(draft.columns),populationRef:base.datasetRef,populationKey:'group_key',checks:second?[{source:'s1',column:'sales',referenceRef:base.datasetRef,referenceColumn:'sales',referenceKey:'group_key',evidence:'同一附件原始金额逐组复算'}]:[]};
 return {root,book,args,job,a,prev};
}
test('delivered summary verifies every original group, signed decimals and empty dimensions',async t=>{
 const {root,book,args,job,prev}=await scenario(t);
 const f=await book.finalize(args);assert.deepEqual(f.totals.map(x=>x.total),['9007199254740993.003','4']);
 const item=f.exportFile;assert.equal(item.rowCount,3);
 const inspect=()=>inspectReport(root,{...job,reportFiles:[item]},{fileId:item.id});
 assert.equal((await inspect()).calculationAudit.checkedCells,12);
 await appendFile(prev.file,'x');
 await assert.rejects(inspect);
});
test('delivered summary accepts separate projections and rejects unrelated reference metrics',async t=>{
 const {book,args}=await scenario(t,{second:true});
 await assert.rejects(book.finalize({...args,checks:[{...args.checks[0],referenceColumn:'n'}]}),/基准分量/);
 assert.equal((await book.finalize(args)).coverage.rowCount,3);
});
test('delivered summary cannot prove itself by swapping amounts or dropping an original group',async t=>{
 for(const change of [{swap:true},{drop:true}]){
  const {book,args}=await scenario(t,change);
  await assert.rejects(book.finalize(args),/原文件逐组/);
 }
});
test('delivered summary requires a current matching scoped attachment and parent receipt',async t=>{
 const {book,args,a,job}=await scenario(t);
 for(const key of ['originProfile','projectId','chatId','sourceEnvironment']){
  const original=job[key];job[key]='another';await assert.rejects(book.finalize(args),/原交付/);job[key]=original;
 }
 a.source.report.verificationHash='1'.repeat(64);await assert.rejects(book.finalize(args));
});
test('delivered summary recovery rechecks the attachment and refuses a fresh database request',async t=>{
 const {book,args,job}=await scenario(t);
 const question=job.currentQuestion;
 job.currentQuestion='请从库重新取数，按原文件格式汇总最新数据';
 await assert.rejects(book.finalize(args),/当前查询/);
 job.currentQuestion=question;
 const {exportFile}=await book.finalize(args);
 assert.deepEqual((await book.recoverReports()).map(f=>f.id),[exportFile.id]);
 job.attachments=[];
 assert.deepEqual(await book.recoverReports(),[]);
});

test('verified followup outbox binds the exact prior filename, honors explicit names and freezes retries',async t=>{
 const {root,book,args,job,a}=await scenario(t);
 const {exportFile}=await book.finalize(args);
 Object.assign(job,{status:'completed',result:{outcome:'ready'},reportFiles:[{...exportFile,questionGeneration:1}]});
 const prior={sourceJobId:a.source.sourceJobId,item:a.source.report,messageId:'om-previous',destination:{profile:'test'},displayStem:'销售明细'};
 const key=prior.sourceJobId+':'+prior.item.id;
 for(const [label,change,expected] of [['','none','销售_按team和area汇总.csv'],['，文件名为「我的报表.csv」','none','我的报表.csv'],['','different','按team和area汇总.csv']]){
  const old=structuredClone(prior);
  if(change==='different')old.item.verificationHash='0'.repeat(64);
  const state={questions:{q:{generation:1,profile:'test',messageId:'om-current',replyInThread:true,latestTurnId:'current'}},conversations:[{id:'current',content:job.currentQuestion+label}],jobs:[job],reportDeliveries:{[key]:old}};
  const sent=[];
  const service=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async fn=>fn(state)},config:{dataDir:root},feishu:{replyFile:async(id,file)=>{
   sent.push(path.basename(file));if(sent.length===1)throw Error('temporary');
   return {data:{message_id:'om-new'}};
  }}});
  try{
   await service.enqueue(job);
   const entry=state.reportDeliveries[job.id+':'+exportFile.id];
   old.displayStem='不应替换';entry.retryAt=0;
   await service.retry();
   assert.deepEqual(sent,[expected,expected]);assert.equal(entry.messageId,'om-new');
  }finally{await service.close();}
 }
});
