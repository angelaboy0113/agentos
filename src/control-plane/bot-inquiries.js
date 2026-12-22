import {lstat,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {appId} from '../shared/app-inquiry-scope.js';
import {stateView} from '../shared/state-view.js';
import {receptionSensitive} from '../shared/reception-policy.js';
import {explicitSourceEnvironment,sourceEnvironmentCatalog,sourceRuntimeTier} from '../shared/source-environments.js';
import {requestsPrivateCard} from './private-cards.js';
import {pilotQuestion} from './bot-read-pilot.js';

const messageId=id=>typeof id==='string' && /^om_[a-zA-Z0-9]+$/.test(id);
const digest=text=>createHash('sha256').update(text).digest('hex');
const fields=(r,names)=>r&&typeof r==='object'&&!Array.isArray(r)&&Object.keys(r).every(k=>names.includes(k));
const uniqueList=(items,check)=>Array.isArray(items)&&items.length>0&&new Set(items).size===items.length&&items.every(check);
const fail=()=>{throw Error('机器人提问的企业、群、应用或收件助手绑定无效');};
const binding=(chat,profile,sender)=>JSON.stringify([chat,profile,sender]);
const tenantRoute='same-tenant';
const matchesSender=(p,id)=>appId(id)&&!p.self.has(id)&&(p.allowTenantApps===true||p.senderAppId===id);
function routeFor(routes,chat,profile,sender){
  if(!appId(sender))return;
  const p=routes.get(binding(chat,profile,sender))??routes.get(binding(chat,profile,tenantRoute));
  if(p&&matchesSender(p,sender))return p;
}
const retryKey=(p,id)=>JSON.stringify([p.routeHash,id]);
const sourceKey=(chat,id)=>digest(JSON.stringify([chat,id]));

export function validateBotInquiries(policy,{agents,projects,watch}) {
  if(policy?.enabled===false) return new Map();
  if(!fields(policy,['enabled','routes'])||policy.enabled!==true||!Array.isArray(policy.routes)||!policy.routes.length)fail();
  const assistants=Object.values(agents.agents),routes=new Map(),seeds=new Set();
  const self=new Set(assistants.map(a=>a.appId));
  if(!watch?.enabled)fail();
  for(const rule of policy.routes) {
    if(!fields(rule,['chatId','tenantKey','profiles','senderAppIds','allowTenantApps','acceptAfter','seeds','tiers'])||
      !/^oc_[a-zA-Z0-9]+$/.test(rule.chatId)||!(/^[a-zA-Z0-9_-]+$/.test(rule.tenantKey??''))||
      projects.retiredChatIds?.includes(rule.chatId)||
      !Number.isFinite(Date.parse(rule.acceptAfter))||!/(Z|[+-]\d\d:\d\d)$/.test(rule.acceptAfter)||
      (rule.allowTenantApps===true?Object.hasOwn(rule,'senderAppIds'):
        rule.allowTenantApps!==undefined||!uniqueList(rule.senderAppIds,id=>appId(id)&&!self.has(id)))||
      !uniqueList(rule.profiles,p=>typeof p==='string'&&watch.profiles.includes(p))||
      !uniqueList(rule.tiers,v=>['uat','prd'].includes(v))||
      (rule.seeds!==undefined&&!Array.isArray(rule.seeds)))fail();
    for(const seed of rule.seeds??[]) {
      if(!fields(seed,['profile','messageId','senderAppId','bodySha256'])||
        !rule.profiles.includes(seed.profile)||!appId(seed.senderAppId)||self.has(seed.senderAppId)||
        (!rule.allowTenantApps&&!rule.senderAppIds.includes(seed.senderAppId))||
        !messageId(seed.messageId)||!/^[a-f0-9]{64}$/.test(seed.bodySha256)||
        seeds.has(seed.messageId))fail();
      seeds.add(seed.messageId);
    }
    for(const profile of rule.profiles){
      const candidates=assistants.filter(a=>a.profile===profile);
      const a=candidates[0],project=projects.projects?.[a?.projectId];
      if(candidates.length!==1||!a.systemAssistant||a.role!=='developer'||
        !appId(a.appId)||!/^ou_[a-zA-Z0-9]+$/.test(a.openId)||!a.allowedChatIds?.includes(rule.chatId)||
        !project||projects.chatProfileProjectMap?.[rule.chatId]?.[profile]!==a.projectId||
        project.analysisSourceMode!=='isolated'||!sourceEnvironmentCatalog(project).length)fail();
      for(const other of routes.values())if(other.chatId===rule.chatId&&other.profile===profile&&
        (other.allowTenantApps||rule.allowTenantApps||other.tenantKey!==rule.tenantKey))fail();
      for(const senderAppId of rule.allowTenantApps?[tenantRoute]:rule.senderAppIds){
        const key=binding(rule.chatId,profile,senderAppId);
        if(routes.has(key))fail();
        routes.set(key,{...rule,profile,self,senderAppId,routeHash:digest(key),projectId:a.projectId,
          receiverAppId:a.appId,receiverOpenId:a.openId,
          seeds:new Map((rule.seeds??[]).filter(s=>s.profile===profile&&(rule.allowTenantApps||s.senderAppId===senderAppId)).map(s=>[s.messageId,s]))});
      }
    }
  }
  return routes;
}

// Only the receiver's authoritative message body is interpreted. The listing
// can use a profile-specific open_id while getMessage returns an app_id.
function addressed(row,p){
  return Array.isArray(row.mentions)&&row.mentions.some(m=>m&&[p.receiverAppId,p.receiverOpenId].includes(m.id));
}

function candidate(row,p) {
  const sender=row?.sender;
  return messageId(row?.message_id)&&row.chat_id===p.chatId&&row.deleted===false&&
    (!row.thread_id||/^omt_[a-zA-Z0-9]+$/.test(row.thread_id))&&
    ['text','post'].includes(row.msg_type)&&sender?.sender_type==='app'&&sender.id_type==='app_id'&&
    matchesSender(p,sender.id)&&sender.tenant_key===p.tenantKey&&addressed(row,p);
}

// The listing can show receiver-specific open IDs. Resolve all recipients
// from the authoritative message before allowing any one of them to act.
function recipients(row,p,routes){
  const profiles=[];
  for(const m of row.mentions){
    if(!m||!/^@_user_\d+$/.test(m.key??'')||m.tenant_key&&m.tenant_key!==p.tenantKey)return null;
    const receiver=[...routes.values()].find(r=>r.chatId===p.chatId&&r.tenantKey===p.tenantKey&&
      matchesSender(r,row.sender.id)&&(r.receiverAppId===m.id||r===p&&r.receiverOpenId===m.id));
    if(!receiver||profiles.includes(receiver.profile)||
      m.id_type&&m.id_type!==(m.id===receiver.receiverAppId?'app_id':'open_id'))return null;
    profiles.push(receiver.profile);
  }
  return profiles.includes(p.profile)?profiles.sort():null;
}

function bodyText(row){
  const mentions=row.mentions;
  if(typeof row.body?.content!=='string')return null;
  let body;
  try{body=JSON.parse(row.body.content);}catch{return null;}
  let value=body?.text,title='';
  if(row.msg_type==='post'){
    const post=body?.content?body:body?.zh_cn??body?.en_us;
    if(!Array.isArray(post?.content)||post.content.some(line=>!Array.isArray(line)))return null;
    const items=post.content.flat(),at=items.filter(x=>x?.tag==='at');
    if(at.length!==mentions.length||at.some(x=>!mentions.some(m=>[m.key,m.id].includes(x.user_id)))||
      items.some(x=>!(x?.tag==='text'&&typeof x.text==='string'||x?.tag==='at')))return null;
    if(post.title!==undefined&&typeof post.title!=='string')return null;
    title=(post.title??'').trim();
    value=post.content.map(line=>line.map(x=>x.tag==='at'?mentions.find(m=>[m.key,m.id].includes(x.user_id)).key+' ':x.text).join('')).join('\n');
  }
  if(typeof value!=='string')return null;
  const keys=new Set(mentions.map(m=>m.key));
  if(keys.size!==mentions.length)return null;
  let main=value.trim();
  while(keys.size){
    const token=main.match(/^@_user_\d+/)?.[0];
    if(!keys.delete(token))return null;
    main=main.slice(token.length).replace(/^[\s，,:：、]+/,'');
  }
  if(requestsPrivateCard(main)||requestsPrivateCard(title))return null;
  const text=[title,main].filter(Boolean).join('\n');
  if(!text||text.length>20000||/[\x00-\x08\x0b\x0c\x0e-\x1f]|@_user_|<\s*at\b/i.test(text)||
    receptionSensitive(text)||/^(谢谢|辛苦了?|收到|好的?|OK|感谢|明白|已收到)[！!。.，,\s]*$/i.test(text))return null;
  return text;
}

export function verifiedInquiry(row,p,id,now=Date.now(),routes=new Map([[p.profile,p]])){
  if(!candidate(row,p)||row.message_id!==id||!recipients(row,p,routes))return null;
  if(row.parent_id||row.root_id&&row.root_id!==id)return null;
  return verifiedBody(row,p,id,now);
}

function verifiedBody(row,p,id,now){
  const created=Number(row.create_time),seed=p.seeds.get(id);
  if(!(created>0&&created<=now)||!Number.isSafeInteger(created)||typeof row.body?.content!=='string')return null;
  if(seed?(row.sender.id!==seed.senderAppId||digest(row.body.content)!==seed.bodySha256):created<Date.parse(p.acceptAfter))return null;
  return bodyText(row);
}

// A reply may fill in a pending clarification once. It cannot start an
// unrelated thread, control an existing job or cause an assistant reply loop.
function pendingClarification(state,row,p){
  const turn=state.conversations?.find(t=>t.messageId===row.root_id&&t.profile===p.profile&&
    t.chatId===p.chatId&&t.senderId===row.sender.id&&t.projectId===p.projectId&&t.botInquiry);
  const q=state.questions?.[turn?.questionId];
  const card=state.cardMessages?.['question:'+q?.id];
  if(!q||q.withdrawnAt||q.closedAt||q.visibility==='requester'||q.latestTurnId!==turn.id||q.rootTurnId!==turn.id||
    turn.withdrawnAt||turn.status!=='sent'||turn.decision?.replyDisposition!=='clarification'||
    !card?.messageId||q.feishuThreadId!==row.thread_id||
    state.jobs?.some(j=>j.questionId===q.id))return null;
  return {q,turn,card};
}

// Listings omit parent_id and may format creation time to local minutes.
// Check both against the authoritative message only, before any intake.
function clarificationTarget(state,row,p){
  const pending=pendingClarification(state,row,p);
  if(!pending)return null;
  const {q,turn,card}=pending;
  if(![q.messageId,card.messageId].includes(row.parent_id)||
    !(Number(row.create_time)>Date.parse(turn.completedAt)))return null;
  return {questionId:q.id,turnId:turn.id,original:turn.content};
}

export async function readBotInquiries(runtime,bindings,overrideFile) {
  if(!runtime&&!overrideFile)return new Map();
  const file=overrideFile??path.join(runtime,'bot-inquiries.local.json');
  let stat;
  try{stat=await lstat(file);}catch(error){if(error.code==='ENOENT')return new Map();throw error;}
  if(!stat.isFile()||stat.nlink!==1||process.platform!=='win32'&&(stat.mode&0o022)!==0)fail();
  if(!overrideFile&&path.dirname(await realpath(file))!==await realpath(runtime))fail();
  return validateBotInquiries(JSON.parse(await readFile(file,'utf8')),bindings);
}

export async function createBotInquiries(context,settings,overrideFile) {
  const routes=await readBotInquiries(context.config.runtimeDir,
    {projects:context.projects,agents:context.agents,watch:settings.editedMentions},overrideFile);
  if(!routes.size)return null;
  if(!settings.questionCards||!context.cards?.enabled||typeof context.feishu.getMessage!=='function')fail();
  return new BotInquiries(routes,context);
}

// Both callbacks and the existing history watcher are hints. They cannot
// provide text, issue credentials or directly enqueue a job.
export class BotInquiries {
  constructor(routes,context){
    this.routes=routes;this.context=context;this.active=new Map();this.stopped=false;
    this.counts={accepted:0,rejected:0,failedReads:0};
    this.retry=new Map();this.recovered=new Set();
  }
  stop(){this.stopped=true;}
  health(){
    return {mode:'verified-app-read-v1',bindings:this.routes.size,active:this.active.size,
      pending:this.retry.size,scannedBindings:this.recovered.size,...this.counts,lastScan:this.lastScan??null};
  }
  // The legacy single-field lookup has its own outbox. Claim its root
  // before a lookup, even if a later edit mentions another receiver.
  async claimPilot(chat,id){
    if(this.stopped||!messageId(id))return false;
    const key=sourceKey(chat,id);
    const prior=await stateView(this.context.store,s=>s.botInquiryReceipts?.[key]);
    if(prior)return prior==='pilot';
    return this.context.store.transact(s=>{
      s.botInquiryReceipts??={};
      s.botInquiryReceipts[key]??='pilot';
      return s.botInquiryReceipts[key]==='pilot';
    });
  }
  permits(turn){
    const p=routeFor(this.routes,turn.chatId,turn.profile,turn.senderId);
    return Boolean(p&&p.projectId===turn.projectId&&turn.chatType==='group'&&turn.visibility!=='requester'&&
      Array.isArray(turn.botInquiry?.tiers)&&
      turn.botInquiry.tiers.every(tier=>p.tiers.includes(tier))&&turn.botInquiry.key===sourceKey(turn.chatId,turn.messageId)&&
      turn.botInquiry.scope===digest(JSON.stringify([p.tenantKey,p.receiverAppId,turn.senderId]))&&
      this.context.projects.chatProfileProjectMap?.[p.chatId]?.[p.profile]===p.projectId);
  }
  async observe(rows,chat,profile){
    for(const p of this.routes.values())if(!this.stopped&&p.chatId===chat&&p.profile===profile)
      await this.scanRoute(rows,p);
  }
  async scanRoute(rows,p){
    this.lastScan=new Date().toISOString();
    if(!this.recovered.has(p)){
      const entries=await stateView(this.context.store,s=>Object.values(s.botInquiryPending??{}).filter(e=>e.routeHash===p.routeHash&&messageId(e.id)));
      for(const {id} of entries)this.retry.set(retryKey(p,id),{route:p,id});
      this.recovered.add(p);
    }
    const ids=new Set(p.seeds.keys());
    for(const entry of this.retry.values())if(entry.route===p)ids.add(entry.id);
    const replies=[];
    for(const row of rows){
      if(!candidate(row,p))continue;
      if(row.parent_id||row.root_id&&row.root_id!==row.message_id)replies.push(row);
      else ids.add(row.message_id);
    }
    if(replies.length){
      const waiting=await stateView(this.context.store,s=>replies.filter(row=>
        pendingClarification(s,row,p)).map(row=>row.message_id));
      for(const id of waiting)ids.add(id);
    }
    for(const id of ids)if(!this.stopped)await this.request(p,id);
  }
  signal(event){
    const p=routeFor(this.routes,event.chat_id,event.agent_profile,event.sender_id);
    const id=event.message_id??event.id;
    if(this.stopped||!p||!messageId(id)||event.chat_type!=='group'||!['app','bot'].includes(event.sender_type))return null;
    return this.request(p,id);
  }
  request(p,id){
    const key=retryKey(p,id);
    if(this.active.has(key))return this.active.get(key);
    const receipt=digest(key);
    const operation=this.accept(p,id).then(async result=>{
      if(!this.stopped&&this.retry.has(key)){
        await this.context.store.transact(s=>{if(s.botInquiryPending)delete s.botInquiryPending[receipt];});
        this.retry.delete(key);
      }
      return result;
    }).catch(async()=>{
      // A temporary read error is not a rejection. Keep only the source ID,
      // never the unverified list text or exception details.
      this.counts.failedReads++;
      if(this.retry.has(key))return;
      this.retry.set(key,{route:p,id});
      await this.context.store.transact(s=>{
        s.botInquiryPending??={};
        s.botInquiryPending[receipt]={routeHash:p.routeHash,id};
      }).catch(()=>console.error('[bot-inquiries] 回读重试记录未能保存'));
      console.error('[bot-inquiries] 回读或入队暂未完成，等下一次群扫描重试');
    }).finally(()=>this.active.delete(key));
    this.active.set(key,operation);
    return operation;
  }
  async accept(p,id){
    const {store,feishu,conversations,botReadPilot}=this.context;
    const key=sourceKey(p.chatId,id);
    const receipt=await stateView(store,s=>s.botInquiryReceipts?.[key]);
    if(receipt&&!receipt.remaining?.includes(p.profile))return {duplicate:true};
    if(this.stopped)return;
    const row=await feishu.getMessage(id,{profile:p.profile});
    if(this.stopped)return;
    if(!row)throw Error('应用提问消息暂未读到');
    if(!candidate(row,p)||row.message_id!==id){this.counts.rejected++;return {ignored:true};}
    const profiles=recipients(row,p,this.routes);
    if(!profiles)return {ignored:true};
    let continuation;
    if(row.parent_id||row.root_id&&row.root_id!==id){
      if(profiles.length!==1||!messageId(row.root_id)||!row.thread_id||!row.parent_id)return {ignored:true};
      continuation=await stateView(store,s=>clarificationTarget(s,row,p));
      if(!continuation)return {ignored:true};
      const root=await feishu.getMessage(row.root_id,{profile:p.profile});
      if(!root)throw Error('原问题暂未读到');
      if(this.stopped)return;
      if(root.sender?.id!==row.sender.id||root.thread_id!==row.thread_id||
        verifiedInquiry(root,p,row.root_id,Date.now(),this.routes)!==continuation.original)return {ignored:true};
    }
    const text=verifiedBody(row,p,id,Date.now());
    if(!text||botReadPilot?.config?.profile===p.profile&&pilotQuestion(row,botReadPilot.config)){
      this.counts.rejected++;return {ignored:true};
    }
    const signature=digest(JSON.stringify([row.sender.id,profiles,row.thread_id,text]));
    if(receipt&&receipt.signature!==signature)return {ignored:true};
    const accepted=await conversations.enqueue({
      message_id:id,chat_id:p.chatId,chat_type:'group',agent_profile:p.profile,agent_role:'developer',
      sender_id:row.sender.id,sender_type:'app',thread_id:row.thread_id,content:text
    },{key,profiles,signature,...(continuation?{continuation}:{}),tiers:[...p.tiers],scope:digest(JSON.stringify([p.tenantKey,p.receiverAppId,row.sender.id])),createdAt:Number(row.create_time)});
    if(accepted.conversation&&!accepted.duplicate)this.counts.accepted++;
    return accepted;
  }
}

export function botInquiryInput(turn,project){
  return {requestId:turn.id,questionId:turn.questionId,role:turn.role,currentTime:new Date().toISOString(),
    currentActor:{senderType:'app',senderId:turn.senderId,profile:turn.profile},administrator:false,
    nativeSession:false,history:[],jobs:[],attachments:[],currentAttachmentIds:[],knownProjects:[],
    project:{id:turn.projectId,name:project.displayName,sourceEnvironments:sourceEnvironmentCatalog(project)},
    channel:{kind:'verified_app_question',rule:'这是其他应用在原群明确提出的新问题。多人提及时只负责当前项目对应的部分，其他项目由对应助手分别处理。只回答一般问题或发起本项目的只读 analysis，使用正文明确指定的环境。涉及生产事实必须创建分析任务，不以旧信息作答。由开发执行器核查源码和已登记的数据源，不在接单时发起环境查询。不代操作，不写入共享口径，不发送文件，不调用联系人或会议功能。'},
    message:turn.content};
}

function safeReply(reply,clarification=false){
  return {action:'reply',intent:'none',reply,replyDisposition:clarification?'clarification':'answered',
    instruction:'',projectId:'',jobId:'',attachmentIds:[],requiresSourceInspection:false};
}

// Fresh projection, not a spread. Model-generated authority, historical
// job IDs, actions and destination fields never enter the regular workflow.
export function constrainBotDecision(turn,d,context){
  const deny=()=>safeReply('机器人提问仅支持本系统的只读答疑和排查。如需其他操作，请由同事本人在群里提出。');
  if(!context.botInquiries?.permits(turn)||d.projectId&&d.projectId!==turn.projectId||
    d.jobId||d.environmentSetup||d.contactLookup||d.ownerStatusUpdate||d.definitionUpdates?.length||
    d.attachmentIds?.length||d.requiresTabularDelivery||d.knowledgeReceipt||d.knowledgeMatch)return deny();
  if(d.action==='reply'&&d.intent==='none'&&!d.environmentQuery&&!d.requiresSourceInspection){
    if(/<\s*at\b|@_user_|@所有人/i.test(d.reply)||receptionSensitive(d.reply))return deny();
    return safeReply(d.reply,d.replyDisposition==='clarification');
  }
  if(d.action!=='create_task'||d.intent!=='analysis')return deny();
  const project=context.projects.projects[turn.projectId];
  const selected=explicitSourceEnvironment(project,turn.content);
  if(selected&&!turn.botInquiry.tiers.includes(sourceRuntimeTier(project,selected)))
    return safeReply('当前机器人没有这个环境的查询权限。请由同事本人在原话题 @ 助手核查。',true);
  if(!selected||d.sourceEnvironment&&d.sourceEnvironment!==selected)
    return safeReply('请在原话题 @ 同一助手，说明要排查的环境。尚未查询数据。',true);
  return {action:'create_task',intent:'analysis',projectId:turn.projectId,sourceEnvironment:selected,jobId:'',
    instruction:'仅核查本题中当前项目负责的部分，其他项目交由对应助手处理。按指定环境只读核查，仅使用本项目已登记的成员可读入口。只在原话题的卡片上返回必要且脱敏的结论和依据。不得申请新接入、生成文件、发起写操作或替其他人操作任务。\n'+turn.content,
    reply:'已收到，按原问题只读核查，结果会更新在这张卡片上。',requiresSourceInspection:true,attachmentIds:[]};
}
