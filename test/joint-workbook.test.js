import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {readFile} from 'node:fs/promises';
import {withResults,sha,recipe} from './verified-workbook-fixture.js';
import {questionView} from '../src/control-plane/questions.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
import {deliveredReportInputs} from '../src/shared/report-followup.js';
import {reportFile} from '../src/shared/report-files.js';

async function pair(t,options={}){
 const a=await withResults(t),b=await withResults(t,{root:a.root,projectId:'beta',recipe:options.secondRecipe,records:[{key:'0009',state:'变更'},{key:'0007',state:'待审'}]});
 assert.equal(a.attachment.source.sha256,b.attachment.source.sha256);
 const members=[a,b].map(({job:j})=>({profile:j.originProfile,projectId:j.projectId,name:j.projectId}));
 const coordination={version:3,grantsShared:false,policy:'same-message-split-by-system',messageId:'message',chatId:'chat',members};
 const state={questions:{},jobs:[],reportDeliveries:{}},calls=[];
 for(const [index,f] of [a,b].entries()){
  const {job,tools,args,attachment}=f;
  const {exportFile}=await tools.run('compose_lookup_workbook',args);
  const ins=await tools.run('inspect_report',{fileId:exportFile.id});
  const item={...exportFile,sourceJobId:job.id,questionGeneration:1};
  const result={outcome:'ready',handoffGate:{passed:true},reportInspections:[ins],investigation:{status:'complete'},
   reportAssessment:{decision:'deliver',fileId:item.id,coverage:'complete',issues:[]}};
  const p=attachment.source;
  f.item=item;
  job.reportFiles.push(item);
  Object.assign(job,{status:'completed',inquiryCoordination:structuredClone(coordination),result,
   reportReviews:{[item.id]:{status:'accepted',verificationHash:item.verificationHash,result}}});
  const question={id:job.questionId,generation:1,profile:job.originProfile,projectId:job.projectId,chatId:'chat',messageId:'message',senderId:job.senderId,
   feishuThreadId:'topic',threadRootId:'root',replyInThread:true,parentQuestionId:p.questionId};
  state.jobs.push({id:p.sourceJobId,status:'completed',originProfile:job.originProfile,projectId:job.projectId,
   chatId:'chat',questionId:p.questionId,reportFiles:[p.report]},job);
  state.questions[p.questionId]={...question,id:p.questionId,messageId:'root',parentQuestionId:null};
  state.questions[job.questionId]=question;
  state.reportDeliveries['old-'+index]={sourceJobId:p.sourceJobId,item:p.report,messageId:'previous',deliveredAt:p.deliveredAt,
   destination:{messageId:'root',profile:job.originProfile},questionId:p.questionId,questionGeneration:1};
 }
 const context={
  config:{dataDir:a.root},
  agents:{agents:Object.fromEntries(members.map(m=>[m.projectId,{...m,systemAssistant:true,allowedChatIds:['chat']}]))},
  projects:{chatProfileProjectMap:{chat:{'bot-alpha':'alpha','bot-beta':'beta'}}},
  store:{read:async()=>structuredClone(state),select:async fn=>structuredClone(fn(state)),transact:async fn=>fn(state)},
  feishu:{replyFile:async (target,file,opt)=>{
   const bytes=await readFile(file);
   calls.push({target,bytes,opt});
   if(options.unavailable)throw Error('offline');
   return {data:{message_id:'out-'+calls.length}};
  }}
 };
 const start=()=>{const svc=new ReportDelivery(context);t.after(()=>svc.close());return svc;};
 return {a,b,state,calls,service:start(),start,context,entries:()=>Object.values(state.reportDeliveries).filter(e=>e.destination.messageId==='message')};
}

