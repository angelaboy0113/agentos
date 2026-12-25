import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {catalog, fingerprint, loadEnvironments, planQuery, verifyApprovedPlan} from '../src/shared/environment-access.js';
import {websiteRequestBoundary} from '../src/shared/website-policy.js';
import {prepareWebsiteQuery} from '../src/control-plane/website-query.js';

const root = 'https://app.example.test/portal/';
const actor = {profile:'bot',senderId:'ou_member'};
const entry = (url, options={}) => ({
  kind:'website', projectId:'sales', tier:'uat', baseUrl:url, membersRead:true,
  ownerOpenIdsByProfile:{bot:['ou_admin']}, credentialRef:'site-login',
  queries:{investigate:{browser:true,mode:'investigate',reviewed:true,description:'页面读取',
    maxRows:20,timeoutMs:1000,parameters:[{name:'purpose',type:'string',maxLength:200}]}}, ...options
});
const rule = {method:'POST',path:'/api/session/permission',reviewed:true};
function fixture() {
  const source=entry(root+'balance');
  source.queries.investigate.readEndpoints=[{...rule},{method:'POST',path:'/api/private/report',reviewed:true}];
  return {version:1,environments:{
    source, legacy:entry(root+'monitor',{credentialRef:'never-saved'}),
    outside:entry('https://app.example.test/portal-other/monitor',{credentialRef:'other'}),
    production:entry(root+'balance',{tier:'prd',credentialRef:'prod-only'}),
    another:entry(root+'balance',{projectId:'another',credentialRef:'different'}),
    http:entry(root.replace('https:', 'http:'),{applicationRoot:true,credentialRef:'http-app'})
  }};
}
const request=(environmentId,extra={})=>({environmentId,queryId:'investigate',parameters:['read'],...extra});
const plan=(cfg,id='legacy',extra={})=>planQuery(cfg,request(id,extra),'sales',actor);
const trusted=()=>{const e=entry(root,{applicationRoot:true});e.queries.investigate.readEndpoints=[{...rule}];return e;};

test('legacy page id resolves the reviewed login and retains its exact page across serialization and renewal',async()=>{
  const cfg=fixture(), prior=plan(cfg);
  cfg.environments.app=trusted();
  const next=plan(cfg);
  assert.equal(next.environmentId,'app');
  assert.equal(next.websiteTarget,root+'monitor');
  assert.equal(verifyApprovedPlan(cfg,prior),cfg.environments.legacy);
  assert.equal(verifyApprovedPlan(cfg,next),cfg.environments.app);
  const {renewReadPlan}=await import('../src/shared/read-plan-renewal.js');
  const renewed=renewReadPlan(cfg,JSON.parse(JSON.stringify(next)),{...actor,projectId:'sales',starting:true},Date.parse(next.expiresAt)+10);
  assert.equal(renewed.websiteTarget,next.websiteTarget);
  assert.equal(renewed.environmentId,'app');
  assert.throws(()=>verifyApprovedPlan(cfg,{...next,websiteTarget:root+'balance'}));
  assert.throws(()=>renewReadPlan(cfg,prior,{...actor,projectId:'sales',starting:true},Date.parse(prior.expiresAt)+5));
});

test('an alias to a specific page keeps the corrected path, and an explicit in-app target retains its filters',()=>{
  const cfg=fixture();
  cfg.environments.app=trusted();
  cfg.websiteAliases=[{projectId:'sales',tier:'uat',from:cfg.environments.legacy.baseUrl,to:root+'prices'}];
  assert.equal(plan(cfg).websiteTarget,root+'prices');
  assert.equal(plan(cfg,'legacy',{websiteTarget:root+'prices?month=12'}).websiteTarget,root+'prices?month=12');
  for(const websiteTarget of [root+'../other/orders',root+'orders?token=sample',root+'#/save'])
    assert.throws(()=>plan(cfg,'legacy',{websiteTarget}));
});

test('a root plan cannot select a nested application with a different approved account',()=>{
  const cfg=fixture();cfg.environments.app=trusted();
  cfg.environments.inside=entry(root+'finance/',{applicationRoot:true,credentialRef:'finance'});
  assert.throws(()=>plan(cfg,'app',{websiteTarget:root+'finance/orders'}));
  assert.equal(plan(cfg,'inside',{websiteTarget:root+'finance/orders'}).environmentId,'inside');
});

