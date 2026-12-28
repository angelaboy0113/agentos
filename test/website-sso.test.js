import test from'node:test';import assert from'node:assert/strict';import{chromium}from'playwright';
import{validateLoginPages,loginPageAllowed}from'../src/shared/website-sso.js';import{validateLoginNavigation,loginNavigationPage}from'../src/shared/login-navigation.js';import{websiteLoginReadAllowed,validateWebsiteLoginReads,websiteStaticResourceAllowed,websiteSessionKey}from'../src/shared/website-policy.js';import{WebsiteBrowser}from'../src/control-plane/website-browser.js';
const page='https://identity.test/accounts/page/login',authorization='https://identity.test/oauth/authorize',navigation={interactive:true,remoteQr:true,steps:['Sign in'],pages:[page,authorization]},base='https://business.test/logs';
test('federated login pages are exact trusted HTTPS paths, with no model script, origin grant or credential fields',()=>{assert.deepEqual(validateLoginNavigation(navigation),navigation);for(const p of ['http://identity.test/login','https://u:p@identity.test/login','https://identity.test/','https://identity.test/login?token=x','https://identity.test/login/*','https://identity.test/business'])assert.throws(()=>validateLoginPages([p]));assert.ok(loginPageAllowed(page+'?state=opaque',navigation));for(const p of ['https://identity.test/accounts/page/logout',page.replace('identity','foreign'),'https://identity.test/private'])assert.equal(loginPageAllowed(p,navigation),false);assert.throws(()=>validateLoginNavigation({...navigation,interactive:false}));});
test('identity login POST is exact, only while waiting, with GET compatibility and no business write permission',()=>{const rules=[{origin:'https://identity.test',path:'/accounts/qrlogin/init',method:'POST',reviewed:true,types:['xhr']},{origin:'https://identity.test',path:'/accounts/idp/auth_url',types:['xhr']}];validateWebsiteLoginReads(rules);const r={url:'https://identity.test/accounts/qrlogin/init',method:'POST',resourceType:'xhr'};assert.ok(websiteLoginReadAllowed(r,true,rules,base,navigation));for(const c of [{method:'GET'},{url:r.url+'/other'},{url:r.url.replace('identity','foreign')},{resourceType:'document'}])assert.equal(websiteLoginReadAllowed({...r,...c},true,rules,base,navigation),false);assert.equal(websiteLoginReadAllowed(r,false,rules,base,navigation),false);for(const p of ['/business/update','/accounts/register','/accounts/qrlogin/','/accounts/auth/delete'])assert.throws(()=>validateWebsiteLoginReads([{...rules[0],path:p}]));assert.ok(websiteLoginReadAllowed({url:'https://identity.test/accounts/idp/auth_url',method:'GET',resourceType:'xhr'},true,rules,base));});
test('nested SSO redirect returns only through exact approved provider pages to the original application',()=>{const r={url:page+'?redirect_uri='+encodeURIComponent(authorization+'?redirect_uri='+encodeURIComponent(base+'/callback')),method:'GET',resourceType:'document'},rules=[{origin:'https://identity.test',path:'/accounts/page/login',types:['document']}];assert.ok(websiteLoginReadAllowed(r,true,rules,base,navigation));for(const target of ['https://evil.test/callback','https://identity.test/private?redirect_uri='+encodeURIComponent(base),'https://user:password@business.test/callback'])assert.equal(websiteLoginReadAllowed({...r,url:page+'?redirect_uri='+encodeURIComponent(target)},true,rules,base,navigation),false);assert.equal(websiteLoginReadAllowed(r,true,rules,base),false);});
test('public identity SDK loaded as XHR uses a reviewed static directory without auth headers or API scope',()=>{const root='https://cdn.test/identity/static/';const r={url:root+'captcha.js',method:'GET',resourceType:'xhr'};assert.ok(websiteStaticResourceAllowed(base,r,[],[root],{identityPage:true}));for(const c of [{method:'POST'},{url:r.url+'?token=x'},{url:'https://cdn.test/private/captcha.js'},{resourceType:'document'}])assert.equal(websiteStaticResourceAllowed(base,{...r,...c},[],[root]),false);});
test('approved identity page is observed without clicking consent, filling credentials or navigating another system',async t=>{const b=await chromium.launch({headless:true});t.after(()=>b.close());const p=await b.newPage();await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<button onclick="window.clicked=true">Sign in</button><input type=password><button>Approve access</button>'}));await p.goto(page);const r=await p.evaluate(loginNavigationPage,{...navigation,baseUrl:base,step:'Sign in'});assert.ok(r.ready);assert.equal(await p.evaluate(()=>Boolean(window.clicked)),false);assert.equal(await p.locator('input').inputValue(),'');assert.match((await p.evaluate(loginNavigationPage,{...navigation,pages:[],baseUrl:base})).error,/范围/);});
test('identity success cannot resume the task until it returns to the original application; sessions isolate projects and tiers',async()=>{const instance=new WebsiteBrowser('/unused');instance.readAcrossNavigation=async(s,fn)=>fn();const s={page:{url:()=>page},environment:{baseUrl:base,loginNavigation:navigation},blockedLoginReads:new Set()};s.page.evaluate=async()=>({pageReady:true,loginRequired:false,loginState:'ready'});let r=await instance.loginStatus(s);assert.equal(r.pageReady,false);assert.equal(r.loginRequired,true);s.page.url=()=>base;r=await instance.loginStatus(s);assert.equal(r.pageReady,true);s.page.url=()=> 'https://foreign.test/success';r=await instance.loginStatus(s);assert.equal(r.pageReady,false);assert.equal(r.requestFailed,true);assert.notEqual(websiteSessionKey('a','prd',base),websiteSessionKey('b','prd',base));assert.notEqual(websiteSessionKey('a','prd',base),websiteSessionKey('a','uat',base));});
test('registered provider callback can finish an identity hop but never makes a foreign callback a business page',()=>{const callback='https://callback.test/passport/auth/callback',nav={...navigation,pages:[...navigation.pages,callback]},rules=[{origin:'https://identity.test',path:'/oauth/authorize',types:['document']}],r={url:authorization+'?redirect_uri='+encodeURIComponent(callback),method:'GET',resourceType:'document'};assert.ok(websiteLoginReadAllowed(r,true,rules,base,nav));assert.equal(websiteLoginReadAllowed({...r,url:authorization+'?redirect_uri='+encodeURIComponent(callback+'/other')},true,rules,base,nav),false);assert.equal(websiteLoginReadAllowed(r,true,rules,base,navigation),false);});
test('existing reviewed query POST endpoints retain their original validation semantics',async()=>{const{validateWebsiteReadEndpoints}=await import('../src/shared/website-policy.js');assert.doesNotThrow(()=>validateWebsiteReadEndpoints([{method:'POST',path:'/api/orders/findPage',reviewed:true}]));});
test('an SSO navigation race retries only the DOM readiness read, never a login click or business operation',async()=>{const b=new WebsiteBrowser('/unused'),s={job:{id:'one'},waiting:true,initialTarget:base,page:{waitForLoadState:async()=>{}}};let reads=0,auth=0;b.authorize=async()=>{auth++;return true;};const r=await b.readAcrossNavigation(s,async()=>{if(++reads===1)throw Error('Execution context was destroyed');return {ready:true};});assert.equal(r.ready,true);assert.equal(reads,2);assert.equal(auth,1);});
test('QR instruction on an identity login page is detected without a dialog, while password login remains automatic',async t=>{const{browserLoginState}=await import('../src/shared/browser-login-state.js');const b=await chromium.launch({headless:true});t.after(()=>b.close());const p=await b.newPage();await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:'<h1>扫码登录</h1><p>请使用移动端扫码</p>'}));await p.goto(page);assert.equal((await p.evaluate(browserLoginState)).verificationRequired,true);await p.evaluate(()=>{document.body.innerHTML='<button>扫码登录</button><input type=password><button>登录</button>';});const r=await p.evaluate(browserLoginState);assert.equal(r.credentialFormVisible,true);assert.equal(r.verificationRequired,false);});