test('joint outbox aligns two independently reviewed tables by the same original rows, sends once and can reopen on both questions',async t=>{
 const {a,b,state,calls,entries,start,service}=await pair(t);
 b.job.status='running';await service.enqueue(a.job);assert.equal(calls.length,0);
 b.job.status='completed';
 await Promise.all([service.enqueue(b.job),service.enqueue(a.job)]);
 assert.equal(calls.length,1);
 const [{target,opt,bytes}]=calls;
 assert.equal(target,'message');assert.equal(opt.replyInThread,true);
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);
 assert.equal(wb.worksheets.length,2);
 const [main,links]=wb.worksheets;
 assert.deepEqual(main.getRow(2).values.slice(1),['0009',2,'已匹配','流转中','已匹配','变更']);
 assert.equal(main.getRow(3).getCell(5).value,'未匹配');assert.equal(main.getRow(4).getCell(3).value,'未匹配');
 assert.equal(main.getRow(4).getCell(6).value,'待审');assert.equal(links.rowCount,5);
 assert(main.getCell('C1').value.includes('alpha')&&main.getCell('E1').value.includes('beta'));
 assert.deepEqual(entries().map(e=>e.messageId),['out-1','out-1']);
 for(const f of [a,b]){
  const {inputs}=await deliveredReportInputs(state,f.job,f.job.projectId,a.root);
  const own=inputs.filter(i=>i.source.sourceJobId===f.job.id);
  assert.equal(own.length,1);assert.equal(own[0].source.sha256,sha(bytes));
  assert((await reportFile(a.root,f.job.id,own[0].source.report)).content.equals(bytes));
 }
 await service.close();await start().recover();assert.equal(calls.length,1);
});
test('joint upload interruption is resumed from the same persisted payload and idempotency key',async t=>{
 const options={unavailable:true};
 const {a,b,calls,entries,start,service}=await pair(t,options);
 await Promise.all([service.enqueue(a.job),service.enqueue(b.job)]);
 await service.close();assert.equal(calls.length,1);
 options.unavailable=false;
 for(const e of entries())e.retryAt=0;
 const next=start();await next.recover();await next.retry();
 assert.equal(calls.length,2);
 assert.equal(calls[0].opt.idempotencyKey,calls[1].opt.idempotencyKey);
 assert(calls[0].bytes.equals(calls[1].bytes));
 assert.deepEqual(entries().map(e=>e.messageId),['out-2','out-2']);
});
test('do not pair files from a different chat, thread, source message, environment, visibility or participant',async t=>{
 for(const change of [
  ({state,b})=>state.questions[b.job.questionId].feishuThreadId='different',
  ({state,b})=>state.questions[b.job.questionId].messageId='different',
  ({state,b})=>state.questions[b.job.questionId].visibility='requester',
  ({state,b})=>state.questions[b.job.questionId].withdrawnAt='then',
  ({state,b})=>state.questions[b.job.questionId].generation++,
  ({b})=>b.job.chatId='wrong',
  ({b})=>b.job.sourceEnvironment='sit',
  ({b})=>b.job.inquiryCoordination.grantsShared=true,
  ({b})=>b.job.senderId='cli_application',
  ({b})=>b.job.result.handoffGate.passed=false,
  ({context})=>context.projects.chatProfileProjectMap.chat['bot-beta']='other',
  ({state})=>state.reportDeliveries['old-1'].messageId='different-prior',
  ({b})=>b.job.reportReviews[b.item.id].status='awaiting_review',
  ({a})=>a.job.currentQuestion='分别发两个文件'
 ]){
  const fixture=await pair(t),{a,calls,service}=fixture;change(fixture);
  await service.enqueue(a.job);
  assert.equal(calls.length,1,'unrelated or ineligible peer cannot withhold an approved local result '+change);
  assert.equal(sha(calls[0].bytes),a.item.sha256);
  await service.close();
 }
});
test('a later failed peer releases a pending solo result, but revoked joint routing never sends a merged retry',async t=>{
 const solo=await pair(t);
 solo.b.job.status='running';await solo.service.enqueue(solo.a.job);
 assert.equal(solo.calls.length,0);
 solo.b.job.status='blocked';await solo.service.retry();
 assert.equal(solo.calls.length,1);assert.equal(sha(solo.calls[0].bytes),solo.a.item.sha256);
 const opt={unavailable:true},both=await pair(t,opt);
 await Promise.all([both.service.enqueue(both.a.job),both.service.enqueue(both.b.job)]);
 opt.unavailable=false;for(const e of both.entries())e.retryAt=0;
 both.state.questions[both.b.job.questionId].withdrawnAt='now';
 await both.service.retry();
 assert.equal(both.calls.length,1);
});


