import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,rm,realpath,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {provisionRelay} from '../src/control-plane/relay-provision.js';
import {createRelayService,readRelayConfig} from '../src/control-plane/relay-service.js';
import {createControlPlane} from '../src/control-plane/server.js';
import {maintenanceBusy} from '../src/shared/maintenance-backups.js';

const request={profile:'preview',sourceProfile:'original',humanId:'owner',projectId:'example',chatName:'示例沟通群',guideEnvironment:'prd'};
const assistant={profile:'original',systemAssistant:true,appId:'cli_original',openId:'ou_originalbot',allowedChatIds:['oc_existing'],projectId:'example'};
const project={displayName:'示例',analysisSourceMode:'isolated',analysisEnvironments:{prd:{runtimeTier:'prd',repositories:[]}}};
const context={agents:{agents:{assistant}},projects:{projects:{example:project},humanIdentities:{owner:{original:'ou_owner'}},
  ownerOpenIdsByProfile:{original:['ou_owner']},chatProfileProjectMap:{oc_existing:{original:'example'}},chatProjectMap:{oc_existing:'example'}}};
const app={appId:'cli_preview',name:'preview',users:[{userOpenId:'ou_recipient'}],appSecret:{source:'keychain'}};
const epoch=Date.parse('2026-12-13T10:00:00Z');

async function fixture(t){
  const runtime=await realpath(await mkdtemp(path.join(os.tmpdir(),'preview-service-')));
  const configDir=path.join(runtime,'relay-lark'),file=path.join(runtime,'group-relay.local.json');
  await mkdir(configDir,{mode:0o700});
  const write=(p,data)=>writeFile(p,JSON.stringify(data),{mode:0o600});
  const setApp=app=>write(path.join(configDir,'config.json'),{apps:[app]});
  const install=config=>write(file,config);
  await setApp(app);
  const mock={sent:[],queries:[],runtime,install,setApp,phase:'ok',now:epoch,
    ctx:{...context,config:{runtimeDir:runtime,dataDir:path.join(runtime,'data'),feishu:{transport:'lark-cli'}},memoryAdmission:{check:()=>({allowed:true})}}};
  const user='ou_member';
  const row={chat_id:'oc_preview',create_time:String(epoch+5000),message_id:'om_new',msg_type:'text',deleted:false,
    sender:{id_type:'open_id',id:user,sender_type:'user',tenant_key:'org'},body:{content:JSON.stringify({text:'怎么查门店？'})}};
  const call=async(args,options)=>{
    const original=options.profile==='original';
    assert.equal(options.configDir,original?path.join(runtime,'lark-cli'):configDir);
    assert(args.includes('--json'));
    const id=original?'ou_owner':'ou_recipient';
    if(args[0]==='auth')return {appId:original?'cli_original':app.appId,identities:{user:{openId:id,available:true,
      scope:'im:chat:read im:message:readonly im:message.group_msg:get_as_user offline_access auth:user.id:read'}}};
    if(args[1]==='+chat-search'){
      assert(args.includes('private,public_joined'));assert(args.includes(request.chatName));
      const chat={chat_id:'oc_preview',name:request.chatName,external:false};
      const chats=args.includes('bot')?(mock.phase==='joined'?[chat]:null):mock.phase==='duplicate'?[chat,chat]:[chat];
      return {data:{chats,total:chats?.length??0,has_more:mock.phase==='partial'}};
    }
    assert.equal(args[0],'api');
    if(args[1]==='POST'){
      const body=JSON.parse(options.input);assert.equal(options.profile,request.profile);
      assert.equal(args[2],'/open-apis/im/v1/messages');assert(args.includes('bot'));assert(!args.includes('user'));
      assert.equal(body.receive_id,'ou_recipient');
      mock.sent.push(body);return {data:{chat_id:'oc_private',message_id:'om_preview'}};
    }
    assert.equal(args[1],'GET');
    if(args[2].includes('/user_info'))return {data:{open_id:id,union_id:!original&&mock.phase==='different'?'person2':'person1',tenant_key:'org'}};
    if(args[2].includes('/bot/v3/'))return {data:{activate_status:2,open_id:'ou_bot'}};
    if(args[2].includes('/scopes'))return {data:{scopes:[{scope_type:'tenant',grant_status:1,scope_name:'im:message:send_as_bot'}]}};
    if(args[2].includes('/chats/')){
      assert(args.includes('user'));assert(args[2].endsWith('oc_preview'));
      return {data:{tenant_key:'org',chat_status:'normal',name:mock.phase==='renamed'?'别的群':request.chatName,chat_mode:'group',external:false}};
    }
    if(args[2].endsWith('/om_preview')){
      assert(args.includes('bot'));assert.equal(mock.sent.length,1);
      return {data:{items:[{message_id:'om_preview',chat_id:'oc_private',deleted:false,body:{content:mock.sent[0].content},
        sender:{sender_type:'app',id:app.appId},mentions:mock.phase==='lost'?[]:[{id:user}]}]}};
    }
    assert.equal(args[2],'/open-apis/im/v1/messages');assert(args.includes('user'));
    const params=JSON.parse(args[args.indexOf('--params')+1]);assert.equal(params.container_id,'oc_preview');
    return {data:{has_more:false,items:mock.now===epoch?[]:[row,{...row,create_time:String(epoch-1000),message_id:'om_old'},
      {...row,sender:{...row.sender,sender_type:'app'},message_id:'om_bot'}]}};
  };
  const model={classify:async({messages})=>{
    assert.equal(messages.length,1);assert.equal(messages[0].author,'a0');
    return [{id:'m0',kind:'guide',environment:'',title:'门店查询',match:'',certainty:'different'}];
  },investigate:async q=>{
    mock.queries.push(q);
    if(mock.phase==='disabled')await install({enabled:false});
    return {text:'通过列表查询。',basis:'参考源码',reusable:false};
  },close:async()=>{}};
  mock.adapters={call,model,now:()=>mock.now};
  mock.prepare=async(input=request)=>provisionRelay(input,context,{runtime,call,now:mock.adapters.now});
  mock.open=async()=>{await install((await mock.prepare()).config);mock.now+=30000;return mock.relay=await createRelayService(mock.ctx,mock.adapters);};
  t.after(async()=>{await mock.relay?.close();await rm(runtime,{recursive:true,force:true});});
  return mock;
}

