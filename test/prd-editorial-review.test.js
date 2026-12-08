import test from 'node:test';
import assert from 'node:assert/strict';
import {editorialCandidate,freshEditorialTurn,reviewPrdCandidate,prdCandidateDigest,editorialFindingSignature} from '../src/runner/prd-editorial-review.js';

const job={taskIntent:'analysis',projectId:'sales',prd:{independentReview:true},originalQuestion:'完善导入规则，明确并发和失败分支'};
const body='# 导入\n\n## 功能规则\n重复编码整批失败，保留旧值。';
test('review scope and digest refer to the matching final draft',async()=>{
 const r={outcome:'ready',documentRequests:[{format:'md',content:body}]};
 assert.equal(editorialCandidate(job,r),body);
 assert.equal(editorialCandidate({...job,prd:{}},r),null);
 assert.equal(editorialCandidate({...job,prd:null,originalQuestion:'完善 PRD 在线文档 https://tenant.feishu.cn/docx/asdfgh'},r),body);
 assert.equal(editorialCandidate({...job,taskIntent:'development'},r),null);
 assert.equal(editorialCandidate(job,{...r,outcome:'needs_clarification'}),null);
 const review=await reviewPrdCandidate({job,body,result:r},{turn:async(input,_,instructions)=>{
  assert.equal(input.body,body);
  assert.match(instructions,/独立/);
  assert.match(instructions,/不调用工具/);
  return {status:'revise',findings:[{area:'rule',anchor:'功能规则',action:'明确导入的业务键组成。'}]};
 }});
 assert.equal(review.digest,prdCandidateDigest(body));
 assert.notEqual(review.digest,prdCandidateDigest(body+'。'));
 assert.equal(editorialFindingSignature(review),editorialFindingSignature({...review,findings:[{...review.findings[0],action:'补充精确键组合'}]}));
 await assert.rejects(reviewPrdCandidate({job,body},{turn:async()=>({status:'pass',findings:[{area:'rule',anchor:'x',action:'x'}]})}),/EDITORIAL_RESULT/);
});
test('reviewer starts a fresh ephemeral read-only thread without business tools',async()=>{
 const calls=[],app={start:async()=>{},request:async(method,params)=>{calls.push([method,params]);return {thread:{id:'independent'}};},
  turn:async(params)=>{calls.push(['turn',params]);return {text:'{"status":"pass","findings":[]}'};},close:async()=>{}};
 await freshEditorialTurn({body},{type:'object'},'独立审阅',{runtime:{model:'demo'},adapters:{app}});
 const [method,thread]=calls[0];assert.equal(method,'thread/start');assert.equal(thread.ephemeral,true);
 assert.equal(thread.sandbox,'read-only');assert.deepEqual(thread.dynamicTools,[]);assert.equal(thread.approvalPolicy,'never');
 assert.equal(calls[1][1].threadId,'independent');
});