test('successive redirect races retry only reads and stop on revoked scope or non-navigation failures',async()=>{const b=new WebsiteBrowser('/unused'),s={job:{id:'one'},waiting:true,initialTarget:base,page:{waitForLoadState:async()=>{}}};let n=0;b.authorize=async()=>true;assert.equal(await b.readAcrossNavigation(s,async()=>{if(++n<4)throw Error('Execution context was destroyed');return 'ready';}),'ready');assert.equal(n,4);b.authorize=async()=>false;await assert.rejects(()=>b.readAcrossNavigation(s,async()=>{throw Error('Frame was detached');}),/范围已失效/);n=0;await assert.rejects(()=>b.readAcrossNavigation(s,async()=>{n++;throw Error('NETWORK_ERROR');}),/NETWORK_ERROR/);assert.equal(n,1);});

test('reviewed identity canvas challenge is captured, but empty, ambiguous and business canvases are not',async t=>{const c=await chromium.launch({headless:true});t.after(()=>c.close());const p=await c.newPage();await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:'<h1>扫码登录</h1><canvas width=180 height=180></canvas>'}));await p.goto(page);const b=new WebsiteBrowser('/unused'),s={page:p};b.state=async()=>s;b.loginStatus=async()=>({loginRequired:true,verificationRequired:true});const e={baseUrl:base,loginNavigation:navigation};assert.equal(await b.captureLoginQr({},e),null);await p.evaluate(()=>{const c=document.querySelector('canvas'),g=c.getContext('2d');g.fillStyle='white';g.fillRect(0,0,180,180);g.fillStyle='black';for(let i=0;i<18;i++)for(let j=0;j<18;j++)if((i+j)%2)g.fillRect(i*10,j*10,10,10);});assert.ok((await b.captureLoginQr({},e)).buffer.length>0);assert.equal(await b.captureLoginQr({},{...e,loginNavigation:{...navigation,pages:[]}}),null);await p.evaluate(()=>{const old=document.querySelector('canvas'),copy=old.cloneNode();document.body.appendChild(copy);copy.getContext('2d').drawImage(old,0,0);});assert.equal(await b.captureLoginQr({},e),null);});

