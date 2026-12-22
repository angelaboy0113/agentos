import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createControlPlane,handleLarkCliEvent} from '../src/control-plane/server.js';
import {EditedMentionWatcher} from '../src/control-plane/edited-mentions.js';
import {adminUsage} from '../src/control-plane/admin-usage.js';
import {explicitSourceEnvironment} from '../src/shared/source-environments.js';
import {planTaskRead,taskReadEnvironments} from '../src/shared/integration-peers.js';
import {isAdministrator,isTaskCreator} from '../src/control-plane/authorization.js';
import {applyWithdrawal} from '../src/control-plane/withdrawals.js';
import {jobTerminalMention} from '../src/control-plane/requester-mention.js';

const chatId='oc_group', tenantKey='tenant1', sender='cli_outside', since='2026-02-01T10:00:00Z';
const assistant=profile=>({profile,projectId:profile,role:'developer',systemAssistant:true,appId:'cli_'+profile,openId:'ou_'+profile,allowedChatIds:[chatId]});
const project={analysisSourceMode:'isolated',displayName:'演示',analysisEnvironments:{prd:{runtimeTier:'prd'},sit:{runtimeTier:'uat'}}};
const agents={agents:{one:assistant('one'),two:assistant('two')}};
const projects={chatProfileProjectMap:{[chatId]:{one:'one',two:'two'}},projects:{one:project,two:project},ownerOpenIdsByProfile:{one:['ou_owner']}};
const route={chatId,tenantKey,tiers:['prd','uat'],profiles:['one','two'],senderAppIds:[sender,'cli_second'],acceptAfter:since};
const settings={enabled:true,routes:[route]};
const topic='请只读核查【生产机】订单推送失败，核对返回和入库。请勿修改数据。';
const message=(id='om_request',profile='one',content=topic)=>({
 message_id:id,msg_type:'text',chat_id:chatId,thread_id:'omt_'+id.slice(3),create_time:String(Date.parse(since)+3000),deleted:false,updated:true,
 sender:{sender_type:'app',id_type:'app_id',id:sender,tenant_key:tenantKey},
 mentions:[{id:'cli_'+profile,id_type:'app_id',key:'@_user_1',name:'示例助手',tenant_key:tenantKey}],
 body:{content:JSON.stringify({text:'@_user_1 '+content})}
});
function listed(m,profile='one'){
 const {body,...row}=m;
 return {...row,mentions:[{id:'ou_'+profile,key:'@_user_1',name:'示例助手'}],content:'@示例助手 列表内容不可用于执行'};
}
const decision=(overrides={})=>({action:'create_task',intent:'analysis',projectId:'',instruction:'只读核查',reply:'开始核对',jobId:'',attachmentIds:[],requiresSourceInspection:true,...overrides});
const event=m=>({type:'im.message.receive_v1',agent_profile:'one',sender_id:sender,sender_type:'app',chat_id:chatId,chat_type:'group',message_id:m.message_id,content:'未经核实的事件内容'});
async function fixture(t,{rows=[message()],decide=()=>decision(),get,policy=settings,dir,pilot}={}){
 const directory=dir??await mkdtemp(path.join(os.tmpdir(),'agentos-bot-question-'));
 const calls=[],inputs=[],reads=[];
 const file=path.join(directory,'bot-inquiries.local.json');
 await writeFile(file,JSON.stringify(policy));
 const feishu={
  getMessage:async(id,options)=>{reads.push([id,options.profile]);return get?get(id,options):rows.find(m=>m.message_id===id);},
  replyCard:async(id,card,options)=>{calls.push(['card',id,options,card]);return{message_id:'om_card'+calls.length};},
  updateCard:async(id,card,options)=>{calls.push(['patch',id,options,card]);},
  reply:async(...args)=>{calls.push(['text',...args]);return{message_id:'om_reply'};}
 };
 const app=await createControlPlane({dataDir:directory,storeFile:path.join(directory,'store.json'),projectsFile:path.join(directory,'projects.json'),
  conversationFile:path.join(directory,'conversation.json'),adminToken:'test-admin',runnerToken:'test-runner',projects,agents,
  botInquiriesFile:file,feishuClient:feishu,conversationOptions:{groupSessions:true,questionCards:true,jointInquiryCoalesceMs:0,feedbackMs:0,
   editedMentions:{enabled:true,profiles:['one','two'],intervalMs:30000,lookbackMinutes:60}},
  conversationResponder:async input=>{inputs.push(input);return decide(input);}});
 if(pilot)app.conversations.context.botReadPilot={config:pilot};
 const close=async()=>{app.botInquiries?.stop();await app.conversations.stop();await app.cards.stop();};
 if(!dir)t.after(()=>rm(directory,{recursive:true,force:true}));
 t.after(close);
 const scan=async (items=rows.map(m=>listed(m)),profile='one')=>{
  const watcher=new EditedMentionWatcher({config:{profile,botAppId:'cli_'+profile,botOpenId:'ou_'+profile,botInquiries:app.botInquiries}},
   [chatId],{}, {list:async()=>items,save:async()=>{},deliver:async()=>assert.fail('application must never be reclassified as a human')});
  await watcher.scan();assert.equal(watcher.lastFailed,false);await app.conversations.idle();return app.store.read();
 };
 return {app,calls,inputs,reads,scan,close,directory};
}

