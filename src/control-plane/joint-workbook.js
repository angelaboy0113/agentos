import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {stateView} from '../shared/state-view.js';
import {applicationActor} from '../shared/app-inquiry-scope.js';
import {reportEligible} from '../shared/report-acceptance.js';
import {reportFile} from '../shared/report-files.js';
import {deliveryHeld} from '../shared/delivery-retry.js';
import {currentUserQuestion} from '../shared/user-request-scope.js';
import {documentDirectory,writeVerifiedDocument} from '../shared/document-artifacts.js';
import {runWorkspace} from '../shared/report-workspace.js';
import {openValueSheets} from '../shared/workbook-values.js';
import {makeValueBook} from '../shared/verified-value-book.js';
import {isPrivate} from './private-cards.js';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const validHash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const pending=new Set(['queued','running']);
const active=e=>e&&!e.superseded&&!e.messageId;
const invalid=()=>{throw Object.assign(new Error('联合文件的受众、原始范围或已审文件发生改变'),{code:'DELIVERY_INTEGRITY'});};
const byQuestion=(s,id)=>s.jobs.findLast(j=>j.questionId===id);
const entryKey=(j,f)=>j.id+':'+f.id;

// A scheduling hint is not a grant. Only material already authorized AND
// independently approved for this exact public destination can be paired.
function route(context,state,j,q){
 const c=j?.inquiryCoordination,profile=j?.originProfile,projects=context.projects;
 if(!q||!j||!profile||!projects||j.taskIntent!=='analysis'||j.prd||j.archivedAt||j.nextJobId||!j.sourceEnvironment||
  applicationActor(j)||applicationActor(q)||isPrivate(state,j)||j.originChatType!=='group'||!j.senderId||j.senderId!==q.senderId||
  !q.messageId||!q.chatId||!q.feishuThreadId||!q.threadRootId||!q.replyInThread||q.withdrawnAt||q.archivedAt||
  q.chatId!==j.chatId||q.profile!==profile||q.projectId!==j.projectId||q.messageId!==j.originMessageId||
  j.replyToMessageId&&j.replyToMessageId!==q.messageId||j.questionId!==q.id||byQuestion(state,q.id)?.id!==j.id||
  c?.policy!=='same-message-split-by-system'||c.grantsShared!==false||c.messageId!==q.messageId||c.chatId!==q.chatId||
  !Array.isArray(c.members)||c.members.length<2||projects.retiredChatIds?.includes(q.chatId))return;
 const members=c.members.map(m=>[m.profile,m.projectId]).sort(([a],[b])=>String(a).localeCompare(String(b)));
 if(!members.some(([p,k])=>p===profile&&k===j.projectId)||new Set(members.map(m=>m[0])).size!==members.length||
    new Set(members.map(m=>m[1])).size!==members.length)return;
 for(const [p,k] of members){
  const agent=Object.values(context.agents?.agents??{}).find(a=>a.profile===p);
  if(!p||!k||!agent?.systemAssistant||agent.projectId!==k||agent.allowedChatIds&&!agent.allowedChatIds.includes(q.chatId)
    ||projects.chatProfileProjectMap?.[q.chatId]?.[p]!==k)return;
 }
 return {members,chat:q.chatId,thread:q.feishuThreadId,root:q.threadRootId,message:q.messageId,generation:q.generation,environment:j.sourceEnvironment};
}
function priorMessage(state,j,q,sourceHash){
 const matches=new Set();
 for(const {source:s} of j.attachments??[]){
  if(s?.kind!=='delivered-report'||s.uploadedCopy||s.projectId!==j.projectId||s.originProfile!==j.originProfile||
   !s.sourceJobId||s.chatId!==j.chatId||s.sourceEnvironment!==j.sourceEnvironment||s.report?.format!=='xlsx'||
   s.report.sha256!==sourceHash||s.sha256!==sourceHash)continue;
  let ancestor=state.questions[q.parentQuestionId];
  const seen=new Set();
  while(ancestor&&!seen.has(ancestor.id)&&ancestor.profile===q.profile&&ancestor.projectId===q.projectId&&ancestor.chatId===q.chatId&&
    ancestor.feishuThreadId===q.feishuThreadId&&!ancestor.withdrawnAt&&!ancestor.archivedAt&&ancestor.visibility!=='requester'){
   seen.add(ancestor.id);
   if(ancestor.id===s.questionId){
    const parent=state.jobs.find(r=>r.id===s.sourceJobId);
    if(!parent||parent.questionId!==ancestor.id||parent.projectId!==j.projectId||parent.chatId!==j.chatId||parent.originProfile!==q.profile||
     parent.archivedAt||isPrivate(state,parent)||!parent.reportFiles?.some(f=>f.id===s.report.id&&f.sha256===s.sha256&&f.verificationHash===s.report.verificationHash))break;
    for(const entry of Object.values(state.reportDeliveries??{})){
     const item=entry.publishedWorkbook??entry.item;
     if(entry.sourceJobId===parent.id&&entry.questionId===ancestor.id&&!entry.superseded&&!entry.destination?.privateRecipient&&
       entry.messageId&&entry.deliveredAt&&item?.id===s.report.id&&item.sha256===s.sha256&&item.verificationHash===s.report.verificationHash)matches.add(entry.messageId);
    }
    break;
   }
   ancestor=state.questions[ancestor.parentQuestionId];
  }
 }
 return matches.size===1?[...matches][0]:null;
}

