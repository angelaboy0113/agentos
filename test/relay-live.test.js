import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,realpath,rm,writeFile,readFile,readdir} from 'node:fs/promises';
import {createRelayService,readRelayConfig} from '../src/control-plane/relay-service.js';
import {RelayTransport,readerScopes} from '../src/control-plane/relay-transport.js';
import {cardText} from '../src/control-plane/relay-card.js';
import {maintenanceBusy} from '../src/shared/maintenance-backups.js';

const t0=Date.parse('2026-12-02T10:00:00Z');
const groups=[{chatId:'oc_east',chatName:'东区业务答疑'},{chatId:'oc_west',chatName:'西区业务答疑'}];
const app={name:'helper',appId:'cli_help',appSecret:{source:'keychain'},users:[{userOpenId:'ou_recipient'}]};
const raw={enabled:true,mode:'group-live',since:new Date(t0).toISOString(),groups,profile:'helper',sourceProfile:'system',humanId:'owner',
  projectId:'demo',tenantKey:'org',guideEnvironment:'prd',intervalMs:20000,concurrency:2,
  identity:{appId:app.appId,botId:'ou_bot',recipient:'ou_recipient',sourceOwner:'ou_owner'}};
const project={displayName:'业务系统',analysisSourceMode:'isolated',analysisEnvironments:{prd:{runtimeTier:'prd',repositories:[]}}};
const context={projects:{humanIdentities:{owner:{system:'ou_owner'}},ownerOpenIdsByProfile:{system:['ou_owner']},projects:{demo:project},
  chatProfileProjectMap:{oc_existing:{system:'demo'}},retiredChatIds:['oc_old']},
  agents:{agents:{member:{appId:'cli_system',profile:'system',projectId:'demo',systemAssistant:true,allowedChatIds:['oc_existing']}}}};
const card={title:'怎么申请退货？',lead:'先找到要退的订单。',steps:['打开【订单详情】。','点【申请退货】。']};
const answer={card,text:cardText(card),groupApproved:true,complete:true,basis:'内部依据',bindings:[{repository:'demo'}],reusable:true};
function input(group,id,person='alice',text='退货的入口在哪？',at=t0+1000){
  return {chat_id:groups[group].chatId,create_time:String(at),message_id:'om_'+id,msg_type:'text',deleted:false,
    sender:{sender_type:'user',id_type:'open_id',id:'ou_'+person,tenant_key:'org'},body:{content:JSON.stringify({text})}};
}
const reaction=(id,type='THUMBSUP',who='user')=>({operator:{operator_id:'ou_'+id,operator_type:who},reaction_type:{emoji_type:type}});
const save=(file,data)=>writeFile(file,JSON.stringify(data),{mode:0o600});