test('bracketed environments are explicit while competing or denied tiers stay unresolved',()=>{
 for(const [text,expected] of [[topic,'prd'],['请核对（测试机）库存','sit'],['检查[UAT]数据','sit'],['【生产机】与【测试机】对比',undefined],['不查【生产机】',undefined]])
  assert.equal(explicitSourceEnvironment(project,text),expected,text);
});

test('a verified app root creates one real analysis and one original topic card across event, scan, edit and restart',async t=>{
 const m=message(),row=listed(m);
 const f=await fixture(t,{rows:[m]});
 await Promise.all([f.scan([row,{...row,root_id:m.message_id}]),handleLarkCliEvent(f.app,event(m)),f.scan([row],'two')]);
 const state=await f.scan([row]);
 assert.equal(f.inputs.length,1);
 assert.equal(f.inputs[0].message,topic);assert.equal(f.inputs[0].administrator,false);
 assert.equal(f.inputs[0].currentActor.senderId,sender);
 assert.deepEqual(f.inputs[0].history,[]);assert.deepEqual(f.inputs[0].attachments,[]);
 assert.equal(state.conversations.length,1);assert.equal(state.jobs.length,1);
 const [job]=state.jobs,q=state.questions[job.questionId];
 assert.equal(q.senderId,sender);assert.equal(q.profile,'one');assert.equal(q.feishuThreadId,m.thread_id);
 assert.equal(job.workflow,'continuous_analysis');assert.equal(job.taskIntent,'analysis');assert.equal(job.sourceEnvironment,'prd');
 assert.equal(job.originProfile,'one');assert.equal(job.replyToMessageId,m.message_id);assert.equal(job.senderId,sender);
 assert.equal(jobTerminalMention({...job,status:'completed'},projects),null);
 assert.equal(f.calls.filter(c=>c[0]==='card').length,1);assert.equal(f.calls[0][1],m.message_id);
 assert.equal(f.calls[0][2].replyInThread,true);assert.equal(f.calls[0][2].profile,'one');
 assert(!f.calls.some(c=>c[0]==='text'||JSON.stringify(c).includes('<at ')));
 assert.equal(adminUsage(state).records.length,0);
 await f.close();
 const resumed=await fixture(t,{dir:f.directory,rows:[{...m,body:{content:'{"text":"@_user_1 改了"}'}}]});
 assert.equal((await resumed.scan([row])).jobs.length,1);assert.equal(resumed.calls.length,0);
});

test('only a real single mention of a bound recipient can pass; application replies, spoofing and secrets are not intake',async t=>{
 const m=message(),at=m.mentions[0],patches=[
  {parent_id:'om_answer'},{root_id:'om_other'},{chat_id:'oc_elsewhere'},{deleted:true},{deleted:undefined},{mentions:[]},{mentions:[at,at]},
  {mentions:[{...at,id:'cli_two'}]},{mentions:[{...at,tenant_key:'other'}]},
  {sender:{...m.sender,id:'cli_one'}},{sender:{...m.sender,id:'cli_two'}},{sender:{...m.sender,id:'cli_unknown'}},
  {sender:{...m.sender,sender_type:'user'}},{sender:{...m.sender,id_type:'open_id'}},{sender:{...m.sender,tenant_key:'other'}},
  {create_time:'0'},{create_time:null},{msg_type:'interactive'},{body:{content:'invalid'}},{msg_type:'file'},
  ...['@示例助手 '+topic,'@_user_1 ','@_user_1 @_user_1 提问','@_user_1 密码：not-a-password','@_user_1 /private 查订单',
   '@_user_1 <at user_id="all"></at> 查数据','@_user_1 谢谢！'].map(text=>({body:{content:JSON.stringify({text})}}))
 ];
 const rows=patches.map((patch,i)=>({...message('om_bad'+i),...patch}));
 const f=await fixture(t,{rows});
 await f.scan(rows.map(r=>listed(message(r.message_id))));
 assert(f.reads.length>=rows.length);
 assert.equal(f.inputs.length+f.calls.length,0);
 const eventOnly=await handleLarkCliEvent(f.app,{...event(m),sender_type:'user',sender_id:'cli_outside',agent_role:'developer',mentions:m.mentions});
 assert(!eventOnly?.conversation);
 assert.equal((await f.app.store.read()).conversations?.length??0,0);
 assert(!isAdministrator({ownerOpenIds:[sender]},{senderId:sender}));
 assert(!isTaskCreator(projects,{originProfile:'one',senderId:sender},{profile:'one',senderId:sender}));
});

