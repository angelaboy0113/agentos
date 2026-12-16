import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/shared/store.js';
import { LiveCards } from '../src/control-plane/live-cards.js';
import { resultPages, withResultPage } from '../src/control-plane/result-presentation.js';
import { handleResultPage } from '../src/control-plane/result-page-actions.js';

const key = 'question:Q1';
const destination = { replyTo:'om_ask', profile:'demo', replyInThread:true };
const short = { schema:'2.0', body:{ elements:[{tag:'markdown',content:'已核对'}] } };
const question = { id:'Q1', profile:'demo', senderId:'ou_member', projectId:'a', messageId:'om_ask', chatId:'oc_group',
  threadRootId:'om_root', replyInThread:true, rootTurnId:'T1', latestTurnId:'T1', generation:1 };
const ask = { id:'T1', questionId:'Q1', profile:'demo', projectId:'a', senderId:'ou_member',
  messageId:'om_ask', chatId:'oc_group', chatType:'group', status:'completed', replyInThread:true };
const receipt = {data:{message_id:'om_answer',chat_id:'oc_group',thread_id:'omt_discussion',root_id:'om_root'}};
const options = { immediate:true, terminal:true, generation:1 };
async function fixture(t,{post=receipt,lookup,patch}={}) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'agentos-location-'));
  const store = new JsonStore(path.join(dir,'state.json'));
  await store.transact(s=>{s.questions={Q1:{...question}};s.conversations=[{...ask}];});
  const calls=[];
  const client={
    replyCard:async(id,card)=>{calls.push({type:'send',id,card});return post;},
    sendCard:async(id,card)=>{calls.push({type:'send',id,card});return post;},
    sendPrivateCard:async(chat,who,card)=>{calls.push({type:'private',card});return post;},
    deletePrivateCard:async()=>{},
    updateCard:async(id,card)=>{calls.push({type:'patch',id,card});await patch?.();},
    reply:async()=>{calls.push({type:'mention'});return {message_id:'om_notice'};},
    getMessage:async(id,opts)=>{calls.push({type:'get',id,profile:opts.profile});return lookup?.(id);}
  };
  const cards=new LiveCards(store,client,{intervalMs:0});
  t.after(async()=>{await cards.stop();await rm(dir,{force:true,recursive:true});});
  return {store,cards,calls,client};
}
function details(card,expanded=false) {
  const panels=card.body.elements.filter(e=>e.tag==='collapsible_panel');
  assert.equal(panels.length,1);
  assert.equal(panels[0].expanded,expanded);
  const nodes=panels[0].elements.filter(e=>e.element_id==='message_location');
  assert.equal(nodes.length,1);
  assert.equal(nodes[0].tag,'markdown');
  return nodes[0].content;
}
test('short replies gain a collapsed, copyable location with distinct group, topic, request, root and actual reply IDs',async t=>{
  const {store,cards,calls}=await fixture(t);
  const id=await cards.upsert(key,short,destination,options);
  assert.equal(id,'om_answer');
  assert.deepEqual(calls.map(c=>c.type),['send','patch']);
  assert.equal(calls[1].id,id);
  const text=details(calls[1].card);
  for(const value of ['oc_group','omt_discussion','om_ask','om_root','om_answer'])assert.ok(text.includes('\x60'+value+'\x60'),value);
  assert.deepEqual(calls[1].card.body.elements[0],short.body.elements[0]);
  const entry=(await store.read()).cardMessages[key];
  assert.deepEqual(entry.card,short);
  assert.equal(entry.deliveredRevision,entry.revision);
  await cards.upsert(key,short,destination,options);
  assert.equal(calls.length,2);
});
test('progress, real detail paging and terminal updates retain one location without modifying evidence or page controls',async t=>{
  const {cards,calls,store}=await fixture(t);
  await store.transact(s=>{
    delete s.questions.Q1;
    Object.assign(s.conversations[0],{feishuThreadId:'omt_discussion',feishuRootId:'om_root'});
  });
  await cards.upsert('chat:T1',short,destination,{immediate:true});
  assert.match(details(calls[0].card),/omt_discussion/);
  const resultText='第一段'.repeat(800),pages=resultPages(resultText);
  await cards.upsert('chat:T1',withResultPage(short,pages),destination,{immediate:true,terminal:true,resultText});
  const latest=calls.at(-1).card;
  const action=latest.body.elements.at(-1).elements.at(-1).columns[1].elements[0].behaviors[0].value;
  const res=await handleResultPage({store,cards,projects:{ownerOpenIdsByProfile:{demo:['ou_member']}}},
    {agent_profile:'demo',event_id:'ev',message_id:'om_answer',chat_id:'oc_group',operator_id:'ou_member',action_value:action});
  assert.equal(res.ok,true);
  const page=calls.at(-1).card;
  assert.match(details(page,true),/om_answer/);
  assert.match(details(page,true),/omt_discussion/);
  assert.equal(page.body.elements.at(-1).element_id,'result_details');
  assert.ok(page.body.elements.at(-1).elements.some(x=>x.content===pages[1]));
  assert.deepEqual((await store.read()).cardMessages['chat:T1'].detailPages,pages);
  assert.equal(calls.filter(c=>c.type==='send').length,1);
  assert.equal(calls.some(c=>c.type==='get'),false);
});
test('a failed self-ID patch is recoverable from disk without posting or mentioning twice',async t=>{
  let fail=true;
  const {cards,store,calls,client}=await fixture(t,{patch(){if(fail)throw Error('offline');}});
  const id=await cards.upsert(key,short,destination,{...options,terminalMention:{...destination,text:'已完成'}});
  assert.equal(id,'om_answer');
  const saved=(await store.read()).cardMessages[key];
  assert.equal(saved.messageId,id);
  assert.notEqual(saved.deliveredRevision,saved.revision);
  assert.equal(saved.mentionDelivered,true);
  fail=false;
  const restart=new LiveCards(store,client);
  await restart.flush(key,true);
  await restart.stop();
  assert.equal(calls.filter(c=>c.type==='send').length,1);
  assert.equal(calls.filter(c=>c.type==='mention').length,1);
  assert.equal(calls.filter(c=>c.type==='patch').length,2);
  assert.match(details(calls.at(-1).card),/om_answer/);
});

