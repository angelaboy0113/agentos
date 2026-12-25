import {initializationFailure,initializationResult,initializationSummary} from '../shared/website-initialization.js';
import {websiteExcluded} from '../shared/website-exclusions.js';
import { stateView } from '../shared/state-view.js';
import { credential } from '../runner/environment-connector.js';
import { isEnvironmentOwner, loadEnvironments } from '../shared/environment-access.js';
import { saveKeychainCredential } from '../shared/keychain-credential.js';

// Recover authentication only. Never replay the click/query that discovered
// expiry: a fresh snapshot lets the investigator verify its actual outcome.
export async function recoverWebsiteToolLogin(context,job,environment,result){
 if(!result?.loginRequired||!context.websiteCredentials?.recoverLogin)return result;
 const recovery=await context.websiteCredentials.recoverLogin(job,environment);
 const failure=initializationFailure(recovery.websiteInitializationFailure,environment,job.environmentAccess?.queryId);
 if(!recovery.authenticated&&failure)return initializationResult(failure);
 if(!recovery.authenticated)return {...result,loginRecovery:{credentialState:recovery.credentialState,loginState:recovery.loginState??null}};
 const snapshot=await context.websiteBrowser.run(job,environment,'browser_snapshot',{});
 return {...snapshot,loginRecovered:true,previousOperationReplayed:false};
}

const command = /(?:网站登录|登录网站|网页登录)/i;
const marker = /(?:网址|地址|账号|用户名|密码|(?<![A-Za-z0-9_/.-])(?:url|user(?:name)?|password|passwd)(?![A-Za-z0-9_/.-]))\s*[:：=]?\s*/ig;
const inquiry = /请问|怎么|怎样|如何|什么|哪[里儿个]|入口|路径|步骤|流程|操作方法|教程|指引|\b(?:how|where|what)\b/i;
const incident = /接口|报错|异常|系统内部错误|登录\s*(?:[45]\d\d)|登录(?:失败|成功|不了|不上)|权限|校验|跳[回转]|无关|(?:不是|排除).{0,6}密码|密码(?:错误|问题|不对|失效|过期|重置|忘了|有关系|都?没变)|\b(?:HTTP|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*[/\d]|\b(?:failed|failure|invalid|denied|error|expired)\b/i;
function passwordDiscussion(value) {
  if (/^(?:都)?(?:是|为|应该|该)?(?:什么|多少|啥|怎么|如何|怎样|哪个|哪里|哪儿|哪种|为啥|为什么|是不是|是否|需要重置)/.test(value)) return true;
  if (/^(?:输入|已确认|已核实)?(?:都)?(?:是|为)?(?:正确|正常|没问题|没有问题|没错|不对|相同|一样|对的)(?:的|了)?(?:[，,。！!？?\s]|$)/.test(value)) return true;
  if (/^(?:在哪里|重置|问题|错误|有误|不对|失效|过期|忘了|校验|验证|已验证|认证|无关|有关系|不是原因|都?没变|登录结果)/.test(value)) return true;
  return /^(?:reset|how|where|(?:is|are)\s+(?:correct|incorrect|ok|valid|invalid|wrong|expired)|expired|authentication|resetting|policy)\b/i.test(value);
}

export function sharedCredentialValue(text) {
  // Test the full predicate before removing 是. Otherwise 是否... could
  // become a shared account and password both starting with 否.
  const predicate = text.match(/^账号(?:和|、|及)?密码(.+)$/)?.[1];
  if (!predicate || passwordDiscussion(predicate)) return null;
  return predicate.match(/^(?:都)?(?:是|为|[:：=])\s*[:：=]?\s*([^\s，。；]+)\s*[。！!]?$/)?.[1] ?? null;
}

// A diagnostic can contain several account labels, API paths and words like
// "password". Only a value is a secret. In ambiguous mixed messages intercept
// the secret before model/history ingestion, but never store prose as a pair.
function passwordInput(field, compactPair) {
  if (field.name !== 'password' || !field.value) return false;
  if (/[:：=]/.test(field.key)) return true;
  if (passwordDiscussion(field.value) || /^[，。；！？,;?]/.test(field.value)) return false;
  return compactPair || /\s$/.test(field.key) || /^(?:(?:都)?(?:是|为)|[!-~])/.test(field.value);
}

function looseCredentials(text) {
  const match = text.match(/^(?<account>[^\s/／|｜,，;；:：]{1,1000})(?:\s*[/／|｜,，;；]\s*|(?<space>\s+))(?<value>\S{1,8000})$/);
  if (!match || match.groups.space && !/^[A-Za-z0-9_.@+\\-]+$/.test(match.groups.account)) return null;
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i.test(text)
      || /^(?:SIT|UAT|PROD?|PRD|QA|TEST|DEV|HTTP)\s+[1-5]\d\d$/i.test(text)
      || /^\d{4}[/.-]\d{1,2}[/.-]\d{1,2}$/.test(text)) return null;
  return {username:cleanValue(match.groups.account),password:cleanValue(match.groups.value)};
}