test('two approved apps and two assistants keep separate topics, including text-only post and recovery after transport failure',async t=>{
 const first=message(),second=message('om_b','two'),rejected=message('om_image');
 second.sender.id='cli_second';second.msg_type='post';second.body.content=JSON.stringify({title:'',content:[
  [{tag:'at',user_id:'@_user_1'},{tag:'text',text:' SIT 环境，库存为何没更新？'}]]});
 rejected.msg_type='post';rejected.body.content=JSON.stringify({title:'',content:[
  [{tag:'at',user_id:'@_user_1'},{tag:'text',text:' SIT 帮查'},{tag:'img',image_key:'img_x'}]]});
 let failure=true;
 const f=await fixture(t,{get:async id=>{if(id===first.message_id&&failure)throw Error('network');return [first,second,rejected].find(m=>m.message_id===id);}});
 const list=[listed(first),listed(second,'two'),listed(rejected)];
 await f.scan(list);assert.equal(f.inputs.length,0);
 failure=false;
 await Promise.all([f.scan(list,'one'),f.scan(list,'two')]);
 const s=await f.app.store.read();
 assert.deepEqual(s.jobs.map(j=>[j.projectId,j.senderId,j.sourceEnvironment,j.replyToMessageId]).sort(),[['one',sender,'prd','om_request'],['two','cli_second','sit','om_b']]);
 assert.equal(new Set(s.jobs.map(j=>j.questionId)).size,2);
 assert.equal(f.calls.filter(c=>c[0]==='card').length,2);
 assert(!JSON.stringify(f.app.botInquiries.health()).includes(sender));
 const before=s.jobs.find(j=>j.projectId==='one');
 applyWithdrawal(s,{messageId:first.message_id,profile:'one',chatId});
 assert(s.questions[before.questionId].withdrawnAt);assert(!s.questions[s.jobs.find(j=>j.projectId==='two').questionId].withdrawnAt);
});

test('a model cannot save a shared rule, approve, enroll, modify, cross environment or send a file for an app',async t=>{
 const attempts=[{action:'approve',jobId:'jid'},{intent:'implementation',requiresSourceInspection:false},{action:'request_environment_setup',environmentSetup:{kind:'mysql'}},
  {action:'bind_project',projectId:'two'},{sourceEnvironment:'sit'},{jobId:'other'},{requiresTabularDelivery:true},{attachmentIds:['other']},
  {action:'cancel',jobId:'other'},{projectId:'two'}];
 const rows=attempts.map((_,i)=>message('om_attempt'+i));let i=0;
 const f=await fixture(t,{rows,decide:()=>decision({reply:'<at user_id="all">bad</at>',requiresSourceInspection:false,...attempts[i++]})});
 const s=await f.scan();
 assert.equal(s.jobs.length,0);assert.equal(f.inputs.length,attempts.length);
 assert(!Object.keys(s.environmentEnrollments??{}).length);
 assert(!JSON.stringify(f.calls).includes('<at '));assert(!f.calls.some(c=>c[0]==='text'));
 assert.equal(Object.keys(s.questions).length,attempts.length);
});

