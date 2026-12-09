import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MeetingPilot, meetingDistributionAudience, meetingSettingsForAssistants, sectionsFor } from '../src/control-plane/meeting-pilot.js';
import { meetingMinutesLayout } from '../src/control-plane/meeting-minutes-layout.js';
import { createMeetingTransport, meetingError } from '../src/control-plane/meeting-transport.js';
import { handleLarkCliEvent } from '../src/control-plane/server.js';

const settings = {profile:'pilot', projectId:'tpm', chatId:'oc_pilot', documentOrigin:'https://test.feishu.cn'};
const agent = {profile:'pilot', systemAssistant:true, appId:'cli_bot', openId:'ou_bot'};
const meetingId = '1234567890123';
const number = '123456789';
const sender = 'ou_newmember';
const event = {type:'im.message.receive_v1', agent_profile:'pilot', agent_role:'developer', chat_id:'oc_pilot',
  chat_type:'group', sender_type:'user', sender_id:sender, message_id:'om_original', mentions:[{id:agent.openId}]};
const baseTime = Date.parse('2026-11-26T08:00:00Z');
const inMeeting = {id:meetingId, meeting_no:number, status:2, start_time:String(baseTime/1000),
  participants:[{id:sender, user_type:1, status:2, is_external:false}]};
const empty = () => ({conclusions:[], decisions:[], actions:[], unresolved:[], shareableRequirements:[]});
const output = {
  ...empty(),
  conclusions:[{text:'仅私聊的金额结论', sentenceIds:['abc'], owner:'', due:''}],
  decisions:[{text:'按售达方判断分流', sentenceIds:['abc'], owner:'', due:''}],
  actions:[{text:'回查接口状态', sentenceIds:['tail'], owner:'', due:''}],
  unresolved:[{text:'伪造编号不能写入纪要', sentenceIds:['fake'], owner:'', due:''}],
  shareableRequirements:[{text:'按售达方判断分流', sentenceIds:['abc'], owner:'', due:''}],
  topics:[{title:'订单分流',background:'规则需要统一',options:['按售达方'],decision:'按售达方判断分流',
    rationale:'统一分流入口',sentenceIds:['abc'],decisionSentenceIds:['unknown','abc']}],
};
const step = async pilot => {
  await pilot.tick();
  await Promise.all(pilot.inFlight.values());
};
const speech = (id,text,time) => ({event_time:new Date(time).toISOString(),
  payload:{transcript_received_items:[{sentence_id:id, start_time_ms:new Date(time).toISOString(), text, speaker:{user_name:'甲'}}]}});

test('private meeting distribution deduplicates real attendees, and alerts only the verified host about guests', async t => {
  const participant = {user_type:1,status:4,is_external:false,first_join_time:String(baseTime/1000)};
  const details = {...inMeeting,status:3,host_user:{id:'ou_host'},participants:[
    {...participant,id:'ou_newmember'}, {...participant,id:'ou_host'}, {...participant,id:'ou_host'},
    {...participant,id:'ou_guest',is_external:true}, {...participant,id:'ou_invited',first_join_time:'0'},
    {...participant,id:'ou_bot',user_type:0}, {...participant,id:'ou_nogrant'},
  ]};
  const sent=[];
  let permissionRestored = false;
  const {pilot}=await fixture(t,{
    details:async()=>details,
    shareMinutes:async (_,token,recipients)=>{
      assert.equal(token,'known');
      assert.deepEqual(recipients,['ou_host','ou_nogrant']);
      return new Set(permissionRestored ? ['ou_host','ou_nogrant'] : ['ou_host']);
    },
    direct:async (session,body,key,recipient=session.senderId)=>{sent.push({body,key,recipient});return 'om_verified';},
  });
  const session={id:'mtg-0123456789abcdef',meetingId,number,endedAt:baseTime+60000,senderId:sender,privateDoc:{token:'known'}};
  assert.throws(()=>meetingDistributionAudience({...details,status:2},session),{meetingCode:'meeting_attendance_unverified'});
  await assert.rejects(pilot.distributeMinutes(session),{meetingCode:'meeting_attendee_delivery_pending'});
  permissionRestored = true;
  await pilot.distributeMinutes(session);
  await pilot.distributeMinutes(session);
  assert.deepEqual(sent.map(x=>x.recipient),['ou_host',sender,'ou_host','ou_nogrant']);
  assert.match(sent[0].body,/\/docx\/known/);
  assert.match(sent[1].body,/1 位内部/);
  assert.match(sent[2].body,/1 位外部/);
  assert.deepEqual(session.attendeeDelivery.sent,{ou_host:'om_verified',ou_nogrant:'om_verified'});
});

