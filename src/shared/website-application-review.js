import {isDeepStrictEqual as same} from 'node:util';
import {appReadAllowed} from './app-inquiry-scope.js';
import {fingerprint,planQuery,verifyApprovedPlan} from './environment-access.js';
import {assertSourceRuntimeTier} from './source-environments.js';
import {canonicalWebsite} from './website-aliases.js';
import {websiteApplication} from './website-application.js';
import {assertWebsiteAllowed} from './website-exclusions.js';
import {validateWebsiteReadEndpoints,websiteKey,websiteNavigationTarget,websiteUrl} from './website-policy.js';

function selectedReads(available,selectors){
  if(!Array.isArray(selectors))throw Error('请逐项选择登录所需的已审核只读接口');
  const selected=selectors.map(({method,path})=>{
    const matches=available.filter(r=>r.method===method&&r.path===path&&r.reviewed===true);
    if(matches.length!==1||matches[0].documentOnly||/[{}*]/.test(path))
      throw Error('登录接口须唯一匹配原入口的固定只读规则');
    return matches[0]; // Retain parameter, method and request body restrictions verbatim.
  });
  if(new Set(selected).size!==selected.length)throw Error('请勿重复选择登录接口');
  validateWebsiteReadEndpoints(selected);
  return structuredClone(selected);
}

function sameAccess(a,b) {
  const policy=e=>[e.projectId,e.tier,e.membersRead,e.ownerOpenIdsByProfile,
    e.queries?.investigate?.parameters,e.queries?.investigate?.maxRows,e.queries?.investigate?.timeoutMs];
  return same(policy(a),policy(b));
}

// Local maintenance only. The caller checks the encrypted vault and receives
// no credential values here. This never writes the live file or approves URLs.
export async function stageWebsiteApplication(config,review,hasCredential) {
  const {sourceEnvironmentId,sourceConfigHash,projectId,tier,baseUrl,loginReads}=review;
  const source=config.environments[sourceEnvironmentId],q=source?.queries?.investigate;
  if(source?.kind!=='website'||source.projectId!==projectId||source.tier!==tier||source.sharedReadBinding||
      sourceConfigHash!==fingerprint(source)||q?.mode!=='investigate'||q.reviewed!==true||q.browser!==true)
    throw Error('须选择同一项目及环境中已核验的网页入口');
  const root=websiteUrl(baseUrl);
  if(root!==baseUrl||canonicalWebsite(config,projectId,tier,root,{applicationRoot:false})!==root||
      canonicalWebsite(config,projectId,tier,source.baseUrl,{applicationRoot:false})!==source.baseUrl)
    throw Error('应用范围必须是经审核的规范地址');
  assertWebsiteAllowed(config,source,root,source.baseUrl);
  websiteNavigationTarget(root);
  websiteNavigationTarget(source.baseUrl,root,q.readEndpoints);
  if(await hasCredential(source.credentialRef)!==true)throw Error('来源入口尚无已核验的登录凭据');
  const readEndpoints=selectedReads(q.readEndpoints??[],loginReads);
  const environmentId=websiteKey(projectId,tier,root);
  const entry={projectId,tier,kind:'website',baseUrl:root,applicationRoot:true,applicationSession:'reviewed-root-v1',credentialRef:source.credentialRef,
    ownerOpenIdsByProfile:structuredClone(source.ownerOpenIdsByProfile),membersRead:source.membersRead,
    queries:{investigate:{mode:'investigate',reviewed:true,browser:true,description:'在已核验的应用中打开任务指定的只读页面',
      maxRows:q.maxRows,timeoutMs:q.timeoutMs,parameters:structuredClone(q.parameters),readEndpoints}}};
  const existing=config.environments[environmentId];
  if(existing&&!same(existing,entry))throw Error('已有应用入口配置不同，未覆盖');
  const base=new URL(root),prefix=base.pathname.replace(/\/$/,'');
  for(const [id,other] of Object.entries(config.environments)){
    if(other.kind!=='website'||other.projectId!==projectId||other.tier!==tier||id===environmentId)continue;
    const url=new URL(other.baseUrl);
    if(url.origin!==base.origin||!(url.pathname===prefix||url.pathname.startsWith(prefix+'/')))continue;
    if(other.applicationRoot||other.sharedReadBinding||!sameAccess(other,source)||other.loginNavigation||other.loginPreferences||
      (other.credentialRef!==source.credentialRef&&(await hasCredential(other.credentialRef))!==false))
      throw Error('应用内存在不同的登录身份或授权，请缩小应用路径或单独复核');
    if(id!==sourceEnvironmentId&&(other.queries.investigate.readEndpoints??[]).some(r=>!readEndpoints.some(x=>same(x,r))))
      throw Error('其他页面已有独立读取规则，未合并');
  }
  const next={...config,environments:{...config.environments,[environmentId]:entry}};
  if(websiteApplication(next,projectId,tier,source.baseUrl)?.environmentId!==environmentId)
    throw Error('来源入口与应用范围不一致');
  return {config:next,environmentId};
}

// A waiting plan is never rebound on a background poll. A maintainer must
// identify the original question and explicitly select its reviewed root.
export function rebindWaitingWebsite(config,environmentId,{job,question,projects},now=Date.now()){
  const old=job?.environmentAccess,root=config.environments[environmentId];
  if(job?.status!=='awaiting_clarification'||job.browserResumeClaim||job.result?.browserLoginRequired!==true||
      !question?.id||question.withdrawnAt||question.id!==job.questionId||question.senderId!==job.senderId||
      question.chatId!==job.chatId||question.profile!==job.originProfile||job.originProfile!==old?.approvalProfile||
      !root?.applicationRoot||old.kind!=='website'||old.queryId!=='investigate'||old.approvedBy!=='policy:read-only'||
      old.projectId!==job.projectId||old.tier!==root.tier||old.environmentId===environmentId)
    throw Error('原问题、提问身份或待登录状态不符');
  const previous=verifyApprovedPlan(config,old,Math.min(now,Date.parse(old.expiresAt)-1));
  if(previous.kind!=='website'||!sameAccess(previous,root)||!appReadAllowed(projects,job,root,root.queries.investigate))
    throw Error('应用授权与原任务不匹配');
  assertSourceRuntimeTier(projects.projects[job.projectId],job.sourceEnvironment,root.tier);
  const target=old.websiteTarget??previous.baseUrl;
  const next=planQuery(config,{environmentId:old.environmentId,queryId:old.queryId,parameters:old.parameters,
    websiteTarget:target},job.projectId,{profile:job.originProfile,senderId:job.senderId},now);
  if(next.environmentId!==environmentId||next.websiteTarget!==target||verifyApprovedPlan(config,next,now)!==root)
    throw Error('原网页目标未落入本次指定的应用');
  return next;
}
