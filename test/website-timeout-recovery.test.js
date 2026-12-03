import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {planQuery} from '../src/shared/environment-access.js';
import {JsonStore} from '../src/shared/store.js';
import {websiteTimeoutRecoveryPlan} from '../src/shared/website-timeout-recovery.js';

const target='https://business.example/app/list';
const failure={method:'POST',path:'/api/lookup',status:524};
const result={outcome:'partial',summary:'正文已保存',threadId:'same-thread',
  handoffGate:{passed:true},verifiedArtifacts:[{path:'draft'}],handoff:{risks:['页面缺图']},sourceSync:{repositories:['fixture']},
  investigation:{blocker:{kind:'unavailable',evidence:'POST /api/lookup returned 524'}}};
const config={environments:{web:{kind:'website',tier:'prd',projectId:'business',baseUrl:'https://business.example/app/',
  ownerOpenIdsByProfile:{bot:[]},queries:{investigate:{mode:'investigate',description:'Read only',
    parameters:[{name:'purpose',type:'string'}],maxRows:10,timeoutMs:10000,
    readEndpoints:[{method:'POST',path:failure.path,reviewed:true}]}}}}};

function fixture(){
  const plan=planQuery(config,{environmentId:'web',queryId:'investigate',parameters:['查看配置'],websiteTarget:target},
    'business',{profile:'bot',senderId:'person'},Date.now()-20*60000);
  plan.startedAt=new Date(Date.now()-18*60000).toISOString();
  return {id:'j',questionId:'q',status:'running',stage:'developer',sourceEnvironment:'prd',taskIntent:'analysis',
    continuousInvestigation:true,projectId:'business',originProfile:'bot',senderId:'person',prd:{revision:5},
    lease:{id:'old',runnerId:'r'},events:[],context:[{kind:'environment_result',result:{summary:'保留的页面证据'}}],
    websiteTransientRead:{plan,failures:[failure],sourceEnvironment:'prd',revision:5}};
}

test('renew only a witnessed read timeout in the same approved project, environment and revision',()=>{
  const job=fixture(), old=job.websiteTransientRead.plan;
  const retry=websiteTimeoutRecoveryPlan(config,job,result);
  assert.deepEqual(retry.failure,failure);
  assert.equal(retry.scopeHash,old.scopeHash);
  assert.notEqual(retry.plan.scopeHash,old.scopeHash);
  assert.equal(retry.plan.startedAt,undefined);
  assert.deepEqual(retry.plan.parameters,old.parameters);
  assert.equal(retry.plan.websiteTarget,target);
  for(const evidence of ['/api/other returned 524','/api/lookup returned 403']){
    assert.equal(websiteTimeoutRecoveryPlan(config,job,{...result,investigation:{blocker:{kind:'unavailable',evidence}}}),null);
  }
  assert.equal(websiteTimeoutRecoveryPlan(config,{...job,prd:{revision:6}},result),null);
  assert.equal(websiteTimeoutRecoveryPlan(config,{...job,sourceEnvironment:'uat'},result),null);
  const changed=structuredClone(config);
  changed.environments.web.queries.investigate.maxRows=5;
  assert.equal(websiteTimeoutRecoveryPlan(changed,job,result),null);
});

test('queue the original task with a delayed lease and keep its report checkpoint',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const dir=await mkdtemp(path.join(os.tmpdir(),'website-timeout-recovery-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'state.json'),job=fixture();
  await writeFile(file,JSON.stringify({version:1,jobs:[job],questions:{q:{id:'q',prd:{revision:5}}},runners:{}}));
  const store=new JsonStore(file);
  const retry=websiteTimeoutRecoveryPlan(config,job,result);
  const queued=await store.appendEvent(job.id,{type:'completed',leaseId:'old',runnerId:'r',result},{websiteTimeoutRetry:retry});
  assert.equal(queued.event.type,'queued');
  assert.equal(queued.job.status,'queued');
  assert.equal(queued.job.prd.revision,5);
  assert.equal(queued.job.context.at(-1).result.threadId,'same-thread');
  assert.equal(queued.job.context[0].result.summary,'保留的页面证据');
  assert.equal(queued.job.result.websiteTimeoutWaiting,true);
  assert.equal(await store.leaseNext('r',['developer']),null);
  t.mock.timers.tick(30000);
  const leased=await store.leaseNext('r',['developer']);
  assert.equal(leased.id,'j');
  assert.equal(leased.environmentAccess.websiteTarget,target);
  assert.notEqual(leased.lease.id,'old');
});