test('preparation validates a reviewed read-only document against the app rules without registering a shadow entry',async t=>{
  const cfg=fixture();cfg.environments.app=trusted();
  cfg.environments.app.queries.investigate.readEndpoints.push({method:'GET',path:'/portal/invoices/edit',documentOnly:true,reviewed:true});
  const file=await tempConfig(t,cfg);
  const select=url=>prepareWebsiteQuery(context,{projectId:'sales',sourceEnvironment:'sit',originProfile:'bot'}, {url,tier:'uat',purpose:'read invoice'});
  const req=await select(root+'invoices/edit?invoice=127');
  assert.equal(req.environmentId,'app');assert.equal(req.websiteTarget,root+'invoices/edit?invoice=127');
  await assert.rejects(select(root+'invoices/save'));
  await assert.rejects(select(root+'invoices/edit?action=remove'));
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),cfg);
});

const context={projects:{projects:{},ownerOpenIdsByProfile:{bot:['ou_admin']}}};
async function tempConfig(t,config) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'app-login-')),before=process.env.AGENTOS_ENVIRONMENTS_FILE;
  const file=path.join(dir,'env.json');process.env.AGENTOS_ENVIRONMENTS_FILE=file;
  t.after(async()=>{if(before===undefined)delete process.env.AGENTOS_ENVIRONMENTS_FILE;else process.env.AGENTOS_ENVIRONMENTS_FILE=before;await rm(dir,{recursive:true,force:true});});
  await writeFile(file,JSON.stringify(config));await loadEnvironments();return file;
}

const bindings = () => import('../src/shared/website-application-review.js');
const review = cfg=>({sourceEnvironmentId:'source',sourceConfigHash:fingerprint(cfg.environments.source),
  projectId:'sales',tier:'uat',baseUrl:root,loginReads:[{method:'POST',path:rule.path}]});
const hasCredential=async ref=>ref==='site-login';
function pending(cfg){
  const question={id:'q',chatId:'group',profile:actor.profile,senderId:actor.senderId};
  const job={id:'j',questionId:'q',status:'awaiting_clarification',chatId:question.chatId,
    projectId:'sales',sourceEnvironment:'sit',senderId:actor.senderId,originProfile:actor.profile,
    environmentAccess:plan(cfg),result:{browserLoginRequired:true,browserCheckpoint:{step:3}}};
  return {question,job,projects:context.projects};
}

test('review reuses one credential reference and only selected bootstrap reads, leaving unrelated entries intact',async t=>{
  const {stageWebsiteApplication}=await bindings();
  const cfg=fixture(),old=structuredClone(cfg);
  const {config,environmentId}=await stageWebsiteApplication(cfg,review(cfg),hasCredential);
  assert.deepEqual(old,cfg);
  const rootEntry=config.environments[environmentId];
  assert.equal(rootEntry.credentialRef,'site-login');
  assert.deepEqual(rootEntry.queries.investigate.readEndpoints,[rule]);
  assert.deepEqual((await stageWebsiteApplication(config,review(cfg),hasCredential)).config,config);
  const file=await tempConfig(t,config);
  const urls=['monitor','balance','orders?day=2026-01-10#/items','invoices'];
  const requests=await Promise.all(urls.map(u=>prepareWebsiteQuery(context,{projectId:'sales',originProfile:'bot',sourceEnvironment:'sit'},
      {url:root+u,tier:'uat',purpose:'view page'})));
  const stored=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(stored,config);
  for(const [i,req]of requests.entries()){
    const grant=planQuery(stored,req,'sales',actor);
    assert.equal(grant.environmentId,environmentId);assert.equal(grant.websiteTarget,root+urls[i]);
    const entry=verifyApprovedPlan(stored,grant),rules=entry.queries.investigate.readEndpoints;
    const allowed=p=>websiteRequestBoundary(root,{url:new URL(p,root).href,method:'POST',body:'{}',resourceType:'xhr'},false,rules).allowed;
    assert.equal(allowed(rule.path),true);
    for(const denied of ['/api/private/report',rule.path+'/extra','/api/delete','https://other.example.test'+rule.path])
      assert.equal(allowed(denied),false);
  }
  const ids=catalog(stored,'sales').map(x=>x.environmentId);
  assert.ok(ids.includes(environmentId)&&ids.includes('outside')&&ids.includes('production')&&ids.includes('http'));
  assert.ok(!ids.includes('source')&&!ids.includes('legacy'));
  assert.equal(plan(stored,'outside').environmentId,'outside');
  assert.equal(plan(stored,'production').environmentId,'production');
});

