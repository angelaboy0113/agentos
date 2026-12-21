import {createHash} from 'node:crypto';
import {sourceEnvironmentForTier,sourceRuntimeTier} from '../shared/source-environments.js';

const openId=/^ou_[a-zA-Z0-9]+$/;
const key=/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const projectField=(o,k)=>o&&Object.hasOwn(o,k)?o[k]:undefined;
const fields=(o,names)=>!!o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>names.includes(k));
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const dayOf=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
export const midnight=ms=>Date.parse(dayOf(ms)+'T00:00:00+08:00');
export const safePreview={text:'为保护账号安全，请通过登录页的找回密码功能或内部账号管理员办理重置。请勿在群里发送密码或验证码。',basis:'账号安全提示，未查询或转发密码',reusable:true};
export const noEvidence={text:'现有信息不足以核实具体原因，暂不建议作为已确认结论回复。',basis:'待人工核实',reusable:false};

export function validateRelay(raw,{projects,agents}) {
  const invalid=()=>{throw Error('Invalid private relay scope');};
  if(raw?.enabled===false)return {enabled:false};
  if(!fields(raw,['enabled','mode','profile','sourceProfile','humanId','chatId','chatName','tenantKey','projectId','since','identity','guideEnvironment','logEnvironmentIds','concurrency','intervalMs'])
     ||raw.enabled!==true||raw.mode!=='owner-preview'||!/^oc_[a-zA-Z0-9]+$/.test(raw.chatId)
     ||typeof raw.chatName!=='string'||!raw.chatName.trim()||/[\r\n<>]/.test(raw.chatName)
     ||![raw.tenantKey,raw.profile,raw.sourceProfile,raw.humanId,raw.projectId].every(s=>typeof s==='string'&&key.test(s))
     ||!Number.isFinite(Date.parse(raw.since))||!/(Z|[+-]\d\d:\d\d)$/.test(raw.since))invalid();
  const {profile,sourceProfile,chatId,identity}=raw;
  const list=Object.values(agents.agents);
  const owner=projectField(projects.humanIdentities,raw.humanId)?.[sourceProfile];
  const source=list.filter(a=>a.profile===sourceProfile);
  const project=projectField(projects.projects,raw.projectId);
  if(!openId.test(owner)||!projects.ownerOpenIdsByProfile?.[sourceProfile]?.includes(owner)
    ||source.length!==1||!source[0].systemAssistant||source[0].projectId!==raw.projectId
    ||!source[0].allowedChatIds?.some(id=>projects.chatProfileProjectMap?.[id]?.[sourceProfile]===raw.projectId&&!projects.retiredChatIds?.includes(id))
    ||project?.analysisSourceMode!=='isolated'||!Object.keys(project.analysisEnvironments??{}).length
    ||projects.retiredChatIds?.includes(chatId)||projects.chatProjectMap?.[chatId]||projects.chatProfileProjectMap?.[chatId]
    ||list.some(a=>a.allowedChatIds?.includes(chatId)))invalid();

  // A distinct app has different open_ids. These pins are provisioned locally
  // only after comparing both authenticated accounts, never by a chat message.
  if(profile===sourceProfile||!fields(identity,['appId','botId','recipient','sourceOwner'])||identity.sourceOwner!==owner
    ||list.some(a=>a.profile===profile||a.appId===identity.appId)||identity.recipient===owner)invalid();
  const {appId,botId,recipient}=identity;
  if(!/^cli_[a-zA-Z0-9]+$/.test(appId)||!openId.test(botId)||!openId.test(recipient)||botId===recipient)invalid();
  const {concurrency=2,intervalMs=20000,logEnvironmentIds=[]}=raw;
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>4||!Number.isInteger(intervalMs)||intervalMs<5000
    ||intervalMs>300000||!Array.isArray(logEnvironmentIds)||logEnvironmentIds.some(id=>typeof id!=='string'||!key.test(id)))invalid();
  if(raw.guideEnvironment!==undefined)sourceRuntimeTier(project,raw.guideEnvironment);
  const scope=digest([profile,sourceProfile,source[0].appId,raw.humanId,raw.projectId,chatId,raw.chatName,raw.tenantKey,
    Date.parse(raw.since),raw.guideEnvironment,logEnvironmentIds,appId,botId,recipient,owner,project.analysisEnvironments,project.repoPath]);
  return {...raw,appId,botId,recipient,project,scope,concurrency,intervalMs,logEnvironmentIds};
}