test('meeting layout surfaces decisions, actions and pending items, with evidence beside the relevant topic', () => {
  const layout=meetingMinutesLayout([
    {head:'议题 1｜预算',lines:['最终决定｜继续核对','原话｜2026/11/30 13:30:00｜甲｜“继续核对”']},
    {head:'议题 2｜方案',lines:['最终决定｜待确认。','原话｜转写位置 58 秒｜“先了解情况”']},
    {head:'待办',lines:['核对金额｜负责人 甲｜截止 待确认（2026/11/30 13:30:00）','补充前期资料']},
    {head:'待确认事项',lines:['确认备用口径（转写位置 58 秒、2026/11/30 13:30:00）']},
  ]);
  const [summary,topics]=layout.body.split('<h1>议题回顾</h1>');
  assert.match(summary,/<h1>已定事项<\/h1>[\s\S]*light-green[\s\S]*<h1>行动清单<\/h1>[\s\S]*<table>[\s\S]*<h1>仍需确认<\/h1>[\s\S]*light-yellow/);
  assert.doesNotMatch(summary,/13:30:00|转写位置|<b>方案<\/b>/);
  assert.match(summary,/补充前期资料<\/p><\/td><td><p>待确认/);
  assert.match(topics,/<h2>预算<\/h2>[\s\S]*<blockquote>[\s\S]*甲 · 13:30:00[\s\S]*<h2>方案<\/h2>[\s\S]*light-yellow[\s\S]*转写位置 58 秒/);
  assert.match(layout.body,/<blockquote><p>“先了解情况”<\/p>/);
  assert.ok(layout.legacyLines.includes('待办清单') && layout.legacyLines.includes('还待确认'));
});

async function fixture(t, transport, model = {summarizeMeeting:async () => output}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'agentos-meeting-test-'));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const context = {config:{dataDir,feishu:{}},projects:{chatProfileProjectMap:{oc_pilot:{pilot:'tpm'}}},agents:{agents:{pilot:agent}}};
  let now = baseTime;
  const clock = value => { now = value; };
  const make = () => new MeetingPilot(context,settings,{transport,model,now:() => now});
  const pilot = make();
  await pilot.ready;
  t.after(() => pilot.close());
  return {pilot,make,context,clock};
}

test('all-assistant mode selects only assistants mapped and allowed in the meeting group', () => {
  const context = {
    agents:{agents:{
      pilot:agent,
      sales:{...agent,profile:'sales',appId:'cli_sales',allowedChatIds:['oc_pilot']},
      other:{...agent,profile:'other',appId:'cli_other',allowedChatIds:['oc_other']},
      unbound:{...agent,profile:'unbound',appId:'cli_unbound'},
      internal:{profile:'internal',appId:'cli_internal'},
    }},
    projects:{chatProfileProjectMap:{oc_pilot:{pilot:'tpm',sales:'shop',other:'other',internal:'admin'}}},
  };
  const routes = meetingSettingsForAssistants(context, {...settings,allSystemAssistants:true});
  assert.deepEqual(routes.map(({profile,projectId}) => [profile,projectId]), [['pilot','tpm'],['sales','shop']]);
  assert.deepEqual(meetingSettingsForAssistants(context,settings),[settings]);
});