test('the original single-field pilot has exclusive ownership; older history requires an exact source and body pin',async t=>{
 const m=message('om_pilot','one','SIT 物料 070 英文规格？'),old=message('om_old'),unrelated=message('om_unrelated');
 old.create_time=unrelated.create_time='1';
 const pilot={...route,profile:'one',receiverAppId:'cli_one',receiverOpenId:'ou_one',senderAppId:sender};
 const f=await fixture(t,{rows:[m,old,unrelated],pilot});
 await f.scan();assert.equal(f.calls.length,0);
 const seed={profile:'one',senderAppId:sender,messageId:old.message_id,bodySha256:createHash('sha256').update(old.body.content).digest('hex')};
 const policy={enabled:true,routes:[{...route,seeds:[seed]}]};
 const wrong=await fixture(t,{rows:[{...old,body:m.body}],policy});await wrong.scan([]);assert.equal(wrong.inputs.length,0);
 const fresh=await fixture(t,{rows:[old,unrelated],policy});await fresh.scan([]);await fresh.scan([listed(unrelated)]);
 assert.equal(fresh.inputs.length,1);assert.equal(fresh.calls[0][1],old.message_id);
});

test('every runtime request including a resumed step stays on member-readable investigation data of the original selected project and tier',()=>{
 const template={mode:'investigate',reviewed:true,description:'Read',tables:['example'],maxRows:20,timeoutMs:1000,parameters:[{name:'purpose',type:'string'}]};
 const db={projectId:'one',kind:'mysql',tier:'prd',host:'fixture',port:3306,database:'demo',credentialRef:'fixture',membersRead:true,
  ownerOpenIdsByProfile:{one:['ou_owner']},queries:{investigate:template}};
 const cfg={version:1,environments:{good:db,other:{...db,projectId:'two'},confidential:{...db,membersRead:false},testenv:{...db,tier:'uat'}}};
 const scope={...projects,projects:{one:{...project,readOnlyIntegrationPeers:['two']},two:{...project,readOnlyIntegrationPeers:['one']}}};
 const job={botInquiry:{tiers:['prd']},taskIntent:'analysis',originChatType:'group',originProfile:'one',projectId:'one',chatId,senderId:sender,sourceEnvironment:'prd',questionId:'q'};
 const plan=(environmentId,change={})=>planTaskRead(cfg,scope,{...job,...change},{environmentId,queryId:'investigate',parameters:['check the example']});
 assert.equal(plan('good').tier,'prd');assert.deepEqual(taskReadEnvironments(cfg,scope,job).map(e=>e.environmentId),['good']);
 assert.equal(plan('other',{senderId:'ou_human',botInquiry:null}).projectId,'two');
 for(const name of ['other','confidential','testenv'])assert.throws(()=>plan(name));
 for(const change of [{botInquiry:null},{botInquiry:{tiers:['uat']}},{taskIntent:'implementation'},{originChatType:'p2p'},{chatId:'oc_other'},{projectId:'two'},{originProfile:'two'},{questionId:null},{sourceEnvironment:'sit'}])
  assert.throws(()=>plan('good',change));
 db.membersRead=false;assert.throws(()=>plan('good'));
});

test('off, malformed or wider bindings never disable ordinary members and cannot claim system assistants',async t=>{
 const {validateBotInquiries}=await import('../src/control-plane/bot-inquiries.js');
 const context={agents,projects,watch:{enabled:true,profiles:['one','two']}};
 for(const change of [{senderAppIds:['*']},{senderAppIds:['cli_two']},{senderAppIds:[]},{senderAppIds:['ou_someone']},
  {chatId:'oc_elsewhere'},{tenantKey:''},{acceptAfter:'today'},{seedMessageId:'om_unscoped'},
  {seeds:[{profile:'one',senderAppId:sender,messageId:'om_wrong'}]},{profiles:['one','one']},{profiles:['someone']}])
  assert.throws(()=>validateBotInquiries({enabled:true,routes:[{...route,...change}]},context));
 assert.throws(()=>validateBotInquiries(settings,{...context,watch:{enabled:false}}));
 assert.throws(()=>validateBotInquiries(settings,{...context,projects:{...projects,retiredChatIds:[chatId]}}));
 const f=await fixture(t,{policy:{enabled:false},decide:()=>decision({action:'reply',intent:'none',instruction:'',requiresSourceInspection:false})});
 await f.scan();assert(!f.app.botInquiries);assert.equal(f.calls.length,0);
 const human={...event(message()),agent_role:'developer',sender_type:'user',sender_id:'ou_user',content:'@_user_1 普通提问',mentions:message().mentions,botInquiry:{key:'forged'}};
 await handleLarkCliEvent(f.app,human);await f.app.conversations.idle();
 assert.equal(f.inputs.length,1);assert.equal(f.inputs[0].currentActor.senderId,'ou_user');
 assert(!f.inputs[0].currentActor.senderType);assert(!(await f.app.store.read()).botInquiryReceipts);
});