function offer(context,state,j,q,item,separate){
 if(j?.status!=='completed'||item?.format!=='xlsx'||item.kind!=='document'||j.result?.outcome!=='ready'||
    j.result.handoffGate?.passed!==true||j.result.reportAssessment?.fileId!==item.id||j.result.reportAssessment?.decision!=='deliver'||
    j.result.reportAssessment?.coverage!=='complete'||j.reportReviews?.[item.id]?.status!=='accepted'||!reportEligible(j,item)||
    q?.generation!==item.questionGeneration||item.sourceJobId!==j.id||separate(currentUserQuestion(j))||
    !j.reportFiles?.some(f=>f.id===item.id&&f.sha256===item.sha256&&f.verificationHash===item.verificationHash))return;
 const ins=j.result.reportInspections?.find(x=>x.status==='verified'&&x.binding?.sourceJobId===j.id&&x.binding.fileId===item.id
  &&x.binding.sha256===item.sha256&&x.binding.verificationHash===item.verificationHash&&x.calculationAudit?.status==='passed');
 const lookup=ins?.contentAudit?.lookup;
 if(lookup?.version!==1||!validHash(lookup.scopeHash)||!validHash(lookup.sourceSha256)||!ins.contentAudit.actualCellsVerified)return;
 const dest=route(context,state,j,q);
 if(!dest)return;
 const prior=priorMessage(state,j,q,lookup.sourceSha256);
 if(!prior)return;
 return {dest,prior,scopeHash:lookup.scopeHash,sourceSha256:lookup.sourceSha256,keys:lookup.keys,links:lookup.links};
}
export function markLookup(context,state,j,q,entry,separate){
 if(entry.items||entry.partialDelivery||entry.destination?.privateRecipient||!j.inquiryCoordination)return;
 const offered=offer(context,state,j,q,entry.item,separate);
 if(offered)entry.lookupOffer=offered;
}

