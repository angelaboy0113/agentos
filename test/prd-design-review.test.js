import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {PrdWorkspace} from '../src/control-plane/prd-workspace.js';
import {priorDesignReview,readPrdRevisionBaseline,previousPrdDelivery} from '../src/shared/prd-revision.js';
import {createDocuments} from '../src/shared/document-artifacts.js';
import {createPrdDesignReview} from '../src/shared/prd-design-review.js';
import {producePrdPrototype} from '../src/shared/prd-prototype.js';
import {preparePrdDesignInputs,readPrdDraftReference} from '../src/shared/prd-design-inputs.js';
import {preparePrdDesignReview} from '../src/runner/prd-design-review.js';
import {prdCandidateDigest} from '../src/runner/prd-editorial-review.js';
import {currentDesignReview,reviewFigureKeys} from '../src/shared/prd-design-review.js';
import {prdFinalSections,prdDelivered,prdBusinessWait,prdBusinessAligned} from '../src/shared/prd-workspace.js';
import {PrdCloudDelivery,prdCloudCall} from '../src/control-plane/prd-cloud-delivery.js';
import {questionView} from '../src/control-plane/questions.js';

const profile='design',owner='ou_publisher',chat='oc_project',sender='ou_writer',now=new Date().toISOString();
const needed='1. 超时后谁跟进？A 提交人 B 总部';
const evidence='submit：申请记录与提交按钮\nsubmit-history：历史申请和日期筛选';
const body='# 申请进度查询\n\n'+prdFinalSections.map((heading,i)=>'## '+heading+'\n\n'+(i===0
  ? '门店人员可以追踪申请进度。**评审待定**　超时后由提交人还是总部跟进。'
  :i===7?'### 申请\n\n查看并确认申请。\n\n[[PROTOTYPE:submit]]\n\n### 历史\n\n按日期查询申请。\n\n[[PROTOTYPE:submit-history]]'
  :'提交人查看自己提交的申请。')).join('\n\n');
function fixture(){
  const q={id:'QST-form',generation:5,cardGeneration:5,chatId:chat,senderId:sender,messageId:'om_root',title:'完善我的 H5 原型',
    createdAt:now,rootTurnId:'first',latestTurnId:'first',profile,projectId:'app',replyInThread:true,
    prd:{messages:[{id:'om_root',text:'完善我的 H5 原型',attachments:[],applied:true}],previewDelivery:{
      revision:2,sentAt:now,url:'https://unit.feishu.cn/docx/oldpreview',phase:'delivered'}}};
  const job={id:'JOB-design',questionId:q.id,questionGeneration:5,originProfile:profile,projectId:q.projectId,
    originMessageId:q.messageId,originChatType:'group',chatId:chat,senderId:sender,sourceEnvironment:'uat',
    originalQuestion:q.title,taskIntent:'analysis',status:'awaiting_clarification',stage:'developer',workflow:'continuous_analysis',
    updatedAt:now,createdAt:now,events:[],analysisSourceSnapshot:{cacheKey:'snapshot-a'},attachments:[],
    prd:{revision:2,exportRevision:2,independentReview:true,auto:true,businessFinal:true,fixedFinalSections:true,inlinePrototypes:true,nativePrototypeEdits:true},
    result:{outcome:'needs_clarification',summary:'旧的缺图提示',finalMessage:'旧的缺图提示',handoffGate:{passed:true},
      investigation:{status:'wait',blocker:{kind:'user_input',needed},goals:[{id:'original-question',status:'open',required:true}]},
      handoff:{checks:[{id:'prd-design-review',status:'passed',required:false,evidence}]}}};
  const state={questions:{[q.id]:q},jobs:[job],conversations:[{id:'first',createdAt:now,questionId:q.id,chatType:'group',status:'sent',outcome:{jobId:job.id}}]};
  return {job,q,state};
}

