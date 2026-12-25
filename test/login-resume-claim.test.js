import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {JsonStore} from '../src/shared/store.js';
import {planQuery} from '../src/shared/environment-access.js';
import {pollWebsiteLogins} from '../src/control-plane/website-query.js';
import {failureDiagnostic} from '../src/shared/failure-diagnostic.js';
async function fixture(t,{readEndpoints}={}){
 const dir=await mkdtemp(path.join(os.tmpdir(),'login-claim-')),previous=process.env.AGENTOS_ENVIRONMENTS_FILE;
 process.env.AGENTOS_ENVIRONMENTS_FILE=path.join(dir,'env.json');
 t.after(async()=>{if(previous===undefined)delete process.env.AGENTOS_ENVIRONMENTS_FILE;else process.env.AGENTOS_ENVIRONMENTS_FILE=previous;await rm(dir,{recursive:true,force:true});});
 const cfg={version:1,environments:{web:{projectId:'demo',kind:'website',tier:'prd',credentialRef:'test',baseUrl:'https://jobs.example/admin',membersRead:false,ownerOpenIdsByProfile:{owner:['ou_admin']},queries:{investigate:{reviewed:true,mode:'investigate',description:'查看任务',browser:true,maxRows:20,timeoutMs:1000,parameters:[{name:'purpose',type:'string'}]}}}}};
 if(readEndpoints)cfg.environments.web.queries.investigate.readEndpoints=readEndpoints;
 await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(cfg));
 const plan=planQuery(cfg,{environmentId:'web',queryId:'investigate',parameters:['查看任务记录']},'demo',{senderId:'ou_member',profile:'owner'});
 const file=path.join(dir,'state.json'),store=new JsonStore(file);
 await store.createJob({id:'ignored',projectId:'demo',senderId:'ou_member',originProfile:'owner',questionId:'question',stage:'developer',taskIntent:'analysis',workflow:'single_developer',instruction:'查看任务'});
 const j=(await store.read()).jobs[0];
 await store.transact(s=>{Object.assign(s.jobs[0],{status:'queued',environmentAccess:{...plan,approvedBy:'ou_admin',approvedAt:new Date().toISOString()}});});
 const first=await store.leaseNext('runner');await store.claimEnvironment(j.id,{leaseId:first.lease.id,runnerId:'runner'});
 const wait=async()=>store.transact(s=>{const j=s.jobs[0];j.status='awaiting_clarification';j.lease=null;j.result={browserLoginRequired:true,browserCheckpoint:{steps:['prior evidence'],results:[]}};});
 await wait();return{store,file,id:j.id,first,cfg,wait};
}
test('real store login continuation survives restart, accepts one new lease, rejects stale and repeated claims',async t=>{
 const f=await fixture(t),before=await f.store.getJob(f.id);
 await pollWebsiteLogins({store:f.store,websiteBrowser:{loginReady:async()=>true}});
 const restarted=new JsonStore(f.file),resumed=await restarted.leaseNext('runner');
 await assert.rejects(restarted.claimEnvironment(f.id,{leaseId:f.first.lease.id,runnerId:'runner'}),/租约/);
 const identity={leaseId:resumed.lease.id,runnerId:'runner'};
 const outcomes=await Promise.allSettled([restarted.claimEnvironment(f.id,identity),restarted.claimEnvironment(f.id,identity)]);
 assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
 assert.match(outcomes.find(x=>x.status==='rejected').reason.message,/QUERY_ALREADY_STARTED/);
 const after=await restarted.getJob(f.id);
 assert.equal(after.environmentAccess.startedAt,before.environmentAccess.startedAt);assert.equal(after.environmentAccess.scopeHash,before.environmentAccess.scopeHash);
 assert.equal(after.senderId,'ou_member');assert.equal(after.questionId,'question');assert.equal(after.browserResumeClaim,undefined);assert.deepEqual(after.browserCheckpoint.steps,['prior evidence']);
 assert.equal(after.events.filter(x=>x.type==='environment_query_resumed').length,1);
 // A later login expiry can issue another distinct continuation, not unlimited retries.
 await f.wait();await pollWebsiteLogins({store:restarted,websiteBrowser:{loginReady:async()=>true}});
 const again=await restarted.leaseNext('runner');await restarted.claimEnvironment(f.id,{leaseId:again.lease.id,runnerId:'runner'});
});
test('expired read scope at login refreshes policy authorization; cancellation never resumes',async t=>{
 const f=await fixture(t);await f.store.transact(s=>{s.jobs[0].environmentAccess=planQuery(f.cfg,{environmentId:'web',queryId:'investigate',parameters:['查看任务记录']},'demo',{senderId:'ou_member',profile:'owner'},Date.now()-3600000);});
 const context={store:f.store,websiteBrowser:{loginReady:async()=>true}};await pollWebsiteLogins(context);
 const j=await f.store.getJob(f.id);assert.equal(j.status,'queued');assert.equal(j.environmentAccess.approvedBy,'policy:read-only');assert.equal(j.browserResumeClaim.scopeHash,j.environmentAccess.scopeHash);assert.equal((await f.store.leaseNext('runner')).id,f.id);
 await f.store.transact(s=>{s.jobs[0].status='cancelled';});await pollWebsiteLogins(context);assert.equal((await f.store.getJob(f.id)).status,'cancelled');
});
test('scope changes after login detection invalidate continuation before claim',async t=>{
 const f=await fixture(t);await pollWebsiteLogins({store:f.store,websiteBrowser:{loginReady:async()=>true}});
 const leased=await f.store.leaseNext('runner');f.cfg.environments.web.baseUrl='https://different.example/';await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(f.cfg));
 await assert.rejects(f.store.claimEnvironment(f.id,{leaseId:leased.lease.id,runnerId:'runner'}));
 assert.equal((await f.store.getJob(f.id)).events.filter(x=>x.type==='environment_query_resumed').length,0);
});
test('duplicate claim diagnostic identifies continuation problem rather than asking to expand scope',()=>{
 const text=failureDiagnostic(new Error('[QUERY_ALREADY_STARTED] internal detail'));
 assert.match(text,/任务接续校验/);assert.doesNotMatch(text,/SCOPE_LIMIT|扩大范围|internal detail/);
});

