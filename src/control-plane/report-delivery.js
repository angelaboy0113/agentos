import {markLookup,settleLookups,maySendLookup,checkJoint,prepareJoint,recordJointReceipt,reflectLookupFailure,refreshLookupCards} from './joint-workbook.js';
import {applicationActor} from "../shared/app-inquiry-scope.js";
import{deliveryHeld,deliveryFailure,deliveryFingerprint}from'../shared/delivery-retry.js';
import {inspectReport} from '../shared/report-inspection.js';
import {FEISHU_FILE_PART_BYTES,prepareReportAttachment,prepareReportParts,explicitReportStem,reportDisplayStem,verifiedReportStem,summaryReportStem} from '../shared/report-parts.js';
import {hashFile} from '../shared/file-digest.js';
import {stateView,questionStateView} from '../shared/state-view.js';
import {privateRecipient} from './private-cards.js';
import {reportEligible,recordReportReview} from '../shared/report-acceptance.js';
import {createHash} from 'node:crypto';
import {reportDeliveryItems,reportFile} from '../shared/report-files.js';
import {resolveProjectId} from '../shared/project-scope.js';
import {messageIdOf} from './live-cards.js';
import {currentUserQuestion} from '../shared/user-request-scope.js';
// Use only the exact delivered source of this verified aggregation. Do not
// pick the last attachment from the chat or a file with a similar name.
function summaryParentStem(state,entry,summary){
 const source=summary.sourceFile;
 if(!source?.id||!source.verificationHash||!summary.sourceJobId)return '';
 const job=state.jobs.find(j=>j.id===entry.sourceJobId);
 const bound=job?.attachments?.some(({source:a})=>a?.kind==='delivered-report'&&
  a.sourceJobId===summary.sourceJobId&&a.report?.id===source.id&&a.sha256===source.sha256&&
  a.report.verificationHash===source.verificationHash&&a.projectId===job.projectId&&
  a.originProfile===job.originProfile&&a.chatId===job.chatId);
 if(!bound)return '';
 const previous=state.reportDeliveries[summary.sourceJobId+':'+source.id];
 if(previous?.messageId&&!previous.superseded&&previous.sourceJobId===summary.sourceJobId&&
    previous.item?.sha256===source.sha256&&previous.item.verificationHash===source.verificationHash&&
    previous.destination?.profile===job.originProfile&&!previous.destination.privateRecipient)
  return previous.displayStem;
 return source.title;
}
// Reports are per-question business artifacts, never shared knowledge or a public download URL.
export class ReportDelivery {
 constructor(context){this.context=context;this.workers=new Map();this.closed=false;}
 async enqueue(job){
  if(!job||applicationActor(job)||job.prd||job.nextJobId||job.status!=='completed'||!reportDeliveryReady(job))return;
  if(!await stateView(this.context.store,s=>s.jobs.some(j=>(job.questionId?j.questionId===job.questionId:j.id===job.id)&&j.reportFiles?.length)))return;
  await this.context.store.transact(state=>{
   const current=state.jobs.find(j=>j.id===job.id);if(current?.status!=='completed'||!reportDeliveryReady(current))return;
   const q=state.questions?.[job.questionId];
   if(q?.withdrawnAt)return false;
   if(q&&state.jobs.filter(j=>j.questionId===job.questionId).at(-1)?.id!==job.id)return;
   const jobs=job.questionId?state.jobs.filter(j=>j.questionId===job.questionId):[current];
   state.reportDeliveries??={};
   // Default to the latest accepted file; an explicitly reviewed set delivers every component.
   const candidates=jobs.flatMap(source=>(source.reportFiles??[]).filter(item=>reportEligible(current.reportReviews?current:source,item)).map(item=>({source:state.jobs.find(j=>j.id===item.sourceJobId)??source,item})));
   const eligible=candidates.filter(({item})=>!q||item.questionGeneration===q.generation);
   const manifest=(current.result?.outcome==='partial'?current.reportPartialDeliverySet:current.reportDeliverySet)?.files;
   const selectedReports=manifest?.length ? manifest.map(m=>eligible.find(({item})=>item.id===m.fileId&&item.verificationHash===m.verificationHash)).filter(Boolean) : eligible.slice(-1);
   if(manifest?.length && selectedReports.length!==manifest.length)return;
   const online=q?.sequenceDocument;
   const onlineArtifact=['prd_revision','source_revision','narrative'].includes(online?.kind)&&online.jobId===current.id&&online.generation===q.generation
    ?online.artifactId:null;
   const selected=[...new Map([...selectedReports,...eligible.filter(x=>x.item.kind==='document')].map(x=>[x.item.id,x])).values()]
    .filter(({item})=>item.id!==onlineArtifact);
   const messageId=q?.messageId??current.originMessageId??current.replyToMessageId;
   if(!messageId||!selected.length&&!onlineArtifact)return;
   const scope=entry=>job.questionId?entry.questionId===job.questionId&&entry.questionGeneration===q?.generation:entry.sourceJobId===job.id;
   const entries=Object.entries(state.reportDeliveries).filter(([,entry])=>scope(entry)&&!entry.superseded);
   const selectedItems=selected.map(({source,item})=>({sourceJobId:source.id,item}));
   const matches=(a,b)=>a.sourceJobId===b.sourceJobId&&a.item.id===b.item.id&&a.item.verificationHash===b.item.verificationHash;
   // Do not replay a previously attempted legacy send under a different name or payload.
   const retained=entries.filter(([,e])=>e.messageId||e.parts?.some(p=>p.messageId)||!e.displayStem&&(e.failures||e.deliveryRetry));
   const remaining=selectedItems.filter(i=>!retained.some(([,e])=>reportDeliveryItems(e).some(old=>matches(i,old))));
   const latestTurn=state.conversations?.find(t=>t.id===q?.latestTurnId);
   const latest=latestTurn?.content??currentUserQuestion(current);
   const separate=explicitSeparateReports(latest);
   const groups=separate?remaining.map(item=>[item]):remaining.length?[remaining]:[];
   const keys=new Set();
   for(const items of groups){
    const [first]=items;
    const key=items.length===1?first.sourceJobId+':'+first.item.id:current.id+':bundle:'+createHash('sha256').update(JSON.stringify(items.map(i=>[i.sourceJobId,i.item.id,i.item.verificationHash]))).digest('hex').slice(0,24);
    keys.add(key);
    const previous=state.reportDeliveries[key];
    if(previous&&(previous.displayStem&&!previous.superseded||retained.some(([k])=>k===key)))continue;
    const stem=reportDisplayStem(latest,current.originalQuestion??currentUserQuestion(current),first.item.title);
    const suffix=separate&&selectedItems.length>1?' - '+(selectedItems.findIndex(item=>matches(item,first))+1):'';
    const displayStem=stem+suffix;
    const resolveTitle=items.length===1&&!explicitReportStem(latest);
    state.reportDeliveries[key]={...first,...(items.length>1?{items}:{}),displayStem,...(resolveTitle?{resolveTitle:true,nameSuffix:suffix}:{}),
     dispatchJobId:current.id,...(q&&items.every(({item})=>item.kind!=='document')&&(items.length>1||items.some(({item})=>item.bytes>=FEISHU_FILE_PART_BYTES))?{deliveryProgress:true}:{}),
     questionId:job.questionId,questionGeneration:q?.generation,partialDelivery:current.result?.outcome==='partial',
     destination:{messageId,privateRecipient:privateRecipient(state,current),profile:q?.profile??current.originProfile??current.agentProfile,replyInThread:q?.replyInThread??current.originReplyInThread??false},createdAt:new Date().toISOString()};
    if(q&&!separate&&items.length===1)markLookup(this.context,state,current,q,state.reportDeliveries[key],explicitSeparateReports);
   }
   for(const [oldKey,e] of entries)if(!keys.has(oldKey)&&!retained.some(([k])=>k===oldKey))e.superseded=true;
  });
  await this.retry(undefined,job);
 }
 async recoverDocumentReviews(){
  const candidates=await stateView(this.context.store,s=>s.jobs.filter(j=>recoverableDocumentReview(j,s)&&reviewRouteCurrent(this.context,j,s)).map(j=>({id:j.id,projectId:j.projectId,questionId:j.questionId,reportFiles:j.reportFiles.filter(f=>j.result.reportAssessment.deliverables.some(d=>d.fileId===f.id)),fingerprint:reviewFingerprint(j),generation:s.questions?.[j.questionId]?.generation})));
  for(const candidate of candidates){
   if(this.closed)return;
   try{
    const inspections=await Promise.all(candidate.reportFiles.map(f=>inspectReport(this.context.config.dataDir,candidate,{fileId:f.id})));
    await this.context.store.transact(state=>{
     const current=state.jobs.find(j=>j.id===candidate.id);
     if(!recoverableDocumentReview(current,state)||!reviewRouteCurrent(this.context,current,state)||reviewFingerprint(current)!==candidate.fingerprint||state.questions?.[current.questionId]?.generation!==candidate.generation)return;
     const reviewed={...current,reportEvidence:undefined,reportReviews:structuredClone(current.reportReviews)};
     recordReportReview(reviewed,{...current.result,reportInspections:inspections});
     const files=reviewed.reportPartialDeliverySet?.files;
     if(!files?.length||!files.every(f=>reviewed.reportReviews[f.fileId]?.status==='accepted_partial'))return;
     current.reportReviews=reviewed.reportReviews;current.reportPartialDeliverySet=reviewed.reportPartialDeliverySet;
     current.documentReviewRecovery={policy:'verified-persisted-document-review-v1',at:new Date().toISOString(),resultHash:candidate.fingerprint,files:files.map(f=>({fileId:f.fileId,verificationHash:f.verificationHash})),businessResultUnchanged:true};
    });
   }catch{/* Missing/tampered files remain unaccepted; never requery business or invent a receipt. */}
  }
 }
 async recover(){
  await this.recoverDocumentReviews();
  const latestIds=await stateView(this.context.store,s=>[...new Set(s.jobs.filter(j=>j.reportFiles?.length).map(j=>j.questionId))].map(id=>s.jobs.filter(j=>j.questionId===id).at(-1)?.id).filter(Boolean));
  for(const id of latestIds){const latest=await stateView(this.context.store,s=>s.jobs.find(j=>j.id===id));if(latest)await this.enqueue(latest);}
 }
 async retry(snapshot,requester){
  if(this.closed||typeof this.context.feishu.replyFile!=='function')return;
  if(await settleLookups(this.context,explicitSeparateReports))snapshot=null;
  const state=snapshot??await stateView(this.context.store,s=>{const entries=Object.entries(s.reportDeliveries??{}).filter(([,e])=>!deliveryHeld('reportDeliveries',e)&&!e.messageId&&!e.superseded);const ids=new Set(entries.map(([,e])=>e.questionId));return {reportDeliveries:Object.fromEntries(entries),jobs:entries.length?(s.jobs??[]).filter(j=>ids.has(j.questionId)||entries.some(([,e])=>e.sourceJobId===j.id)):[],questions:s.questions};});
  for(const [key,entry] of Object.entries(state.reportDeliveries??{}))if(maySendLookup(key,entry)&&!deliveryHeld('reportDeliveries',entry)&&!entry.messageId&&!entry.superseded&&Date.now()>=(entry.retryAt??0)&&!this.workers.has(key)){
   if(!deliveryEligible(state,entry)){await this.context.store.transact(s=>{s.reportDeliveries[key].superseded=true;});continue;}
   if(entry.questionId&&state.questions?.[entry.questionId]?.generation!==entry.questionGeneration){await this.context.store.transact(s=>{s.reportDeliveries[key].superseded=true;});continue;}
   const work=this.deliver(key,entry);this.workers.set(key,work);work.finally(()=>this.workers.delete(key)).catch(()=>{});
  }
  // A terminal notification waits only for its own question. Scheduled drains and shutdown still await all work.
  const waiting=requester?Object.entries(state.reportDeliveries??{})
   .filter(([,e])=>requester.questionId?e.questionId===requester.questionId&&(e.dispatchJobId??requester.id)===requester.id:e.sourceJobId===requester.id)
   .map(([key,e])=>this.workers.get(e.jointKeys?.[0]??key)).filter(Boolean):[...this.workers.values()];
  await Promise.allSettled(waiting);
 }
 async deliver(key,entry){
  if(deliveryHeld('reportDeliveries',entry))return;
  const ordinary=!entry.lookupOffer&&!entry.lookupSolo&&!entry.jointKeys;
  let refresh=ordinary&&Boolean(entry.deliveryProgress||entry.failures||entry.deliveryRetry);
  try{
   if(refresh&&entry.deliveryProgress&&!entry.failures)void refreshLookupCards(this.context,key,entry,{ordinary:true}).catch(()=>console.error('[report] progress refresh incomplete'));
   const jointFile=entry.jointKeys?await prepareJoint(this.context,key,entry,explicitSeparateReports):null;
   const components=jointFile?[{sourceJobId:entry.sourceJobId,item:jointFile}]:reportDeliveryItems(entry);
   if(components.some(({item})=>!/^[a-f0-9]{64}$/.test(item.verificationHash??''))){await this.context.store.transact(state=>Object.assign(state.reportDeliveries[key],{superseded:true,error:'旧文件无最终核验记录，保留本地，不自动发送'}));return;}
   const files=[];let summaryReceipt;
   for(const {sourceJobId,item} of components){
    const {file,receipt}=await reportFile(this.context.config.dataDir,sourceJobId,item,{includeContent:false,includeReceipt:true});
    const title=receipt.file?.title??item.title;
    if(entry.resolveTitle&&components.length===1&&receipt.deliveredSummary)summaryReceipt=receipt;
    files.push({file,bytes:item.bytes,sha256:item.sha256,...(item.kind==='document'?{}:{rowCount:item.rowCount,requirement:receipt.requirement}),name:verifiedReportStem(title)||null});
   }
   if(entry.resolveTitle){
    const named=await this.context.store.transact(state=>{
     const current=state.reportDeliveries?.[key];
     if(!current||current.superseded||!deliveryEligible(state,entry)||deliveryFingerprint('reportDeliveries',current)!==deliveryFingerprint('reportDeliveries',entry))return null;
     if(!current.messageId&&!current.parts?.length&&!current.failures&&!current.cloudUpload){
      let name=files[0].name;
      if(summaryReceipt&&(!name||/^(?:业务导出清单|数据汇总|汇总表?|报表)$/.test(name))){
       const parent=summaryParentStem(state,current,summaryReceipt.deliveredSummary);
       name=summaryReportStem(summaryReceipt,parent||current.displayStem);
      }
      if(name)current.displayStem=name+(current.nameSuffix??'');
     }
     delete current.resolveTitle;delete current.nameSuffix;
     return current.displayStem;
    });
    if(!named)return;
    entry={...entry,displayStem:named};
   }
   const cloud=Boolean(entry.displayStem&&typeof this.context.feishu.uploadReportLink==='function');
   const stagedDownload=cloud?entry.cloudUpload?.part:null;
   const prepared=stagedDownload
    ?{parts:[stagedDownload],close:async()=>{}}
    :entry.displayStem?await prepareReportAttachment(files,entry.displayStem,{allowDownload:cloud}):await prepareReportParts(files[0].file);
   try{
    if(!entry.displayStem&&await hashFile(files[0].file)!==entry.item.sha256)throw new Error('文件在分卷时发生变化');
    const ids=[];
    for(const [index,part] of prepared.parts.entries()){
     await checkJoint(this.context,key,entry,explicitSeparateReports);
     const current=await questionStateView(this.context.store,{id:entry.sourceJobId,questionId:entry.questionId});
     if(deliveryHeld('reportDeliveries',current.reportDeliveries?.[key])||!deliveryEligible(current,entry)||current.reportDeliveries[key]?.superseded||!current.reportDeliveries[key]||deliveryFingerprint('reportDeliveries',current.reportDeliveries[key])!==deliveryFingerprint('reportDeliveries',entry)||(entry.questionId&&current.questions?.[entry.questionId]?.generation!==entry.questionGeneration))return;
     const recipient=privateRecipient(current,current.jobs.find(j=>j.id===entry.sourceJobId));if(entry.destination.privateRecipient&&entry.destination.privateRecipient!==recipient)throw new Error('Private recipient changed');
     const prior=current.reportDeliveries[key]?.parts?.[index];
     if(prior&&(prior.sha256!==part.sha256||prior.name!==part.name))throw new Error('投递分卷内容发生变化');
     if(prior?.messageId){ids.push(prior.messageId);continue;}
     if(part.file&&await hashFile(part.file)!==part.sha256)throw new Error('投递分卷摘要不符');
     await checkJoint(this.context,key,entry,explicitSeparateReports);
     const identity=prepared.parts.length===1?key:key+':'+index+':'+part.sha256;
     const options={...entry.destination,privateRecipient:recipient,idempotencyKey:'aos-report-'+createHash('sha256').update(identity).digest('hex').slice(0,32)};
     let result;
     if(cloud&&(part.bytes>FEISHU_FILE_PART_BYTES||current.reportDeliveries[key].attachmentSizeRejected)){
      result=await this.deliverDownload(key,entry,current,part,options);
     }else{
      try{result=await this.context.feishu.replyFile(options.messageId,part.file,options);}
      catch(error){
       if(!cloud||!(error.code==='DELIVERY_ATTACHMENT_TOO_LARGE'||error.status===413))throw error;
       const fallback=await this.context.store.transact(state=>{
        const saved=state.reportDeliveries?.[key];
        if(!saved||saved.superseded||saved.messageId||!deliveryEligible(state,entry)
         ||deliveryFingerprint('reportDeliveries',saved)!==deliveryFingerprint('reportDeliveries',entry))return false;
        saved.attachmentSizeRejected=true;return true;
       });
       if(!fallback)return;
       result=await this.deliverDownload(key,entry,current,part,options);
      }
     }
     const id=messageIdOf(result);if(!id)throw new Error('没有文件消息编号');ids.push(id);
     await this.context.store.transact(state=>{const e=state.reportDeliveries[key];e.parts??=[];e.parts[index]={name:part.name,sha256:part.sha256,bytes:part.bytes,messageId:id,deliveredAt:new Date().toISOString(),...(part.longFields?{longFields:part.longFields}:{})};});
    }
    await this.context.store.transact(state=>{
     const e=state.reportDeliveries[key];
     Object.assign(e,{messageId:ids[0],messageIds:ids,deliveryRetry:undefined,partCount:ids.length,deliveredAt:new Date().toISOString(),failures:0,retryAt:0});
     delete e.workbookLayoutIssue;delete e.workbookLayoutReason;delete e.attachmentTooLarge;delete e.error;
     recordJointReceipt(state,key,entry);
    });
    if(ordinary&&prepared.parts.some(p=>p.longFields))refresh=true;
   }finally{await prepared.close();}
  }catch(error){
   if(ordinary)refresh=true;
   await this.context.store.transact(state=>{
    const e=state.reportDeliveries[key];
    if(!e||deliveryFingerprint('reportDeliveries',e)!==deliveryFingerprint('reportDeliveries',entry))return;
    e.failures=(e.failures??0)+1;e.retryAt=Date.now()+Math.min(300000,5000*2**Math.min(e.failures,6));
    e.error='文件发送或校验未通过；保留文件并等待重试，不重新查询数据库';
    deliveryFailure('reportDeliveries',e,entry,error);reflectLookupFailure(state,key,entry);
    if(error.code==='DELIVERY_ATTACHMENT_TOO_LARGE'){e.attachmentTooLarge=true;e.error='成品超过飞书单附件容量，完整文件已保留，待维护者选择受控交付方式';}
    if(error.code==='DELIVERY_WORKBOOK_LAYOUT'){
     e.workbookLayoutIssue=true;
     e.workbookLayoutReason=['references','tabs','columns','header','detail','shape','record'].includes(error.layoutReason)?error.layoutReason:'unknown';
     e.error='工作簿校验未通过，已保留全部源表。';
    }
   });
  }finally{
   // Card edits have their own outbox. They can never cause another file send.
   await refreshLookupCards(this.context,key,entry,{ordinary:refresh}).catch(()=>console.error('[report] card refresh incomplete'));
  }
 }
 async deliverDownload(key,entry,current,part,options){
  const feishu=this.context.feishu,chatId=current.questions?.[entry.questionId]?.chatId;
  const audience=await feishu.reportCloudAudience(options,chatId);
  const checkState=state=>{
   const existing=state.reportDeliveries?.[key];
   if(!existing||existing.superseded||deliveryHeld('reportDeliveries',existing)
    ||deliveryFingerprint('reportDeliveries',existing)!==deliveryFingerprint('reportDeliveries',entry)
    ||!deliveryEligible(state,entry)||entry.questionId&&state.questions?.[entry.questionId]?.generation!==entry.questionGeneration
    ||privateRecipient(state,state.jobs.find(j=>j.id===entry.sourceJobId))!==options.privateRecipient)
    throw Error('投递原任务或接收范围已变化');
  };
  const checkCurrent=async()=>{await checkJoint(this.context,key,entry,explicitSeparateReports);checkState(await questionStateView(this.context.store,{id:entry.sourceJobId,questionId:entry.questionId}));};
  let checkpoint=current.reportDeliveries[key].cloudUpload;
  if(checkpoint&&(checkpoint.sha256!==part.sha256||checkpoint.audience.id!==audience.id||checkpoint.audience.type!==audience.type))
   throw Error('已上传文件或接收范围发生变化');
  if(!checkpoint){
   await checkCurrent();
   checkpoint={sha256:part.sha256,part:{name:part.name,bytes:part.bytes,sha256:part.sha256,...(part.longFields?{longFields:part.longFields}:{})},audience,upload:await feishu.uploadReportLink(part,options)};
   await this.context.store.transact(state=>{checkState(state);state.reportDeliveries[key].cloudUpload=checkpoint;});
  }
  await checkCurrent();
  const url=await feishu.shareReportLink(checkpoint.upload,part,{...options,audience,checkCurrent});
  await checkCurrent();
  return feishu.replyReportLink(options.messageId,'完整文件「'+part.name+'」已核验，可在飞书云空间下载。\n'+url,{...options,idempotencyKey:options.idempotencyKey+'-link'});
 }
 async close(){this.closed=true;await Promise.allSettled([...this.workers.values()]);}
}