async function prepare(t){
 const {job,q,state}=fixture();
 const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'aos-design-')));
 t.after(()=>rm(dataDir,{force:true,recursive:true}));
 const folder=path.join(dataDir,'lark-cli-events',profile,'messages',q.messageId);
 await mkdir(folder,{recursive:true});
 for(const [i,name] of ['申请.html','历史.h5'].entries()){
   const file=path.join(folder,name);
   await writeFile(file,'<!doctype html><html><body style="background:#edf3f8"><h1>'+name+'</h1><p>申请单号 12345</p><button>查看记录</button><script>document.body.remove()</script></body></html>');
   job.attachments.push({id:'original-'+i,type:'file',path:file,contentType:'application/octet-stream'});
 }
 const refs=await preparePrdDesignInputs(dataDir,job);
 assert.equal(refs.length,2);assert(refs.every(r=>r.referenceId),JSON.stringify(refs.map(v=>v.reason)));
 const requests=[{format:'md',title:'申请查询',purpose:'图文评审',content:body},...refs.map((r,i)=>({
   format:'png',title:'界面'+i,purpose:'沿用原设计',content:JSON.stringify({mode:'draft-reference',
     prototypeKey:i===0?'submit':'submit-history',referenceId:r.referenceId})})).reverse()];
 const result=prdBusinessWait(job,{...job.result,documentRequests:requests});
 assert.equal(result.documentRequests,null);assert(!prdBusinessAligned(job,result));
 const reviewPrd=async input=>{
   assert.deepEqual(input.evidence.figures.map(f=>f.key),['submit','submit-history']);
   return {status:'pass',findings:[],digest:prdCandidateDigest(input.body)};
 };
 const cp=await preparePrdDesignReview({dataDir,job,result,requests},{reviewPrd});
 assert.ok(cp);job.result.prdDesignReview={...cp,generation:q.generation};
 return {q,job,state,requests,result,reviewPrd,dataDir};
}

test('review material never marks a business decision complete, only exact ordered and independently reviewed figures qualify',async t=>{
 const {job,q,requests,result,reviewPrd,dataDir}=await prepare(t);
 assert(currentDesignReview(q,job));assert(!prdDelivered(q,job));
 assert.equal(reviewFigureKeys(job,body.replace('submit-history','submit')),null);
 assert.equal(reviewFigureKeys(job,body.replace('评审待定','已确认')),null);
 for(const change of [
   q=>q.senderId='ou_someone',q=>q.projectId='else',q=>q.profile='other',q=>q.chatId='oc_unsafe',
   q=>q.generation++,q=>q.archivedAt=now,q=>q.withdrawnAt=now,q=>q.prd.closed=true,
   (_,j)=>j.prd.revision++,(_,j)=>j.analysisSourceSnapshot.cacheKey='other',
   (_,j)=>j.result.investigation.blocker.needed='another decision',(_,j)=>j.result.websiteQuery={},
   (_,j)=>j.result.prdDesignReview.review.digest='0'.repeat(64),(_,j)=>j.result.prdDesignReview.files.reverse(),
   (_,j)=>j.result.handoffGate.passed=false,(_,j)=>j.status='running',(_,j)=>j.result.prdDesignReview.figures[0].evidence='other'
 ]){
   const a=structuredClone(q),b=structuredClone(job);change(a,b);assert.equal(currentDesignReview(a,b),null);
 }
 for(const change of [
   r=>r.handoff.checks[0].required=true,r=>r.handoff.checks[0].evidence='submit：只有一张',
   r=>r.handoff.checks[0].status='not_run',r=>r.browserLoginRequired=true,
   (_,rs)=>rs.pop(),(_,rs)=>rs[1].content=rs[1].content.replace('draft-reference','draft-edit'),
   (_,rs)=>rs[1].content=rs[2].content,
 ]){
   const a=structuredClone(result),b=structuredClone(requests);
   change(a,b);let reviewed=false;
   assert.equal(await preparePrdDesignReview({dataDir,job,result:a,requests:b},{reviewPrd:()=>{reviewed=true;}}),undefined);
   assert(!reviewed);
 }
 for(const review of [async()=>({status:'revise'}),async()=>{throw Error('unavailable');}]){
   assert.equal(await preparePrdDesignReview({dataDir,job,result,requests},{reviewPrd:review}),undefined);
 }
 assert.equal(job.result.investigation.blocker.needed,needed);
 assert.equal(job.reportFiles,undefined);
});