function decide(context,state,key,entry,separate){
 const expected=entry.lookupOffer,{dest}=expected;
 const me=state.jobs.find(j=>j.id===entry.sourceJobId),q=state.questions?.[entry.questionId];
 if(!isDeepStrictEqual(offer(context,state,me,q,entry.item,separate),expected))return 'stale';
 const keys=[];
 let waiting=false;
 for(const [profile,projectId] of dest.members){
  const questions=Object.values(state.questions).filter(x=>x.messageId===dest.message&&x.chatId===dest.chat&&x.profile===profile&&x.projectId===projectId);
  if(questions.length!==1)return 'solo';
  const peer=questions[0],job=byQuestion(state,peer.id);
  if(!isDeepStrictEqual(route(context,state,job,peer),dest)||priorMessage(state,job,peer,expected.sourceSha256)!==expected.prior)return 'solo';
  if(pending.has(job.status)){waiting=true;continue;}
  const eligible=job.reportFiles?.filter(f=>f.questionGeneration===peer.generation&&reportEligible(job,f))??[];
  if(eligible.length!==1||!isDeepStrictEqual(offer(context,state,job,peer,eligible[0],separate),expected))return 'solo';
  const otherKey=entryKey(job,eligible[0]),other=state.reportDeliveries[otherKey];
  if(!other){waiting=true;continue;}
  if(!active(other)||!isDeepStrictEqual(other.lookupOffer,expected)||other.destination?.privateRecipient||
    other.destination?.messageId!==dest.message||!other.destination.replyInThread||other.destination.profile!==profile||
    other.questionId!==peer.id||other.questionGeneration!==dest.generation||other.item.sha256!==eligible[0].sha256||
    other.item.verificationHash!==eligible[0].verificationHash||other.items?.length||other.partialDelivery)return 'solo';
  keys.push(otherKey);
 }
 return waiting?'wait':keys.includes(key)?keys:'stale';
}

// A single transaction chooses the same leader regardless of completion order.
// Queued peers can finish later. If one cannot contribute, the approved local
// workbook remains deliverable; no timer or forced re-query is introduced.
export async function settleLookups(context,separate){
 const change=state=>{
  const edits=[];
  for(const [key,e] of Object.entries(state.reportDeliveries??{})){
   if(!active(e)||!e.lookupOffer||e.jointKeys)continue;
   const plan=decide(context,state,key,e,separate);
   if(plan!=='wait')edits.push([key,plan]);
  }
  return edits;
 };
 if(!await stateView(context.store,s=>change(s).length))return false;
 await context.store.transact(state=>{
  for(const [key,plan] of change(state)){
   const entry=state.reportDeliveries[key];
   if(entry.jointKeys)continue;
   if(plan==='stale'){entry.superseded=true;continue;}
   if(plan==='solo'){delete entry.lookupOffer;entry.lookupSolo=true;continue;}
   for(const k of plan){
    const component=state.reportDeliveries[k];
    component.jointKeys=plan;
    delete component.resolveTitle;delete component.nameSuffix;
   }
  }
 });
 return true;
}
export const maySendLookup=(key,e)=>!e.lookupOffer||e.jointKeys?.[0]===key;
function members(context,state,key,entry,separate){
 const current=state.reportDeliveries?.[key];
 if(!active(current)||!current.jointKeys||current.jointKeys[0]!==key||!isDeepStrictEqual(current.jointKeys,entry.jointKeys)
  ||!isDeepStrictEqual(current.lookupOffer,entry.lookupOffer)||!isDeepStrictEqual(decide(context,state,key,current,separate),entry.jointKeys))invalid();
 return current.jointKeys.map(k=>{
  const e=state.reportDeliveries[k],j=state.jobs.find(j=>j.id===e.sourceJobId);
  if(!isDeepStrictEqual(e.jointKeys,current.jointKeys)||deliveryHeld('reportDeliveries',e))invalid();
  return {key:k,item:e.item,published:e.publishedWorkbook,job:{id:j.id,projectId:j.projectId,questionId:j.questionId,originProfile:j.originProfile,sourceEnvironment:j.sourceEnvironment}};
 });
}
export async function checkJoint(context,key,entry,separate){
 if(entry.jointKeys)await stateView(context.store,s=>members(context,s,key,entry,separate));
}