test('failed classification and ambiguous environment still yield one update in the original thread, not a direct mention',async t=>{
 const f=await fixture(t,{rows:[message('om_a','one','查询测试机和生产机的库存'),message('om_b','one','生产机：执行错误')],
  decide:input=>{if(input.message.includes('执行错误'))throw Error('fixture');return decision();}});
 const state=await f.scan([listed(message('om_a')),listed(message('om_b'))]);
 assert.equal(state.conversations.length,2);assert.equal(state.jobs.length,0);assert.equal(f.calls.filter(c=>c[0]==='card').length,2);
 assert(state.conversations.some(c=>c.aiFailed));assert(state.conversations.some(c=>c.decision?.replyDisposition==='clarification'));
 assert.equal(f.calls.filter(c=>c[0]==='text').length,0);
});

test('untrusted input may neither register a new website nor publish an attachment',async t=>{
 const {prepareWebsiteQuery}=await import('../src/control-plane/website-query.js');
 const {screenshotRequested}=await import('../src/shared/browser-tool-input.js');
 const job={projectId:'one',questionId:'q',originProfile:'one',senderId:sender,sourceEnvironment:'prd',originalQuestion:'截图并发给我'};
 await assert.rejects(prepareWebsiteQuery({projects},job,{tier:'prd',purpose:'example',url:'https://app.invalid/view'}),/应用提问/);
 assert.equal(screenshotRequested(job),false);assert.equal(screenshotRequested({...job,senderId:'ou_human'}),true);
});

test('a lost original read survives restart even when the next list no longer includes the root',async t=>{
 const first=await fixture(t,{get:async()=>{throw Error('private failure payload');}});
 const s=await first.scan();assert.equal(first.calls.length,0);
 assert.equal(Object.keys(s.botInquiryPending).length,1);
 assert(!JSON.stringify(s.botInquiryPending).includes('payload'));assert(!JSON.stringify(s.botInquiryPending).includes('正文'));
 await first.close();
 const next=await fixture(t,{dir:first.directory});
 assert.equal((await next.scan([])).jobs.length,1);
 const last=await next.scan([]);assert.equal(Object.keys(last.botInquiryPending).length,0);
 assert.equal(next.inputs.length,1);assert.equal(next.app.botInquiries.health().pending,0);
});

test('granting test access cannot authorize production; intake never guesses an unmentioned environment',async t=>{
 const rows=[message('om_prd'),message('om_test','one','SIT，核查商品问题'),message('om_blank','one','帮忙排查库存')];
 const f=await fixture(t,{rows,policy:{enabled:true,routes:[{...route,tiers:['uat']}]}});
 const s=await f.scan();assert.deepEqual(s.jobs.map(j=>j.replyToMessageId),['om_test']);
 assert.equal(s.conversations.find(c=>c.messageId==='om_prd').decision.action,'reply');
 assert(s.conversations.find(c=>c.messageId==='om_prd').response.includes('查询权限'));
 assert.equal(s.conversations.find(c=>c.messageId==='om_blank').decision.replyDisposition,'clarification');
});

test('live event is a hint only. Incomplete or unrelated local echoes cannot download resources, read topics or impersonate users',async t=>{
 const {LarkEventSource}=await import('../src/control-plane/lark-event-source.js');
 const m=message(),f=await fixture(t,{rows:[m]});
 const source=new LarkEventSource({botInquiries:f.app.botInquiries,profile:'one',allowedChatIds:[chatId],botAppId:'cli_one'});
 source.downloadAttachments=source.downloadTopicAttachments=async()=>assert.fail();
 for(const change of [{sender_id:'cli_one'},{sender_id:'cli_unlisted'},{chat_id:'oc_else'},{chat_type:'p2p'}])
   await source.handleLine(JSON.stringify({...event(m),...change}));
 assert.equal(f.reads.length,0);
 await Promise.all(['bot','app','app'].map(sender_type=>source.handleLine(JSON.stringify({...event(m),sender_type,agent_profile:'two'}))));
 await f.app.conversations.idle();
 assert.equal(f.inputs.length,1);assert.equal(f.inputs[0].message,topic);assert.equal(f.reads.length,1);
 assert.equal(f.inputs[0].project.id,'one');
});

