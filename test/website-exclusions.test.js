import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {JsonStore} from '../src/shared/store.js';
import {catalog,loadEnvironments,planQuery,verifyApprovedPlan} from '../src/shared/environment-access.js';
import {taskReadCatalog} from '../src/shared/integration-peers.js';
import {queryRejection} from '../src/shared/query-repair.js';
import {prepareWebsiteQuery,pollWebsiteLogins} from '../src/control-plane/website-query.js';
import {authorizeWebsiteRequest} from '../src/control-plane/website-authorization.js';

const site='https://reports.example.org/start', other='https://other.example.org/reports';
const entry=baseUrl=>({projectId:'demo',tier:'prd',kind:'website',baseUrl,credentialRef:'fixture',
  membersRead:true,ownerOpenIdsByProfile:{helper:['ou_admin']},queries:{investigate:{
    mode:'investigate',browser:true,reviewed:true,maxRows:20,description:'只读核对',
    timeoutMs:1000,parameters:[{name:'purpose',type:'string'}]}}});
const actor={profile:'helper',senderId:'ou_member'};
const cfg=()=>({version:1,environments:{report:entry(site),other:entry(other)}});
const request=id=>({environmentId:id,queryId:'investigate',parameters:['按日期查已核实来源']});
const policy={excludedWebsiteHosts:['Reports.Example.org.']};
const base={projectId:'demo',originProfile:actor.profile,senderId:actor.senderId,agentProfile:'helper',
  sourceEnvironment:'prd',questionId:'q',stage:'developer',workflow:'single_developer',
  taskIntent:'analysis',continuousInvestigation:true,instruction:'按日期导出',context:[]};
