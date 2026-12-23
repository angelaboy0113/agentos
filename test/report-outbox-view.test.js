import test from 'node:test';
import assert from 'node:assert/strict';
import {questionView,publishQuestion} from '../src/control-plane/questions.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
import {deliveryFailure} from '../src/shared/delivery-retry.js';

function fixture(){
 const q={id:'q',generation:1,title:'交叉核验',rootTurnId:'turn',latestTurnId:'turn',profile:'owner',senderId:'ou_user',messageId:'om_question',chatId:'oc_demo'};
 const t={id:'turn',questionId:'q',chatType:'group',status:'sent',outcome:{jobId:'J'}};
 const j={id:'J',questionId:'q',agentProfile:'owner',status:'completed',stage:'developer',events:[],
  result:{summary:'已核验',outcome:'ready',finalMessage:'已核对 3 份源表。'}};
 const e={questionId:'q',questionGeneration:1,sourceJobId:'J',item:{bytes:555000000},deliveryProgress:true,destination:{profile:'owner'}};
 const state={questions:{q},jobs:[j],conversations:[t],reportDeliveries:{F:e},cardMessages:{'question:q':{messageId:'om_card',generation:1}}};
 const store={read:async()=>structuredClone(state),transact:async fn=>fn(state)};
 return {q,t,j,e,state,store};
}
test('ordinary large reports show preparation, pending retry and attention until a receipt, scoped by generation',async()=>{
 const {state,e,q,store}=fixture(),published=[];
 const context={store,cards:{enabled:true,upsert:async (key,c,d,opt)=>{opt.guard(state);published.push([key,c,opt.terminalMention]);}}};
 const view=()=>questionView(state,q.id);
 assert.equal(view().card.header.template,'blue');assert.equal(view().mention,null);assert.match(JSON.stringify(view().card),/文件交付中/);
 await publishQuestion(context,q.id);assert.equal(published[0][1].header.template,'blue');
 e.failures=1;deliveryFailure('reportDeliveries',e,e,Error('offline'));
 await publishQuestion(context,q.id);assert.match(JSON.stringify(published.at(-1)[1]),/重试/);assert.equal(published.at(-1)[2],null);
 deliveryFailure('reportDeliveries',e,e,{code:'DELIVERY_INTEGRITY'});
 assert.equal(view().card.header.template,'orange');assert.equal(view().mention,null);
 e.questionGeneration=0;assert.equal(view().card.header.template,'green');
 e.questionGeneration=1;e.superseded=true;assert.equal(view().card.header.template,'green');
 delete e.superseded;e.messageId='om_delivered';await publishQuestion(context,q.id);
 assert.equal(published.at(-1)[1].header.template,'green');
 assert.equal(published.at(-1)[0],'question:q');
});
test('notification for a completed question never awaits an unrelated in-flight upload; shutdown still drains it',async()=>{
 const {state,j,store}=fixture();state.reportDeliveries={};j.reportFiles=[];
 const service=new ReportDelivery({store,feishu:{replyFile:async()=>assert.fail('unexpected send')}});
 let finish;const ongoing=new Promise(resolve=>finish=resolve);
 service.workers.set('other',ongoing);
 try{
  let done=false;const p=service.retry(undefined,j).then(()=>done=true);
  await new Promise(resolve=>setImmediate(resolve));
  assert(done);
  let closed=false;const closing=service.close().then(()=>closed=true);
  await new Promise(resolve=>setImmediate(resolve));assert(!closed);
  finish();await Promise.all([p,closing]);
 }finally{finish();}
});