test('an existing card with no stored topic uses only its own original message, then reuses the verified receipt', async t=>{
  const {store,cards,calls}=await fixture(t,{lookup:id=>({...receipt.data,message_id:id})});
  await store.transact(s=>{
    s.cardMessages={[key]:{card:short,destination,revision:3,deliveredRevision:2,messageId:'om_answer'}};
    s.questions.Q1.messageId='om_moved';
    s.questions.Q1.rootTurnId='T2';
    s.questions.Q1.latestTurnId='T3';
    s.conversations.push({...ask,id:'T2',messageId:'om_moved'},{...ask,id:'T3',messageId:'om_other'});
    s.cardMessages[key].questionRound={turnId:'T1'};
  });
  await cards.flush(key,true);
  assert.deepEqual(calls.map(c=>c.type),['get','patch']);
  assert.deepEqual(calls[0],{type:'get',id:'om_ask',profile:'demo'});
  const text=details(calls[1].card);
  assert.match(text,/omt_discussion/);
  assert.match(text,/om_ask/);
  assert.doesNotMatch(text,/om_other|om_moved/);
  await cards.upsert(key,short,destination,{...options,questionRound:{turnId:'T3'}});
  assert.equal(calls.filter(c=>c.type==='get').length,1);
  assert.match(details(calls.at(-1).card),/om_other/);
});
test('a follow-up in the same group is labeled separately, but unrelated, synthetic and private turns stay excluded',async t=>{
  const {store,cards,calls}=await fixture(t);
  await store.transact(s=>{
    s.questions.Q1.feishuThreadId='omt_discussion';
    s.conversations.push({...ask,id:'T2',messageId:'om_more'});
  });
  for (const change of [{},{profile:'else'},{questionId:'else'},{projectId:'else'},{chatId:'oc_else'},{sourceChatId:'oc_private'},
      {messageId:'prd-form:om_more'},{messageId:'om_more\n@all'},{visibility:'requester'},{feishuThreadId:'omt_unrelated'}]) {
    await store.transact(s=>{s.conversations[1]={...ask,id:'T2',messageId:'om_more',...change};});
    await cards.upsert(key,short,destination,{...options,forceRevision:true,questionRound:{turnId:'T2'}});
    const text=details(calls.at(-1).card);
    assert.equal(text.includes('om_more'),!Object.keys(change).length);
    assert.doesNotMatch(text,/oc_private|@all|omt_unrelated/);
  }
});
test('missing or conflicting metadata cannot become a topic, block delivery or redirect a reply',async t=>{
  for (const lookup of [()=>{throw Error('not readable');},()=>({...receipt.data,message_id:'om_ask',chat_id:'oc_else'}),
      ()=>({...receipt.data,message_id:'om_other'}),()=>({...receipt.data,message_id:'om_ask',deleted:true}),
      ()=>({...receipt.data,message_id:'om_ask',thread_id:'om_root'})]){
    const {cards,store,calls}=await fixture(t,{post:{...receipt.data,chat_id:'oc_wrong'},lookup});
    await store.transact(s=>{s.questions.Q1.threadId='omt_model';});
    await cards.upsert(key,short,destination,options);
    const text=details(calls.at(-1).card);
    assert.match(text,/话题 ID.*暂未返回/);
    assert.match(text,/om_root/);
    assert.match(text,/om_answer/);
    assert.doesNotMatch(text,/omt_|oc_else|oc_wrong/);
    assert.equal((await store.read()).cardMessages[key].error,undefined);
  }
});
test('private transient replacements never show the retired ID, while a private DM edits only its own card',async t=>{
  for(const kind of ['ephemeral','dm']){
    const {store,cards,calls}=await fixture(t,{post:{private_delivery_kind:kind,data:{message_id:'om_private',chat_id:'oc_sensitive',thread_id:'omt_unrelated'}}});
    await store.transact(s=>{Object.assign(s.questions.Q1,{visibility:'requester',feishuThreadId:'omt_source'});});
    const d={visibility:'requester',chatId:'oc_group',openId:'ou_member',profile:'demo'};
    await cards.upsert(key,short,d,{immediate:true});
    await cards.upsert(key,short,d,options);
    assert.equal(calls.filter(c=>c.type==='private').length,kind==='dm'?1:2);
    assert.equal(calls.some(c=>c.type==='patch'),kind==='dm');
    const text=details(calls.at(-1).card);
    assert.equal(text.includes('om_private'),kind==='dm');
    assert.match(text,/omt_source/);
    assert.doesNotMatch(text,/oc_sensitive|omt_unrelated|ou_member/);
  }
});
test('ordinary groups, direct chats and standalone jobs retain correct labels without invented IDs',async t=>{
  for(const kind of ['group','p2p','job']){
    const {store,cards,calls}=await fixture(t,{post:{message_id:'om_answer'}});
    await store.transact(s=>{
      Object.assign(s.conversations[0],{chatType:kind,replyInThread:false});
      s.jobs.push({id:'J1',agentProfile:'demo',originProfile:'demo',chatId:'oc_group',originMessageId:'om_job',sourceMessageId:'CHAT-111'});
    });
    if(kind==='job')await cards.upsert('job:J1:first',short,{chatId:'oc_group',profile:'demo'},{immediate:true});
    else await cards.upsert('chat:T1',short,{profile:'demo',replyTo:'om_ask'},{immediate:true});
    const text=details(calls.at(-1).card);
    if(kind==='p2p'){assert.match(text,/会话 ID/);assert.doesNotMatch(text,/群 ID|话题 ID/);}
    else {assert.match(text,/非话题消息/);assert.match(text,/群 ID/);}
    assert.ok(text.includes(kind==='job'?'om_job':'om_ask'));
    assert.doesNotMatch(text,/CHAT-111/);
    assert.equal(calls.some(c=>c.type==='get'),false);
  }
});