async function fixture(t){
  const runtime=await realpath(await mkdtemp(path.join(os.tmpdir(),'aos-live-')));
  const configDir=path.join(runtime,'relay-lark'),file=path.join(runtime,'group-relay.local.json'),dataDir=path.join(runtime,'data');
  await mkdir(configDir,{mode:0o700});await save(path.join(configDir,'config.json'),{apps:[app]});await save(file,raw);
  await save(path.join(runtime,'group-relay-trial.local.json'),{enabled:true,mode:'group-trial',scope:'stale'});
  const f={runtime,file,now:t0+60000,requests:[],rows:[],questions:[],posts:[],dms:[],likes:[],polls:[],receipts:new Map(),result:answer};
  const ctx={...context,config:{runtimeDir:runtime,dataDir,feishu:{transport:'lark-cli'}},memoryAdmission:{check:()=>({allowed:true})}};
  const call=async(args,opts)=>{
    f.requests.push(args);
    assert.equal(opts.profile,'helper');assert.equal(opts.configDir,configDir);
    const key=args[2],role=args[args.indexOf('--as')+1];
    const params=args.includes('--params')?JSON.parse(args[args.indexOf('--params')+1]):{};
    if(args[0]==='auth')return {appId:app.appId,identities:{user:{openId:'ou_recipient',available:true,scope:readerScopes.join(' ')}}};
    if(args[1]==='+chat-search'){
      const name=args[args.indexOf('--query')+1],g=groups.find(g=>g.chatName===name);assert(g);
      return {data:{has_more:false,chats:[{chat_id:g.chatId,name,external:false}]}};
    }
    if(args[1]==='POST'){
      assert.equal(role,'bot');const body=JSON.parse(opts.input);
      if(!key.endsWith('/reply')){f.dms.push(body);throw Error('private output forbidden');}
      const parent=key.split('/').at(-2),row=f.rows.find(r=>r.message_id===parent);assert(row);
      assert.equal(body.msg_type,'interactive');assert(!body.receive_id);
      const receipt='om_answer'+f.posts.length;
      f.posts.push({body,parent,chat:row.chat_id,receipt});
      if(f.failPost)throw Error('uncertain');
      f.receipts.set(receipt,{chat_id:row.chat_id,message_id:receipt,parent_id:parent,msg_type:'interactive',deleted:false,
        sender:{sender_type:'app',id:app.appId},body:{content:body.content}});
      return {data:{message_id:receipt,chat_id:row.chat_id,parent_id:parent}};
    }
    assert.equal(args[1],'GET');
    if(key.includes('/bot/v3/info'))return {data:{open_id:'ou_bot',activate_status:2}};
    if(key.includes('/scopes'))return {data:{scopes:[{grant_status:1,scope_type:'tenant',scope_name:'im:message:send_as_bot'}]}};
    if(key.includes('/chats/')){
      const g=groups.find(g=>key.endsWith('/'+g.chatId));assert(g);
      if(role==='bot'&&g.chatId===f.kicked)throw Error('not a member');
      return {data:{chat_id:g.chatId,tenant_key:'org',name:g.chatName,external:false,chat_mode:'group',chat_status:'normal',moderation_permission:'all_members'}};
    }
    if(key.endsWith('/reactions')){
      const id=key.split('/').at(-2);
      assert.equal(role,'bot');assert(f.receipts.has(id));assert.equal(params.reaction_type,'THUMBSUP');
      f.polls.push(id);if(f.badLikes)throw Error('not available');
      return {data:{items:f.likes,has_more:false}};
    }
    if(key.endsWith('/messages')){
      assert.equal(role,'user');assert(groups.some(g=>g.chatId===params.container_id));
      return {data:{items:f.rows.filter(r=>r.chat_id===params.container_id&&+r.create_time>=params.start_time*1000&&+r.create_time<params.end_time*1000),has_more:false}};
    }
    assert.equal(role,'bot');const item=f.receipts.get(key.split('/').at(-1));assert(item);
    return {data:{items:[item]}};
  };
  const model={classify:async({messages})=>messages.map(({id,text})=>({id,kind:text.includes('我自己')?'personal':'guide',title:'退货怎么办？',
    certainty:'same',environment:'',match:messages[0].id})),
    investigate:async q=>{f.questions.push(q);if(f.beforeResult)await f.beforeResult();return f.result;},
    reusable:async()=>true,close:async()=>{}};
  f.open=async()=>f.relay=await createRelayService(ctx,{now:()=>f.now,call,model});
  f.advance=async(ms=0)=>{f.now+=ms;await f.relay.scan();await f.relay.drain();};
  f.restart=async()=>{await f.relay.close();await f.open();};
  f.configure=async value=>save(file,value);
  t.after(async()=>{await f.relay?.close();await rm(runtime,{recursive:true,force:true});});
  return f;
}

test('live startup rejects duplicate, retired, routed, extra-field, unpinned and invalid bindings',async t=>{
  const f=await fixture(t);
  const {policies}=await readRelayConfig(f.runtime,context);
  assert.deepEqual(policies.map(p=>p.mode),['group-live','group-live']);
  assert.notEqual(policies[0].scope,policies[1].scope);
  for(const delta of [{groups:[]},{groups:[groups[0],groups[0]]},{groups:[groups[0],{...groups[1],chatName:groups[0].chatName}]},
    ...['oc_existing','oc_old','not-a-chat'].map(chatId=>({groups:[{chatId,chatName:'其他'}]})),
    {groups:[{...groups[0],projectId:'other'}]},{chatId:'oc_other'},{mode:'unknown'},{since:'never'},
    {recipient:'ou_stranger'},{identity:{...raw.identity,recipient:'ou_else'}}]){
    await f.configure({...raw,...delta});await assert.rejects(f.open());
  }
  const api=new RelayTransport(policies[0],{call:async()=>assert.fail('live mode attempted an unsolicited DM')});
  await assert.rejects(api.send({uuid:'relay-12345678',text:'不能私聊'}),{code:'RELAY_OUTPUT'});
});