async function publishCase(t,interrupt,withNewPage=false){
 const {job,q,state,dataDir,requests}=await prepare(t);
 if(withNewPage){
   // Simulate a completed native edit before independent review. Use an
   // ordinary local fixture image with the real compositor and receipt path.
   const cp=job.result.prdDesignReview;
   const history=requests[1],spec=JSON.parse(history.content);
   const preview=await readPrdDraftReference(dataDir,job,spec.referenceId);
   const generate=async()=>{
     const {chromium}=await import('playwright');
     const browser=await chromium.launch();
     try{
       const page=await browser.newPage({viewport:{width:preview.width,height:preview.height}});
       await page.setContent('<body style="background:#a4c7f5"></body>');
       const file=path.join(dataDir,'fixture.png');
       await page.screenshot({path:file});
       return {file,root:dataDir,threadId:'test-edited-history',model:'gpt-image-2'};
     }finally{await browser.close();}
   };
   const [modified]=await createDocuments(dataDir,job,[{...history,content:JSON.stringify({
     ...spec,mode:'draft-new-page',prompt:'新增历史筛选区域',areas:[{x:.1,y:.35,width:.7,height:.4}]
   })}],{generate});
   assert.notEqual(modified.sha256,cp.files[2].sha256);
   const inspected=createPrdDesignReview({job,result:job.result,body,review:cp.review,
     files:[cp.files[0],cp.files[1],modified],
     figures:[cp.figures[0],{...cp.figures[1],sha256:modified.sha256}]});
   job.result.prdDesignReview={...inspected,generation:q.generation};
 }
 const blocks=[],calls=[],uploaded=[];
 const cli=async(args,options)=>{
   const op=args[1],get=flag=>args[args.indexOf(flag)+1];
   calls.push(op);
   if(args[0]==='auth')return {ok:true};
   if(args[0]==='api')return {data:args[2].includes('user_info')?{open_id:owner}:{items:structuredClone(blocks)}};
   if(op==='+create'){
     assert.match(options.input,/图文评审稿/);assert.match(options.input,/评审待定/);
     for(const [i,key] of ['submit','submit-history'].entries()){
       blocks.push({block_id:'anchor'+i,text:{elements:[{text_run:{content:'AGENTOSPRDFIGURE-'+key}}]}});
     }
     return {data:{document_id:'DesignReviewToken',url:'https://unit.feishu.cn/docx/DesignReviewToken'}};
   }
   if(op==='+fetch')return {data:{content:'<h1>申请</h1><img />'}};
   if(op==='+media-insert'){
     const data=await readFile(path.join(options.cwd,'prototype.png'));
     const sha=prdCandidateDigest(data);uploaded.push(sha);
     blocks.push({block_id:'image'+uploaded.length,block_type:27,image:{token:sha}});
     if(interrupt&&uploaded.length===2)interrupt(q,job);
     return {};
   }
   if(op==='+update'){
     if(get('--command')==='block_move_after'){
       const [image]=blocks.splice(blocks.findIndex(b=>b.block_id===get('--src-block-ids')),1);
       blocks.splice(blocks.findIndex(b=>b.block_id===get('--block-id'))+1,0,image);
     }else{
       const anchors=blocks.filter(b=>b.text?.elements[0].text_run.content.includes(get('--pattern')));
       assert.equal(anchors.length,1,'a short key must not also match its longer sibling');
       anchors[0].text.elements[0].text_run.content=get('--content');
     }
     return {};
   }
   if(op==='+member-add'){assert.equal(get('--member-id'),chat);return {};}
   if(op==='+member-list')return {data:{items:[{member_id:chat,member_type:'openchat',perm:'edit'}]}};
   assert.fail('unexpected CLI operation');
 };
 const store={read:async()=>structuredClone(state),transact:async fn=>fn(state)};
 const context={store,config:{dataDir},cards:{upsert:async()=>{}},projects:{}};
 const publisher=new PrdCloudDelivery(context,{chatIds:[chat],profile,ownerOpenId:owner},{cli});
 await publisher.recover({recheckArtifacts:true});
 await Promise.all(publisher.workers.values());
 await publisher.recover();await publisher.close();
 return {job,q,state,blocks,calls,uploaded,dataDir};
}