const context={projects:{projects:{demo:{}},ownerOpenIdsByProfile:{helper:['ou_admin']}}};
const excluded=e=>e.queryDiagnostic?.code==='WEBSITE_SOURCE_EXCLUDED';
async function file(t,value){
  const dir=await mkdtemp(path.join(os.tmpdir(),'source-exclusions-'));
  const prior=process.env.AGENTOS_ENVIRONMENTS_FILE;
  const name=path.join(dir,'env.json');process.env.AGENTOS_ENVIRONMENTS_FILE=name;
  t.after(async()=>{if(prior===undefined)delete process.env.AGENTOS_ENVIRONMENTS_FILE;
    else process.env.AGENTOS_ENVIRONMENTS_FILE=prior;await rm(dir,{recursive:true,force:true});});
  await writeFile(name,JSON.stringify(value));return {dir,name};
}
test('excluded websites disappear from discovery and cannot reuse a grant, alias or deep link',()=>{
  const c=cfg(),old=planQuery(c,request('report'),'demo',actor);
  c.environments.alias=entry('http://legacy.example.org/reports');
  c.websiteAliases=[{projectId:'demo',tier:'prd',from:c.environments.alias.baseUrl,to:site}];
  Object.assign(c,policy);
  assert.deepEqual(catalog(c,'demo').map(e=>e.environmentId),['other']);
  assert.throws(()=>verifyApprovedPlan(c,old),excluded);
  for(const id of ['report','alias'])assert.throws(()=>planQuery(c,request(id),'demo',actor),excluded);
  assert.throws(()=>planQuery(c,{...request('other'),websiteTarget:site},'demo',actor),excluded);
  assert.equal(verifyApprovedPlan(c,planQuery(c,request('other'),'demo',actor)).baseUrl,other);
  assert.match(JSON.stringify(taskReadCatalog(c,context.projects,base)),/reports\.example\.org/i);
});
test('runtime guard before dynamic registration covers ports, trailing dots, subdomains and canonical aliases',async t=>{
  const c={...cfg(),...policy,websiteAliases:[{projectId:'demo',tier:'prd',from:'https://legacy.example.org/r',to:site}]};
  const {name}=await file(t,c);
  for(const url of ['https://REPORTS.EXAMPLE.ORG.:8443/d?q=1','http://view.reports.example.org/d',
    'https://legacy.example.org/r','https://reports.example.org/start#/report/23']){
    await assert.rejects(prepareWebsiteQuery(context,base,{url,tier:'prd',purpose:'核查来源'}),e=>{
      assert(excluded(e),e.message);const diag=queryRejection(e,base);
      assert.equal(diag.retry,true);assert.match(diag.correction,/只读/);assert(!JSON.stringify(diag).includes(url));return true;
    });
  }
  assert.deepEqual(JSON.parse(await readFile(name)),c);
  const ok=await prepareWebsiteQuery(context,base,{url:'https://otherreports.example.org/view',tier:'prd',purpose:'核对'});
  const saved=await loadEnvironments(name);assert(saved.environments[ok.environmentId]);assert.deepEqual(saved.excludedWebsiteHosts,c.excludedWebsiteHosts);
});
test('invalid deployment policy cannot silently drop the requested exclusion',async t=>{
  const {name}=await file(t,cfg());
  for(const excludedWebsiteHosts of [null,'reports.example.org',[false],['*.bogus'],['example.org/path'],['https://example.org'],['user@example.org'],['example.org:22'],['example..org'],['']]){
    await writeFile(name,JSON.stringify({...cfg(),excludedWebsiteHosts}));
    await assert.rejects(loadEnvironments(name),/excludedWebsiteHosts/);
  }
});
test('even an allowed active or waiting page cannot request a forbidden subresource',async t=>{
  const c={...cfg(),...policy};await file(t,c);
  const plan=planQuery(c,request('other'),'demo',actor);
  const job={...base,id:'bound',status:'running',environmentAccess:plan};
  const local={store:{getJob:async()=>job}};
  for(const status of ['running','awaiting_clarification']){
    job.status=status;job.result={browserLoginRequired:true};
    assert.equal(await authorizeWebsiteRequest(local,job,true,{url:()=>site}),false);
    assert.equal(await authorizeWebsiteRequest(local,job,true,{url:'https://reports.example.org:444/x'}),false);
    assert.equal(await authorizeWebsiteRequest(local,job,true,{url:()=>other}),true);
  }
});
test('a policy added during interactive login resumes the same read-only question once, even when only metadata exists',async t=>{
  const c=cfg(),p=planQuery(c,request('report'),'demo',actor);
  const {dir}=await file(t,{...c,...policy});
  const store=new JsonStore(path.join(dir,'state.json'));
  await store.createJob(base);
  const initial=(await store.snapshot()).jobs[0];
  await store.transact(s=>{
    s.questions??={};s.questions.q={id:'q',createdAt:new Date().toISOString(),generation:1,projectId:'demo'};
    Object.assign(s.jobs[0],base,{status:'awaiting_clarification',environmentAccess:p,
      context:[{kind:'environment_result',result:{summary:'已经核对字段',environmentEvidence:{businessQueryCount:0}}}],
      result:{browserLoginRequired:true,browserLoginState:'interactive_login_required',loginUrl:site},
      browserCheckpoint:{steps:[]},browserResumeClaim:{scopeHash:p.scopeHash},
      analysisContinuation:{questionId:'q',threadId:'old-thread'}});
  });
  let visits=0;const never=async()=>{visits++;throw Error('unexpected login');};
  const local={...context,store,websiteCredentials:{recoverLogin:never},websiteBrowser:{loginStatusFor:never}};
  await pollWebsiteLogins(local);await pollWebsiteLogins(local);
  const job=await store.getJob(initial.id);
  assert.equal(visits,0);assert.equal(job.status,'queued');assert.equal(job.result,null);
  assert.equal(job.environmentAccess,undefined);assert.equal(job.browserCheckpoint,undefined);
  assert.equal(job.browserResumeClaim,undefined);assert.equal(job.analysisContinuation.threadId,'old-thread');
  assert.equal(job.context[0].result.summary,'已经核对字段');
  assert.equal(job.context.at(-1).kind,'environment_unavailable');
  assert.equal(job.context.at(-1).result.availableEvidence.length,0);
  assert.equal(job.events.filter(e=>e.type==='website_source_excluded').length,1);
  assert.equal((await store.snapshot()).questions.q.generation,2);
});