test('approved native cloud sheet resumes the old waiting task without personal browser credentials',async t=>{
 const f=await fixture(t);f.cfg.environments.web.baseUrl='https://example.feishu.cn/wiki/Node123';await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(f.cfg));await f.store.transact(s=>{s.jobs[0].environmentAccess=planQuery(f.cfg,{environmentId:'web',queryId:'investigate',parameters:['查看任务记录']},'demo',{senderId:'ou_member',profile:'owner'});});let denied=true;const calls=[];const context={store:f.store,feishu:{cloudRequest:async(route,params,options)=>{calls.push(options.profile);if(denied)throw Error('99991672 app_scope_not_applied');if(route.includes('get_node'))return {node:{obj_type:'sheet',obj_token:'Sheet123'}};return {sheets:[{sheet_id:'tab123',grid_properties:{row_count:2,column_count:1}}]};}},websiteCredentials:{recoverLogin:async()=>{throw Error('personal password path must not run');}},websiteBrowser:{loginStatusFor:async()=>{throw Error('browser must not run');}}};await pollWebsiteLogins(context);let j=await f.store.getJob(f.id);assert.equal(j.status,'awaiting_clarification');assert.match(j.result.summary,/只读权限/);denied=false;await pollWebsiteLogins(context);j=await f.store.getJob(f.id);assert.equal(j.status,'queued');assert.equal(j.result,null);assert.equal(j.originProfile,'owner');assert.equal(j.senderId,'ou_member');assert.ok(j.browserResumeClaim);assert.ok(calls.every(x=>x==='owner'));
});
test('macOS browser automation denial preserves actionable category and original credentials; same scope resumes after recovery',async t=>{const f=await fixture(t);let denied=true;const context={store:f.store,websiteBrowser:{loginStatusFor:async()=>{if(denied)throw Error('Chrome自动化不可用，请检查macOS自动化权限和Chrome Apple事件JavaScript开关');return{pageReady:true};},loginReady:async()=>true}};await pollWebsiteLogins(context);let j=await f.store.getJob(f.id);assert.equal(j.result.browserLoginDiagnostic.code,'BROWSER_AUTOMATION');assert.match(j.result.summary,/不是网站密码错误/);const checkpoint=j.result.browserCheckpoint;denied=false;await pollWebsiteLogins(context);j=await f.store.getJob(f.id);assert.equal(j.status,'queued');assert.deepEqual(j.browserCheckpoint,checkpoint);assert.equal(j.senderId,'ou_member');assert.equal(j.originProfile,'owner');});


