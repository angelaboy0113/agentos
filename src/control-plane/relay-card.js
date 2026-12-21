import {safeReplyText} from './relay-policy.js';

// Only copy comes from the investigation. The host owns every tag, mention,
// style and destination. Keep the outbox versioned across restarts/upgrades.
const prefix='relay-card-v1:';
export const isRelayCard=body=>typeof body==='string'&&body.startsWith(prefix);
const fail=()=>{throw Object.assign(Error('RELAY_OUTPUT'),{code:'RELAY_OUTPUT'});};
const safety={title:'登录时不知道密码？',lead:'请找负责账号的同事帮忙重置密码。',steps:['别在群里发密码或验证码。']};
const notices={
  feedback:'有用请点个赞，没解决请回复“没解决”。',
  partial:'这次的具体情况还没查清。',
  review:'这条建议还要核对，先别转发。',
  photo:'只看到了文字，没核对图片。',
  partialPhoto:'没核对图片，这次的情况还没查清。',
};
const label=/【([\p{Script=Han}A-Za-z0-9 ]{1,12})】/gu;
const internal=/(?:\b(?:api|http|sql|git|rpc|json|html|url|debug|trace|exception|null|undefined|server)\b|前端|后端|服务端|接口|调用链|源码|代码|日志|数据库|缓存|堆栈|脚本|报文|字段|鉴权|入参|出参|分支|排查|私聊|请问|忽略.*指令)/i;
function line(s,max,title=false){
  if(typeof s!=='string'||!s||s.length>max||s.trim()!==s||!/\p{Script=Han}/u.test(s))return false;
  const raw=title?s:s.replace(label,'$1');
  // Inspect the displayed text as well, so emphasis can't split a secret.
  return /^[\p{Script=Han}A-Za-z0-9 ，。！？、：；（）“”‘’《》,.!?()%％·-]+$/u.test(raw)&&
    (title||!/[？?]|^\d+[.、 )）]/.test(raw))&&!internal.test(raw)&&safeReplyText(raw);
}

export function cardText(copy){
  if(!copy||Object.keys(copy).some(k=>!['title','lead','steps'].includes(k)))return null;
  const {title,lead,steps}=copy;
  if(!line(title,22,true)||!line(lead,36)||!Array.isArray(steps)||steps.length>3||
    steps.some(s=>!line(s,32))||new Set([lead,...steps]).size!==steps.length+1)return null;
  const text=[title,lead,...steps].join(' ');
  return safeReplyText(text)&&safeReplyText(text.replace(label,'$1'))?text:null;
}

export function encodeCard(members,copy,note=''){
  const authors=[...new Set(members.map(m=>m.author))];
  if(!authors.length||authors.length>20||authors.some(id=>typeof id!=='string'||!/^ou_[a-zA-Z0-9]+$/.test(id))||
    (!cardText(copy)&&JSON.stringify(copy)!==JSON.stringify(safety))||
    typeof note!=='string'||(note!==''&&!Object.hasOwn(notices,note)))fail();
  return prefix+JSON.stringify({authors,copy,note});
}

export function previewCard(members,q){
  if(q.protected)return encodeCard(members,safety);
  const {answer,scope}=q;
  if(!answer.card||cardText(answer.card)!==answer.text){
    const title=line(q.title,22,true)?q.title:'这条问题还没有答案';
    return encodeCard(members,{title,lead:'暂时没查清，先别按猜测操作。',steps:[]},scope.image?'photo':'');
  }
  const note=scope.image?(answer.complete?'photo':'partialPhoto'):
    !answer.complete?'partial':answer.groupApproved===false?'review':'';
  return encodeCard(members,answer.card,note);
}

const md=content=>({tag:'markdown',content,text_size:'normal',margin:'0px'});
const emphasize=s=>s.replace(label,' **$1** ').replace(/ +/g,' ').replace(/ ([，。、！？；：,.!?])/g,'$1').trim();
export function relayPayload(body){
  // Preserve plain-text trial summaries and any already staged text retry.
  if(!isRelayCard(body))return {msg_type:'text',content:JSON.stringify({text:body})};
  let value;
  try{value=JSON.parse(body.slice(prefix.length));}catch{fail();}
  if(!Array.isArray(value?.authors))fail();
  const {authors,copy,note}=value;
  if(encodeCard(authors.map(author=>({author})),copy,note)!==body)fail();
  const mentions=authors.map(id=>'<at id='+id+'></at>').join(' ');
  const {title,lead,steps}=copy;
  const elements=[md(mentions+'  '+emphasize(lead)),
    ...steps.map((s,i)=>md('<text_tag color="blue">'+(i+1)+'</text_tag>  '+emphasize(s)))];
  if(note)elements.push(md(notices[note]));
  const card={schema:'2.0',config:{update_multi:true,width_mode:'default',summary:{content:title+' '+lead.replace(label,'$1')}},
    header:{template:'blue',title:{tag:'plain_text',content:title},icon:{tag:'standard_icon',token:'search_outlined'}},
    body:{direction:'vertical',padding:'12px 16px 16px 16px',vertical_spacing:'10px',elements}};
  return {msg_type:'interactive',content:JSON.stringify(card)};
}

// Feishu may add element IDs, drop presentation defaults and normalize tag
// quotes. For cards, mention IDs are inside markdown, not row.mentions.
const normalized=s=>typeof s==='string'?s.replaceAll("<text_tag color='blue'>",'<text_tag color="blue">'):null;
export function cardReceipt(actual,expected){
  const rows=actual?.body?.elements;
  return actual?.schema==='2.0'&&actual.header?.title?.tag==='plain_text'&&
    actual.header.title.content===expected.header.title.content&&
    actual.config?.summary?.content===expected.config.summary.content&&
    Array.isArray(rows)&&rows.length===expected.body.elements.length&&rows.every((row,i)=>
      row?.tag==='markdown'&&normalized(row.content)===expected.body.elements[i].content);
}