import {WebsiteCredentialService} from '../src/control-plane/website-credentials.js';
import {RemoteLoginQr} from '../src/control-plane/remote-login-qr.js';
test('a credential reply to an excluded topic cannot fall through to another topic or call any login adapter',async()=>{
  const c=cfg(), p=planQuery(c,request('report'),'demo',actor), p2=planQuery(c,request('other'),'demo',actor);
  Object.assign(c,policy);
  const waiting=(id,environmentAccess)=>({...base,id,chatId:'chat',questionId:id,status:'awaiting_clarification',
    result:{browserLoginRequired:true},environmentAccess});
  const j=waiting('one',p), jobs=[j,waiting('two',p2)];
  const state={jobs,questions:{one:{messageId:'one'},two:{messageId:'two'}}};
  const replies=[],calls=[];
  const record=key=>async()=>{calls.push(key);return {authenticated:true};};
  const local={store:{read:async()=>state,getJob:async()=>j},feishu:{reply:async(id,text)=>replies.push(text)},
    websiteBrowser:{loginStatusFor:record('status'),submitCredentials:record('submit')}};
  const load=async()=>c,blocked=c.environments.report;
  const cred=new WebsiteCredentialService(local,{load,read:record('read'),save:record('save')});
  const evt={chat_type:'group',chat_id:'chat',root_id:'one',agent_profile:'helper',sender_id:'ou_admin',content:'synthetic / fake-test'};
  await cred.handle(evt);
  assert.equal(replies.length,1);assert.match(replies[0],/跳过|排除/);
  assert(!replies[0].includes('synthetic')&&!replies[0].includes('fake-test'));
  assert.equal((await cred.recoverLogin(j,blocked)).loginState,'source_excluded');
  assert.equal(await new RemoteLoginQr(local,{load}).valid(j,blocked,{profile:'helper'}),false);
  assert.deepEqual(calls,[]);
  await cred.handle({...evt,root_id:'two'});
  assert.deepEqual(calls,['save','submit']);
});
test('previous grants and nested URLs of a corrected entry honor exclusions within the same project and tier',async t=>{
  const c=cfg(), oldSite='https://history.example.org/views';
  c.environments.legacy=entry(oldSite);
  const p=planQuery(c,request('legacy'),'demo',actor);
  c.websiteAliases=[{projectId:'demo',tier:'prd',from:oldSite,to:site}];
  Object.assign(c,policy);await file(t,c);
  assert.throws(()=>verifyApprovedPlan(c,p),excluded);
  await assert.rejects(prepareWebsiteQuery(context,base,{url:oldSite+'/ledger',tier:'prd',purpose:'核对'}),excluded);
  const ok=await prepareWebsiteQuery(context,base,{url:oldSite+'-other',tier:'prd',purpose:'核对'});
  assert(ok.environmentId);
  const valid={...base,id:'allowed',status:'running',environmentAccess:planQuery(c,request('other'),'demo',actor)};
  assert.equal(await authorizeWebsiteRequest({store:{getJob:async()=>valid}},valid,false,{url:()=>oldSite+'/data'}),false);
  assert.equal(await authorizeWebsiteRequest({store:{getJob:async()=>valid}},valid,false,{url:()=>oldSite+'2/data'}),true);
  c.websiteAliases[0].tier='uat';
  assert.equal(verifyApprovedPlan(c,p).baseUrl,oldSite);
});
test('replan skips changed grants, a withdrawn topic and tasks outside read-only continuation',async t=>{
  const c=cfg(),p=planQuery(c,request('report'),'demo',actor);
  const {dir}=await file(t,{...c,...policy});const store=new JsonStore(path.join(dir,'state.json'));
  const {job}=await store.createJob(base);
  const pending={...base,status:'awaiting_clarification',environmentAccess:p,result:{browserLoginRequired:true}};
  for(const change of [{status:'cancelled'},{continuousInvestigation:false},{taskIntent:'development'},
      {environmentAccess:{...p,tier:'uat'}},{environmentAccess:{...p,parameters:['changed']}},
      {environmentAccess:{...p,projectId:'other'}},{environmentAccess:{...p,approvedBy:'unknown'}},
      {environmentAccess:{...p,scopeHash:'wrong'}},{}, {result:{browserLoginRequired:false}}]){
    await store.transact(s=>{
      s.questions??={};s.questions.q={id:'q',generation:3,projectId:'demo',...(!Object.keys(change).length?{withdrawnAt:'2026-01-01'}:{})};
      Object.assign(s.jobs[0],pending,change);
    });
    const before=await store.getJob(job.id);
    assert.equal(await store.deferExcludedWebsite(job.id,p.scopeHash),false,JSON.stringify(change));
    assert.deepEqual(await store.getJob(job.id),before);
  }
});
test('a skipped site does not exhaust a running investigation or grant the next entry',async t=>{
  const c={...cfg(),...policy};const {dir}=await file(t,c);
  const store=new JsonStore(path.join(dir,'state.json'));
  const {job}=await store.createJob(base);
  await store.transact(s=>{Object.assign(s.jobs[0],base,{continuousRejectedCount:2});});
  const leased=await store.leaseNext('runner'), identity={runnerId:'runner',leaseId:leased.lease.id};
  let diag;
  try{planQuery(c,request('report'),'demo',actor);}catch(e){diag=queryRejection(e,base);}
  const res=await store.rejectContinuousEnvironment(job.id,identity,{websiteQuery:{url:site}},diag);
  assert.equal(res.stalled,false);assert.equal(res.job.continuousRejectedCount,2);
  assert(!res.job.environmentAccess);
  const next=planQuery(c,request('other'),'demo',actor);
  const started=await store.beginContinuousEnvironment(job.id,identity,next,{outcome:'needs_clarification',
    finalMessage:'另查已授权的业务来源',environmentQuery:request('other'),threadId:'same'});
  assert.equal(started.environmentAccess.environmentId,'other');
  assert.equal(verifyApprovedPlan(c,started.environmentAccess).baseUrl,other);
});