test('two related H5 figure keys publish on the original form during a business wait, with no final or second document',async t=>{
 const {job,q,state,blocks,calls}=await publishCase(t);
 assert.equal(q.prd.designDelivery.phase,'delivered');
 assert.equal(calls.filter(v=>v==='+create').length,1);assert.equal(calls.filter(v=>v==='+member-add').length,1);
 assert.equal(q.prd.delivery,undefined);assert.equal(q.prd.previewDelivery.url,'https://unit.feishu.cn/docx/oldpreview');
 assert.deepEqual(blocks.filter(b=>b.image).map(b=>b.image.token),job.result.prdDesignReview.figures.map(f=>f.sha256));
 const view=questionView(state,q.id,{});
 const content=JSON.stringify(view.card);
 assert.match(content,/DesignReviewToken/);assert.match(content,/oldpreview/);
 assert.match(content,/超时后谁跟进/);assert.match(content,/prd_answers/);
 assert.doesNotMatch(content,/仍在核验|旧的缺图提示/);
 assert.equal(view.card.header.template,'orange');assert.equal(view.mention.requestKey,'prd:5');
 assert.equal(view.mention.jobId,job.id);assert.equal(view.mention.replyTo,q.messageId);
 assert.equal(view.terminal,true);assert.equal(job.status,'awaiting_clarification');
});

test('a reply arriving during illustration prevents sharing a stale draft',async t=>{
 const {q,calls}=await publishCase(t,q=>q.prd.messages.push({text:'A',applied:false}));
 assert(!q.prd.designDelivery?.sentAt);assert(!calls.includes('+member-add'));
 assert.equal(calls.filter(c=>c==='+media-insert').length,2);
});

test('only network-interrupted Feishu reads are retried, not document mutations, image writes or permission denials',async()=>{
 for(const args of [['api','GET'],['drive','+member-list'],['docs','+fetch']]){
  let reads=0;const delays=[];
  const r=await prdCloudCall(async()=>{if(++reads===1)throw Error('request timed out');if(reads===2)throw Error('HTTP 524');return 'ok';},args,{},async ms=>delays.push(ms));
  assert.equal(r,'ok');assert.equal(reads,3);assert.deepEqual(delays,[500,1000]);
 }
 for(const args of [['docs','+create'],['docs','+media-insert'],['docs','+update'],['drive','+member-add'],['api','POST'],['docs','+fetch']]){
  let attempts=0;
  await assert.rejects(prdCloudCall(async()=>{attempts++;throw Error(args[1]==='+fetch'?'missing_scope 503':'HTTP 504');},args,{},async()=>{}));
  assert.equal(attempts,1);
 }
});