test('a newer view arriving during POST absorbs the ID patch and never triggers the older mention',async t=>{
  const {cards,store,calls,client}=await fixture(t);
  const post=client.replyCard;
  client.replyCard=async (...args)=>{
    await store.transact(s=>{
      const e=s.cardMessages[key];
      e.revision++; e.card=structuredClone(short);e.card.body.elements[0].content='新结果';
      e.terminalMention=null;
    });
    return post(...args);
  };
  await cards.upsert(key,short,destination,{...options,terminalMention:{...destination,text:'旧结果'}});
  assert.deepEqual(calls.map(c=>c.type),['send','patch']);
  assert.equal(calls[1].card.body.elements[0].content,'新结果');
  assert.match(details(calls[1].card),/om_answer/);
});
test('a maintenance hold between POST and enrichment is respected and no second card is created',async t=>{
  const {writeFile,unlink}=await import('node:fs/promises');
  const {store,cards,calls,client}=await fixture(t);
  const pauseFile=path.join(path.dirname(store.file),'card-updates.paused');
  const post=client.replyCard;
  client.replyCard=async (...args)=>{
    await writeFile(pauseFile,'["om_answer"]');
    return post(...args);
  };
  await cards.upsert(key,short,destination,options);
  await cards.flush(key,true);
  assert.deepEqual(calls.map(c=>c.type),['send']);
  await unlink(pauseFile);
  await cards.flush(key,true);
  assert.deepEqual(calls.map(c=>c.type),['send','patch']);
});
test('large results preserve actions, page data and the transport budget even when location tips the card over',async t=>{
  const {cards,calls}=await fixture(t);
  const action={tag:'button',text:{tag:'plain_text',content:'刷新状态'},behaviors:[{type:'callback',value:{action:'refresh'}}]};
  const pages=['表格数据','后续证据'];
  const source=withResultPage({schema:'2.0',body:{elements:[{tag:'markdown',content:'有效内容'},action]}},pages);
  source.body.elements[0].content='a'.repeat(27900-Buffer.byteLength(JSON.stringify(source)));
  await cards.upsert(key,source,destination,{...options,resultText:pages[0]});
  for(const {card} of calls){
    assert.ok(Buffer.byteLength(JSON.stringify(card))<=28000);
    assert.ok(card.body.elements.some(x=>x.tag==='button'));
    assert.ok(card.body.elements.at(-1).elements.some(e=>e.content===pages[0]));
    assert.match(details(card),/om_ask/);
  }
});
test('the location block is withheld when no trusted question or bound target exists',async t=>{
  for(const change of [{profile:'other'},{messageId:'om_else'},{chatId:'oc_g\n@everyone'},{visibility:'requester'},{sourceChatId:'oc_dm'}]){
    const {store,cards,calls}=await fixture(t);
    await store.transact(s=>{
      Object.assign(s.questions.Q1,change);
      s.conversations[0].questionId='Q2';
    });
    await cards.upsert(key,short,destination,options);
    assert.deepEqual(calls.map(c=>c.type),['send']);
    assert.deepEqual(calls[0].card,short);
  }
});