test('reviewed identity confirmation binds the original app, person and exact scope; rejects widening and malformed payloads',()=>{
 const rules=[{origin:'https://identity.test',path:'/oauth/confirm',method:'POST',types:['xhr'],reviewed:true,bodyParameters:{app_id:['original-app'],user_id:['original-person'],scope:['identity:read']}}],request={url:'https://identity.test/oauth/confirm',method:'POST',resourceType:'xhr',body:JSON.stringify({app_id:'original-app',user_id:'original-person',scope:'identity:read'})};
 assert.equal(websiteLoginReadAllowed(request,true,rules,base,navigation),true);
 for(const change of [{app_id:'other-app'},{user_id:'other-person'},{scope:'identity:read business:write'},{extra:'new-scope'}])assert.equal(websiteLoginReadAllowed({...request,body:JSON.stringify({app_id:'original-app',user_id:'original-person',scope:'identity:read',...change})},true,rules,base,navigation),false);
 for(const body of ['null','[]','{"app_id":"original-app","app_id":"other-app","user_id":"original-person","scope":"identity:read"}'])assert.equal(websiteLoginReadAllowed({...request,body},true,rules,base,navigation),false);
 assert.equal(websiteLoginReadAllowed(request,false,rules,base,navigation),false);assert.equal(websiteLoginReadAllowed({...request,url:'https://foreign.test/oauth/confirm'},true,rules,base,navigation),false);
});