test('explicit textual @ in a titled post routes once; no partial interpretation if a second tag or an asset is present',async t=>{
 const m=message('om_title');
 m.msg_type='post';
 const post={title:'库存问题',content:[[{tag:'at',user_id:'cli_one'},{tag:'text',text:'【测试机】请查单据'}]]};
 m.body.content=JSON.stringify({zh_cn:post});
 const f=await fixture(t,{rows:[m]});
 const state=await f.scan();
 assert.equal(state.jobs.length,1);assert.equal(state.jobs[0].sourceEnvironment,'sit');
 assert.equal(f.inputs[0].message,'库存问题\n【测试机】请查单据');
});

test('retiring a sender after it was queued cannot execute its persisted decision',async t=>{
 const f=await fixture(t);
 const service=f.app.conversations;
 service.stopped=true;
 const original=await f.scan();assert.equal(original.conversations.length,1);assert.equal(original.jobs.length,0);
 await service.context.store.transact(s=>Object.assign(s.conversations[0],{status:'decided',decision:decision(),attachmentPool:[]}));
 f.app.botInquiries.routes.clear();
 service.stopped=false;await service.idle();
 assert.equal((await f.app.store.read()).jobs.length,0);
});

test('an existing pilot, lookalike text and edited projection cannot transfer the same root to another assistant',async t=>{
 const first=message();let current=first;
 const f=await fixture(t,{get:async()=>current});
 await f.scan([listed(first)]);current=message(first.message_id,'two');
 const s=await f.scan([listed(current,'two')],'two');
 assert.equal(s.jobs.length,1);assert.equal(f.reads.length,1);assert.equal(Object.keys(s.questions).length,1);
});

test('a plain answer is returned on the source card. No reverse mention or persistent user session',async t=>{
 const original=message('om_answer','one','查询结果中未匹配是什么意思？');
 const f=await fixture(t,{rows:[original],decide:()=>decision({action:'reply',intent:'none',instruction:'',requiresSourceInspection:false,reply:'未找到符合筛选条件的记录。'})});
 const s=await f.scan();assert.equal(s.jobs.length,0);assert.equal(s.conversations[0].status,'sent');
 assert.equal(f.inputs[0].nativeSession,false);assert.equal(f.calls.filter(c=>c[0]==='card').length,1);
 assert(f.calls.slice(1).every(c=>c[0]==='patch'&&c[1]==='om_card1'));assert(!JSON.stringify(f.calls).includes('<at '));
 assert.equal(f.calls[0][1],original.message_id);assert(JSON.stringify(f.calls).includes('未找到符合筛选条件的记录'));
});

test('two senders with different grants share a receiver without borrowing rights. Non-spaced native mentions also work',async t=>{
 const a=message('om_first'),b=message('om_another');b.sender.id='cli_second';
 a.body.content=JSON.stringify({text:'@_user_1请只读检查【生产机】的单据。'});
 const rules=[{...route,senderAppIds:[sender],tiers:['prd']},{...route,senderAppIds:['cli_second'],tiers:['uat']}];
 const f=await fixture(t,{rows:[a,b],policy:{enabled:true,routes:rules}});
 const s=await f.scan();assert.equal(f.inputs.length,2);
 assert.equal(s.jobs.length,1);assert.equal(s.jobs[0].senderId,sender);assert.deepEqual(s.jobs[0].botInquiry.tiers,['prd']);
 assert(s.conversations.find(c=>c.senderId==='cli_second').response.includes('查询权限'));
 const {validateBotInquiries}=await import('../src/control-plane/bot-inquiries.js');
 assert.throws(()=>validateBotInquiries({enabled:true,routes:[...rules,route]},{agents,projects,watch:{enabled:true,profiles:['one','two']}}));
});

