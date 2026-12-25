import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {WebsiteBrowser} from '../src/control-plane/website-browser.js';
import {WebsiteCredentialService,recoverWebsiteToolLogin} from '../src/control-plane/website-credentials.js';
import {planQuery} from '../src/shared/environment-access.js';
import {investigateEnvironment} from '../src/runner/environment-investigator.js';

const endpoint='/api/session/permission';
async function fixture(t){
  const dir=await mkdtemp(path.join(os.tmpdir(),'agentos-login-init-'));
  const counts={login:0,permissions:0,reads:0};
  const server=http.createServer((req,res)=>{
    if(req.url==='/login'&&req.method==='POST'){
      counts.login++;res.setHeader('content-type','application/json');
      return res.end(JSON.stringify({resCode:'success',data:{token:'not-for-cards'}}));
    }
    if(req.url.startsWith(endpoint)){
      counts.permissions++;res.writeHead(500);return res.end('raw-error-not-for-cards');
    }
    res.setHeader('content-type','text/html; charset=utf-8');
    res.end('<form onsubmit="return false"><input name="username"><input type="password"><button type="button" onclick="start()">登录</button></form>'+
      '<script>async function start(){const r=await fetch("/login",{method:"POST"});await r.json();await fetch("'+endpoint+'?view=test",{method:"POST"});}</script>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const driver={launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,headless:true,
    args:[...opts.args,'--no-proxy-server','--host-resolver-rules=MAP init-fixture.test 127.0.0.1']})};
  const browser=new WebsiteBrowser(dir,driver);
  t.after(async()=>{await browser.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
  const environment={kind:'website',projectId:'sales',tier:'uat',baseUrl:'http://init-fixture.test:'+server.address().port+'/',
    credentialRef:'test-site',membersRead:true,ownerOpenIdsByProfile:{bot:['owner']},
    queries:{investigate:{mode:'investigate',reviewed:true,description:'核对初始化',browser:true,maxRows:20,
      timeoutMs:10000,parameters:[{name:'purpose',type:'string'}],readEndpoints:[{method:'POST',path:endpoint,reviewed:true}]}}};
  const cfg={version:1,environments:{site:environment}};
  const plan=planQuery(cfg,{environmentId:'site',queryId:'investigate',parameters:['核对权限']},'sales',{profile:'bot',senderId:'member'});
  const job={id:'job',projectId:'sales',environmentAccess:plan};
  const ctx={websiteBrowser:browser};
  ctx.websiteCredentials=new WebsiteCredentialService(ctx,{load:async()=>cfg,read:async()=>{counts.reads++;return {username:'synthetic-owner',password:'synthetic-credential'};}});
  return {environment,browser,job,ctx,cfg,plan,counts};
}

test('real browser returns a confirmed login followed by a reviewed 500 as partial evidence, without replay or a credential prompt',async t=>{
  const {environment,browser,job,ctx,cfg,plan,counts}=await fixture(t);
  const initial=await browser.run(job,environment,'connection');
  assert.equal(initial.loginRequired,true);
  const result=await recoverWebsiteToolLogin(ctx,job,environment,initial);
  assert.equal(counts.login,1);assert.equal(counts.permissions,1);
  assert.equal(result.websiteInitializationFailure?.path,endpoint);
  assert.equal(result.websiteInitializationFailure.authStatus,200);
  assert.equal(result.websiteInitializationFailure.status,500);
  assert.equal(result.websiteInitializationFailure.method,'POST');
  assert.equal(result.partial,true);assert.ok(!result.loginRequired);
  assert.doesNotMatch(JSON.stringify(result),/not-for-cards|synthetic-|view=test|等待登录/);
  const again=await ctx.websiteCredentials.recoverLogin(job,environment);
  assert.equal(again.loginState,'initialization_error');
  assert.deepEqual(counts,{login:1,permissions:1,reads:1});
  const calls=[];
  const out=await investigateEnvironment(plan,async()=>{},{
    load:async()=>cfg,
    tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'}],run:async tool=>{calls.push(tool);return result;},close:async()=>{}}),
    planner:async()=>({next:async()=>assert.fail('A proven initialization problem returns to the original investigation'),close:async()=>{}})
  });
  assert.deepEqual(calls,['connection']);
  assert.equal(out.partial,true);assert.ok(!out.loginRequired);
  assert.equal(out.evidence.rowCount,0);
  assert.equal(out.evidence.websiteInitializationFailure.path,endpoint);
  assert.match(out.summary,/登录.*200.*权限.*500/s);assert.match(out.summary,/后端|运维/);
  assert.doesNotMatch(JSON.stringify(out),/not-for-cards|synthetic-|view=test|已读取业务网页|等待登录/);
  // A later successful read must retire the old failure, even if the form is still visible.
  const page=browser.pages.get(job.id).page;
  await page.evaluate(()=>{document.body.innerHTML='<main>业务数据</main>';});
  assert.equal((await browser.loginStatusFor(job,environment)).pageReady,true);
  await page.evaluate(()=>{document.body.innerHTML='<input type="password">登录';});
  assert.equal((await browser.loginStatusFor(job,environment)).loginState,'login_required');
});

import {acceptedLoginStatus,trackLoginRequest,observeInitializationRead,currentInitializationFailure,initializationFailure}
  from '../src/shared/website-initialization.js';
import {authResponseState} from '../src/shared/browser-login-state.js';

function simulatedPage(){
  const origin='https://app.example.test';
  const state={environment:{kind:'website',baseUrl:origin,queries:{check:{readEndpoints:[
    {method:'GET',path:'/api/roles/{integerId}',reviewed:true},
    {method:'POST',path:'/api/settings',reviewed:true},
    {method:'POST',path:'/api/obsolete',reviewed:false}]}}},
    page:{url:()=>origin+'/login'},job:{id:'first',environmentAccess:{queryId:'check',scopeHash:'original'}},
    waiting:true,pendingReadMetadata:new WeakMap()};
  function request(path,method='GET',type='fetch'){
    const req={url:()=>new URL(path,origin).href,method:()=>method,resourceType:()=>type};
    state.pendingReadMetadata.set(req,{});trackLoginRequest(state,req);return req;
  }
  async function login(payload={success:true},httpStatus=200){
    const req=request('/api/login','POST');
    const probe=state.authObservation;
    probe.responseSeen=true;
    state.authResult=authResponseState(httpStatus,payload);
    if(!state.authResult)probe.authStatus=acceptedLoginStatus(httpStatus,payload);
    return probe;
  }
  const report=fields=>currentInitializationFailure(state,{loginRequired:true,pageReady:false,...fields});
  return {state,request,login,report};
}

test('only positive login evidence and the subsequent same-scope reviewed read count',async()=>{
  const {state,request,login,report}=simulatedPage();
  const prior=request('/api/roles/666');
  await login({code:0});
  observeInitializationRead(state,prior,500);assert.equal(report(),null);
  for(const req of [request('https://another.example.test/api/roles/666'), request('/api/roles/666','POST'),
    request('/api/obsolete','POST'),request('/api/roles/666','GET','image'),request('/unknown')]){
    observeInitializationRead(state,req,500);assert.equal(report(),null);
  }
  const stale=request('/api/roles/888');await login({resCode:'success'});
  observeInitializationRead(state,stale,500);assert.equal(report(),null);
  for(const status of [200,401,403,429]){
    observeInitializationRead(state,request('/api/roles/888'),status);assert.equal(report(),null);
  }
  observeInitializationRead(state,request('/api/roles/888?secret=do-not-store'),503);
  assert.equal(report().path,'/api/roles/{integerId}');
  assert.equal(report().status,503);
  assert.doesNotMatch(JSON.stringify([report(),state.bootstrapFailure]),/888|secret|do-not-store/);
  for(const change of [{verificationRequired:true},{passwordChangeRequired:true},{rateLimited:true},{pageReady:true},{loginRequired:false}])
    assert.equal(report(change),null);
  state.job.environmentAccess.scopeHash='other';
  assert.equal(report(),null);state.job.environmentAccess.scopeHash='original';
  observeInitializationRead(state,request('/api/roles/888'),200);assert.equal(report(),null);
  observeInitializationRead(state,request('/api/settings','POST'),502);
  assert.equal(report().path,'/api/settings');
  await login();assert.equal(report(),null);
});
test('HTTP 200 by itself, a challenge, rejection, rate limit and failed login never prove an initialization incident',async()=>{
  for(const [status,payload] of [[200,{}],[200,'<html>'],[200,{resCode:'error'}],[200,{code:401,ok:true}],
    [200,{success:true,forceChangePassword:true}],[200,{ok:true,msg:'需要短信验证码'}],[200,{success:true,data:{success:false}}],
    [200,{status:'failed',success:true}],[401,{success:true}],[429,{}],[503,{}],[302,{}]]){
    const {state,request,login,report}=simulatedPage();
    await login(payload,status);observeInitializationRead(state,request('/api/settings','POST'),500);
    assert.equal(report(),null);
  }
});
test('typed diagnostics are allowlisted, sanitized and scoped even for a non-permission endpoint',async()=>{
  const {state,request,login,report}=simulatedPage();
  await login({ok:true});observeInitializationRead(state,request('/api/settings','POST'),504);
  const proof=report();
  assert.deepEqual(initializationFailure({...proof,body:'private'},state.environment,'check'),proof);
  for(const changes of [{path:'/api/obsolete'},{status:600},{status:403},{authStatus:500},{observedAt:'bad'},{method:'DELETE'}])
    assert.equal(initializationFailure({...proof,...changes},state.environment,'check'),null);
  const recovered=await recoverWebsiteToolLogin({websiteCredentials:{recoverLogin:async()=>({authenticated:false,
    loginState:'initialization_error',websiteInitializationFailure:{...proof,body:'private'}})}},
    state.job,state.environment,{loginRequired:true,stage:'private'});
  assert.match(recovered.stage,/页面初始化.*504/);
  assert.doesNotMatch(JSON.stringify(recovered),/private|权限或菜单读取/);
});
