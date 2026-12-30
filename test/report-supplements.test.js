import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {attachReportSupplement} from '../src/control-plane/conversations.js';
import {JsonStore} from '../src/shared/store.js';
import {assessReportDelivery,missingRequestedSheets,recordReportReview} from '../src/shared/report-acceptance.js';

function fixture(){
 const q={id:'q',profile:'p',feishuThreadId:'th',senderId:'u',chatId:'c',projectId:'s',generation:1};
 const job={...q,id:'j',originProfile:'p',status:'running',stage:'developer',taskIntent:'analysis',
   continuousInvestigation:true,sourceEnvironment:'sit',originalQuestion:'导出订单Excel',questionId:'q',events:[],context:[]};
 const turn={...q,id:'t',questionId:'q',parentId:'root',chatType:'group',content:'追加提示词：只用 SIT 测试环境。Sheet2：汇总表，Sheet3：未匹配明细'};
 return {job,turn,state:{jobs:[job],questions:{q}}};
}
test('report supplement binds only the same active author and thread, once',()=>{
 const {job,turn,state}=fixture();
 for(const change of [{senderId:'other'},{profile:'other'},{projectId:'other'},{feishuThreadId:'other'},
   {visibility:'requester'},{content:'进度怎么样'},{content:'追加生产环境明细'},{content:'再加 UAT 明细'},{attachments:[{}]}])
   assert.equal(attachReportSupplement(state,{...turn,...change}),false);
 assert.equal(attachReportSupplement(state,turn),true);
 assert.equal(attachReportSupplement(state,turn),false);
 assert.equal(job.originalQuestion,'导出订单Excel');
 assert.match(job.currentQuestion,/Sheet3/);
 assert.match(job.instruction,/汇总表/);
 assert.equal(job.reportSupplements.length,1);
});
test('report supplement cannot reopen a terminal, cancelled or write task',()=>{
 for(const patch of [{status:'completed'},{status:'cancelling'},{taskIntent:'implementation'},{prd:{auto:true}}]){
  const {job,turn,state}=fixture();Object.assign(job,patch);
  assert.equal(attachReportSupplement(state,turn),false);
 }
});
test('report supplement fences a stale completion and consumes two updates on a single new lease',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'report-revision-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new JsonStore(path.join(dir,'state.json'));
 const {job,turn,state}=fixture();job.status='queued';
 await store.transact(s=>Object.assign(s,state));
 const first=await store.leaseNext('r');
 await store.transact(s=>{
  assert(attachReportSupplement(s,turn));
  assert(attachReportSupplement(s,{...turn,id:'next',content:'再加一列订单金额'}));
 });
 const done={type:'completed',runnerId:'r',leaseId:first.lease.id,result:{outcome:'ready',finalMessage:'old'}};
 const queued=await store.appendEvent('j',done);
 assert.equal(queued.event.type,'queued');assert.equal(queued.job.result,null);
 const second=await store.leaseNext('r');
 assert.equal(second.lease.reportRevision,2);assert.match(second.currentQuestion,/订单金额/);
 await assert.rejects(store.appendEvent('j',done),/Stale/);
 const latest=await store.appendEvent('j',{...done,leaseId:second.lease.id,result:{outcome:'ready',finalMessage:'latest'}});
 assert.notEqual(latest.event.type,'queued');
});
test('report supplement checks selected workbook contents including partial reviews',()=>{
 const {job,turn,state}=fixture();assert(attachReportSupplement(state,turn));
 const f={id:'book',sha256:'b'.repeat(64),verificationHash:'a'.repeat(64),kind:'document',format:'xlsx',rowCount:4};
 const sheet={...f,role:'data'};
 const audit={structure:'passed',worksheets:[sheet,sheet]};
 job.reportFiles=[f];job.reportReviews={};job.reportEvidence={binding:{...f,fileId:f.id},contentAudit:audit,status:'verified'};
 const result={outcome:'ready',reportAssessment:{decision:'deliver',fileId:f.id},handoffGate:{passed:true}};
 assert.equal(missingRequestedSheets(job,result),3);
 assert.equal(assessReportDelivery(job,result).investigation.status,'continue');
 recordReportReview(job,result);assert.deepEqual(job.reportReviews,{});
 audit.worksheets.push({...sheet,id:'third'});
 assert.equal(missingRequestedSheets(job,result),0);
 job.reportEvidence.binding.sha256='x';
 assert.equal(missingRequestedSheets(job,result),3);
});