function render(fixture,f){
 const s=fixture.state,j=f.job,q=s.questions[j.questionId];
 q.title='核对状态';q.rootTurnId=q.latestTurnId='turn-'+j.id;
 s.conversations??=[];
 if(!s.conversations.some(t=>t.id===q.latestTurnId))s.conversations.push({id:q.latestTurnId,questionId:q.id,status:'sent',chatType:'group',outcome:{jobId:j.id}});
 j.events=[];j.result.summary=j.result.finalMessage='本系统已核实。';
 return questionView(s,q.id);
}

test('cards only show a shared receipt after successful send and clear the waiting state on both projections',async t=>{
 const f=await pair(t),{a,b,service}=f;
 b.job.status='running';await service.enqueue(a.job);
 const waiting=render(f,a);
 assert.equal(waiting.card.header.template,'blue');
 assert.match(JSON.stringify(waiting.card),/等待同一话题/);
 assert.equal(waiting.mention,null);
 b.job.status='completed';
 await service.enqueue(b.job);
 for(const member of [a,b]){
  const view=render(f,member);
  assert.equal(view.card.header.template,'green');
  assert.match(JSON.stringify(view.card),/同一份 Excel/);
  assert.doesNotMatch(JSON.stringify(view.card),/等待同一话题/);
 }
 assert.equal(f.calls.length,1);
});

test('delivery retry changes both card presentations, without a false delivered notice',async t=>{
 const opts={unavailable:true},f=await pair(t,opts);
 await Promise.all([f.service.enqueue(f.a.job),f.service.enqueue(f.b.job)]);
 for(const m of [f.a,f.b]){
  const view=render(f,m);
  assert.match(JSON.stringify(view.card),/等待重试/);
  assert.doesNotMatch(JSON.stringify(view.card),/同一份 Excel 已发/);
 }
 for(const e of f.entries())e.retryAt=0;
 opts.unavailable=false;
 await f.service.retry();
 for(const m of [f.a,f.b])assert.match(JSON.stringify(render(f,m).card),/同一份 Excel/);
});

test('real persisted outbox restart honors one sender, both receipts and no hidden second upload',async t=>{
 const {JsonStore}=await import('../src/shared/store.js');
 const {a,b,state,context,calls,start}=await pair(t);
 const file=a.root+'/isolated-test-state.json';
 const store=context.store=new JsonStore(file);
 await store.write(state);
 const service=start();
 await Promise.all([service.enqueue(b.job),service.enqueue(a.job)]);
 await service.close();
 const entries=async()=>Object.values((await context.store.read()).reportDeliveries).filter(e=>e.questionGeneration===1&&e.destination.messageId==='message');
 assert.equal(calls.length,1);
 assert.deepEqual((await entries()).map(e=>e.messageId),['out-1','out-1']);
 context.store=new JsonStore(file);
 const again=start();
 await again.recover();await again.retry();
 assert.equal(calls.length,1);
 for(const f of [a,b]){
  const {inputs}=await deliveredReportInputs(await context.store.read(),f.job,f.job.projectId,a.root);
  assert.equal(inputs.filter(x=>x.source.sha256===sha(calls[0].bytes)).length,1);
 }
});