const cleanValue = (value) => String(value ?? '').trim().replace(/^[`'"“”‘’,，;；]+|[`'"“”‘’,，;；]+$/g, '').trim();

export function stripCredentialMentions(value, mentions = []) {
  let text = String(value ?? '');
  for (const mention of mentions ?? []) {
    if (mention?.key) text = text.replaceAll(mention.key, ' ');
    if (mention?.name) text = text.replaceAll(`@${mention.name}`, ' ');
  }
  return text.replace(/\s+/g, ' ').trim();
}

export function parseWebsiteCredentialMessage(value, { allowLoose = false } = {}) {
  const text = String(value ?? '').trim();
  const invalid = {intent:true,invalid:true};
  const url = text.match(/https?:\/\/[^\s，。；]+/i)?.[0];
  if (url && /[?&](?:passwd|password)=|^https?:\/\/[^/\s]*:[^/\s]*@/i.test(url)) return invalid;
  const withoutUrl = text.replace(/(?:(?:网址|地址|\burl\b)\s*[:：=]?\s*)?https?:\/\/[^\s，。；]+/ig,' ').replace(command,' ').trim();
  // Parse this common exact form before scanning for any more labels. A
  // password may itself contain "密码", punctuation or an HTTP status code.
  const exact = withoutUrl.match(/^(?:账号|用户名|user(?:name)?)\s*[:：=]\s*(\S+?)\s*[,，;；]?\s*(?:密码|password|passwd)\s*[:：=]\s*(\S+)$/i);
  const spaced = withoutUrl.match(/^(?:账号|用户名|user(?:name)?)\s+([A-Za-z0-9_.@+\\-]+)\s+(?:密码|password|passwd)\s+(\S+)$/i);
  if(spaced && !/^(?:and|or|the)$/i.test(spaced[1]) && !/[，。；]/.test(spaced[2])) {
    const password=cleanValue(spaced[2]);
    return !password||spaced[1].length>1000||password.length>8000 ? invalid :
      {intent:true,...(url?{url}:{}),username:spaced[1],password};
  }
  if (exact && !/[，。；]/.test(exact[2])) {
    const username=cleanValue(exact[1]),password=cleanValue(exact[2]);
    return !username||!password||username.length>1000||password.length>8000 ? invalid :
      {intent:true,...(url?{url}:{}),username,password};
  }
  const fields = [...text.matchAll(marker)].map(match => ({ key:match[0],
    name:/网址|地址|url/i.test(match[0])?'url':/密码|password|passwd/i.test(match[0])?'password':'username',
    start:match.index+match[0].length,marker:match.index }));
  for (let i=0;i<fields.length;i++) fields[i].value=cleanValue(text.slice(fields[i].start,fields[i+1]?.marker??text.length));
  // A compact labeled pair may contain two CJK values and no separators.
  // Do not treat the connective between two labels as an account name.
  const compactPair=fields.some(f=>f.name==='username' && /^[\p{L}\p{N}_.@+\\-]+$/u.test(f.value)
    && !/^(?:的|和|与|及|或|and|or|the)$/i.test(f.value));
  const supplied=fields.some(field=>passwordInput(field,compactPair));
  const shape=fields.some(f=>f.name==='username')&&fields.some(f=>f.name==='password');
  const loose=allowLoose&&!shape&&!supplied?looseCredentials(withoutUrl):null;
  const diagnostic=incident.test(text);
  if (loose && (!diagnostic||/^\S+\s*[/／|｜]\s*\S+$/.test(withoutUrl)) && /^[A-Za-z0-9_.@+\\-]+$/.test(loose.username) && !inquiry.test(loose.username)
      && !/^(?:HTTP|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(loose.username)) {
    return loose.password ? {intent:true,...(url?{url}:{}),...loose} : invalid;
  }
  if (!supplied) {
    // A typed secret or a partial credential command must not fall through.
    // Do not infer secret values by splitting a report on commas or API slashes.
    if (allowLoose && /^[A-Za-z0-9_.@+\\-]+\s+[/／|｜]\s+\S/.test(withoutUrl)
        && !/^(?:HTTP|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s/i.test(withoutUrl))return invalid;
    if(diagnostic||inquiry.test(text)||/[？?]\s*$/.test(text))return null;
    if(loose && !/[，。；]/.test(withoutUrl))return {intent:true,...(url?{url}:{}),...loose};
    if(fields.some(f=>/[:：=]/.test(f.key)&&!f.value)&&shape)return invalid;
    if(command.test(text)&&(!withoutUrl||fields.some(f=>f.name==='username')))return invalid;
    return null;
  }
  // A password on its own, multiple field sets or explanatory text are not
  // sufficient to replace the saved pair, even on an administrator's reply.
  if(diagnostic || !shape || !/^(?:账号|用户名|user(?:name)?|密码|password|passwd)/i.test(withoutUrl)
      || ['username','password'].some(k=>fields.filter(f=>f.name===k&&f.value).length!==1))return invalid;
  const result={intent:true};
  for (const field of fields) if(field.value && !result[field.name])result[field.name]=field.value;
  if(!result.url && url) result.url=url;
  if(!result.username || !result.password || result.username.length>1000 || result.password.length>8000
      || /[\s，。；]/.test(result.username) || /[\s，。；]/.test(result.password))return invalid;
  return result;
}

export class WebsiteCredentialService {
  constructor(context, adapters = {}) {
    this.context = context;
    this.save = adapters.save ?? saveKeychainCredential;
    this.read = adapters.read ?? credential;
    this.load = adapters.load ?? loadEnvironments;
  }

  async handle(event) {
    const profile = event.agent_profile ?? null;
    const reply = async (message) => {
      await this.context.feishu.reply(event.message_id ?? event.id, message, { profile });
      return { credentialMessage: true };
    };
    const config = await this.load();
    const {contextual,jobs,denied} = await stateView(this.context.store, state => {
      const waiting = state.jobs.filter((job) => job.status === 'awaiting_clarification'
        && job.result?.browserLoginRequired === true && job.result?.browserActionRequired !== 'automation'
        && job.environmentAccess?.kind === 'website').map((job) => ({ job, environment: config.environments[job.environmentAccess.environmentId] }))
        .filter(({job}) => (job.originProfile??job.agentProfile)===profile && (event.chat_type!=='group'||job.chatId===event.chat_id));
      const replyIds = [event.reply_to, event.root_id, event.thread_id].filter(Boolean);
      const relatedKeys = new Set(Object.entries(state.cardMessages ?? {}).filter(([, card]) => replyIds.includes(card.messageId)
        && card.destination?.profile === profile && (!card.destination.chatId || card.destination.chatId === event.chat_id)).map(([key]) => key));
      const isReply = ({job}) => {
        const question = state.questions?.[job.questionId];
        return relatedKeys.has(`question:${job.questionId}`)
          || [...relatedKeys].some((key) => key.startsWith(`job:${job.id}:`))
          || job.notificationIds?.some((id) => replyIds.includes(id))
          || [question?.messageId, question?.threadRootId].some((id) => replyIds.includes(id));
      };
      // A retired login link may only veto credential intake. It cannot
      // reconstruct a deleted environment, identify an owner or grant access.
      if (config.excludedWebsiteHosts?.length && waiting.some(({job,environment})=>{
        if(!isReply({job}))return false;
        const targets=[environment?.baseUrl,job.environmentAccess.websiteTarget,job.result?.loginUrl]
          .filter(value=>typeof value==='string'&&URL.canParse(value));
        return websiteExcluded(config,environment??job.environmentAccess,...targets);
      }))return {denied:true,jobs:[]};
      let candidates=waiting.filter(({environment})=>environment?.kind==='website'&&
        isEnvironmentOwner(environment,{profile,senderId:event.sender_id}));
      const related=candidates.filter(isReply);
      const contextual = related.length > 0;
      if (contextual) candidates = related;
      else if (event.chat_type === 'group') candidates = candidates.filter(({ job }) => job.chatId === event.chat_id && job.agentProfile === profile);
      return {contextual, jobs:candidates.map(({job})=>job)};
    });
    let candidates=jobs.map(job=>({job,environment:config.environments[job.environmentAccess.environmentId]}));
    const skipped=()=>reply('该网页来源已被排除，已跳过登录。未保存或提交这条信息。');
    const text=stripCredentialMentions(event.content,event.mentions);
    if(denied){
      // Ordinary follow-ups may contain commas, dates and slashes.
      const pair=/^[A-Za-z0-9_.@+\-]+(?:\s*[/／|｜,，;；]\s*|\s+)[\x21-\x7e]+$/.test(text)
        && !/(?:^|\s)\d{4}[/.-]\d{1,2}[/.-]\d{1,2}(?:$|\s)/.test(text);
      return parseWebsiteCredentialMessage(text,{allowLoose:pair}) ? skipped() : null;
    }
    const parsed = parseWebsiteCredentialMessage(text,{allowLoose:contextual&&candidates.length===1});
    if (!parsed) return null;
    // Resolve the reply first. Never retarget a secret to an unrelated waiting login.
    const usable=({job,environment})=>!websiteExcluded(config,environment,environment.baseUrl,job.environmentAccess.websiteTarget);
    if(candidates.some(candidate=>!usable(candidate))){
      if(!parsed.url||contextual)return skipped();
      candidates=candidates.filter(usable);
    }
    if (event.chat_type === 'group' && !contextual) return reply('账号密码只能直接回复对应的“等待网页登录”任务卡；这样 AgentOS 才能确定要登录哪个网站。');
    if (parsed.invalid) {
      const site = candidates.length === 1 ? `当前卡片需要登录：${candidates[0].environment.baseUrl}。` : '';
      return reply(`${site}直接回复“账号 / 密码”即可，也支持“账号：… 密码：…”；无需固定模板。`);
    }
    if (parsed.url) {
      let supplied;
      try { supplied = new URL(parsed.url); if (supplied.username || supplied.password || !['http:', 'https:'].includes(supplied.protocol)) throw new Error(); }
      catch { return reply('网址格式无效，请发送不含账号、密码和令牌的 http(s) 网站地址。'); }
      if(websiteExcluded(config,null,supplied))return skipped();
      candidates = candidates.filter(({ environment }) => {
        const base = new URL(environment.baseUrl);
        return base.origin === supplied.origin && (supplied.pathname.startsWith(base.pathname) || base.pathname.startsWith(supplied.pathname));
      });
    }
    candidates = [...new Map(candidates.map((candidate) => [candidate.job.environmentAccess.environmentId, candidate])).values()];
    if (!candidates.length) return reply('没有找到由你负责且正在等待登录的网站任务。请直接回复显示“等待网页登录”的任务卡。');
    if (candidates.length > 1) return reply(`当前有多个网站等待登录：${candidates.map(({ environment }, index) => `${index + 1}. ${environment.baseUrl}`).join('；')}。请直接回复对应任务卡，或在消息中带上网址。`);
    const { job, environment } = candidates[0];
    await this.save(environment.credentialRef, { username: parsed.username, password: parsed.password });
    let result;
    try { result = await this.context.websiteBrowser.submitCredentials(job, environment, { username: parsed.username, password: parsed.password }, { force: true }); }
    catch { return reply('凭据已安全保存到 Mac 钥匙串，但页面自动填写暂未完成。AgentOS 会保留原任务；请确认本机 Chrome 页面仍停留在该网站登录页。'); }
    if (result.authenticated) return reply('凭据已保存到 Mac 钥匙串，网页登录成功。AgentOS 将自动继续原问题，无需回复“继续”。');
    const failure=initializationFailure(result.websiteInitializationFailure,environment,job.environmentAccess.queryId);
    if(failure)return reply(initializationSummary(failure));
    if(result.passwordChangeRequired)return reply('网站要求修改或重置密码，任务已保留。请由本人在本机页面完成；AgentOS 不会代为更改密码。');
    if(result.rateLimited)return reply('登录接口限制了请求频率，原任务已保留；不会反复自动提交凭据。');
    if(result.serviceUnavailable||result.requestFailed)return reply('登录接口返回服务或请求错误，原任务保留；目前不能认定账号密码错误，请维护者检查网站服务与请求链路。');
    if(result.blockedRequests?.length)return reply('登录流程中的接口请求受到访问规则限制，原任务保留；请维护者核对读取范围，当前不能认定密码错误。');
    if(result.submissionUnconfirmed)return reply('凭据已填写，但尚未确认登录请求成功发出；任务保留，请维护者检查登录提交和网络拦截，当前不能认定账号密码错误。');
    if (result.credentialRejected) return reply('账号密码已提交，但页面仍停留在账号密码登录界面，可能是账号或密码未通过。请核对后直接回复本任务卡重新提交；AgentOS 不会在消息或日志中回显凭据。');
    if (result.verificationRequired) return reply('账号密码已提交，页面正在等待验证码、短信或扫码。请只在本机 Chrome 完成该步骤；完成后 AgentOS 会自动继续原问题。');
    return reply('账号密码已提交，但网页尚未返回明确的登录结果。AgentOS 会保留原任务并继续检测；如页面出现人工步骤，请只在本机 Chrome 完成。');
  }

  async autoLogin(job,environment){return Boolean((await this.recoverLogin(job,environment)).authenticated);}

  async recoverLogin(job, environment) {
    if(websiteExcluded(await this.load(),environment,environment.baseUrl,job.environmentAccess?.websiteTarget))
      return {authenticated:false,credentialState:'unavailable',loginState:'source_excluded'};
    if(typeof this.context.websiteBrowser.submitCredentials!=='function')return {authenticated:false,credentialState:'unsupported'};
    const failedInitialization=status=>{
      const failure=initializationFailure(status?.websiteInitializationFailure,environment,job.environmentAccess?.queryId);
      return status?.loginState==='initialization_error'&&failure&&!status.authenticated&&!status.pageReady
        ?{authenticated:false,credentialState:'not_needed',loginState:'initialization_error',websiteInitializationFailure:failure}:null;
    };
    try{
      const status=await this.context.websiteBrowser.loginStatusFor?.(job,environment);
      if(status?.pageReady===true)return {authenticated:true,credentialState:'not_needed'};
      const failure=failedInitialization(status);
      if(failure)return failure;
      if(['loading','access_denied'].includes(status?.loginState))return {authenticated:false,credentialState:'not_checked',loginState:status.loginState};
      if(status?.loginRequired===true&&status.credentialFormVisible===false){
        if(environment.loginNavigation?.interactive===true)await this.context.websiteBrowser.beginInteractiveLogin?.(job,environment);
        return {authenticated:false,credentialState:'not_applicable',loginState:'interactive_login_required'};
      }
    }catch{return {authenticated:false,credentialState:'access_unavailable'};}
    let saved;
    try{saved=await this.read(environment.credentialRef);}catch{return {authenticated:false,credentialState:'unavailable'};}
    try{
      const result=await this.context.websiteBrowser.submitCredentials(job,environment,saved);
      return failedInitialization(result)??{authenticated:Boolean(result.authenticated),credentialState:'available',loginState:result.loginState??null};
    }
    catch{return {authenticated:false,credentialState:'available'};}
  }
}