test('explicit fresh internal meeting chat captures once across restarts and places it only in the matching private topic', async t => {
  let calls = 0;
  const at=baseTime+3000;
  const chat = (text,senderId=sender,time=at,type=1) => ({message_type:type,content:text,send_time:String(time),operator:{id:senderId}});
  const page = {meeting:inMeeting,events:[{payload:{chat_received_items:[
    chat('等会儿我投屏'),chat('把这页放进纪要','ou_external'),chat('把这页放进纪要',sender,at,3),
    chat('把这页放进纪要',sender,baseTime-1000),chat('把这页放进纪要'),
  ]}}]};
  const {pilot,make,clock}=await fixture(t,{
    events:async()=>page,details:async()=>inMeeting,
    screenshot:async()=>{calls++;return 'a'.repeat(64);},
  });
  pilot.settings={...settings,screenshotProfiles:['pilot']};
  clock(at+2000);
  const item={id:'mtg-0123456789abcdef',phase:'recording',profile:'pilot',chatId:'oc_pilot',
    projectId:'tpm',meetingId,joinedAt:baseTime,sentences:{abc:{start:at,speaker:'甲',text:'按售达方判断分流'},
      other:{start:at+70000,speaker:'乙',text:'另一个议题'}}};
  await pilot.record(item);
  assert.equal(calls,1);
  const restored=make();
  await restored.ready;
  t.after(()=>restored.close());
  restored.settings=pilot.settings;
  const resumed=restored.sessions.get(item.id);
  await restored.record(resumed);
  assert.equal(calls,1);
  resumed.summary={...empty(),topics:[{...output.topics[0],decisionSentenceIds:['abc']},
    {...output.topics[0],title:'另一个议题',sentenceIds:['other'],decisionSentenceIds:['other']}]};
  const sections=sectionsFor(resumed);
  assert.equal(sections[1].figures.length,1);
  assert.equal(sections[2].figures,undefined);
  assert.ok(sectionsFor(resumed,true).every(section=>!section.figures));
  const html=meetingMinutesLayout(sections,{includeFigures:true}).body;
  assert.ok(html.indexOf('会中截图｜')>html.indexOf('按售达方判断分流',html.indexOf('议题回顾')));
  assert.ok(html.indexOf('会中截图｜')<html.indexOf('另一个议题',html.indexOf('议题回顾')));
});

test('native meeting document verifies the inline image before sharing and rolls back to text if placement fails', async t => {
  const {context}=await fixture(t,{});
  const directory=path.join(context.config.dataDir,'meeting-sessions');
  await mkdir(directory,{recursive:true});
  const session={appId:agent.appId,id:'mtg-0123456789abcdef',meetingId};
  const imageId='f'.repeat(16),filename=session.id+'-'+imageId+'.jpg';
  const bytes=Buffer.from([0xff,0xd8,0xff,0xd9]),sha256=createHash('sha256').update(bytes).digest('hex');
  const text=(id,content)=>({block_id:id,text:{elements:[{text_run:{content}}]}});
  const caption='会中截图｜2026/12/1 16:05:00';
  const figure={id:imageId,caption,sha256};
  const sections=[{head:'议题 1｜订单分流',lines:['最终决定｜按售达方判断分流'],figures:[figure]}];
  let blocks=[], xml='',members=[],failMove=false;
  const transport=createMeetingTransport(context,settings,async (args,options)=>{
    const [module,cmd,route]=args;
    assert.equal(args[args.indexOf('--as')+1],'bot');
    if(cmd==='+meeting-screenshot'){
      assert.equal(options.cwd,directory);
      await writeFile(path.join(directory,filename),bytes);
      return {data:{size_bytes:bytes.length,sha256}};
    }
    if(cmd==='+permission-get-setting')return {data:{permission_public:{link_share_entity:'closed',external_access_entity:'closed'}}};
    if(cmd==='+member-list')return {data:{items:members}};
    if(cmd==='+member-add'){
      assert.equal(blocks.some(b=>b.block_type===27),!failMove);
      members=[{member_id:sender,member_type:'openid',perm:'view'}];
      return {data:{}};
    }
    if(module==='api'&&cmd==='POST')return {data:{document:{document_id:'docToken'}}};
    if(route.endsWith('/raw_content'))return {data:{content:xml.replace(/<[^>]+>/g,' ')}};
    if(route.endsWith('/children'))return {data:{items:blocks}};
    if(cmd==='+media-insert'){
      assert.deepEqual(await readFile(path.join(options.cwd,filename)),bytes);
      blocks.push({block_id:'imageBlock',block_type:27,image:{token:'imageToken'}});
    }else if(args.includes('block_move_after')){
      if(failMove)throw Error('platform move failed');
      const image=blocks.pop();
      blocks.splice(1,0,image);
    }else if(args.includes('overwrite')){
      xml=options.input;
      blocks=xml.includes(caption)?[text('figureAnchor',caption),text('nextBlock','还待确认')]:[];
    }else assert.fail('unexpected operation');
    return {ok:true};
  });
  assert.equal(await transport.screenshot(session,imageId,directory),sha256);
  assert.equal((await stat(path.join(directory,filename))).mode&0o777,0o600);
  const audience={type:'openid',id:sender,perm:'view'};
  const first={};
  await transport.document(session,'纪要',sections,audience,first,async()=>{},{styled:true});
  assert.equal(first.figureDelivery.status,'verified');
  await transport.document(session,'纪要',sections,audience,first,async()=>{},{styled:true});
  assert.equal(blocks.filter(b=>b.block_type===27).length,1);
  members=[];failMove=true;
  const fallback={};
  await transport.document(session,'纪要',sections,audience,fallback,async()=>{},{styled:true});
  assert.equal(fallback.figureDelivery.status,'omitted');
  assert.ok(!xml.includes(caption));
});