test('provisioning pins the authenticated owner and excludes ambiguous, unrelated, joined and renamed groups',async t=>{
  const f=await fixture(t);
  assert.equal(await readRelayConfig(f.runtime,context),null);
  const {config}=await f.prepare();
  assert.equal(config.identity.recipient,'ou_recipient');
  assert.equal(config.identity.sourceOwner,'ou_owner');
  assert(!JSON.stringify(config).includes('person1'));
  for(f.phase of ['different','duplicate','partial','joined','renamed'])await assert.rejects(f.prepare());
  f.phase='ok';
  await assert.rejects(f.prepare({...request,recipient:'ou_other'}));
  await f.install(config);
  await f.setApp({...app,users:[{userOpenId:'ou_other'}]});
  await assert.rejects(readRelayConfig(f.runtime,context));
  await f.setApp({...app,appSecret:{source:'text'}});
  await assert.rejects(readRelayConfig(f.runtime,context));
  assert.equal(f.sent.length,0);
});

test('control plane relay sends one verified private message without creating a job, a conversation or a question card',async t=>{
  const f=await fixture(t);
  await f.install((await f.prepare()).config);f.now+=30000;
  const plane=await createControlPlane({...context,...f.ctx.config,relayAdapters:f.adapters,feishuClient:{}});
  f.relay=plane.groupRelay;assert(f.relay);
  try{
    const before=await readFile(plane.config.storeFile,'utf8').catch(()=>'');
    await f.relay.scan();await f.relay.drain();
    assert.equal(f.sent.length,1);assert.equal(f.queries.length,1);
    assert.equal(f.relay.health().verified,1);assert.equal(f.relay.health().unverified,0);
    assert.match(JSON.parse(f.sent[0].content).text,/user_id="ou_member"/);
    const after=await readFile(plane.config.storeFile,'utf8').catch(()=>'');
    assert.equal(before,after);assert(!JSON.stringify(f.relay.health()).includes('ou_member'));
  }finally{plane.server.emit('close');await f.relay.close();}
});

test('operator disable during investigation prevents delivery even with an approved result',async t=>{
  const f=await fixture(t);const relay=await f.open();f.phase='disabled';
  await relay.scan();await relay.drain();
  assert.equal(f.sent.length,0);assert.equal(relay.health().pending,1);
  await assert.rejects(relay.scan());
});

test('maintenance defers while a relay investigation or scan is active',()=>{
  assert(maintenanceBusy({},{groupRelay:{active:new Map([['question',{}]])}}));
  assert(maintenanceBusy({},{groupRelay:{scanning:Promise.resolve()}}));
  assert(!maintenanceBusy({},{groupRelay:{active:new Map(),scanning:null}}));
});

test('missing mention on readback is visible and never causes a duplicate DM',async t=>{
  const f=await fixture(t);const relay=await f.open();f.phase='lost';
  await relay.scan();await relay.drain();f.now+=60000;
  await relay.scan();await relay.drain();
  assert.equal(f.sent.length,1);assert.equal(relay.health().unverified,1);assert.equal(relay.health().pending,0);
});