test('review cannot infer a grant from a similar domain, an unavailable account, or a different policy',async()=>{
  const {stageWebsiteApplication}=await bindings();
  const cfg=fixture(),base=review(cfg);
  for(const patch of [{sourceConfigHash:'invalid'},{projectId:'another'},{tier:'prd'},
    {baseUrl:root.replace('https:','http:')},{baseUrl:root.replace('.test/','.test:8443/')},
    {baseUrl:root+'nested/'},{baseUrl:root+'?token=x'},{baseUrl:root+'#/'},
    {loginReads:[{method:'POST',path:'/api/unspecified'}]},{loginReads:[{method:'GET',path:rule.path}]},
    {loginReads:[...base.loginReads,...base.loginReads]}])
    await assert.rejects(stageWebsiteApplication(cfg,{...base,...patch},hasCredential));
  await assert.rejects(stageWebsiteApplication(cfg,base,async()=>true));
  await assert.rejects(stageWebsiteApplication(cfg,base,async()=>false));
  await assert.rejects(stageWebsiteApplication(cfg,base,async()=>{throw Error('vault unavailable');}));
  for(const edit of [
    x=>x.excludedWebsiteHosts=['app.example.test'],
    x=>x.environments.legacy.membersRead=false,
    x=>x.environments.legacy.ownerOpenIdsByProfile={bot:['ou_different']},
    x=>x.environments.legacy.applicationRoot=true,
    x=>x.environments.source.sharedReadBinding={},
    x=>x.environments.source.queries.investigate.readEndpoints[0].reviewed=false,
    x=>x.environments.source.queries.investigate.readEndpoints.push({...rule}),
    x=>x.environments.legacy.queries.investigate.readEndpoints=[{...rule,path:'/other/permission'}],
    x=>x.websiteAliases=[{projectId:'sales',tier:'uat',from:root,to:root+'alternate'}],
  ]){
    const copy=structuredClone(cfg);edit(copy);
    await assert.rejects(stageWebsiteApplication(copy,review(copy),hasCredential));
  }
});

test('one reviewed waiting job can be reissued against the approved root without mutating the old plan or checkpoint',async()=>{
  const {stageWebsiteApplication,rebindWaitingWebsite}=await bindings();
  const cfg=fixture(),original=pending(cfg);
  const {config,environmentId}=await stageWebsiteApplication(cfg,review(cfg),hasCredential);
  const old=structuredClone(original),now=Date.parse(original.job.environmentAccess.expiresAt)+123;
  const grant=rebindWaitingWebsite(config,environmentId,original,now);
  assert.deepEqual(original,old);
  assert.deepEqual(grant.parameters,old.job.environmentAccess.parameters);
  assert.equal(grant.approvalProfile,actor.profile);
  assert.equal(grant.environmentId,environmentId);assert.equal(grant.websiteTarget,root+'monitor');
  assert.equal(verifyApprovedPlan(config,grant,now),config.environments[environmentId]);
  for(const edit of [
    x=>x.question.withdrawnAt='yesterday',x=>x.job.status='running',x=>x.job.senderId='ou_unknown',
    x=>x.job.result.browserLoginRequired=false,x=>x.question.chatId='other',x=>x.job.originProfile='other',
    x=>x.job.projectId='another',x=>x.job.environmentAccess.parameters=['changed'],x=>x.job.browserResumeClaim={},
    x=>x.job.environmentAccess.approvedBy='none',x=>x.job.environmentAccess.tier='prd',
  ]){
    const copy=structuredClone(original);edit(copy);
    assert.throws(()=>rebindWaitingWebsite(config,environmentId,copy,now));
  }
  assert.throws(()=>rebindWaitingWebsite(config,'production',original,now));
});