test('exclude only an eligible active question, never reopen an older job, closed group topic or a pending turn',async t=>{
  const c=cfg(),p=planQuery(c,request('report'),'demo',actor);
  const {dir}=await file(t,{...c,...policy});const store=new JsonStore(path.join(dir,'state.json'));
  const {job}=await store.createJob(base);
  const pending={...base,chatId:'one',status:'awaiting_clarification',environmentAccess:p,result:{browserLoginRequired:true}};
  for(const change of ['superseded','pending','cancelled','wrong_bot','withdrawn','closed','archived','wrong_chat']){
    await store.transact(s=>{
      s.jobs=[{...s.jobs[0],...pending,events:[]}];
      s.questions??={};s.conversations=[];
      const q=s.questions.q={id:'q',profile:'helper',chatId:'one',generation:3,projectId:'demo',senderId:actor.senderId};
      if(change==='superseded')s.jobs.push({...s.jobs[0],id:'new-job',status:'running'});
      if(change==='pending')s.conversations.push({questionId:'q',status:'thinking'});
      if(change==='cancelled')s.jobs[0].events.push({type:'cancel_requested'});
      if(change==='wrong_bot')q.profile='other';
      if(change==='wrong_chat')q.chatId='two';
      if(['closed','archived','withdrawn'].includes(change))q[change+'At']='2026-01-01';
    });
    assert.equal(await store.deferExcludedWebsite(job.id,p.scopeHash),false,change);
    assert.equal((await store.getJob(job.id)).status,'awaiting_clarification');
  }
});
test('a removed entry stays inaccessible and a login refresh does not invent a new binding',async t=>{
  const c=cfg(),p=planQuery(c,request('report'),'demo',actor);
  delete c.environments.report;
  const {dir}=await file(t,{...c,...policy});const store=new JsonStore(path.join(dir,'state.json'));
  const {job}=await store.createJob(base);
  await store.transact(s=>{Object.assign(s.jobs[0],base,{status:'awaiting_clarification',result:{browserLoginRequired:true},environmentAccess:p});});
  const local={...context,store,websiteBrowser:{loginStatusFor:()=>assert.fail('no browser access')}};
  await pollWebsiteLogins(local);
  assert.equal((await store.getJob(job.id)).status,'awaiting_clarification');
  await assert.rejects(prepareWebsiteQuery(local,base,{url:site,tier:'prd',purpose:'读取报表'}),excluded);
  assert.equal((await loadEnvironments()).environments.report,undefined);
});

test('a reply to a deleted excluded login never reaches another login or ordinary chat',async()=>{
  const c=cfg(),plan=planQuery(c,request('report'),'demo',actor),allowed=planQuery(c,request('other'),'demo',actor);
  delete c.environments.report;
  Object.assign(c,policy);
  const paused=(id,p,url)=>({...base,id,chatId:'group',questionId:id,status:'awaiting_clarification',
    result:{browserLoginRequired:true,loginUrl:url},environmentAccess:p});
  const state={jobs:[paused('old',plan,site),paused('valid',allowed,other)],
    questions:{old:{messageId:'old-root'},valid:{messageId:'new-root'}},
    cardMessages:{'question:old':{messageId:'old-card',destination:{profile:'helper',chatId:'group'}}}};
  const sent=[],access=[];
  const cred=new WebsiteCredentialService({store:{read:async()=>state},feishu:{reply:async(_id,m)=>sent.push(m)},
    websiteBrowser:{submitCredentials:async()=>{access.push('submit');return {authenticated:true};}}},
    {load:async()=>c,save:async()=>access.push('save')});
  const evt={chat_type:'group',chat_id:'group',reply_to:'old-card',agent_profile:'helper',sender_id:'ou_admin'};
  for(const change of [
    {content:'sample / synthetic-only'},
    {content:'账号 sample 密码 synthetic-only',root_id:'old-root'},
    {content:'账号 sample 密码 synthetic-only',chat_type:'p2p',reply_to:null,root_id:'old-root'}
  ]){
    assert.equal((await cred.handle({...evt,...change}))?.credentialMessage,true);
    assert.match(sent.at(-1),/已跳过/);
    assert.doesNotMatch(sent.at(-1),/sample|synthetic-only|other\.example|回复对应/);
  }
  assert.deepEqual(access,[]);
  for(const content of ['换个来源，继续核对原数据','按事业部 / 经销商汇总','2026/06/01 至 2026/12/15','2026/6/1','PRD 2026/06/01','账号密码重置页面在哪里？']){
    assert.equal(await cred.handle({...evt,content}),null,content);
  }
  assert.equal(sent.length,3);
  await cred.handle({...evt,reply_to:null,root_id:'new-root',content:'sample / synthetic-only'});
  assert.deepEqual(access,['save','submit']);
});