test('existing authorization renewal only clicks the reviewed original account and app after previous-grant markers',async t=>{
 const {loginRenewalPage,validateLoginNavigation}=await import('../src/shared/login-navigation.js'),browser=await chromium.launch({headless:true});t.after(()=>browser.close());const p=await browser.newPage();await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:'<div>Fixture app</div><div>Original person</div><p>Renew previous grant</p><p>Already granted identity read</p><button onclick="window.confirmClicks=(window.confirmClicks||0)+1">Confirm</button>'}));await p.goto(page);
 const renewal={page,application:'Fixture app',account:'Original person',markers:['Renew previous grant','Already granted identity read'],button:'Confirm'};
 assert.doesNotThrow(()=>validateLoginNavigation({...navigation,renewal}));assert.throws(()=>validateLoginNavigation({...navigation,renewal:{...renewal,page:'https://foreign.test/authorize'}}));
 for(const c of [{account:'Other person'},{application:'Other app'},{markers:['First consent','Unknown scope']},{page:'https://foreign.test/authorize'}])assert.equal((await p.evaluate(loginRenewalPage,{...renewal,...c})).attempted,false);
 assert.equal(await p.evaluate(()=>window.confirmClicks||0),0);assert.equal((await p.evaluate(loginRenewalPage,renewal)).attempted,true);assert.equal(await p.evaluate(()=>window.confirmClicks),1);
 await p.evaluate(()=>document.querySelectorAll('p').forEach(e=>e.remove()));assert.equal((await p.evaluate(loginRenewalPage,renewal)).attempted,false);assert.equal(await p.evaluate(()=>window.confirmClicks),1);
});

test('reviewed login documents accept a single trailing slash during nested SSO without granting child routes',()=>{
 const rules=[{origin:'https://identity.test',path:'/accounts/page/login',types:['document']}];
 const target=authorization+'/?redirect_uri='+encodeURIComponent(base+'/callback');
 const request={url:page+'/?force_login=1&redirect_uri='+encodeURIComponent(target),method:'GET',resourceType:'document'};
 assert.equal(loginPageAllowed(request.url,navigation),true);
 assert.equal(websiteLoginReadAllowed(request,true,rules,base,navigation),true);
 assert.equal(websiteLoginReadAllowed(request,false,rules,base,navigation),false);
 for(const path of [page+'//',page+'/child',page+'/%2f',page.replace('identity','foreign')]){
  assert.equal(loginPageAllowed(path,navigation),false);
  assert.equal(websiteLoginReadAllowed({...request,url:path+'?redirect_uri='+encodeURIComponent(target)},true,rules,base,navigation),false);
 }
 assert.equal(websiteLoginReadAllowed({...request,url:page+'/?redirect_uri='+encodeURIComponent('https://foreign.test/callback')},true,rules,base,navigation),false);
 assert.equal(websiteLoginReadAllowed({...request,resourceType:'xhr'},true,rules,base,navigation),false);
});

test('reviewed identity login can open the QR challenge and refresh the provider expiry overlay',async t=>{
 const c=await chromium.launch({headless:true});t.after(()=>c.close());const p=await c.newPage();
 await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:`<button onclick="document.body.innerHTML='<h1>扫码登录</h1><button id=refresh>刷新二维码</button>';document.getElementById('refresh').onclick=()=>{document.body.innerHTML='<h1>扫码登录</h1><p>用飞书扫码</p>'}">使用其他账号登录</button>`}));
 await p.goto(page);
 const b=new WebsiteBrowser('/unused'),e={baseUrl:base,loginNavigation:navigation},j={};
 const s={page:p,environment:e,blockedLoginReads:new Set(),pendingReads:new Set(),lastReadActivity:Date.now()};
 b.state=async()=>s;
 const expired=await b.beginInteractiveLogin(j,e);
 assert.equal(expired.verificationRequired,true);
 assert.equal(expired.verificationExpired,true);
 const active=await b.refreshLoginQr(j,e);
 assert.equal(active.verificationRequired,true);
 assert.equal(active.verificationExpired,false);
 assert.equal(p.url(),page);
});