test('live groups coalesce within a group only, preserve per-chat cursors on restart and never expire or report by DM',async t=>{
  const f=await fixture(t);await f.open();const relay=f.relay;
  f.rows=[input(0,'old','old','退货入口在哪？',t0-1),input(0,'a'),input(0,'b','bob','怎么申请退货'),input(1,'c','chen')];
  await f.advance();await f.advance();
  assert.equal(f.questions.length,2);assert(f.questions.every(q=>q.publicReview));
  assert.equal(f.posts.length,2);assert.equal(f.dms.length,0);
  const [east,west]=groups.map(g=>f.posts.find(p=>p.chat===g.chatId));
  assert.equal(east.parent,'om_a');assert.equal(west.parent,'om_c');
  assert.match(east.body.content,/ou_alice.*ou_bob/);assert.doesNotMatch(east.body.content,/ou_chen|ou_old|内部依据/);
  assert.match(west.body.content,/ou_chen/);assert.doesNotMatch(west.body.content,/ou_alice|ou_bob/);
  assert.match(west.body.content,/点赞|点个赞/);assert.match(west.body.content,/没解决/);
  const h=relay.health();assert.equal(h.mode,'group-live');assert.equal(h.groups.length,2);
  assert(h.groups.every(g=>g.status==='live'&&g.verified===1));assert.equal(h.verified,2);
  assert(!/oc_|ou_|om_|答疑|退货/.test(JSON.stringify(h)));
  assert.equal(maintenanceBusy({},{groupRelay:relay}),false);
  const files=await readdir(path.join(f.runtime,'data','group-relay'));
  assert.equal(files.filter(f=>f.endsWith('.sqlite')).length,2);assert(!files.includes('preview.sqlite'));
  await f.restart();await f.advance(120000);assert.equal(f.posts.length,2);assert.equal(f.relay.health().verified,2);
  f.now+=20*86400000;
  f.rows.push(input(1,'later','alice','怎么退货？',f.now-8000));
  await f.advance();assert.equal(f.posts.length,3);assert.equal(f.dms.length,0);
  assert.equal(f.relay.health().groups[0].retained,0);assert.equal(f.relay.health().groups[1].verified,1);
});

test('live mode silently drops protected, directed, private, unreviewed, unsafe and unverified cases',async t=>{
  const f=await fixture(t);await f.open();
  f.rows=[input(0,'a','alice','初始密码是什么？'),input(0,'b','bob','我自己的订单怎么退？'),
    {...input(0,'c','chen'),parent_id:'om_someone'},input(0,'d','dee','订单号 AD123456 退货怎么办？')];
  await f.advance();assert.equal(f.questions.length,0);
  for(const [i,delta] of [{groupApproved:false},{complete:false},{bindings:[]},{card:undefined},{card:{...card,lead:'请联系别人。'}},{text:'运行 SQL 查询'}].entries()){
    f.result={...answer,...delta};f.rows.push(input(0,'q'+i,'somebody','第'+i+'种情况，退货入口在哪里？',f.now+1000));
    await f.advance(20000);
  }
  assert.equal(f.questions.length,6);assert.equal(f.posts.length,0);assert.equal(f.dms.length,0);
  assert.equal(f.relay.health().pending,0);assert.equal(f.relay.health().uncertain,0);
});

test('one unavailable group cannot block the other, configuration removal during review cannot send a card or DM',async t=>{
  const f=await fixture(t);f.kicked='oc_west';await f.open();
  f.rows=[input(0,'a'),input(1,'b','bob')];await f.advance();
  assert.deepEqual(f.posts.map(p=>p.chat),['oc_east']);assert.equal(f.relay.health().groups[1].status,'unavailable');
  f.kicked=null;f.beforeResult=()=>f.configure({...raw,groups:[groups[0]]});await f.advance(30000);
  assert.equal(f.posts.length,1);assert.equal(f.dms.length,0);
  await f.advance(30000);assert.equal(f.posts.length,1);assert.equal(f.dms.length,0);
});

test('live preflight, work and delivery remain visible to maintenance while active',async t=>{
  const f=await fixture(t);await f.open();f.rows=[input(1,'a')];
  let ready,go;const entered=new Promise(r=>ready=r),gate=new Promise(r=>go=r);
  f.beforeResult=async()=>{ready();await gate;};
  const scan=f.relay.scan();assert(maintenanceBusy({},{groupRelay:f.relay}));
  await entered;assert(maintenanceBusy({},{groupRelay:f.relay}));
  go();await scan;await f.relay.drain();assert.equal(f.posts.length,1);
});