function sameTenantPolicy(changes={}) {
 const {senderAppIds,...group}=route;
 return {enabled:true,routes:[{...group,allowTenantApps:true,...changes}]};
}
test('an explicitly enabled tenant accepts new app identities in just this group and never accepts our assistants or other tenants',async t=>{
 const from=(id,profile,app,tenant=tenantKey)=>{
  const m=message(id,profile);m.sender.id=app;m.sender.tenant_key=tenant;return m;
 };
 const a=from('om_alpha','one','cli_newbot1'),b=from('om_beta','two','cli_newbot2');
 const invalid=[from('om_foreign','one','cli_foreign','tenant2'),from('om_missing','one','cli_missing',''),
  from('om_self','one','cli_one'),from('om_cross','one','cli_two'),from('om_human','one','ou_other'),
  from('om_unknown','one','tenant'),{...from('om_group','one','cli_other'),chat_id:'oc_different'}];
 const f=await fixture(t,{policy:sameTenantPolicy(),rows:[a,b,...invalid]});
 await f.scan(invalid.map(m=>listed(m)));
 assert.equal(f.inputs.length,0);assert.equal(f.reads.length,0);
 await Promise.all([handleLarkCliEvent(f.app,{...event(a),sender_id:a.sender.id}),f.scan([listed(a)])]);
 const state=await f.scan([listed(b,'two')],'two');
 assert.deepEqual(state.jobs.map(j=>[j.originProfile,j.senderId,j.sourceEnvironment]),[['one','cli_newbot1','prd'],['two','cli_newbot2','prd']]);
 assert.equal(f.calls.filter(c=>c[0]==='card').length,2);
 assert.equal(f.app.botInquiries.health().bindings,2);
});
test('a tenant policy disallows overlap, implicit wildcard, foreign or assistant seeds, and unauthenticated event identities',async t=>{
 const {validateBotInquiries}=await import('../src/control-plane/bot-inquiries.js');
 const ctx={agents,projects,watch:{enabled:true,profiles:['one','two']}};
 const wide=sameTenantPolicy().routes[0],seed={profile:'one',messageId:'om_past',bodySha256:'f'.repeat(64)};
 for(const routes of [[wide,route],[route,wide],[wide,wide],[{...wide,allowTenantApps:'true'}],[{...wide,allowTenantApps:false}],
    [{...wide,senderAppIds:[]}],[{...wide,senderAppIds:[sender]}],
    ...['cli_one','cli_two','*','ou_person',''].map(senderAppId=>[{...wide,seeds:[{...seed,senderAppId}]}])])
   assert.throws(()=>validateBotInquiries({enabled:true,routes},ctx));
 assert.equal(validateBotInquiries(sameTenantPolicy({seeds:[{...seed,senderAppId:'cli_anybot'}]}),ctx).size,2);
 const m=message();m.sender.tenant_key='notOurTenant';const f=await fixture(t,{rows:[m],policy:sameTenantPolicy()});
 await handleLarkCliEvent(f.app,event(m));await f.app.conversations.idle();
 assert.equal(f.inputs.length,0);assert.equal(f.calls.length,0);
});


test('the pilot and general read path cannot both answer an edited root, including after restart and retargeting',async t=>{
 const {BotReadPilot}=await import('../src/control-plane/bot-read-pilot.js');
 const pilot={...route,profile:'one',receiverAppId:'cli_one',receiverOpenId:'ou_one',senderAppId:sender};
 let row=message('om_waspilot','one','SIT 物料 070 英文规格？'),lookups=0,sends=0;
 const runtime=async dir=>{
   const f=await fixture(t,{policy:sameTenantPolicy(),dir,get:async()=>row});
   const old=new BotReadPilot(pilot,{dataDir:f.directory,lookup:async()=>{lookups++;return {rows:[{english_spec:'sample'}]};},
     claim:id=>f.app.botInquiries.claimPilot(chatId,id),feishu:{getMessage:async()=>row,reply:async()=>{sends++;return {data:{message_id:'om_oldreply'}};}}});
   f.app.conversations.context.botReadPilot=old;
   t.after(()=>old.stop());return {f,old};
 };
 const original=await runtime();await original.old.accept(row.message_id);
 assert.equal(sends,1);await original.f.close();
 const {f,old}=await runtime(original.f.directory);
 row=message('om_waspilot','two');
 assert.equal((await f.scan([listed(row,'two')],'two')).jobs.length,0);
 row=message('om_wasnew','one');await f.scan([listed(row)]);
 row=message('om_wasnew','one','SIT 物料 070 英文规格？');
 await old.accept(row.message_id);
 assert.equal(sends,1);assert.equal(lookups,1);assert.equal(f.inputs.length,1);
 assert.equal(Object.keys((await f.app.store.read()).botInquiryReceipts).length,2);
});
test('ordinary Chinese investigation verbs do not hide an explicit tier or convert a negation into permission',()=>{
 for(const s of ['请核查生产环境的订单','麻烦查一下【生产机】库存','帮我查下PRD环境的接口','请排查一下生产机的返回'])
  assert.equal(explicitSourceEnvironment(project,s),'prd',s);
 for(const s of ['请不要查询生产环境','不要核查【生产机】','不用排查一下生产环境','不核查生产机','不在生产环境查询','无需查询生产环境','不查【生产机】','不是【生产机】','请排查测试机与生产机'])
  assert.equal(explicitSourceEnvironment(project,s),undefined,s);
});