test('neither a withdrawn ancestor nor a cancelled or retargeted workbook receipt authorizes a subsequent lookup',async t=>{
 const {a,b,state,entries,service}=await pair(t);
 await Promise.all([service.enqueue(a.job),service.enqueue(b.job)]);
 const current=state.questions[a.job.questionId],e=entries().find(v=>v.questionId===current.id);
 const next=state.questions.follow={...current,id:'follow',messageId:'follow',parentQuestionId:current.id};
 const actor={...a.job,questionId:next.id};
 const visible=async()=> (await deliveredReportInputs(state,actor,a.job.projectId,a.root)).inputs.filter(x=>x.source.sourceJobId===a.job.id).length;
 assert.equal(await visible(),1);
 for(const [obj,k,v] of [[current,'withdrawnAt','now'],[current,'archivedAt','now'],[e,'superseded',true],[e.destination,'privateRecipient','other'],[e.destination,'messageId','unrelated']]){
  const prev=obj[k];obj[k]=v;
  assert.equal(await visible(),0,k);obj[k]=prev;
 }
 assert.equal(await visible(),1);
});

test('cloud size fallback rechecks both current scopes before sharing and does not duplicate file posts',async t=>{
 for(const revoke of [false,true]){
  const {a,b,state,service,context,entries}=await pair(t);
  let attachments=0,uploads=0,shares=0,links=0;
  Object.assign(context.feishu,{
   replyFile:async()=>{attachments++;throw Object.assign(Error('file too large'),{status:413});},
   reportCloudAudience:async(o,chat)=>({type:'openchat',id:chat}),
   uploadReportLink:async()=>{
    uploads++;if(revoke)state.questions[b.job.questionId].visibility='requester';
    return {permission:'private'};
   },
   shareReportLink:async(file,part,{checkCurrent})=>{await checkCurrent();shares++;return 'https://example.invalid/verified';},
   replyReportLink:async(target,text,opt)=>{assert.equal(target,'message');assert.match(text,/xlsx/);assert(opt.replyInThread);links++;return {data:{message_id:'only-link'}};}
  });
  await Promise.all([service.enqueue(a.job),service.enqueue(b.job)]);
  await service.retry();
  assert.deepEqual([attachments,uploads,shares,links],[1,1,+!revoke,+!revoke]);
  if(!revoke)assert.deepEqual(entries().map(e=>e.messageId),['only-link','only-link']);
 }
});

test('different aliases and projected source columns can be joined by the identical original rows, ordinals and keys',async t=>{
 const secondRecipe={...recipe,filters:[...recipe.filters].reverse(),columns:[{index:3,as:'secondRaw'},{index:4,as:'memo'}],
  rowKey:'row_number',expand:{...recipe.expand,column:'secondRaw',ordinal:'seq'}};
 const {a,b,service,calls}=await pair(t,{secondRecipe});
 await Promise.all([service.enqueue(b.job),service.enqueue(a.job)]);
 assert.equal(calls.length,1);
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(calls[0].bytes);
 const sheet=wb.worksheets[1],names=sheet.getRow(1).values.slice(1);
 assert.deepEqual(names.slice(0,6),['原表行号','项次','对象编码','原表 · 记录','原表 · 相关编号','原表 · 说明']);
 assert.equal(sheet.getRow(4).getCell(6).value,'备注');
 assert.equal(sheet.getRow(2).getCell(6).value,null);
 assert.equal(sheet.getRow(4).getCell(10).value,'待审');
});
test('matching distinct keys do not imply matching row scopes for joint delivery',async t=>{
 const secondRecipe={...recipe,filters:[...recipe.filters,{column:'记录',op:'ne',value:'05'}]};
 const {a,b,service,calls}=await pair(t,{secondRecipe});
 await Promise.all([service.enqueue(b.job),service.enqueue(a.job)]);
 assert.deepEqual(calls.map(x=>sha(x.bytes)).sort(),[a.item.sha256,b.item.sha256].sort());
});