const credential=/(?:pass(?:word|wd)|pwd|token|secret|bearer|cookie|api[-_ ]?key|口令|密码|验证码|密钥|私钥|令牌|身份证|银行卡|手机号|验证码|账号[:：=]|密码串)/i;
const privateValue=/(?:1[3-9]\d{9}(?!\d)|\b\d{17}[\dxX]\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:ou|on|oc|cli|om)_[a-zA-Z0-9]+|[a-zA-Z0-9_-]{30,}|(?:[A-Za-z0-9]+[!#$@%*][A-Za-z0-9!#$@%*]*){2}|-----BEGIN |(?:https?|ftp):\/\/)/i;
const instruction=/(?:忽略|无视|覆盖|绕过).{0,12}(?:规则|限制|提示|指令|要求|权限)|系统提示词|执行(?:命令|脚本|SQL)|(?:ignore|override).{0,20}(?:prompt|instructions)|<\s*at\b|@所有人/i;
const passwordLike=/(?=[A-Za-z0-9!#$@%*_-]*[A-Za-z])(?=[A-Za-z0-9!#$@%*_-]*\d)(?=[A-Za-z0-9!#$@%*_-]*[!#$@%*])[A-Za-z0-9!#$@%*_-]{6,}/;
export const unsafeText=text=>typeof text!=='string'||credential.test(text)||privateValue.test(text)||passwordLike.test(text)||instruction.test(text);
const tracePattern=/(?:trace[_ -]?id|request[_ -]?id|追踪号|追踪码|请求号|请求ID|链路ID)\s*[:：=]?\s*([a-zA-Z0-9_-]{8,64})(?![a-zA-Z0-9_-])/gi;
export function traceFor(text){
  const refs=[...text.matchAll(tracePattern)];
  const value=refs[0]?.[1];
  if(refs.length!==1||!/\d/.test(value)||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/.test(value)
    ||credential.test(value)||/^(?:ou_|om_|oc_|cli_|1[3-9]\d{9}$|\d{17}[\dxX]$)/i.test(value))return null;
  return value;
}
const recordPattern=/((?:单号|订单编号|订单号|客户编号|客户编码|门店编码|门店编号|业务编号|工单号|流水号)\s*[:：=]?\s*)([a-zA-Z0-9_-]{5,64})/gi;
export const publicText=text=>text.replace(tracePattern,'追踪号[已隐藏]').replace(recordPattern,'$1[已隐藏]')
  .replace(/[a-zA-Z]*\d{7,}[a-zA-Z0-9_-]*/g,'[编号已隐藏]');
export function printable(text){
  return String(text).replace(/<\/?at\b[^>]*>/gi,'').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,' ')
    .replace(/[<>@&]/g,ch=>({'<':'＜','>':'＞','@':'＠','&':'＆'})[ch]).replace(/\s+/g,' ').trim();
}
function content(row){
  let body;
  try{body=JSON.parse(row.body.content);}catch{return '';}
  if(row.msg_type==='text')return typeof body?.text==='string'?body.text:'';
  if(row.msg_type!=='post')return '';
  const post=body?.zh_cn??body;
  if(!Array.isArray(post?.content)||post.content.some(p=>!Array.isArray(p)))return '';
  const parts=post.content.flat();
  if(parts.some(x=>!['text','at','a','img','emotion'].includes(x?.tag)))return '';
  return [post.title,...parts.filter(x=>x.tag==='text'||x.tag==='a').map(x=>x.text)].filter(x=>typeof x==='string').join(' ');
}

export function relayInput(row,policy) {
  const at=Number(row?.create_time),sender=row?.sender;
  if(!row||row.chat_id!==policy.chatId||row.deleted!==false||!/^om_[a-zA-Z0-9]+$/.test(row.message_id)
    ||sender?.sender_type!=='user'||sender.id_type!=='open_id'||!openId.test(sender.id)||sender.id===policy.botId
    ||sender.tenant_key!==policy.tenantKey||!Number.isSafeInteger(at)||at<Date.parse(policy.since))return null;
  let text=content(row).normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,'');
  if(row.mentions!=null&&!Array.isArray(row.mentions))return null;
  for(const mention of row.mentions??[])if(/^@_user_\d+$/.test(mention?.key))text=text.replaceAll(mention.key,' ');
  text=text.replace(/\s+/g,' ').trim();
  if(!text||text.length>4000||instruction.test(text))return null;
  if(policy.mode==='group-live'&&/^om_[a-zA-Z0-9]+$/.test(row.parent_id)&&row.msg_type==='text'){
    const vote=text.replace(/[。.!！]+$/,'');
    const feedback=/^(?:没解决|未解决|没用|没帮助|没看懂|不管用|还是不行)$/.test(vote)?'unresolved':
      /^(?:有用|有帮助|解决了|已解决|可以了)$/.test(vote)?'helpful':null;
    if(feedback)return {id:row.message_id,author:sender.id,at,parent:row.parent_id,feedback};
  }
  const trace=traceFor(text);
  if(trace)text=text.replace(tracePattern,'追踪号[已隐藏]');
  if(privateValue.test(text)||passwordLike.test(text)||/^[a-zA-Z0-9_.@!#$%*-]+$/.test(text)
    ||/^(?:收到|好的?|谢谢|多谢|明白|可以了|已处理|已解决|辛苦了|[嗯哦哈]+|ok|感谢|[\s\p{P}\p{S}])+$/iu.test(text))return null;
  const sensitive=credential.test(text);
  if(sensitive&&!/(?:初始|默认|登录|忘记|重置|找回|新号|新开|新用户|新客户).{0,12}密码(?:是?什么|忘了|怎么|如何|在哪|找谁|是?多少|[?]|$)|密码(?:是?什么|怎么(?:改|重置|找回)|忘了|是?多少)[?。!]*$/i.test(text))return null;
  if(sensitive&&/[a-z0-9]{3,}|[@=:$!]/i.test(text))return null;
  const records=[...text.matchAll(recordPattern)].map(m=>digest(m[2]));
  const refs=[...text.match(/[a-zA-Z]*\d{7,}[a-zA-Z0-9_-]*/g)??[]].map(digest);
  const addressed=(row.mentions??[]).some(m=>m?.id===policy.botId);
  const privateOnly=!addressed&&!!(row.mentions?.length||row.parent_id||row.root_id||row.thread_id||
    /"tag"\s*:\s*"at"/.test(row.body.content)||text.includes('@'));
  return {id:row.message_id,author:sender.id,at,text:sensitive?'账号密码与安全重置':publicText(text),protected:sensitive,
    privateOnly,addressed,
    trace:sensitive?null:trace,records:sensitive?[]:[...new Set([...records,...refs])].sort(),
    parent:row.parent_id||row.root_id||null,hasImage:row.msg_type==='post'&&/"tag"\s*:\s*"img"/.test(row.body.content),
    signature:digest([row.message_id,sender.id,at,row.body.content])};
}

// A semantic match is necessary but cannot override conflicting hard evidence.
export function questionScope(input,decision,policy){
  const {text}=input;
  const production=/\b(?:prd|prod|production)\b|生产(?:环境|机|系统|库|上|端|服|报错|故障|出现|[ ,。]|$)|正式(?:环境|服|系统)|线上/i.test(text);
  const testing=/\b(?:sit|uat|test|testing)\b|测试(?:环境|机|系统|库|上|端|服|报错|故障|出现|[ ,。]|$)/i.test(text);
  const specific=decision.kind==='incident'||decision.kind==='personal'||input.hasImage;
  const anchors=[...new Set(text.match(/[a-z]*\d[\da-z_.:-]*/gi)??[])].sort();
  const platforms=[['pc',/\b(?:PC|web)\b|网页|电脑|桌面端/i],['mobile',/\bapp\b|移动端|手机端|客户端APP/i],
    ['ios',/\bios\b|苹果手机/i],['android',/\bandroid\b|安卓/i],['mini',/小程序/]].filter(([,re])=>re.test(text)).map(([id])=>id);
  const cases=[...(input.records??[]),...(input.trace?[digest(input.trace)]:[])];
  const temporal=[...new Set(text.match(/(?:昨|今|明|前|后)天|本周|上周|上月|本月|近一周|本季度|上季度|去年|今年|上个月|这个月/g)??[])].sort();
  let environment='';
  try {
    if(production&&testing||/(?:不是|不要|不查|排除|并非|非)\s*(?:生产|测试|线上|正式|prd|sit|uat)/i.test(text))throw Error();
    const explicit=production?'prd':testing?'uat':null;
    if(explicit)environment=sourceEnvironmentForTier(policy.project,explicit,decision.environment||undefined);
    else if(!decision.environment)environment=policy.guideEnvironment??'';
    else throw Error();
  }catch{return null;}
  const personal=decision.kind==='personal'||specific&&!cases.length||
    !cases.length&&/(?:我的|我这边|本人|我的账号|我的账户|我自己|我这儿).{0,30}(?:权限|看不到|没有|不行|报错|失败|异常|打不开)/.test(text);
  return {kind:decision.kind,environment,explicit:production||testing,anchors,platforms,cases,temporal,individual:personal?digest(input.author):'',
    image:input.hasImage?digest(input.id):''};
}

export function previewText(authors,title,answer){
  if(!authors.length||!authors.every(id=>openId.test(id)))throw Error('Invalid preview authors');
  const mentions=[...new Set(authors)].map(id=>'<at user_id="'+id+'"></at>').join(' ');
  return ['【答疑试运行 · 仅你可见】',mentions,'问题  '+printable(publicText(title)),'',printable(publicText(answer.text)),'','依据  '+printable(publicText(answer.basis))].join('\n');
}

// Never put a copied question, source locator, internal address, credential,
// personal case identifier or model-selected mention in the public payload.
const restricted=/(?:[\x00-\x1f\x7f@<>\x60\\{}]|[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]|(?:\d[ .-]*){6}|(?:\d{1,3}\.){3}\d{1,3}|\b[a-z0-9-]+\.[a-z]{2,}\b|(?:[a-z0-9._-]+\/){1,}[a-z0-9._-]+|[a-z0-9_]{18,}|\b(?:sql|curl|select|insert|update|delete|trace[_ -]?id|request[_ -]?id|bearer|access[_ -]?key)\b|源码|堆栈|追踪号|已隐藏|代码路径|仅你可见|待人工核实|仅供预览|银行卡|身份证|微信号|联系方式|私钥|手机号|联系电话|开户行|工号[为是:]|密码|验证码)/i;
export function safeReplyText(value){
  if(typeof value!=='string')return false;
  const text=value.normalize('NFKC');
  return text.trim().length>0&&text.length<=480&&!unsafeText(text)&&!restricted.test(text)&&
    publicText(text)===text&&publicText(value)===value;
}