async function alignedPlans(files){
 const plans=[];
 for(const [index,name] of ['对象核对','原表关联'].entries()){
  const streams=files.map(f=>f.reader.rows(name));
  let first;
  try{first=await Promise.all(streams.map(s=>s.next()));}
  finally{await Promise.all(streams.map(s=>s.return()));}
  const widths=files.map(f=>f.reader.select(name).anchorColumns);
  const fixed=index?3:2;
  const prefix=first[0].value.slice(0,fixed);
  const columns=new Map();
  // Context headers come from the same verified source worksheet. Union by
  // exact name only; require the same value for each shared cell, including nulls.
  const projection=first.map(({value},i)=>{
   const n=widths[i];
   if(!Number.isSafeInteger(n)||n<fixed||!index&&n!==fixed||value.length<=n||
      !isDeepStrictEqual(value.slice(0,fixed),prefix))invalid();
   return value.slice(fixed,n).map(h=>{
    if(!h.startsWith('原表 · '))invalid();
    if(!columns.has(h))columns.set(h,columns.size);
    return columns.get(h);
   });
  });
  const headers=[...prefix,...columns.keys(),...files.flatMap((f,i)=>first[i].value.slice(widths[i]).map(h=>f.job.projectId+' · '+h))];
  plans.push({name,headers,anchorColumns:fixed+columns.size,async *rows(){
   const readers=files.map(f=>f.reader.rows(name));
   try{
    for(const reader of readers)await reader.next();
    let count=0;
    for(;;){
     const rows=await Promise.all(readers.map(r=>r.next()));
     if(rows.every(r=>r.done))break;
     if(rows.some(r=>r.done))invalid();
     const common=rows[0].value.slice(0,fixed),values=new Array(columns.size);
     for(const [i,r] of rows.entries()){
      if(!isDeepStrictEqual(r.value.slice(0,fixed),common))invalid();
      for(const [j,k] of projection[i].entries()){
       const value=r.value[fixed+j];
       if(values[k]!==undefined&&values[k]!==value)invalid();
       values[k]=value;
      }
     }
     count++;
     yield [...common,...values,...rows.flatMap((r,i)=>r.value.slice(widths[i]))];
    }
    if(count!==files[0].reader.select(name).rowCount)invalid();
   }finally{await Promise.all(readers.map(r=>r.return()));}
  }});
 }
 return plans;
}

