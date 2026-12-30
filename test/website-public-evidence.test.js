import test from'node:test';import assert from'node:assert/strict';import{planQuery}from'../src/shared/environment-access.js';import{investigateEnvironment}from'../src/runner/environment-investigator.js';
const setup=(project='one',tier='uat')=>{const e={kind:'website',projectId:project,tier,baseUrl:`https://${project}.example.test/`,credentialRef:'not-read',membersRead:true,ownerOpenIdsByProfile:{bot:['admin']},queries:{investigate:{mode:'investigate',reviewed:true,description:'只读部署取证',maxRows:20,timeoutMs:1000,parameters:[{name:'purpose',type:'string'}],browser:true}}},cfg={version:1,environments:{site:e}},plan=planQuery(cfg,{environmentId:'site',queryId:'investigate',parameters:['定位业务实现']},project,{profile:'bot',senderId:'member'});return{e,cfg,plan};};
test('reviewed private entry waits on the original browser even with public assets available',async()=>{
 const {cfg,plan}=setup(),calls=[];
 const out=await investigateEnvironment(plan,async()=>{},{
  load:async()=>cfg,
  tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'}],run:async tool=>{
   calls.push(tool);
   return tool==='connection'?{loginRequired:true,privateLoginRequired:true,stage:'等待网站登录'}:{assets:[{ref:'public-js'}]};
  },close:async()=>{}}),
  planner:async()=>({next:async()=>assert.fail('Private authentication must wait before planning'),close:async()=>{}})
 });
 assert.equal(out.loginRequired,true);
 assert.ok(out.checkpoint);
 assert.deepEqual(calls,['connection']);
});
for(const [project,tier]of[['one','uat'],['two','prd']])test(`unauthenticated ${project}/${tier} can read approved public evidence without certifying business login`,async()=>{const{cfg,plan}=setup(project,tier),calls=[];let n=0;const out=await investigateEnvironment(plan,async()=>{},{load:async()=>cfg,credential:async()=>{throw Error('Model must not receive credentials');},tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'}],run:async(tool,args)=>{calls.push([tool,args]);return tool==='connection'?{loginRequired:true,stage:'等待认证'}:args.ref?{url:`https://${project}.example.test/assets/api.js`,text:'GET /items/page',contentHash:'a'.repeat(64)}:{assets:[{ref:'own-ref',url:`https://${project}.example.test/assets/api.js`}]};},close:async()=>{}}),planner:async()=>({next:async input=>{assert.equal(input.websiteAuthentication.required,true);assert.equal(input.currentScope.projectId,project);return n++?{tool:'finish',summary:'只查到公开接口，不代表已登录或实际列表已核对',complete:true}:{tool:'browser_assets',arguments:'{"ref":"own-ref"}'};},close:async()=>{}})});assert.equal(out.loginRequired,undefined);assert.equal(out.partial,true);assert.equal(out.evidence.authenticationVerified,false);assert.equal(out.evidence.publicAssetsOnly,true);assert.match(out.steps.join(' '),/登录态业务页面尚未读取/);assert.deepEqual(calls.map(c=>c[0]),['connection','browser_assets','browser_assets']);});
test('no public asset directory keeps normal saved-credential login wait without guessing URLs',async()=>{const{cfg,plan}=setup();let decisions=0;const calls=[];const out=await investigateEnvironment(plan,async()=>{},{load:async()=>cfg,tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'}],run:async(tool,args)=>{calls.push([tool,args]);return tool==='connection'?{loginRequired:true}:{assets:[]};},close:async()=>{}}),planner:async()=>({next:async()=>{decisions++;throw Error('Should not guess');},close:async()=>{}})});assert.equal(out.loginRequired,true);assert.equal(decisions,0);assert.deepEqual(calls.map(c=>c[0]),['connection','browser_assets']);});
test('private UI actions still wait; public-script availability cannot bypass authentication',async()=>{const{cfg,plan}=setup(),calls=[];let decisions=0;const out=await investigateEnvironment(plan,async()=>{},{load:async()=>cfg,tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'},{tool:'browser_click'}],run:async tool=>{calls.push(tool);return tool==='connection'?{loginRequired:true}:{assets:[{ref:'own-ref'}]};},close:async()=>{}}),planner:async()=>({next:async()=>decisions++?{tool:'wait_for_website_login',arguments:'{}'}:{tool:'browser_click',arguments:'{"ref":"private-row"}'},close:async()=>{}})});assert.equal(out.loginRequired,true);assert.ok(!calls.includes('browser_click'));assert.ok(out.checkpoint.results.some(x=>x.result?.loginRequired));});
test('saved login checkpoint rechecks authentication once and can resume approved private reads when restored',async()=>{const{cfg,plan}=setup(),calls=[];let n=0;const out=await investigateEnvironment(plan,async()=>{},{load:async()=>cfg,checkpoint:{results:[{tool:'connection',result:{loginRequired:true}}],steps:[]},tools:async()=>({spec:[{tool:'connection'},{tool:'browser_read'},{tool:'browser_assets'}],run:async(tool)=>{calls.push(tool);return tool==='connection'?{pageStatus:'ready'}:{url:'https://one.example.test/',text:'authenticated record'};},close:async()=>{}}),planner:async()=>({next:async input=>{assert.equal(input.websiteAuthentication,null);return n++?{tool:'finish',summary:'已恢复授权页面读取',complete:true}:{tool:'browser_read',arguments:'{}'};},close:async()=>{}})});assert.equal(out.loginRequired,undefined);assert.equal(out.partial,false);assert.deepEqual(calls,['connection','browser_read']);});

test('an interactive remote challenge yields before public assets or another model turn',async()=>{
 const {cfg,e}=setup('remote','prd'),calls=[];
 e.loginNavigation={interactive:true,remoteQr:true,steps:['扫码登录']};
 const plan=planQuery(cfg,{environmentId:'site',queryId:'investigate',parameters:['核验网页']},e.projectId,{profile:'bot',senderId:'member'});
 const prior={tool:'browser_read',result:{stage:'already verified'}};
 const out=await investigateEnvironment(plan,async()=>{},{
  load:async()=>cfg,checkpoint:{steps:['prior'],results:[prior]},
  tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'}],run:async tool=>{
   calls.push(tool);
   return tool==='connection'?{loginRequired:true,stage:'等待扫码',loginRecovery:{loginState:'interactive_login_required'}}:{assets:[{ref:'asset'}]};
  },close:async()=>{}}),
  planner:async()=>({next:async()=>{calls.push('model');return {tool:'wait_for_website_login',arguments:'{}'};},close:async()=>{}})
 });
 assert.equal(out.loginRequired,true);
 assert.deepEqual(calls,['connection']);
 assert.deepEqual(out.checkpoint.steps,['prior']);
 assert.deepEqual(out.checkpoint.results,[prior]);
});

test('report supplement private read refusal followed by finish checkpoints instead of losing authentication',async()=>{
 const {cfg,plan}=setup(),calls=[];
 const steps=[{tool:'browser_assets',arguments:'{"ref":"own-ref"}'},{tool:'browser_snapshot',arguments:'{}'},{tool:'finish',summary:'待登录',complete:false}];
 const out=await investigateEnvironment(plan,async()=>{},{
  load:async()=>cfg,
  tools:async()=>({spec:[{tool:'connection'},{tool:'browser_assets'},{tool:'browser_snapshot'}],run:async(tool,args)=>{
    calls.push(tool);
    return tool==='connection'?{loginRequired:true}:args.ref?{text:'public evidence'}:{assets:[{ref:'own-ref'}]};
  },close:async()=>{}}),
  planner:async()=>({next:async()=>steps.shift(),close:async()=>{}})
 });
 assert.equal(out.loginRequired,true);
 assert.ok(out.checkpoint);assert.ok(!calls.includes('browser_snapshot'));
});