test('already shared legacy minutes pass readback when delivery resumes after the layout upgrade', async t => {
  const {context}=await fixture(t,{});
  const session={appId:agent.appId,id:'mtg-0123456789abcdef',meetingId};
  const sections=[
    {head:'议题 1｜订单分流',lines:['最终决定｜按售达方判断','原话｜2026/11/30 13:30:00｜甲｜“按售达方判断”']},
    {head:'待办',lines:['查主数据｜负责人 甲｜截止 待确认']},
    {head:'待确认事项',lines:['无']},
  ];
  const transport=createMeetingTransport(context,settings,async args=>{
    const [module,cmd,route]=args;
    if(cmd==='+permission-get-setting')return {data:{permission_public:{link_share_entity:'closed',external_access_entity:'closed'}}};
    if(cmd==='+member-list')return {data:{items:[{member_id:sender,member_type:'openid',perm:'view'}]}};
    if(module==='api'&&cmd==='GET'&&route.endsWith('/raw_content'))return {data:{content:'先看结论 按售达方判断 待办清单 查主数据 甲 待确认 分议题记录 还待确认 附录 13:30:00 甲 “按售达方判断”'}};
    assert.fail('a shared legacy document must not be rewritten or re-shared');
  });
  const url=await transport.document(session,'纪要',sections,{type:'openid',id:sender,perm:'view'},{token:'docToken'},async()=>{},{styled:true});
  assert.match(url,/\/docx\/docToken$/);
});

test('a new member joins once, resumes recorded pages on restart and publishes only the reviewed requirements', async t => {
  let joins = 0;
  const replies = [];
  const messages = [];
  const documents = [];
  const windows = [];
  let pages = 0;
  const transport = {
    lookup:async () => inMeeting, details:async () => inMeeting, join:async () => { joins++; },
    reply:async (...args) => replies.push(args),
    events:async (item,window) => {
      assert.equal(item.meetingId,meetingId);
      windows.push(structuredClone(window));
      pages++;
      if (pages === 1) return {meeting:{id:meetingId,status:'ongoing'},has_more:true,page_token:'p2',events:[speech('abc','未修正',baseTime+1000)]};
      if (pages === 2) return {meeting:{id:meetingId,status:'ended',end_time:new Date(baseTime+2000).toISOString()},
        has_more:false, events:[speech('abc','最终口径',baseTime+1500)]};
      return {meeting:{id:meetingId,status:'ongoing'},has_more:false,
        events:[speech('abc','未修正',baseTime+1000),speech('tail','补充最后一句',baseTime+2200)]};
    },
    direct:async (item,text,key) => messages.push({senderId:item.senderId,text,key}),
    document:async (item,title,sections,audience) => {
      documents.push({title,sections,audience});
      return settings.documentOrigin+'/docx/'+audience.type;
    },
  };
  const {pilot,make,clock,context} = await fixture(t,transport,{
    summarizeMeeting:async ({transcript}) => {
      assert.deepEqual(transcript.map(s => s.text),['最终口径','补充最后一句']);
      return output;
    },
  });
  context.meetings = pilot;
  const input = {...event,content:'记录会议 123 456 789'};
  assert.equal(await pilot.handle({...input,agent_profile:'other'},{agent,content:input.content}),null);
  const receive = () => handleLarkCliEvent(context,input);
  const requests = await Promise.all([receive(),handleLarkCliEvent(context,{...input,message_type:'post',content:'会议号123 456 789'})]);
  assert.deepEqual(requests.map(x => x.meetingPilot).sort(),['accepted','duplicate']);
  await Promise.all(pilot.inFlight.values());
  assert.equal(joins,1);
  clock(baseTime+5000);
  await step(pilot);
  const [name] = await readdir(pilot.directory);
  assert.equal((await stat(path.join(pilot.directory,name))).mode & 0o777,0o600);
  assert.equal(JSON.parse(await readFile(path.join(pilot.directory,name))).window.cursor,'p2');
  await pilot.close();
  const recovered = make();
  t.after(() => recovered.close());
  await recovered.ready;
  await step(recovered);
  assert.equal(windows[1].end,windows[0].end);
  assert.equal(windows[1].cursor,'p2');
  clock(baseTime+31_000);
  await step(recovered);
  await step(recovered);
  await step(recovered);
  assert.equal(documents.length,1);
  assert.deepEqual(documents[0].audience,{type:'openid',id:sender,perm:'view'});
  assert.match(JSON.stringify(documents[0]),/负责人 待确认/);
  assert.match(JSON.stringify(documents[0]),/议题 1｜订单分流/);
  assert.match(JSON.stringify(documents[0]),/决定理由｜统一分流入口/);
  assert.match(JSON.stringify(documents[0]),/原话｜.*甲｜“最终口径”/);
  assert.doesNotMatch(JSON.stringify(documents[0]),/伪造/);
  assert.deepEqual(messages.map(x => x.key),['memo','preview']);
  assert.ok(messages.every(x => x.senderId === sender));
  const [id] = recovered.sessions.keys();
  assert.equal((await recovered.handle({...event,sender_id:'ou_other'},{agent,content:'发布会议初稿 '+id})).meetingPilot,'unavailable');
  assert.equal((await recovered.handle(event,{agent,content:'发布会议初稿 '+id})).meetingPilot,'publishing');
  await step(recovered);
  assert.deepEqual(documents[1].audience,{type:'openchat',id:'oc_pilot',perm:'edit'});
  assert.match(JSON.stringify(documents[1]),/按售达方判断分流/);
  assert.doesNotMatch(JSON.stringify(documents[1]),/仅私聊|回查接口状态/);
  assert.match(messages[2].text,/我要做一个PRD/);
  assert.equal(joins,1);
  assert.ok(!replies.some(args => /仅私聊|售达方|docx/.test(args[1])));
});