test('changed website configuration identifies stale authorization, retains evidence and never retries passwords or silently widens scope',async t=>{
 const f=await fixture(t);const old=await f.store.getJob(f.id);await f.store.transact(s=>{s.jobs[0].availableSourceReviewPolicy='preserve-and-review-v1';s.jobs[0].context=[{kind:'environment_result',result:{outcome:'partial',summary:'Verified existing source evidence',environmentEvidence:{environmentId:'db',readAt:new Date().toISOString(),businessQueryCount:1,rowCount:1,resultHash:'a'.repeat(64)}}}];});
 f.cfg.environments.web.loginNavigation={interactive:true,remoteQr:true,steps:['登录']};await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(f.cfg));let attempts=0;const context={store:f.store,websiteCredentials:{recoverLogin:async()=>{attempts++;throw Error('must not reach');}},websiteBrowser:{loginReady:async()=>true}};
 await pollWebsiteLogins(context);const j=await f.store.getJob(f.id);assert.equal(j.status,'awaiting_clarification');assert.equal(j.result.browserLoginDiagnostic.code,'QUERY_SCOPE_CHANGED');assert.match(j.result.summary,/旧任务.*重新核验/);assert.match(j.result.summary,/Verified existing source evidence/);assert.equal(j.result.availableEvidence.length,1);assert.equal(attempts,0);assert.deepEqual(j.environmentAccess,old.environmentAccess);assert.equal(j.senderId,old.senderId);assert.equal(j.originProfile,old.originProfile);
 const result=JSON.stringify(j.result);await pollWebsiteLogins(context);assert.equal(JSON.stringify((await f.store.getJob(f.id)).result),result);
});