async function submitReview(t,withNewPage=false){
 const {job,q,state,dataDir}=await publishCase(t,null,withNewPage);
 assert.equal(q.prd.designDelivery.phase,'delivered');
 const prior=job.result.prdDesignReview;
 const before=await preparePrdDesignInputs(dataDir,job);
 job.context=[];q.threadRootId=q.messageId;
 state.cardMessages={['question:'+q.id]:{messageId:'om_card',terminalMention:{requestKey:'prd:5'}}};
 const store={read:async()=>structuredClone(state),select:async fn=>structuredClone(fn(state)),
   transact:async fn=>structuredClone(fn(state))};
 const ws=new PrdWorkspace({store,config:{dataDir},cards:{enabled:true,upsert:async()=>{}},
   projects:{projects:{app:{displayName:'sample'}}}},{chatIds:[chat]},{cli:async()=>assert.fail('no real Feishu requests')});
 t.after(()=>ws.publisher.close());
 const args={chat_type:'group',sender_type:'user',agent_profile:profile,chat_id:chat,
   message_id:'om_answers',sender_id:sender,root_id:q.messageId};
 const params={agent:{systemAssistant:true},form:{version:'5',cardId:'om_card',questionId:q.id},content:'A 提交人'};
 assert((await ws.handle({...args,sender_id:'ou_another'},params)).ignored);
 assert.equal((await ws.handle(args,params)).questionId,q.id);
 assert.equal(job.prd.revision,3);assert.equal(q.generation,6);assert.equal(job.status,'queued');
 assert.equal(job.prd.confirmations.at(-1).prompt,needed);
 assert.equal(job.prd.confirmations.at(-1).answer,params.content);
 assert((await ws.handle({...args,message_id:'om_replay'},params)).ignored);
 assert.equal(job.prd.revision,3);
 const card=JSON.stringify(questionView(state,q.id,{}).card);
 assert.match(card,/DesignReviewToken/);assert.doesNotMatch(card,/仍在核验/);
 assert(!prdDelivered(q,job));
 // More than eight read turns may evict the previous result before publishing.
 job.context=[];
 assert.deepEqual(priorDesignReview(job),prior);
 const previous=previousPrdDelivery(q,job.prd.revision);
 assert.equal((await readPrdRevisionBaseline(dataDir,job,previous)).markdown,body);
 const refs=await preparePrdDesignInputs(dataDir,job);
 assert(!refs.some(r=>r.unavailable));
 for(const old of before)await assert.rejects(readPrdDraftReference(dataDir,job,old.referenceId));
 for(const f of prior.figures){
   const input=refs.find(r=>r.previousKeys?.includes(f.key));
   assert.equal(input?.sha256,f.sha256);
   const result=await producePrdPrototype(dataDir,job,JSON.stringify({prototypeKey:f.key,
     mode:'draft-reference',referenceId:input.referenceId}));
   assert.equal(result.provenance.sha256,f.sha256);
 }
 return {job,q,dataDir,refs,previous};
}

test('a form reply continues the delivered illustrated H5 draft after context eviction without recycling stale handles',async t=>{
 const {job,q,refs,previous,dataDir}=await submitReview(t);
 assert.deepEqual(refs.map(r=>r.previousKeys),[['submit'],['submit-history']]);
 for(const mutate of [
   j=>j.prd.previousRevision.designSnapshot.figures[0].key='changed',
   j=>j.prd.previousRevision.designDigest=undefined,j=>j.prd.previousRevision.designSnapshot.review.status='revise',
   j=>j.analysisSourceSnapshot.cacheKey='else',j=>j.prd.previousRevision.url='https://unit.feishu.cn/docx/Other'
 ]){
   const copy=structuredClone(job);mutate(copy);
   assert.equal(await readPrdRevisionBaseline(dataDir,copy,previous),null);
 }
 q.prd.delivery={...q.prd.designDelivery,url:'https://unit.feishu.cn/docx/Final'};
 assert.equal(previousPrdDelivery(q,job.prd.revision).url,q.prd.delivery.url);
});

test('a reviewed page derived from H5 survives the next turn with its own label and rejects a changed origin',async t=>{
 const {job,refs,dataDir}=await submitReview(t,true);
 const edited=refs.find(r=>r.kind==='reviewed-prototype');
 assert.equal(refs.length,3);assert.deepEqual(edited.previousKeys,['submit-history']);
 const spec=JSON.stringify({mode:'draft-reference',prototypeKey:'submit-history',referenceId:edited.referenceId});
 const result=await producePrdPrototype(dataDir,job,spec);
 assert.equal(result.provenance.provider,'prd-reviewed-prototype');
 for(const change of [{chatId:'oc_wrong'},{senderId:'ou_wrong'},{sourceEnvironment:'sit'},
   {projectId:'else'},{originProfile:'else'},{originMessageId:'om_other'}]){
   const altered={...job,...change};
   assert.equal(priorDesignReview(altered),null);
   await assert.rejects(readPrdDraftReference(dataDir,altered,edited.referenceId));
 }
 await writeFile(job.attachments.find(a=>a.id===edited.attachmentId).path,'changed');
 await assert.rejects(readPrdDraftReference(dataDir,job,edited.referenceId));
});