test('multi-addressed app roots fan out exactly once per verified project despite racing scans and edits',async t=>{
 const m=message('om_shared','one','@_user_2 请确认国内生产环境的退款规则');
 m.mentions.push({...message('om_other','two').mentions[0],key:'@_user_2'});
 const f=await fixture(t,{rows:[m]});
 await Promise.all([f.scan([listed(m)]),f.scan([listed(m,'two')],'two'),handleLarkCliEvent(f.app,event(m))]);
 const state=await f.scan();
 assert.deepEqual(state.jobs.map(j=>j.projectId).sort(),['one','two']);
 assert.equal(new Set(state.jobs.map(j=>j.questionId)).size,2);
 assert(state.jobs.every(j=>j.sourceEnvironment==='prd'&&j.botInquiry&&j.replyToMessageId===m.message_id));
 assert.equal(f.calls.filter(c=>c[0]==='card').length,2);
 assert(f.inputs.every(i=>i.message==='请确认国内生产环境的退款规则'));
 await f.close();
 const reopened=await fixture(t,{dir:f.directory,rows:[m]});
 assert.equal((await reopened.scan([listed(m,'two')],'two')).jobs.length,2);
 assert.equal(reopened.calls.length,0);
});

test('unknown co-recipients and edits between receiver reads cannot grant another task',async t=>{
 const m=message('om_frozen','one','@_user_2 请确认订单系统测试环境的规则');
 m.mentions.push({...message('om_other','two').mentions[0],key:'@_user_2'});
 const f=await fixture(t,{rows:[m]});
 const other=m.mentions[1];
 other.id='cli_unbound';
 assert.equal((await f.scan()).jobs.length,0);
 other.id='cli_two';
 assert.equal((await f.scan()).jobs[0].sourceEnvironment,'sit');
 m.body.content=JSON.stringify({text:'@_user_1 @_user_2 改为生产环境的查询'});
 assert.equal((await f.scan([listed(m,'two')],'two')).jobs.length,1);
});

test('same application can answer an open clarification on its card, with no self-amplifying reply chain',async t=>{
 const root=message('om_question','one','核对退款规则');
 const rows=[root];
 const f=await fixture(t,{rows});
 const first=await f.scan();
 assert.equal(first.conversations[0].decision.replyDisposition,'clarification');
 const reply={...message('om_more','one','PRD环境，国内系统。'),create_time:String(Date.now()),thread_id:root.thread_id,
   root_id:root.message_id,parent_id:root.message_id};
 await new Promise(resolve=>setTimeout(resolve,5));
 reply.create_time=String(Date.now());
 rows.push({...reply,message_id:'om_foreign',sender:{...reply.sender,id:'cli_second'}},
  {...reply,message_id:'om_wrong',thread_id:'omt_other'},reply);
 const listing=m=>({...listed(m),parent_id:undefined,create_time:'2026-02-01 18:05'});
 rows.push({...reply,message_id:'om_wrong_parent',parent_id:'om_other'},
  {...reply,message_id:'om_early',create_time:root.create_time});
 assert.equal((await f.scan(rows.filter(m=>m!==reply).map(listing))).jobs.length,0);
 const s=await f.scan(rows.map(listing));
 assert.equal(s.jobs.length,1);
 assert.equal(s.jobs[0].questionId,first.conversations[0].questionId);
 assert.equal(s.jobs[0].sourceEnvironment,'prd');
 assert.match(f.inputs[1].message,/核对退款规则/);
 rows.push({...reply,message_id:'om_repeat'});
 assert.equal((await f.scan()).conversations.length,2);
 assert.equal(f.calls.filter(c=>c[0]==='card').length,1);
 assert.equal(f.calls.filter(c=>c[0]==='text').length,0);
});

test('named environment suffixes permit only an unambiguous affirmative selection',()=>{
 for(const text of ['核实国内业务生产环境目前的规则','仓储系统生产环境中如何计算？'])
  assert.equal(explicitSourceEnvironment(project,text),'prd');
 for(const text of ['不要查询国内生产环境','国内生产环境与海外测试环境','非生产环境','不是业务生产环境','示例：`生产环境`'])
  assert.equal(explicitSourceEnvironment(project,text),undefined);
});