test('a reviewed QR overlay renews in the original tab and phone confirmation is never interrupted',async t=>{
 const c=await chromium.launch({headless:true});t.after(()=>c.close());
 const p=await c.newPage();
 await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:`
   <h1>扫码登录</h1><canvas width="160" height="160"></canvas>
   <script>
   window.draw=n=>{
     const d=document.querySelector('canvas').getContext('2d');
     d.fillStyle='white';d.fillRect(0,0,160,160);
     d.fillStyle='black';d.fillRect(n,0,80,160);
   };draw(0);
   </script>`}));
 await p.goto(page);
 const b=new WebsiteBrowser('/unused'),e={baseUrl:base,loginNavigation:navigation},j={};
 b.state=async()=>({page:p,environment:e,initialTarget:base,blockedLoginReads:new Set()});
 const first=await b.captureLoginQr(j,e);
 assert.ok(first);
 await p.evaluate(()=>{
  const button=document.createElement('div');button.textContent='  刷新二维码  ';
  button.onclick=()=>{draw(80);button.remove();};document.body.append(button);
 });
 const expired=await b.loginStatusFor(j,e);
 assert.equal(expired.verificationExpired,true);
 assert.equal(await b.captureLoginQr(j,e),null);
 await b.refreshLoginQr(j,e,{automatic:true});
 assert.equal(p.url(),page);
 const next=await b.captureLoginQr(j,e);
 assert.notEqual(next.sha256,first.sha256);
 await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<p>扫码成功，请在手机上确认</p>'));
 assert.equal((await b.loginStatusFor(j,e)).verificationScanned,true);
 assert.equal(await b.captureLoginQr(j,e),null);
 assert.equal((await b.refreshLoginQr(j,e)).verificationScanned,true);
 assert.equal(p.url(),page);assert.equal(p.context().pages().length,1);
});

async function privateCodePage(t){
 const c=await chromium.launch({headless:true});t.after(()=>c.close());
 const p=await c.newPage();
 await p.route('**/*',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:`
  <h1>扫码登录</h1>
  <div id="confirmation" style="opacity:0"><span>扫码成功</span></div>
  <div style="position:relative;width:184px;height:184px">
   <canvas width="184" height="184"></canvas>
   <div id="wrapper" style="position:absolute;inset:0"><div><div><img id="logo" style="position:absolute;left:51px;top:66px;width:82px;height:51px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='82' height='51'%3E%3C/svg%3E"></div></div></div>
   <div id="cover" style="position:absolute;inset:0;display:none"></div>
  </div>
  <script>
   const g=document.querySelector('canvas').getContext('2d');
   g.fillStyle='white';g.fillRect(0,0,184,184);
   g.fillStyle='black';g.fillRect(0,0,92,184);
  </script>`}));
 await p.goto(page);
 const b=new WebsiteBrowser('/unused'),e={baseUrl:base,loginNavigation:navigation};
 b.state=async()=>({page:p,environment:e,initialTarget:base,blockedLoginReads:new Set()});
 return {p,b,e};
}

test('hidden success copy is not a scan, including when the expiration prompt becomes visible',async t=>{
 const {p,b,e}=await privateCodePage(t);
 assert.ok(!(await b.loginStatusFor({},e)).verificationScanned);
 await p.evaluate(()=>{cover.style.display='block';cover.textContent='刷新二维码';});
 const s=await b.loginStatusFor({},e);
 assert.ok(s.verificationExpired&&!s.verificationScanned);
 assert.equal(await b.captureLoginQr({},e),null);
 await p.evaluate(()=>{cover.style.display='none';confirmation.innerHTML='<span>扫码</span><b>成功</b>';confirmation.style.opacity='1';});
 assert.ok((await b.loginStatusFor({},e)).verificationScanned);
 assert.equal(await b.captureLoginQr({},e),null);
});
test('a small center brand image leaves the code readable but an opaque mask cannot pass',async t=>{
 const {p,b,e}=await privateCodePage(t);
 await p.evaluate(()=>confirmation.remove());
 assert.ok(await b.captureLoginQr({},e));
 await p.evaluate(()=>{wrapper.style.background='rgba(0,0,0,.45)';});
 assert.equal(await b.captureLoginQr({},e),null);
 await p.evaluate(()=>{wrapper.style.background='transparent';cover.style.display='block';cover.style.background='#555';});
 assert.equal(await b.captureLoginQr({},e),null);
 await p.evaluate(()=>{cover.style.display='none';logo.style.width='155px';logo.style.height='155px';});
 assert.equal(await b.captureLoginQr({},e),null);
});

test('brand animation does not change the identity of the QR canvas',async t=>{
 const {b,e,p}=await privateCodePage(t);
 const first=await b.captureLoginQr({},e);
 await p.evaluate(()=>{logo.style.background='blue';});
 const other=await b.captureLoginQr({},e);
 assert.notDeepEqual(first.buffer,other.buffer);
 assert.equal(first.sha256,other.sha256);
});
