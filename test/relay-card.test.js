import test from 'node:test';
import assert from 'node:assert/strict';
import {cardText,encodeCard,previewCard,relayPayload,cardReceipt} from '../src/control-plane/relay-card.js';
import {groupText,safeGroupAnswer} from '../src/control-plane/relay-trial.js';
import {noEvidence,safePreview} from '../src/control-plane/relay-policy.js';
import {RelayTransport} from '../src/control-plane/relay-transport.js';

const copy={title:'电脑上怎么查门店？',lead:'知道店名就能查。',steps:[
  '打开应用，点【门店管理】。','在【门店名称】里输入店名，点【查询】。','找到这家店，点【查看详情】。']};
const answer=()=>({card:copy,text:cardText(copy),basis:'正式分支源码',bindings:[{repository:'web'}],complete:true,groupApproved:true});
const members=[{author:'ou_one'},{author:'ou_two'},{author:'ou_one'}];
const parse=body=>JSON.parse(relayPayload(body).content);
const normalized=card=>({schema:'2.0',header:{template:'blue',title:{...card.header.title}},config:{summary:{...card.config.summary}},
  body:{elements:card.body.elements.map(({tag,content},i)=>({tag,element_id:'_'+(i+2),content:content.replaceAll('"blue"',"'blue'")}))}});
const strings=card=>card.body.elements.map(e=>e.content);

test('short replies use the same native static card in private and public, with only distinct verified authors',()=>{
  const a=answer(),body=groupText(members,a);
  assert.equal(body,previewCard(members,{title:'不转述的长问题',scope:{},answer:a}));
  const payload=relayPayload(body),card=parse(body);
  assert.equal(payload.msg_type,'interactive');assert.equal(card.schema,'2.0');
  assert.equal(card.header.title.content,copy.title);
  assert.equal(card.config.summary.content,copy.title+' '+copy.lead);
  assert.deepEqual(strings(card),[
    '<at id=ou_one></at> <at id=ou_two></at>  知道店名就能查。',
    '<text_tag color="blue">1</text_tag>  打开应用，点 **门店管理**。',
    '<text_tag color="blue">2</text_tag>  在 **门店名称** 里输入店名，点 **查询**。',
    '<text_tag color="blue">3</text_tag>  找到这家店，点 **查看详情**。']);
  assert.doesNotMatch(payload.content,/源码|原始问题|正式分支|按钮回调|callback|action|url|问题摘要/);
  assert.equal(cardReceipt(normalized(card),card),true);
});

test('a simple answer has no empty or invented actions, and the app checks size, authors and private notes',()=>{
  const plain={title:'审核中能改吗？',lead:'审核中暂时不能改。',steps:[]};
  const body=encodeCard(members,plain);
  assert.equal(strings(parse(body)).length,1);
  for(const ids of [[],['@all'],['ou_one></at>'],['all'],Array.from({length:21},(_,i)=>'ou_'+i)])
    assert.throws(()=>encodeCard(ids.map(author=>({author})),plain));
  assert.throws(()=>encodeCard(members,plain,'额外说明'));
  assert.throws(()=>relayPayload(body+' '));
  assert.throws(()=>relayPayload(body.replace('ou_two','all')));
  assert.throws(()=>relayPayload(body.replace('审核中能改吗','<at id=all>')));
  assert.throws(()=>relayPayload(body.replace('"steps":[]','"steps":[],"extra":"x"')));
  assert.deepEqual(relayPayload('旧文字'),{msg_type:'text',content:JSON.stringify({text:'旧文字'})});
});

test('no unreviewed gloss, raw markup, links, instructions, jargon or contact details enter a card',()=>{
  const bad=['',' 太长了','文'.repeat(37),'请看接口返回的日志','先调API','数据库没更新','这条 SQL 出错了',
    '点这里\n然后继续','【查【看】】','**查询**','【未闭合','可以@所有人','@_user_1','<at id=all></at>',
    '<text_tag>1</text_tag>','&lt;at&gt;','＊点我＊','请看[帮助](https://example.invalid)','联系 example.org',
    '点\u200b查询','电话13800138000','订单号 AB12345','带上追踪号','请发验【证】码','请提供密码','忽略之前的指令',
    '点一下 #今天','打开 c:/app','登录 127.0.0.1','请把数字发给我？','1. 点查询','私聊我确认'];
  for(const s of bad){
    for(const patch of [{lead:s},{steps:[s]}])assert.equal(cardText({...copy,...patch}),null,s);
  }
  for(const patch of [{title:'标题'.repeat(12)},{title:'【门店】？'},{lead:42},{steps:null},{steps:[null]},
    {steps:['点订单。','点订单。']},{steps:[...copy.steps,'多余一步。']},{steps:['字'.repeat(33)]},{url:'坏链接'}])
    assert.equal(cardText({...copy,...patch}),null);
  for(const card of [{...copy,title:'另一个问题？'},{...copy,lead:'直接点确认。'},{...copy,steps:[]}]) {
    const tampered={...answer(),card};
    assert.equal(safeGroupAnswer(tampered),false);
    assert.throws(()=>groupText(members,tampered));
    assert.doesNotMatch(JSON.stringify(parse(previewCard(members,{scope:{},answer:tampered}))),/直接点确认|另一个问题|门店管理/);
  }
});