export async function prepareJoint(context,key,entry,separate){
 const {dataDir}=context.config;
 const group=await stateView(context.store,s=>members(context,s,key,entry,separate));
 if(group.every(f=>f.published)){
  for(const f of group){
   await reportFile(dataDir,f.job.id,f.published,{includeContent:false});
   if(f.published.sha256!==group[0].published.sha256)invalid();
  }
  return group[0].published;
 }
 if(group.some(f=>f.published))invalid();
 const check=()=>checkJoint(context,key,entry,separate);
 return runWorkspace({dataDir,operation:'joint-workbook',external:true,check},async()=>{
  const files=[];
  for(const member of group){
   const source=await reportFile(dataDir,member.job.id,member.item,{includeReceipt:true});
   const {binding,lookupWorkbook,contentAudit}=source.receipt;
   if(lookupWorkbook?.version!==1||contentAudit?.lookup?.scopeHash!==entry.lookupOffer.scopeHash||
    contentAudit.lookup.sourceSha256!==entry.lookupOffer.sourceSha256||contentAudit.lookup.keys!==entry.lookupOffer.keys||
    contentAudit.lookup.links!==entry.lookupOffer.links||binding.projectId!==member.job.projectId||binding.profile!==member.job.originProfile||
    binding.questionId!==member.job.questionId||binding.sourceEnvironment!==member.job.sourceEnvironment||
    contentAudit.actualCellsVerified!==true||contentAudit.worksheets?.length!==2)invalid();
   files.push({...member,reader:await openValueSheets(source)});
  }
  const plans=await alignedPlans(files);
  const {bytes,contentAudit}=await makeValueBook(await documentDirectory(dataDir,group[0].job.id),plans);
  const checks=group.map(f=>({projectId:f.job.projectId,digest:f.item.sha256}));
  const copies=[];
  await check();
  for(const f of group){
   copies.push(await writeVerifiedDocument(await documentDirectory(dataDir,f.job.id),f.job,
    {format:'xlsx',title:entry.displayStem,purpose:'同一公开话题中各系统分别通过验收的结果，按原表行号、项次和对象编码核对。'},
    bytes,contentAudit,{publicComparison:{version:1,scopeHash:entry.lookupOffer.scopeHash,sourceDigest:f.item.sha256,contributors:checks,orderedDigest:hash(checks)}}));
  }
  await context.store.transact(s=>{
   const current=members(context,s,key,entry,separate);
   if(current.some(f=>f.published))invalid();
   for(const [i,f] of current.entries())s.reportDeliveries[f.key].publishedWorkbook=copies[i];
  });
  return copies[0];
 });
}
export function recordJointReceipt(state,key,entry){
 if(!entry.jointKeys)return;
 // Even if a withdrawal races the transport, keep the actual public receipt
 // and never issue a second send. Current visibility still governs follow-up.
 const leader=state.reportDeliveries[key];
 if(!leader?.messageId||!isDeepStrictEqual(leader.jointKeys,entry.jointKeys))invalid();
 for(const k of leader.jointKeys){
  const e=state.reportDeliveries[k],job=state.jobs.find(j=>j.id===e?.sourceJobId);
  if(!job||!e?.publishedWorkbook||!isDeepStrictEqual(e.jointKeys,entry.jointKeys)||e.publishedWorkbook.sha256!==leader.publishedWorkbook.sha256)invalid();
  if(k!==key)Object.assign(e,{messageId:leader.messageId,messageIds:leader.messageIds,deliveredAt:leader.deliveredAt,
    partCount:leader.partCount,parts:structuredClone(leader.parts),sharedOriginal:true,sentBy:leader.destination.profile,failures:0,retryAt:0});
  const f=e.publishedWorkbook;
  if(!job.reportFiles.some(x=>x.id===f.id))job.reportFiles.push({...f,sourceJobId:job.id,questionGeneration:e.questionGeneration});
  job.reportReviews[f.id]={status:'delivery_copy',verificationHash:f.verificationHash,at:e.deliveredAt};
 }
}


// Project an error state without giving the follower a second delivery job.
// The leader alone owns the upload, retry policy and idempotency key.
export function reflectLookupFailure(state,key,entry){
 const leader=state.reportDeliveries?.[key];
 if(!leader||!entry.jointKeys&&!entry.lookupSolo)return;
 const value=deliveryHeld('reportDeliveries',leader)?'attention':'retry';
 for(const k of entry.jointKeys??[key]){
  const peer=state.reportDeliveries[k];
  if(active(peer)&&isDeepStrictEqual(peer.jointKeys,entry.jointKeys))peer.lookupIssue=value;
 }
}

export async function refreshLookupCards(context,key,entry,{ordinary=false}={}){
 if(!context.cards?.enabled||!ordinary&&!entry.jointKeys&&!entry.lookupSolo)return;
 const ids=await stateView(context.store,s=>(entry.jointKeys??[key]).flatMap(k=>{
  const e=s.reportDeliveries?.[k],q=s.questions?.[e?.questionId];
  if(!e||e.superseded||!q||q.generation!==e.questionGeneration||q.withdrawnAt||q.archivedAt||
     !s.cardMessages?.['question:'+q.id]?.messageId||byQuestion(s,q.id)?.id!==(e.dispatchJobId??e.sourceJobId))return [];
  return [q.id];
 }));
 const {publishQuestion}=await import('./questions.js');
 for(const id of ids)await publishQuestion(context,id);
}
