import {websiteExcluded} from '../shared/website-exclusions.js';
import {createHash} from 'node:crypto';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {stateView} from '../shared/state-view.js';
import {websiteBrowserSessionKey} from '../shared/website-policy.js';
import {isEnvironmentOwner,loadEnvironments} from '../shared/environment-access.js';
import {messageIdOf} from './live-cards.js';

const AUTO_REPLACEMENTS=2;
// Older pending entries reserved an automatic replacement before upload.
// Only an actual receipt consumes the budget, including across restarts.
function unconfirmedLegacy(v){
 return v?.pendingReplacement===undefined&&v?.replacements>0&&!v.messageId&&!v.sentAt;
}
function delivered(v){
 return (v?.replacements??0)-(unconfirmedLegacy(v)?1:0);
}
function pendingReplacement(v){
 return v?.pendingReplacement===true||unconfirmedLegacy(v);
}
function waitingForLogin(s,j){
 const q=s.questions?.[j?.questionId];
 return j?.status==='awaiting_clarification'&&j.result?.browserLoginRequired===true&&!j.nextJobId&&!q?.withdrawnAt&&!q?.archivedAt;
}

// Operator-only authentication outbox. No QR bytes, URL, cookie or token in state/model/group cards.
export class RemoteLoginQr {
 constructor(context,{now=()=>Date.now(),load=loadEnvironments}={}){this.context=context;this.now=now;this.load=load;this.workers=new Map();this.nextCheck=new Map();this.closed=false;}
 binding(job,e){
  const profile=job.originProfile,owner=this.context.projects.humanIdentities?.groupOwner?.[profile];
  if(e.loginNavigation?.remoteQr!==true||e.loginNavigation.interactive!==true||!profile||!owner||!(this.context.projects.ownerOpenIdsByProfile?.[profile]??[]).includes(owner)||!isEnvironmentOwner(e,{profile,senderId:owner}))return null;
  const session=websiteBrowserSessionKey(e);
  return {profile,owner,session,key:createHash('sha256').update(JSON.stringify([profile,owner,session,e.baseUrl,e.credentialRef])).digest('hex')};
 }
 async observe(job,e,status){
  const b=this.binding(job,e);if(!b||this.closed)return;
  if(this.workers.has(b.key))return this.workers.get(b.key);
  const work=this.update(job,e,status,b).finally(()=>{if(this.workers.get(b.key)===work)this.workers.delete(b.key);});this.workers.set(b.key,work);return work;
 }
 async valid(job,e,b){
  if(this.closed||websiteExcluded(await this.load(),e,e.baseUrl,job.environmentAccess?.websiteTarget))return false;
  return stateView(this.context.store,s=>{
   const current=s.jobs?.find(j=>j.id===job.id);
   return waitingForLogin(s,current)&&current.environmentAccess?.scopeHash===job.environmentAccess?.scopeHash
    &&current.environmentAccess?.environmentId===job.environmentAccess?.environmentId
    &&current.originProfile===b.profile&&current.projectId===e.projectId;
  });
 }
 async retire(entry){
  if(entry?.messageId&&!entry.retiredAt)await this.context.feishu.cardRequest('DELETE','/open-apis/im/v1/messages/'+encodeURIComponent(entry.messageId),{},{profile:entry.profile});
 }
 async mark(entry,state){
  if(!entry||entry.state===state)return;
  await this.context.store.transact(s=>{
   const v=s.remoteLoginQr?.[entry.key];
   if(v?.generation===entry.generation){v.state=state;v.retirePending=!!v.messageId&&!v.retiredAt;}
  });
  if(entry.messageId&&!entry.retiredAt)await this.sweep();
 }
 async update(job,e,status,b,{manual=false,command}={}){
  if(!await this.valid(job,e,b))return;
  const read=()=>stateView(this.context.store,s=>s.remoteLoginQr?.[b.key]);
  let entry=await read();
  const same=entry?.jobId===job.id;
  // A second task sharing this browser must not invalidate the active task's code.
  if(entry&&!same&&await stateView(this.context.store,s=>waitingForLogin(s,s.jobs?.find(j=>j.id===entry.jobId))))return;
  if(command&&entry?.command===command)return;
  if(status.pageReady&&!status.loginRequired){await this.mark(entry,'authenticated');return;}
  if(status.verificationScanned||status.passwordChangeRequired||status.rateLimited||status.credentialRejected)return;
  if(!manual&&(!status.loginRequired||!status.verificationRequired))return;
  if(!manual&&same&&entry.retryAt>this.now()&&!status.verificationExpired)return;
  const expired=status.verificationExpired===true;
  if(!manual&&same&&entry.state==='sent'&&!expired&&(this.nextCheck.get(b.key)??0)>this.now())return;
  const browser=this.context.websiteBrowser;
  try{
   if(expired||manual){
    // A poll may race with a scan or a redirect. Check the same live tab again.
    const latest=await browser.loginStatusFor?.(job,e);
    if(latest?.pageReady&&!latest.loginRequired){await this.mark(entry,'authenticated');return;}
    if(latest?.verificationScanned||latest?.passwordChangeRequired||latest?.rateLimited||latest?.credentialRejected)return;
    if(same&&(expired||manual&&entry.state==='sent')){
     await this.mark(entry,'expired');entry=await read();
    }
    if(!manual&&same&&(delivered(entry)>=AUTO_REPLACEMENTS||entry.nextRefreshAt>this.now()||entry.retryAt>this.now()))return;
    if(!browser.refreshLoginQr||!await this.valid(job,e,b))return;
    // Persist the throttle before the click. A slow repaint or restart cannot
    // trigger repeated navigation while the provider prepares a new image.
    await this.context.store.transact(s=>{
     s.remoteLoginQr??={};
     let v=s.remoteLoginQr[b.key];
     if(!v||v.jobId!==job.id){
      if(v?.messageId&&!v.retiredAt){
       s.remoteLoginQrRetirements??={};
       s.remoteLoginQrRetirements[b.key+':'+v.generation]={profile:v.profile,messageId:v.messageId};
      }
      v=s.remoteLoginQr[b.key]={...b,jobId:job.id,environmentId:job.environmentAccess.environmentId,generation:v?.generation??0,state:'expired'};
     }
     v.nextRefreshAt=this.now()+30000;
     if(manual){v.refreshRequested=true;v.pendingReplacement=false;v.replacements=0;delete v.retryAt;if(command)v.command=command;}
    });
    entry=await read();
    if(!await this.valid(job,e,b))return;
    const next=await browser.refreshLoginQr(job,e,{automatic:!manual})??await browser.loginStatusFor?.(job,e);
    if(next?.pageReady&&!next.loginRequired){await this.mark(entry,'authenticated');return;}
    if(!next?.verificationRequired||!next.loginRequired||next.verificationExpired||next.verificationScanned)return;
   }
   const requested=manual||entry?.jobId===job.id&&entry.refreshRequested;
   const replacing=same&&(pendingReplacement(entry)||!!entry.messageId&&['sent','expired'].includes(entry.state));
   if(replacing&&!requested&&entry.state==='expired'&&delivered(entry)>=AUTO_REPLACEMENTS)return;
   this.nextCheck.set(b.key,this.now()+7000);
   const image=await browser.captureLoginQr(job,e);
   if(!image||!await this.valid(job,e,b))return;
   const identical=entry?.sha256===image.sha256;
   // Neither an expiry overlay disappearing nor a click proves the pixels changed.
   if(identical&&same&&entry.state!=='pending')return;
   // A transient paint must never revoke a valid image. Recheck before
   // retiring the previous receipt, not just before uploading its successor.
   if(same&&entry.state==='sent'&&!identical){
    const confirm=await browser.captureLoginQr(job,e);
    if(!confirm||confirm.sha256!==image.sha256||!await this.valid(job,e,b))return;
   }
   if(replacing&&!requested&&delivered(entry)>=AUTO_REPLACEMENTS){
    await this.mark(entry,'expired');return;
   }
   if(!same||!identical||entry.state!=='pending'){
    if(entry?.messageId&&!entry.retiredAt){
     await this.mark(entry,'expired');entry=await read();
    }
    const old=entry;
    entry={...b,jobId:job.id,environmentId:job.environmentAccess.environmentId,sha256:image.sha256,
     generation:(old?.generation??0)+1,state:'pending',createdAt:new Date(this.now()).toISOString(),
     replacements:requested||!same?0:delivered(old),pendingReplacement:!requested&&replacing,
     ...(command?{command}:same&&old.command?{command:old.command}:{}),
     ...(same&&old.noticeMessageId&&!requested?{noticeMessageId:old.noticeMessageId}:{})};
    await this.context.store.transact(s=>{
     s.remoteLoginQr??={};
     const current=s.remoteLoginQr[b.key];
     if(current?.retirePending&&current.messageId&&!current.retiredAt){
      s.remoteLoginQrRetirements??={};
      s.remoteLoginQrRetirements[b.key+':'+current.generation]={profile:current.profile,messageId:current.messageId};
     }
     s.remoteLoginQr[b.key]=entry;
    });
   }
   const uuid=createHash('sha256').update('login-qr:'+b.key+':'+entry.generation).digest('hex').slice(0,32);
   if(!entry.noticeMessageId){
    if(!await this.valid(job,e,b))return;
    const text=`【任务网页登录】${e.projectId} / ${e.tier} 请扫本私聊最新一张二维码，在手机上确认后原任务会自动继续。过期会自动补发，连续补发两次后暂停，随时可回复“刷新扫码”再取新码。无需发送密码。`;
    const receipt=await this.context.feishu.cardRequest('POST','/open-apis/im/v1/messages',{receive_id:b.owner,msg_type:'text',content:JSON.stringify({text}),uuid:uuid+'-note'},{profile:b.profile,params:{receive_id_type:'open_id'}});
    const id=messageIdOf(receipt);if(!id)throw Error('Private QR notice receipt missing');
    await this.context.store.transact(s=>{s.remoteLoginQr[b.key].noticeMessageId=id;});
   }
   const dir=path.join(this.context.config.dataDir,'private-login-qr');await mkdir(dir,{recursive:true,mode:0o700});
   const file=path.join(dir,b.key+'-'+entry.generation+'.png');
   try{
    // Revalidate after the potentially slow text delivery and state commits.
    const current=await browser.captureLoginQr(job,e);
    if(!current||current.sha256!==image.sha256)return;
    await writeFile(file,current.buffer,{mode:0o600});
    if(!await this.valid(job,e,b))return;
    const sent=await this.context.feishu.replyImage(null,file,{profile:b.profile,privateRecipient:b.owner,idempotencyKey:uuid});
    const id=messageIdOf(sent);if(!id)throw Error('Private QR image receipt missing');
    await this.context.store.transact(s=>{
     const v=s.remoteLoginQr[b.key];
     if(v.generation!==entry.generation||v.state!=='pending')return;
     v.replacements=delivered(v)+(pendingReplacement(v)?1:0);
     delete v.pendingReplacement;
     v.messageId=id;v.state='sent';v.sentAt=new Date(this.now()).toISOString();
     delete v.refreshRequested;delete v.retryAt;delete v.error;
    });
    if(!await this.valid(job,e,b))await this.sweep();
   }finally{await rm(file,{force:true});if(this.context.feishu.cwd)await rm(path.join(this.context.feishu.cwd,'images',path.basename(file)),{force:true});}
  }catch{
   await this.context.store.transact(s=>{const v=s.remoteLoginQr?.[b.key];if(v?.jobId===job.id){v.retryAt=this.now()+15000;v.error='PRIVATE_QR_DELIVERY_UNAVAILABLE';}});
  }
 }
 async sweep(){
  if(this.sweeping)return this.sweeping;
  this.sweeping=this.cleanup().finally(()=>{this.sweeping=null;});
  return this.sweeping;
 }
 async cleanup(){
  const old=await stateView(this.context.store,s=>Object.entries(s.remoteLoginQrRetirements??{}));
  for(const [id,v] of old)try{
   await this.retire(v);
   await this.context.store.transact(s=>{if(s.remoteLoginQrRetirements?.[id]?.messageId===v.messageId)delete s.remoteLoginQrRetirements[id];});
  }catch{/* Retry this old receipt without touching the replacement. */}
  const entries=await stateView(this.context.store,s=>Object.entries(s.remoteLoginQr??{}).filter(([,e])=>e.retirePending||e.state==='sent'&&!waitingForLogin(s,s.jobs?.find(j=>j.id===e.jobId))));
  for(const[key,entry]of entries){try{await this.retire(entry);await this.context.store.transact(s=>{const v=s.remoteLoginQr?.[key];if(v?.generation===entry.generation){v.state=v.state==='sent'?'closed':v.state;v.retirePending=false;v.retiredAt=new Date(this.now()).toISOString();}});}catch{/* Keep the exact private receipt for the next cleanup attempt. */}}
 }
 async close(){this.closed=true;await Promise.allSettled([...this.workers.values()]);}
 async handle(event){
  if(this.closed||event.chat_type!=='p2p'||!['text',undefined].includes(event.message_type)||!['user',undefined].includes(event.sender_type)||String(event.content??'').trim()!=='刷新扫码')return null;
  const profile=event.agent_profile,owner=this.context.projects.humanIdentities?.groupOwner?.[profile];
  if(!owner||event.sender_id!==owner)return null;
  const cfg=await this.load(),jobs=await stateView(this.context.store,s=>(s.jobs??[]).filter(j=>j.originProfile===profile&&waitingForLogin(s,j)));
  const messageId=event.message_id??event.id;
  const command=messageId?createHash('sha256').update(String(messageId)).digest('hex'):null;
  const handled=new Set();
  for(const job of jobs){const e=cfg.environments[job.environmentAccess?.environmentId],b=e&&!websiteExcluded(cfg,e,e.baseUrl,job.environmentAccess?.websiteTarget)&&this.binding(job,e);if(!b||handled.has(b.key))continue;
   const ownerJob=await stateView(this.context.store,s=>s.remoteLoginQr?.[b.key]?.jobId);
   if(ownerJob&&ownerJob!==job.id&&jobs.some(other=>other.id===ownerJob))continue;
   handled.add(b.key);
   const previous=this.workers.get(b.key)??Promise.resolve();
   const work=previous.then(async()=>{
    if(!await this.valid(job,e,b))return;
    const status=await this.context.websiteBrowser.loginStatusFor(job,e);
    await this.update(job,e,status,b,{manual:true,command});
   }).finally(()=>{if(this.workers.get(b.key)===work)this.workers.delete(b.key);});
   this.workers.set(b.key,work);await work;
  }
  return {remoteLoginQr:true};
 }
}