async function restoring() {
  const {WebsiteBrowser}=await import('../src/control-plane/website-browser.js');
  const b=new WebsiteBrowser('/unused',{},async()=>true), calls=[];
  const home=root+'home',url=root+'prices?month=12',ready={pageReady:true,loginState:'ready'};
  let current=home;
  const s={job:{id:'job',environmentAccess:{queryId:'investigate'}},initialTarget:root+'balance',
    currentReadTarget:url,environment:trusted(),sawLogin:true,waiting:true,restoreTarget:true,blockedLoginReads:new Set(),
    refs:new Map([['old',{}]]),frameRefs:new Map(),assets:new Map(),pendingReads:new Set(),blockedResources:new Set(),
    resourceFailures:new Set(),pageErrors:new Set(),observedScripts:new Set(),
    page:{url:()=>current,bringToFront:async()=>{},evaluate:async()=>ready,
      goto:async (next,options)=>{calls.push({next,...options});current=next;}}};
  b.snapshot=async()=>({seen:current});
  b.screenshot=async()=>({captured:current});
  return {b,s,home,url,calls,land:next=>{current=next;}};
}

test('after sign-in restore the last authorized target before capture, discard stale refs and avoid unnecessary reloads',async()=>{
  const {b,s,url,calls}=await restoring();
  assert.equal((await b.perform(s,'browser_screenshot',{})).captured,url);
  assert.equal(calls.length,1);assert.equal(calls[0].timeout,30000);
  assert.equal(s.refs.size,0);
  s.waiting=true;
  assert.equal((await b.perform(s,'connection',{})).seen,url);
  assert.equal(calls.length,1);
});

test('a slow committed return is checked in the same tab without a second login or action',async()=>{
  const {b,s,url,calls,land}=await restoring();
  const timeout=Object.assign(Error('slow script'),{name:'TimeoutError'});
  s.page.goto=async t=>{calls.push(t);land(t);throw timeout;};
  assert.equal((await b.perform(s,'browser_snapshot',{})).seen,url);
  assert.equal(s.reloadAfterLogin,false);
  assert.equal(s.readDiagnostics.at(-1).kind,'navigation-timeout');
  assert.equal((await b.perform(s,'connection',{})).seen,url);
  assert.deepEqual(calls,[url]);
});

test('a return that never committed keeps its destination, rechecks authorization, and never snapshots the dashboard as success',async()=>{
  const {b,s,url,land}=await restoring();
  let count=0;
  s.page.goto=async t=>{if(++count===1)throw Object.assign(Error('uncommitted'),{name:'TimeoutError'});land(t);};
  await assert.rejects(b.perform(s,'connection',{}),/uncommitted/);
  assert.equal(s.reloadAfterLogin,true);
  b.authorize=async()=>false;
  await assert.rejects(b.perform(s,'connection',{}));
  assert.equal(count,1);
  b.authorize=async()=>true;
  assert.equal((await b.perform(s,'connection',{})).seen,url);
  assert.equal(count,2);
});

test('returning to a sign-in challenge after the application landing never counts as a usable page',async()=>{
  const {b,s,land}=await restoring();
  s.page.goto=async()=>{land(root+'login');s.page.evaluate=async()=>({loginRequired:true,pageReady:false,loginState:'login_required'});};
  const result=await b.perform(s,'browser_snapshot',{});
  assert.equal(result.loginRequired,true);
  assert.equal(result.seen,undefined);
});

test('an authenticated redirect to another ready screen is not evidence for the requested page',async()=>{
  const {b,s,home,land}=await restoring();
  s.page.goto=async()=>land(home);
  const result=await b.perform(s,'browser_snapshot',{});
  assert.equal(result.partial,true);assert.equal(result.pageStatus,'target_mismatch');assert.equal(result.seen,undefined);
});

test('reviewed roots share a browser within the application and never borrow a different account cookie',async t=>{
  const {stageWebsiteApplication}=await bindings();
  const {websiteBrowserSessionKey}=await import('../src/shared/website-policy.js');
  const cfg=fixture();
  cfg.environments.source.queries.investigate.readEndpoints[0].bodyParameters={view:['mine']};
  const {config,environmentId}=await stageWebsiteApplication(cfg,review(cfg),hasCredential);
  await tempConfig(t,config);
  const e=config.environments[environmentId],key=websiteBrowserSessionKey(e);
  assert.equal(websiteBrowserSessionKey(verifyApprovedPlan(config,plan(config))),key);
  assert.deepEqual(e.queries.investigate.readEndpoints[0].bodyParameters,{view:['mine']});
  for(const other of [cfg.environments.legacy,cfg.environments.outside,{...e,credentialRef:'replacement'},{...e,baseUrl:root+'other/'},
    {...e,tier:'prd'},{...e,projectId:'another'}])assert.notEqual(websiteBrowserSessionKey(other),key);
  for(const patch of [{applicationRoot:false},{applicationSession:'wrong'}]){
    await assert.rejects(tempConfig(t,{...cfg,environments:{app:{...e,...patch}}}));
  }
});