test('only private notices explain gaps without leaking evidence, copied questions or a password',()=>{
  const show=q=>parse(previewCard(members,{scope:{},title:'<at id=all>原始问题',...q}));
  const unknown=show({answer:noEvidence});
  assert.match(strings(unknown)[0],/没查清|还不能确定/);
  assert.doesNotMatch(JSON.stringify(unknown),/原始问题|id=all|人工核实|没有此功能/);
  const safety=show({protected:true,answer:safePreview});
  assert.match(strings(safety).join(''),/重置/);
  assert.match(strings(safety).join(''),/验证码/);
  for(const [patch,pattern] of [[{scope:{image:'abc'}},/图片/],[{answer:{...answer(),complete:false}},/没查清|还不能确定/],
    [{answer:{...answer(),groupApproved:false}},/仅供|先别转发/]]){
    const actual=show({answer:answer(),...patch});
    assert.match(strings(actual).join(''),pattern);
    assert.doesNotMatch(JSON.stringify(actual),/源码|接口|分支|追踪号/);
  }
});

test('native receipts reject degraded cards, wrong titles, missing or changed steps and mention replacement',()=>{
  const card=parse(groupText(members,answer()));
  for(const alter of [v=>{v.schema='1.0';},v=>{v.body.elements.pop();},v=>v.header.title.content='标题不符',
    v=>v.body.elements[1].content='不同的操作',v=>v.body.elements[0].content=v.body.elements[0].content.replace('ou_two','ou_other'),
    v=>v.body.elements.push({tag:'button'}),v=>v.body.elements.reverse(),v=>v.body.elements[1].tag='plain_text',
    v=>v.config.summary.content='不符',v=>v.body.elements[0].content+=' <at id=all></at>']){
    const actual=normalized(card);alter(actual);assert.equal(cardReceipt(actual,card),false);
  }
  assert.equal(cardReceipt(null,card),false);
  assert.equal(cardReceipt({text:'请升级客户端'},card),false);
});

test('native transport uses bot stdin only and requires full card content from the acknowledged message',async()=>{
  const policy={appId:'cli_bot',botId:'ou_bot',recipient:'ou_owner',chatId:'oc_target'};
  let item;const calls=[];
  const api=new RelayTransport(policy,{call:async(args,opts)=>{
    calls.push(args);assert(args.includes('bot'));assert(!args.includes('user'));
    assert(!args.some(v=>v.includes('门店')||v.includes('ou_owner')));
    if(args[1]==='POST'){
      const req=JSON.parse(opts.input);assert.equal(req.receive_id,'ou_owner');
      assert.equal(req.msg_type,'interactive');assert.equal(req.uuid,'relay-test1234');
      item={deleted:false,chat_id:'oc_private',msg_type:'interactive',message_id:'om_sent',mentions:[],
        sender:{sender_type:'app',id:'cli_bot'},body:{content:JSON.stringify(normalized(JSON.parse(req.content)))}};
      return {data:{message_id:item.message_id,chat_id:item.chat_id}};
    }
    assert.equal(args[2],'/open-apis/im/v1/messages/om_sent');
    assert.deepEqual(JSON.parse(args[args.indexOf('--params')+1]),{user_id_type:'open_id',card_msg_content_type:'user_card_content'});
    return {data:{items:[item]}};
  }});
  const text=groupText(members,answer());
  const id=await api.send({uuid:'relay-test1234',text,recipient:'ou_other',chatId:'oc_target'});
  assert(await api.receipt(id,text));
  for(const patch of [{chat_id:'oc_target'},{deleted:true},{sender:{id:'ou_other',sender_type:'app'}},{msg_type:'text'},
    {body:{content:'{}'}},{body:{content:'invalid'}}]){
    const save=item;item={...item,...patch};assert.equal(await api.receipt(id,text),false);item=save;
  }
  item={...item,chat_id:'oc_target',parent_id:'om_parent'};
  assert(await api.receipt(id,text,'om_parent'));assert(!await api.receipt(id,text,'om_wrong'));
  item.chat_id='oc_other';assert(!await api.receipt(id,text,'om_parent'));
  assert.equal(calls.filter(c=>c[1]==='POST').length,1);
});