test('a missing topic can be verified on the actual same-group reply, with a matching parent only',async t=>{
  for(const parent_id of ['om_ask','om_wrong']) {
    const {cards,calls}=await fixture(t,{post:{message_id:'om_answer'},lookup:id=>id==='om_answer'?{...receipt.data,parent_id}:null});
    await cards.upsert(key,short,destination,options);
    await cards.upsert(key,short,destination,{...options,forceRevision:true});
    assert.deepEqual(calls.filter(c=>c.type==='get').map(c=>c.id),['om_ask','om_answer']);
    const text=details(calls.at(-1).card);
    assert.equal(text.includes('omt_discussion'),parent_id==='om_ask');
    assert.match(text,/om_answer/);
  }
});
test('an original withdrawn while its thread is being checked gets no follow-up edit',async t=>{
  const {cards,store,calls}=await fixture(t,{post:{message_id:'om_answer'},lookup:async id=>{
    await store.transact(s=>{s.cardMessages[key].error='原消息已撤回，停止更新';});
    return {...receipt.data,message_id:id};
  }});
  await cards.upsert(key,short,destination,options);
  assert.equal(calls.some(c=>c.type==='patch'),false);
  assert.equal((await store.read()).cardMessages[key].error,'原消息已撤回，停止更新');
});