test('live document authorization also enforces nested app ownership without denying a shared API',async t=>{
  const {authorizeWebsiteRequest}=await import('../src/control-plane/website-authorization.js');
  const cfg=fixture();cfg.environments.app=trusted();
  cfg.environments.inside=entry(root+'finance/',{applicationRoot:true,credentialRef:'finance'});
  await tempConfig(t,cfg);
  const job={id:'job',status:'running',environmentAccess:plan(cfg,'app'),projectId:'sales'};
  const ctx={store:{getJob:async()=>job}};
  const can=(url,type='document')=>authorizeWebsiteRequest(ctx,job,false,{url:()=>url,resourceType:()=>type});
  assert.equal(await can(root+'finance/orders?month=12'),false);
  assert.equal(await can(root+'orders'),true);
  assert.equal(await can(root+'api/session/permission','xhr'),true);
});

test('post-login navigation detaches only pending reads from a replaced document',async()=>{
  for(const replaced of [true,false]){
    const {b,s,url,land}=await restoring();
    const stale={},fresh={},ready={pageReady:true,loginState:'ready'};
    s.pendingReads.add(stale);s.detachedReads=new WeakSet();
    let epoch=1;
    s.page.evaluate=async f=>String(f).includes('performance.timeOrigin')?epoch:ready;
    s.page.goto=async t=>{land(t);s.pendingReads.add(fresh);if(replaced)epoch++;};
    assert.equal((await b.perform(s,'browser_snapshot',{})).seen,url);
    assert.equal(s.pendingReads.has(stale),!replaced);
    assert.equal(s.detachedReads.has(stale),replaced);
    assert.equal(s.pendingReads.has(fresh),true);
    assert.equal(s.detachedReads.has(fresh),false);
    if(replaced)assert.equal(s.lastReadDetach.serverCancellationConfirmed,false);
  }
});

test('a blank committed login landing with script parse failure retries the document once without retrying credentials',async()=>{
  const {b,s,url,land}=await restoring();
  land(url);s.waiting=false;s.pendingLoginLanding=url;
  s.pageErrors.add('SyntaxError');s.blockedResources.add('https://static.example.test/theme.css');
  s.staticRecoveryTargets=new Set();s.recoverableStaticFailures=new Set();
  const requests=[];
  b.authorize=async(job,waiting,r)=>{requests.push([waiting,r.method(),r.url()]);return true;};
  s.page.evaluate=async()=>true;
  b.loginStatus=async()=>({loginState:'loading',loginRequired:false,pageReady:false});
  let opened=0;s.page.goto=async t=>{assert.equal(t,url);opened++;};
  const a=await b.perform(s,'browser_snapshot',{});
  assert.equal(a.partial,true);assert.equal(opened,1);
  assert.equal(s.lastRecovery.kind,'blank-script-reloaded');
  assert.deepEqual(requests,[[false,'GET',url]]);
  await b.perform(s,'connection',{});assert.equal(opened,1);
});

test('a script error never refreshes an active query, login challenge, different page, or a nonempty application',async()=>{
  for(const why of ['pending','challenge','visible','changed','denied','action','unrelated']){
    const {b,s,url,land,home}=await restoring();
    land(why==='changed'?home:url);s.waiting=false;s.pendingLoginLanding=url;
    s.pageErrors.add(why==='unrelated'?'TypeError':'SyntaxError');
    s.staticRecoveryTargets=new Set();s.recoverableStaticFailures=new Set();
    if(why==='pending')s.pendingReads.add({});
    if(why==='action')s.lastReadAction={};
    b.authorize=async()=>why!=='denied';
    b.loginStatus=async()=>({loginState:'loading',loginRequired:why==='challenge',pageReady:false});
    s.page.evaluate=async()=>why!=='visible';
    s.page.goto=async()=>assert.fail('unexpected reload '+why);
    await b.perform(s,'browser_snapshot',{});
    assert.equal(s.staticRecoveryTargets.size,0);
  }
});