function explicitSeparateReports(question){
 const request=String(question??'');
 if(/(?:合并(?:成|到|在)|只(?:要|发|交付)|放在(?:同|一)|用同一个)\s*(?:一(?:个|份)|同一(?:个|份))?\s*(?:Excel|工作簿|文件|附件)|(?:one|single)\s+(?:workbook|attachment)|同一(?:个|份)\s*(?:Excel|工作簿)/i.test(request))return false;
 const clauses=request.split(/[，。！？；\n.,;!?]/);
 return clauses.some(text=>!/(?:不要|不用|不必|无需|(?<!分)别|不需要|不想|不希望|只要一|\b(?:do not|don't|without|no)\b)/i.test(text)
  &&/(?:分开(?:发|交付|发送)|分开导出.*(?:文件|附件)|分别(?:发|交付|导出)(?:送)?.*?(?:文件|附件)|每(?:个表|张表|份明细)(?:各)?(?:单独|单列)(?:交付|导出|发送|一个文件)|各(?:自)?(?:单独)?(?:发|交付|导出).*?(?:一个|一份).*?(?:文件|附件)|拆成(?:两个|两份|多个|多份|[2-9]个).*?(?:文件|附件)|\bseparate\s+(?:files|attachments|workbooks)\b|\b(?:one|a)\s+(?:file|attachment|workbook)\s+(?:per|for each)\b)/i.test(text));
}

function deliveryEligible(state,entry){
 if(state.questions?.[entry.questionId]?.withdrawnAt)return false;
 return reportDeliveryItems(entry).every(({sourceJobId,item})=>{
  const source=state.jobs.find(j=>j.id===sourceJobId);
  if(!source||entry.questionId&&source.questionId!==entry.questionId)return false;
  const reviewer=state.jobs.filter(j=>(entry.questionId?j.questionId===entry.questionId:j.id===sourceJobId)&&j.reportReviews?.[item.id]).at(-1);
  return reportEligible(reviewer??source,item);
 });
}

function reportDeliveryReady(job){return job?.result?.outcome==='ready'||job?.result?.outcome==='partial'&&job.reportPartialDeliverySet?.files?.length>0;}

function reviewFingerprint(job){return createHash('sha256').update(JSON.stringify([job.id,job.status,job.nextJobId,job.result,job.reportFiles,job.reportReviews])).digest('hex');}
function recoverableDocumentReview(job,state){
 const r=job?.result,a=r?.reportAssessment,q=state.questions?.[job?.questionId];
 if(!job||job.status!=='completed'||job.nextJobId||job.taskIntent!=='analysis'||job.tabularDelivery||r?.outcome!=='partial'||r.handoffGate?.passed!==true||r.sourceSyncBlocked||a?.decision!=='deliver_partial'||a.coverage!=='incomplete'||!Array.isArray(a.issues)||a.issues.some(i=>i.kind!=='required_output')||!Array.isArray(a.deliverables)||!a.deliverables.length)return false;
 if(q?.withdrawnAt)return false;
 if(q&&state.jobs.filter(j=>j.questionId===job.questionId).at(-1)?.id!==job.id||state.cardMessages?.['question:'+job.questionId]?.error==='原消息已撤回，停止更新')return false;
 return a.deliverables.every(d=>{const f=job.reportFiles?.find(f=>f.id===d.fileId),old=r.reportInspections?.find(e=>e.status==='verified'&&e.binding?.fileId===f?.id&&e.binding.sha256===f.sha256&&e.binding.verificationHash===f.verificationHash);return f?.kind==='document'&&f.complete&&(!q||f.questionGeneration===q.generation)&&job.reportReviews?.[f.id]?.status==='awaiting_review'&&old;});
}

function reviewRouteCurrent(context,job,state){const q=state.questions?.[job.questionId],projects=context.projects;if(!projects)return false;const profile=q?.profile??job.originProfile??job.agentProfile,chat=q?.chatId??job.chatId;if(!q||!profile||!chat||profile!==(job.originProfile??job.agentProfile)||q.senderId&&q.senderId!==job.senderId)return false;return resolveProjectId(projects,chat,profile)===job.projectId;}