test('host AI summary wait survives native document retry without sending Word', async t => {
  let attempts = 0;
  let calls = 0;
  const replies = [];
  const files = [];
  const delivered = [];
  let creates = 0;
  const {pilot,clock} = await fixture(t,{
    lookup:async () => inMeeting, details:async () => inMeeting,
    join:async () => { if (++attempts === 1) throw meetingError('waiting_ai_summary'); },
    reply:async (id,text) => replies.push(text),
    events:async () => ++calls === 1 ? null : {meeting:{id:meetingId,status:'ended',end_time:String((baseTime+62_000)/1000)},
      events:[speech('abc','结束前',baseTime+61_000)],has_more:false},
    document:async () => {
      if (++creates === 1) throw meetingError('document_creation_rejected');
      return settings.documentOrigin+'/docx/recovered';
    },
    sendFile:async (session,title) => files.push([session.senderId,title]),
    direct:async (_,message) => delivered.push(message),
  }, {summarizeMeeting:async () => ({...empty(),decisions:output.decisions})});
  await pilot.handle(event,{agent,content:'记录会议 https://vc.feishu.cn/j/123456789'});
  await Promise.all(pilot.inFlight.values());
  clock(baseTime+60_000);
  await step(pilot);
  clock(baseTime+63_000);
  await step(pilot);
  clock(baseTime+90_000);
  await step(pilot);
  await step(pilot);
  await step(pilot);
  assert.equal(attempts,2);
  assert.equal(replies.filter(text => text.includes('AI 总结')).length,1);
  const session = [...pilot.sessions.values()][0];
  assert.equal(session.phase,'delivering');
  assert.equal(session.minutesDeliveryRetry.reason,'document_creation_rejected');
  assert.ok(Object.keys(session.sentences).length);
  assert.equal(creates,1);
  assert.deepEqual(files,[]);
  clock(baseTime+150_000);
  await step(pilot);
  assert.equal(creates,2);
  assert.equal(session.phase,'complete');
  assert.equal(session.minutesDeliveryRetry,undefined);
  assert.deepEqual(files,[]);
  assert.match(delivered[0],/docx\/recovered/);
});

