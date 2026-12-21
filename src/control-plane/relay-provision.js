import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {runLarkCli} from './lark-cli.js';
import {validateRelay} from './relay-policy.js';
import {relayProfile} from './relay-service.js';
import {RelayTransport} from './relay-transport.js';
import {livePolicies} from './relay-live.js';

function requireMatch(ok,step){
  if(!ok)throw Object.assign(Error('Relay binding refused'),{step});
}

// Never accept a supplied recipient or a group ID from an untrusted message.
// The two open_ids are app-specific. Only the authenticated union_id comparison
// authorizes issuing a new pin; neither that value nor any token is persisted.
async function provisionGroup(request,context,{runtime,call=runLarkCli,now=Date.now}={},live=false){
  const keys=['profile','sourceProfile','humanId','projectId','chatName','guideEnvironment','logEnvironmentIds','intervalMs','concurrency'];
  requireMatch(request&&Object.keys(request).every(k=>keys.includes(k))&&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(request.profile)&&request.profile!==request.sourceProfile&&
    typeof request.chatName==='string'&&request.chatName.trim()===request.chatName&&request.chatName.length>0&&
    !/[\r\n<>]/.test(request.chatName),'request');
  const {sourceProfile,humanId,projectId,chatName}=request;
  const source=Object.values(context.agents.agents).find(a=>a.profile===sourceProfile);
  const owner=context.projects.humanIdentities[humanId]?.[sourceProfile];
  requireMatch(owner&&context.projects.ownerOpenIdsByProfile[sourceProfile]?.includes(owner)&&
    source?.projectId===projectId&&source.systemAssistant,'owner');
  const root=await realpath(runtime);
  const binding=await relayProfile(root);
  requireMatch(binding.profile===request.profile&&!Object.values(context.agents.agents).some(a=>a.appId===binding.appId||a.profile===binding.profile),'profile');
  const api=new RelayTransport(binding,{configDir:binding.configDir,call});
  await api.identity();
  const args=['api','GET','/open-apis/authen/v1/user_info','--as','user'];
  const original={profile:sourceProfile,configDir:path.join(root,'lark-cli')};
  const auth=await call(['auth','status','--json'],original);
  requireMatch(auth.appId===source.appId&&auth.identities?.user?.openId===owner,'original');
  const a=(await call([...args,'--json'],original)).data;
  const b=(await api.cli(args)).data;
  requireMatch(!!a?.union_id&&a.union_id===b?.union_id&&a.open_id===owner&&b.open_id===binding.recipient&&
    !!a.tenant_key&&a.tenant_key===b.tenant_key,'account');
  const bot=(await api.cli(['api','GET','/open-apis/bot/v3/info','--as','bot'])).data;
  requireMatch(bot?.open_id&&bot.activate_status===2,'bot');
  const permissions=(await api.cli(['api','GET','/open-apis/application/v6/scopes','--as','bot'])).data?.scopes;
  requireMatch(permissions?.some(s=>s.scope_type==='tenant'&&s.grant_status===1&&s.scope_name==='im:message:send_as_bot'),'delivery');
  const result=(await api.cli(['im','+chat-search','--query',chatName,'--disable-search-by-user',
    '--search-types','private,public_joined','--as','user','--page-size','100'])).data;
  const matches=result?.chats?.filter(c=>c.name===chatName&&c.external===false);
  requireMatch(matches?.length===1&&result.has_more===false,'chat');
  const joined=(await api.cli(['im','+chat-search','--query',chatName,'--disable-search-by-user',
    '--search-types','private,public_joined','--as','bot','--page-size','100'])).data;
  requireMatch(joined?.has_more===false&&(live?
    joined.chats?.filter(c=>c.chat_id===matches[0].chat_id&&c.name===chatName&&c.external===false).length===1:
    Array.isArray(joined.chats)?!joined.chats.some(c=>c.chat_id===matches[0].chat_id):joined.total===0),'bot-membership');
  const config={...request,enabled:true,mode:'owner-preview',identity:{appId:binding.appId,botId:bot.open_id,
    recipient:b.open_id,sourceOwner:owner},tenantKey:b.tenant_key,chatId:matches[0].chat_id,since:new Date(now()).toISOString()};
  const policy=validateRelay(config,context);
  const transport=new RelayTransport(policy,{configDir:binding.configDir,call});
  const chat=await transport.verify();
  if(live)await transport.verifyGroup();
  // Probe availability only, in the activation second. Do not import history.
  const second=Math.floor(now()/1000)*1000;
  await transport.list(second,second+1000);
  config.since=new Date(now()).toISOString();
  return {config,members:Number(chat.user_count),bots:Number(chat.bot_count)};
}

export async function provisionRelay(request,context,options){
  if(request?.mode!=='group-live')return provisionGroup(request,context,options);
  const {mode,chatNames,...fields}=request;
  requireMatch(Array.isArray(chatNames)&&chatNames.length>0&&new Set(chatNames).size===chatNames.length&&
    !Object.hasOwn(fields,'chatName'),'group-names');
  const groups=[];
  let config;
  for(const chatName of chatNames){
    const {config:room}=await provisionGroup({...fields,chatName},context,options,true);
    const {chatId,tenantKey,identity}=room;
    if(!config)config={...fields,enabled:true,mode,tenantKey,identity,groups};
    requireMatch(tenantKey===config.tenantKey&&JSON.stringify(identity)===JSON.stringify(config.identity),'group-identity');
    groups.push({chatId,chatName});
  }
  config.since=new Date((options?.now??Date.now)()).toISOString();
  livePolicies(config,context);
  return {config};
}