test('feedback belongs to recipients of a verified card only, deduplicates and stops reuse after unresolved',async t=>{
  const f=await fixture(t);await f.open();f.rows=[input(0,'a'),input(0,'b','bob')];await f.advance();
  const receipt=f.posts[0].receipt;
  const vote=(id,person,text,group=0,at=f.now+1000)=>({...input(group,id,person,text,at),parent_id:receipt});
  f.likes=[reaction('alice'),reaction('alice'),reaction('third'),reaction('bot','THUMBSUP','app'),reaction('bob','LAUGH')];
  f.rows.push(vote('x','third','没解决'),vote('y','bob','有用',1),vote('z','bob','有用'));
  await f.advance(60000);await f.advance(10000);
  const counts=()=>f.relay.health().groups[0].feedback;
  assert.equal(counts().helpful,2);assert.equal(counts().unresolved,0);assert.equal(f.relay.health().groups[1].feedback.helpful,0);
  f.rows.push(vote('n','alice','没解决'));await f.advance(5000);await f.restart();await f.advance(5000);
  assert.equal(counts().helpful,1);assert.equal(counts().unresolved,1);
  assert.equal(f.dms.length,0);assert.equal(f.questions.length,1);assert.equal(f.posts.length,1);
  f.rows.push(input(0,'repeat','dee','退货的入口在哪？',f.now+1000));await f.advance(10000);
  assert.equal(f.questions.length,2);assert.equal(f.posts.length,2);
  f.rows.find(r=>r.message_id==='om_n').deleted=true;f.likes=[];await f.advance(30000);
  assert.equal(counts().unresolved,0);await f.advance(300000);assert.equal(counts().helpful,1);
  assert.equal(f.dms.length,0);assert(!JSON.stringify(counts()).includes('ou_'));
  f.now+=86400000;await f.advance();assert.equal(counts().helpful,0);assert.equal(counts().unresolved,0);
  for(const name of await readdir(path.join(f.runtime,'data/group-relay'))){
    assert(!(await readFile(path.join(f.runtime,'data/group-relay',name))).includes('ou_alice'));
  }
});

test('failure while reading reactions neither replays an acknowledged reply nor prevents another question',async t=>{
  const f=await fixture(t);await f.open();f.rows=[input(0,'a')];await f.advance();f.badLikes=true;
  f.rows.push(input(0,'b','other','第2笔退货怎么退？',f.now+1000));await f.advance(80000);
  assert.equal(f.posts.length,2);assert.equal(f.dms.length,0);
  assert.equal(f.relay.health().groups[0].feedback.readError,true);
  f.badLikes=false;await f.advance(300000);assert.equal(f.relay.health().groups[0].feedback.readError,false);
});

test('live retries keep the original room and card through restarts, revocation cannot fall back to a private DM',async t=>{
  const f=await fixture(t);await f.open();f.rows=[input(0,'first')];f.failPost=true;
  await f.advance();assert.equal(f.posts.length,1);
  f.failPost=false;await f.restart();await f.advance(60000);
  assert.equal(f.posts.length,2);assert.equal(f.posts[1].chat,groups[0].chatId);
  assert.deepEqual(f.posts[0].body,f.posts[1].body);assert.equal(f.questions.length,1);
  f.rows.push(input(1,'other','bob','怎么退货？',f.now+1000));f.failPost=true;await f.advance(30000);
  assert.equal(f.posts.length,3);await f.configure({...raw,enabled:false});f.failPost=false;await f.advance(180000);
  assert.equal(f.posts.length,3);assert.equal(f.dms.length,0);
  assert.equal(await readRelayConfig(f.runtime,context),null);
});

test('a directly replied qualifier remains attached to the right author before live eligibility is checked',async t=>{
  const f=await fixture(t);await f.open();
  f.rows=[input(0,'a'),{...input(0,'part','alice','订单号 AB123456',t0+3000),parent_id:'om_a'}];
  await f.advance();
  assert.equal(f.posts.length,0);assert.equal(f.questions.length,0);assert.equal(f.dms.length,0);
});

test('reaction reads handle pagination, repeated tokens, bot filtering and duplicate participants',async t=>{
  const f=await fixture(t);const {policy}=await readRelayConfig(f.runtime,context);
  let loop=false;
  const api=new RelayTransport(policy,{call:async(args,opts)=>{
    assert.equal(args[1],'GET');assert.equal(args[2],'/open-apis/im/v1/messages/om_sent/reactions');
    assert.equal(args[args.indexOf('--as')+1],'bot');assert(!opts.input);
    const q=JSON.parse(args[args.indexOf('--params')+1]);
    return {data:{has_more:loop||!q.page_token,page_token:'next',items:q.page_token?
      [reaction('alice'),reaction('bob'),reaction('other','LAUGH')]:[reaction('alice'),reaction('robot','THUMBSUP','app')]}};
  }});
  assert.deepEqual(await api.likes('om_sent'),['ou_alice','ou_bob']);
  loop=true;await assert.rejects(api.likes('om_sent'),{code:'RELAY_INCOMPLETE'});
  await assert.rejects(api.likes('om_bad/extra'),{code:'RELAY_READ'});
  await assert.rejects(api.likes(['om_sent']),{code:'RELAY_READ'});
  const malformed=new RelayTransport(policy,{call:async()=>({data:{has_more:true,items:[],page_token:['next']}})});
  await assert.rejects(malformed.likes('om_sent'),{code:'RELAY_INCOMPLETE'});
});