test('Feishu adapter checks a current internal participant before join and rejects foreign document access', async () => {
  const requests = [];
  let participant = inMeeting.participants[0];
  const pastId = '1234567890122';
  let members = [];
  let xml = '';
  const transport = createMeetingTransport({config:{feishu:{}}},settings,async (args, options) => {
    requests.push(args.slice(0,3));
    const [module,action,route] = args;
    if (module === 'api' && route.endsWith('/list_by_no')) return {data:{meeting_briefs:[
      {id:pastId,meeting_no:number}, {id:meetingId,meeting_no:number},
    ]}};
    if (module === 'api' && route.endsWith('/'+pastId)) return {data:{meeting:{...inMeeting,id:pastId,status:3}}};
    if (module === 'api' && route.endsWith('/'+meetingId)) return {data:{meeting:{...inMeeting,participants:[participant]}}};
    if (module === 'api' && action === 'POST') return {data:{document:{document_id:'token'}}};
    if (module === 'api' && route.endsWith('/raw_content')) return {data:{content:xml.replace(/<[^>]+>/g,' ')}};
    if (module === 'drive' && action === '+permission-get-setting') return {data:{permission_public:{link_share_entity:'closed',external_access_entity:'closed'}}};
    if (module === 'drive' && action === '+member-list') return {data:{items:members}};
    if (module === 'drive' && action === '+member-add') {
      members = [{member_id:sender, member_type:'openid', perm:'view'}];
      return {data:{}};
    }
    if (module === 'docs' && action === '+update') {
      assert.equal(args[args.indexOf('--content')+1],'-');
      xml = options.input;
      return {ok:true};
    }
    assert.fail('Unexpected request');
  });
  assert.equal((await transport.lookup(number,sender,baseTime)).id,meetingId);
  participant = {...participant, status:4};
  await assert.rejects(transport.lookup(number,sender,baseTime),{meetingCode:'meeting_requester_unverified'});
  const state = {};
  const session = {appId:agent.appId};
  const sections = [{head:'结论',lines:['结论内容']}];
  const audience = {type:'openid',id:sender,perm:'view'};
  members = [{member_id:'oc_wrong',member_type:'openchat',perm:'view'}];
  await assert.rejects(transport.document(session,'标题',sections,audience,state,async () => {}),{meetingCode:'document_acl_unverified'});
  assert.equal(xml,'');
  members = [];
  assert.equal(await transport.document(session,'标题',sections,audience,state,async () => {}),settings.documentOrigin+'/docx/token');
  assert.equal(requests.filter(r => r[0] === 'api' && r[1] === 'POST').length,1);
});

test('document creation retries explicit rejection and retains an ambiguous checkpoint', async () => {
  const rejection = new Error('lark-cli exited 1: '+JSON.stringify({error:{
    type:'api',subtype:'rate_limit',code:99991400,log_id:'20261209000012345678',
  }}));
  const section = [{head:'结论',lines:['保留原文']}];
  const audience={type:'openid',id:sender,perm:'view'};
  const session={appId:agent.appId};
  const state={};
  let posts=0;
  const t=createMeetingTransport({config:{feishu:{}}},settings,async args=>{
    assert.equal(args[1],'POST');
    if(++posts===1)throw rejection;
    throw new Error('lark-cli request timed out');
  });
  const create=()=>t.document(session,'测试',section,audience,state,async()=>{},{styled:true});
  await assert.rejects(create(),{meetingCode:'document_creation_rejected'});
  assert.equal(state.creating,undefined);
  assert.equal(state.createFailure.code,99991400);
  assert.equal(state.createFailure.logId,'20261209000012345678');
  await assert.rejects(create(),{meetingCode:'document_creation_unverified'});
  assert.equal(state.creating,true);
  await assert.rejects(create(),{meetingCode:'document_creation_unverified'});
  assert.equal(posts,2);
});

test('an empty unbound event window is retried with a later upper bound', async t => {
  const windows = [];
  const {pilot,clock} = await fixture(t,{
    lookup:async () => inMeeting, details:async () => ({...inMeeting,end_time:inMeeting.start_time}), join:async () => {},
    reply:async () => {},
    events:async (_,window) => {
      windows.push(structuredClone(window));
      return windows.length === 1 ? {events:[]} : {
        meeting:{id:meetingId,status:'ongoing'},
        events:[speech('first','开始正式讨论',baseTime+15_000)],
      };
    },
  });
  await pilot.handle(event,{agent,content:'记录会议 '+number});
  await Promise.all(pilot.inFlight.values());
  clock(baseTime+305_000);
  await step(pilot);
  clock(baseTime+365_000);
  await step(pilot);
  assert.equal(windows[0].start,windows[1].start);
  assert.ok(windows[1].end>windows[0].end);
  assert.equal([...pilot.sessions.values()][0].sentences.first.text,'开始正式讨论');
});