test('a two-table delivery edits the existing question during packaging, after failure and after restart',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {ReportDatasets}=await import('../src/runner/report-datasets.js');
 const {state,store,j}=fixture();state.reportDeliveries={};
 const root=await mkdtemp(join(tmpdir(),'outbox-progress-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source={id:'JOB-a',questionId:'q',reportFiles:[]};
 state.jobs.unshift(source);
 const datasets=new ReportDatasets({maxRows:10,directory:join(root,'exports',source.id)});
 for(const name of ['库存','入库']){
  const data=await datasets.collect({sql:name,columns:['id','amount'],params:[]},async()=>[[{id:'001',amount:'1.01'}]]);
  const draft=await datasets.compose({sources:[{name:'s1',datasetRef:data.datasetRef,keyColumn:'id'}],columns:[{label:'商品',value:{op:'key'}},{label:name,value:{op:'field',source:'s1',column:'amount'}}]});
  const final=await datasets.finalize({datasetRef:draft.datasetRef,requirement:'完整商品核对明细',expectedColumns:draft.columns,scopeEvidence:'来源已核实为完整样表',populationRef:data.datasetRef,populationKey:'id',columnRules:draft.columns.map(label=>({label,definition:'商品或数量',evidence:'字段业务说明'})),checks:[]});
  source.reportFiles.push({...final.exportFile,questionGeneration:1});
 }
 j.reportDeliverySet={files:source.reportFiles.map(f=>({fileId:f.id,verificationHash:f.verificationHash}))};
 const ids=[],views=[];
 const context={store,config:{dataDir:root},cards:{enabled:true,upsert:async(key,c,d,opt)=>{
  assert.equal(key,'question:q');opt.guard(state);views.push([c.header.template,c.header.subtitle.content,opt.terminalMention]);
 }},feishu:{replyFile:async(message,file,opt)=>{
  assert.equal(message,'om_question');ids.push(opt.idempotencyKey);
  if(ids.length===1)throw Error('unavailable');
  return {data:{message_id:'om_verified'}};
 }}};
 const service=new ReportDelivery(context);
 await service.enqueue(j);await service.close();
 const [e]=Object.values(state.reportDeliveries);
 assert(e.deliveryProgress);assert.equal(e.dispatchJobId,j.id);
 assert.equal(views[0][0],'blue');assert.match(views[0][1],/交付中/);
 assert.match(views.at(-1)[1],/等待重试/);assert(views.every(v=>!v[2]));
 e.retryAt=0;
 const restarted=new ReportDelivery(context);await restarted.retry();await restarted.enqueue(j);await restarted.close();
 assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);assert.equal(e.messageId,'om_verified');
 assert.equal(views.at(-1)[0],'green');
});

test('workbook failure and recovery show safe reasons and verified detail links only for this round',()=>{
 const {state,q,e}=fixture(),view=()=>JSON.stringify(questionView(state,q.id).card);
 e.workbookLayoutIssue=true;e.workbookLayoutReason='detail';
 assert.match(view(),/长字段明细未能完整还原/);
 e.workbookLayoutReason='private-value';assert.doesNotMatch(view(),/private-value/);
 e.parts=[{messageId:'om_1',longFields:{sheet:'长字段明细',cells:4,pages:2,rows:3456}}];
 assert.doesNotMatch(view(),/3,456/);
 e.messageId='om_1';assert.match(view(),/3,456/);assert.match(view(),/及其续页/);
 e.sourceJobId='different';assert.doesNotMatch(view(),/3,456/);
 e.sourceJobId='J';e.questionGeneration++;assert.doesNotMatch(view(),/3,456/);
 e.questionGeneration--;e.superseded=true;assert.doesNotMatch(view(),/3,456/);
});

test('resuming the exact held layout record clears stale flags only after the receipt fence',async()=>{
 const {resumeDelivery,deliveryFingerprint}=await import('../src/shared/delivery-retry.js');
 const {state,e}=fixture(),group='reportDeliveries',key='F';
 Object.assign(e,{workbookLayoutIssue:true,workbookLayoutReason:'shape',error:'old',failures:1});
 deliveryFailure(group,e,e,{code:'DELIVERY_WORKBOOK_LAYOUT'});
 const fingerprint=deliveryFingerprint(group,e);
 assert.throws(()=>resumeDelivery(state,{group,key,fingerprint:'wrong'}));
 assert.equal(e.workbookLayoutIssue,true);
 resumeDelivery(state,{group,key,fingerprint});
 assert(!e.workbookLayoutIssue&&!e.workbookLayoutReason&&!e.error&&!e.messageId);
 assert.equal(state.adminAudit.at(-1).prior.state,'attention');
 assert.equal(deliveryFingerprint(group,e),fingerprint);
});