const endpoint={reviewed:true,path:'/api/bootstrap/features',method:'GET'};
async function delayedFailure(t){
 const f=await fixture(t,{readEndpoints:[endpoint]});
 await f.store.transact(s=>{
  const j=s.jobs[0];j.availableSourceReviewPolicy='preserve-and-review-v1';j.continuousInvestigation=true;
  s.questions??={};s.questions.question={id:'question',projectId:j.projectId,senderId:j.senderId,generation:1};
 });
 const failure={path:endpoint.path,method:endpoint.method,status:502,authStatus:200,observedAt:new Date().toISOString(),message:'untrusted-body'};
 const status={pageReady:false,loginRequired:true,loginState:'initialization_error',websiteInitializationFailure:failure};
 const released=[];
 const context={store:f.store,websiteBrowser:{loginStatusFor:async()=>status,release:async id=>released.push(id),
   loginReady:async()=>assert.fail('must not resume the same grant')}};
 return {...f,context,status,failure,released};
}
test('delayed bootstrap failure returns to the original source review once, without business rows or a login grant',async t=>{
 const f=await delayedFailure(t);
 const before=await f.store.getJob(f.id);
 await Promise.all([pollWebsiteLogins(f.context),pollWebsiteLogins(f.context)]);
 await pollWebsiteLogins(f.context);
 const resumed=await new JsonStore(f.file).getJob(f.id);
 assert.equal(resumed.status,'queued');assert.equal(resumed.id,before.id);
 assert.equal(resumed.questionId,before.questionId);assert.equal(resumed.senderId,before.senderId);
 assert.equal(resumed.environmentAccess,undefined);assert.equal(resumed.browserResumeClaim,undefined);
 assert.equal(resumed.deferredWebsiteReads.length,1);
 assert.deepEqual(resumed.deferredWebsiteReads[0].result.browserCheckpoint,before.result.browserCheckpoint);
 const review=resumed.context.at(-1);assert.equal(review.kind,'environment_unavailable');
 assert.equal(review.result.websiteInitializationFailure.status,502);
 assert.match(review.result.summary,/登录.*200.*初始化.*502/s);assert.match(review.result.finalMessage,/后端/);
 assert.doesNotMatch(JSON.stringify(resumed),/untrusted-body|请重新登录/);
 assert.deepEqual(f.released,[f.id]);assert.equal((await f.store.read()).questions.question.generation,2);
});
test('late diagnostic cannot replace a withdrawn, superseded or cancelled task, or escape the approved read path',async t=>{
 const f=await delayedFailure(t);
 const before=await f.store.getJob(f.id),plan=before.environmentAccess;
 const expected={scopeHash:plan.scopeHash,startedAt:plan.startedAt,reason:'initialization_error',initializationFailure:f.failure};
 for(const change of [{scopeHash:'stale'},{startedAt:'wrong'},{initializationFailure:{...f.failure,path:'/outside'}},{initializationFailure:{...f.failure,status:403}}])
  assert.equal(await f.store.deferUnavailableWebsite(f.id,{...expected,...change}),false);
 await f.store.transact(s=>{s.questions.question.withdrawnAt=new Date().toISOString();});
 assert.equal(await f.store.deferUnavailableWebsite(f.id,expected),false);
 await f.store.transact(s=>{delete s.questions.question.withdrawnAt;s.jobs.push({...structuredClone(before),id:'newer'});});
 assert.equal(await f.store.deferUnavailableWebsite(f.id,expected),false);
 await f.store.transact(s=>{s.jobs.pop();s.jobs[0].status='cancelled';});
 assert.equal(await f.store.deferUnavailableWebsite(f.id,expected),false);
 assert.equal((await f.store.getJob(f.id)).status,'cancelled');
});

test('no login loop or duplicate review on a previously deferred identical failure, preserving business evidence',async t=>{
 const f=await delayedFailure(t);
 await f.store.transact(s=>{
  const j=s.jobs[0],p=j.environmentAccess;
  j.deferredWebsiteReads=[{environmentId:p.environmentId,configHash:p.configHash,reason:'initialization_error',initializationFailure:{...f.failure}}];
  j.context=[{stage:'developer',kind:'environment_result',result:{outcome:'partial',summary:'已核实三条业务记录',
    environmentEvidence:{readAt:new Date().toISOString(),environmentId:'prior',rowCount:3,businessQueryCount:1,resultHash:'a'.repeat(64)}}}];
 });
 await pollWebsiteLogins(f.context);await pollWebsiteLogins(f.context);
 const j=await f.store.getJob(f.id);
 assert.equal(j.status,'awaiting_clarification');assert.ok(!j.result.browserLoginRequired);
 assert.equal(j.environmentAccess,undefined);assert.equal(j.browserResumeClaim,undefined);
 assert.match(j.result.summary,/三条业务记录/);assert.match(j.result.finalMessage,/接口恢复/);
 assert.deepEqual(f.released,[j.id]);
});
test('an earlier unconfirmed service_error is not upgraded by a stale, pre-grant observation',async t=>{
 const f=await delayedFailure(t);
 f.failure.observedAt='2000-01-01T00:00:00.000Z';
 await pollWebsiteLogins(f.context);
 const j=await f.store.getJob(f.id);
 assert.equal(j.status,'awaiting_clarification');assert.equal(j.result.browserLoginRequired,true);
 assert.equal(j.deferredWebsiteReads,undefined);assert.deepEqual(f.released,[]);
});
