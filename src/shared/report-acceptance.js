import {enforceDocumentOutput,requestedDocumentFormats} from './document-artifacts.js';
import {currentUserQuestion} from './user-request-scope.js';
import {requiresTabularFile} from './count-answer.js';
import {normalizeReportFormatReview} from './report-output-policy.js';
// Program verification and review against the user's request are separate states.
// This module never creates receipts, queries data or sends files.
const digest=value=>/^[a-f0-9]{64}$/.test(value??'');
const proof=file=>digest(file?.verificationHash);
const material=new Set(['current_formula','current_scope','current_coverage','current_source','current_format','required_output']);
const kinds=new Set([...material,'historical_difference','optional_followup','review_access']);
const assessment=(job,result)=>{
 const a=result?.reportAssessment,file=job.reportFiles?.find(f=>f.id===a?.fileId&&proof(f));
 if(!file||!['deliver','deliver_partial','revise','needs_review'].includes(a.decision)||!['complete','incomplete'].includes(a.coverage)||!Array.isArray(a.issues)||a.issues.length>12||a.issues.some(i=>!kinds.has(i?.kind)||typeof i.evidence!=='string'||!i.evidence.trim()||i.evidence.length>1200))return null;
 return {a,file,blocking:a.issues.filter(i=>material.has(i.kind))};
};
const isWorkbook=file=>file?.kind==='document'&&file.format==='xlsx';

function boundReportEvidence(job,file,transportEvidence=[]){
 const preloaded=[job.reportEvidence,...(job.reportEvidence?.relatedReports??[])];
 return [...preloaded,...(transportEvidence??[])].find(e=>e?.binding?.fileId===file.id
  &&e.binding.verificationHash===file.verificationHash&&e.binding.sha256===file.sha256
  &&e.binding.rowCount===file.rowCount&&(!file.sourceJobId||e.binding.sourceJobId===file.sourceJobId));
}

function verifiedWorkbook(file,evidence){
 const sheets=evidence?.contentAudit?.worksheets;
 return isWorkbook(file)&&evidence?.status==='verified'&&evidence.contentAudit?.structure==='passed'&&Array.isArray(sheets)&&sheets.some(s=>s.role==='data')&&sheets.every(s=>s.role==='notes'?typeof s.evidence==='string'&&Boolean(s.evidence.trim()):s.role==='data'&&proof(s)&&/^[a-f0-9]{64}$/.test(s.sha256??'')&&typeof s.id==='string'&&Number.isSafeInteger(s.rowCount)&&s.rowCount>=0);
}
export function recordReportFiles(job,files,generation){
 job.reportFiles??=[];job.reportReviews??={};
 for(const f of files){if(!job.reportFiles.some(x=>x.id===f.id))job.reportFiles.push({...structuredClone(f),sourceJobId:job.id,questionGeneration:generation??null});job.reportReviews[f.id]??={status:proof(f)?'awaiting_review':'draft',verificationHash:f.verificationHash};}
}
// Align the model's two representations of the same decision only on the
// original, unnormalized response. A synthesized goal or an assertion from
// model JSON about inspection cannot authorize a missing handoff check.
export function alignReportHandoff(job,result){
 const {investigation, handoff, reportAssessment:review}=result;
 if(job.taskIntent!=='analysis'||!['developer','owner_report'].includes(job.stage)||
    result.outcome!=='ready'||result.sourceSyncBlocked||result.reportReviewRequired||
    investigation?.status!=='complete'||investigation.blocker||handoff?.returnTo!=='none'||
    !Array.isArray(handoff.checks)||!Array.isArray(handoff.artifacts)||
    handoff.checks.some(c=>!c||c.id==='original-question'||(c.required&&c.status!=='passed'))||
    review?.decision!=='deliver'||review.coverage!=='complete'||!job.reportEvidence)return result;
 if(!Array.isArray(investigation.goals))return result;
 const roots=investigation.goals.filter(g=>g?.id==='original-question');
 const goal=roots[0];
 if(roots.length!==1||goal.required!==true||goal.status!=='verified'||
    typeof goal.evidence!=='string'||!goal.evidence.trim()||
    investigation.goals.some(g=>g?.required&&g.status!=='verified'))return result;
 const assessed=assessment(job,result);
 if(!assessed||assessed.blocking.length)return result;
 const requested=review.deliverables??[{fileId:review.fileId}];
 if(!Array.isArray(requested)||!requested.length||!requested.some(x=>x?.fileId===review.fileId))return result;
 for(const item of requested){
  const f=job.reportFiles.find(file=>file.id===item?.fileId);
  // Runner snapshots can carry generation only on the file. As in
  // validateHandoff, compare when available. Dispatch always checks the
  // registered generation against the live question before sending.
  if(!f?.complete||!proof(f)||!digest(f.sha256)||
     (job.questionGeneration!=null&&f.questionGeneration!==job.questionGeneration)||
     !['awaiting_review','accepted'].includes(job.reportReviews?.[f.id]?.status)||
     job.reportReviews?.[f.id]?.verificationHash!==f.verificationHash||
     !handoff.artifacts.some(a=>a?.kind==='report'&&[f.id,f.filename].includes(a.path)))return result;
  const e=boundReportEvidence(job,f);
  if(e?.status!=='verified'||(f.kind==='document'
    ? !job.tabularDelivery||!verifiedWorkbook(f,e)
    : e.calculationAudit?.status!=='passed'||e.calculationAudit.checkedRows!==f.rowCount))return result;
 }
 // Reuse the normal coverage, format and per-component checks. Never
 // overwrite an explicit failed/not_run check or create a business verdict.
 if(assessReportDelivery(job,result).outcome!=='ready')return result;
 const check={id:goal.id,required:true,status:'passed',evidence:goal.evidence};
 return {...result,handoff:{...handoff,checks:[...handoff.checks,check]}};
}

// Compare ordinal sheet requests with the actual inspected delivery, never
// with a planner's description or unselected earlier drafts.
export function missingRequestedSheets(job,result){
 if(!job.reportSupplements?.length)return 0;
 const matches=currentUserQuestion(job).matchAll(/(?:sheet\s*|第\s*)([1-9]\d{0,2})(?:\s*(?:张表|个?工作表|个?分表)|(?=\s*[:：、，。；,.\s]|$))/ig);
 let n=0;
 for(const m of matches)if(/^sheet/i.test(m[0])||/表/.test(m[0]))n=Math.max(n,Number(m[1]));
 if(!n)return 0;
 const a=result?.reportAssessment;
 const selected=a?.deliverables??[{fileId:a?.fileId}];
 if(!Array.isArray(selected))return n;
 return selected.some(item=>{
   const f=job.reportFiles?.find(x=>x.id===item?.fileId);
   if(!isWorkbook(f))return false;
   const e=boundReportEvidence(job,f,result.reportInspections);
   return verifiedWorkbook(f,e)&&e.contentAudit.worksheets.length>=n;
 })?0:n;
}

export function assessReportDelivery(job,result){
 const required=missingRequestedSheets(job,result);
 if(required&&['deliver','deliver_partial'].includes(result?.reportAssessment?.decision))
   return {...result,outcome:'partial',reportReviewRequired:true,environmentQuery:null,websiteQuery:null,
    investigation:{...result.investigation,status:'continue',blocker:null,nextStep:'追加要求至少需要 '+required+' 张工作表。复用已保存数据，补齐工作表并重新核验最终工作簿。'}};
 const explicitFormats=requestedDocumentFormats(currentUserQuestion(job));
 if(explicitFormats.length&&result?.outcome==='ready'&&!result.documentRequests?.length){
  const checked=enforceDocumentOutput(job,result);
  if(checked!==result)return checked;
 }
 const verifiedTabular=job.reportFiles?.some(f=>f.kind!=='document'?proof(f):verifiedWorkbook(f,boundReportEvidence(job,f,result?.reportInspections)));
 if(requiresTabularFile(job)&&!explicitFormats.length&&result?.outcome==='ready'&&!verifiedTabular)return {...result,outcome:'partial',reportReviewRequired:true,investigation:{...result.investigation,status:'continue',blocker:null,goals:[{id:'original-question',required:true,status:'open',evidence:'本请求需要可复用统计表文件，尚未生成核验文件'}],nextStep:'复用已保存数据或原工作簿，生成并核验实际表格后交付；导出意图需要文件'}};

 if(job.reportFiles?.length&&job.reportFiles.every(f=>f.kind==='document')&&!(job.tabularDelivery&&job.reportFiles.some(isWorkbook)))return pendingDocumentReview(job,result);
 result=normalizeReportFormatReview(job,result);
 if(job.taskIntent!=='analysis'||!['developer','owner_report'].includes(job.stage)||!job.reportReviews||!job.reportFiles?.length||result?.sourceSyncBlocked)return result;
 const reviewed=assessment(job,result);
 const requested=result?.reportAssessment?.deliverables;
 if(requested && !validDeliverables(job,requested,result.reportAssessment.fileId,result.reportInspections))return {...result,outcome:'partial',reportReviewRequired:true,environmentQuery:null,websiteQuery:null,
  investigation:{...result.investigation,status:'continue',blocker:null,nextStep:'共同交付必须显式列出每份文件及分工，包含主文件，且每份文件均已完成实际CSV及公式核验；不能以补充文件替代未交付主表。'}};
 const workbook=reviewed&&isWorkbook(reviewed.file);
 const evidence=workbook?boundReportEvidence(job,reviewed.file,result.reportInspections):job.reportEvidence;
 const needsEvidence=reviewed&&reviewed.a.decision!=='deliver_partial'&&(workbook
  ?!verifiedWorkbook(reviewed.file,evidence)
  :evidence&&(evidence.status!=='verified'||evidence.binding?.fileId!==reviewed.file.id
   ||evidence.binding?.verificationHash!==reviewed.file.verificationHash||evidence.calculationAudit?.status!=='passed'));
 if(needsEvidence)return {...result,reportReviewRequired:true,outcome:'partial',environmentQuery:null,websiteQuery:null,investigation:{...result.investigation,goals:(result.investigation?.goals??[]).map(g=>g.id==='original-question'?{...g,status:'open'}:g),status:'continue',blocker:null,nextStep:'先读取与当前文件绑定的inspect_report资料，不能仅凭元数据接受文件。'}};
 const scope=workbook?null:evidence?.populationAudit,scopeReview=reviewed?.a.scopeReview;
 const workbookScopes=workbook&&verifiedWorkbook(reviewed.file,evidence)?evidence.contentAudit.worksheets.map(s=>s.populationAudit).filter(Boolean):[];
 const differences=[...(scope?.comparisons??[]),...workbookScopes.flatMap(s=>s.comparisons??[])].filter(c=>c.onlyReferenceCount||c.onlyFileCount);
 const scopeReviewed=!differences.length||(scopeReview?.populationRef&&[scope?.selected?.datasetRef,...workbookScopes.map(s=>s.selected?.datasetRef)].includes(scopeReview.populationRef)&&typeof scopeReview.evidence==='string'&&scopeReview.evidence.trim()&&Array.isArray(scopeReview.comparisons)&&differences.every(c=>scopeReview.comparisons.some(r=>r.datasetRef===c.datasetRef&&r.keyColumn===c.keyColumn&&r.decision==='out_of_scope'&&typeof r.evidence==='string'&&r.evidence.trim())));
 if(reviewed&&reviewed.a.coverage==='complete'&&!reviewed.blocking.length&&!scopeReviewed)return {...result,reportReviewRequired:true,outcome:'partial',environmentQuery:null,websiteQuery:null,investigation:{...result.investigation,goals:(result.investigation?.goals??[]).map(g=>g.id==='original-question'?{...g,status:'open'}:g),status:'continue',blocker:null,nextStep:'先审阅populationAudit列出的主键范围差异；当前集合不是天然全集。按原问题修订遗漏对象，或在scopeReview中逐项提供明确排除依据，不能仅凭金额合计通过认定完整。'}};
 if(reviewed&&(reviewed.a.decision==='deliver'||reviewed.a.decision==='revise'&&reviewed.a.issues.length>0)&&reviewed.a.coverage==='complete'&&!reviewed.blocking.length){
  const root={id:'original-question',required:true,status:'verified',evidence:result.investigation?.goals?.find(g=>g.id==='original-question')?.evidence||result.summary||'原要求与已核验文件已逐项审阅'};
  return {...result,reportAssessment:{...reviewed.a,decision:'deliver'},outcome:'ready',environmentQuery:null,websiteQuery:null,environmentSetup:null,
   investigation:{...result.investigation,status:'complete',blocker:null,nextStep:'',goals:[root,...(result.investigation?.goals??[]).filter(g=>g.id!=='original-question').map(g=>({...g,required:false}))]}};
 }
 if(result?.outcome==='ready')return {...result,reportReviewRequired:true,outcome:'partial',environmentQuery:null,websiteQuery:null,
  summary:'文件已完成程序核验，仍需明确审阅是否满足原问题；不能仅凭文件存在认定交付完成。',
  investigation:{...result.investigation,goals:(result.investigation?.goals??[]).map(g=>g.id==='original-question'?{...g,status:'open'}:g),status:'continue',blocker:null,nextStep:'对照原问题填写reportAssessment；历史快照差异仅作补充，只有当前结果或原要求缺口才阻止交付。'}};
 return result;
}
export function recordReportReview(job,result){
 if(missingRequestedSheets(job,result))return;
 if(!job.reportReviews||result?.handoffGate?.passed!==true||result.sourceSyncBlocked)return;
 const inspectedDocuments=(job.reportFiles??[]).filter(file=>file.kind==='document'&&(result.reportInspections??[]).some(e=>e.status==='verified'&&e.binding?.fileId===file.id&&e.binding.sha256===file.sha256&&e.binding.verificationHash===file.verificationHash));
 const documents=[...new Map([...inspectedDocuments,...(result.exportFiles??[]).filter(f=>f.kind==='document')].filter(f=>!job.tabularDelivery||!isWorkbook(f)||verifiedWorkbook(f,boundReportEvidence(job,f,result.reportInspections))).map(f=>[job.prd?.inlinePrototypes&&f.format==='png'?f.id:f.format,f])).values()];
 for(const file of documents)if(file.kind==='document'&&proof(file)&&result.outcome==='ready'&&result.investigation?.status==='complete'&&result.investigation.goals?.some(g=>g.id==='original-question'&&g.required&&g.status==='verified'))job.reportReviews[file.id]={status:'accepted',verificationHash:file.verificationHash,issues:[],at:new Date().toISOString(),document:true};
 const reviewed=assessment(job,result);if(!reviewed)return;
 const {a,file,blocking}=reviewed,previous=job.reportReviews[file.id];
 if(a.decision==='deliver_partial'){
  const components=a.deliverables;
  // Partial overall delivery is explicit; every selected file must nevertheless
  // be complete/verified for its own scope. Missing other outputs stay open.
  if(job.taskIntent!=='analysis'||result.outcome!=='partial'||a.coverage!=='incomplete'
    ||blocking.some(i=>i.kind!=='required_output')||!validDeliverables(job,components,file.id,result.reportInspections))return;
  const inspections=result.reportInspections??[];
  const files=components.map(x=>job.reportFiles.find(f=>f.id===x.fileId));
  const documentOnly=!job.tabularDelivery&&files.every(f=>f.kind==='document');
  const subsets=verifiedSubsetReview(files,inspections,a.scopeReview);
  if(files.some(f=>!f.complete||!inspections.some(e=>e.status==='verified'&&(documentOnly?e.contentAudit?.structure==='passed':verifiedWorkbook(f,e)?e.contentAudit.worksheets.filter(s=>s.role==='data').every(s=>!s.populationAudit||componentScopeReviewed(s.populationAudit,a.scopeReview)||subsets(s.id,s.populationAudit)):(componentScopeReviewed(e.populationAudit,a.scopeReview)||subsets(f.id,e.populationAudit))&&e.calculationAudit?.status==='passed')&&e.binding?.fileId===f.id
    &&e.binding.verificationHash===f.verificationHash&&e.binding.sha256===f.sha256
    &&e.binding.rowCount===f.rowCount)))return;
  job.reportPartialDeliverySet={files:files.map(f=>({fileId:f.id,verificationHash:f.verificationHash})),
    scope:components.map(x=>({fileId:x.fileId,evidence:x.evidence})),at:new Date().toISOString()};
  for(const f of files)job.reportReviews[f.id]={status:'accepted_partial',verificationHash:f.verificationHash,
    issues:structuredClone(a.issues),at:new Date().toISOString()};
  return;
 }

 if(blocking.length){job.reportReviews[file.id]={status:'revision_required',verificationHash:file.verificationHash,issues:structuredClone(blocking),at:new Date().toISOString()};return;}
 if(a.decision==='deliver'&&a.coverage==='complete'&&result.outcome==='ready'&&result.investigation?.status==='complete'&&result.investigation.goals?.some(g=>g.id==='original-question'&&g.required===true&&g.status==='verified'&&g.evidence?.trim())){
  job.reportReviews[file.id]={status:'accepted',verificationHash:file.verificationHash,issues:structuredClone(a.issues),at:new Date().toISOString(),result:structuredClone(result)};
  if(Array.isArray(a.deliverables)&&a.deliverables.length){
   const files=a.deliverables.map(x=>job.reportFiles.find(f=>f.id===x.fileId));
   const inspections=result.reportInspections??[];
   if(files.some(f=>!proof(f))||!validDeliverables(job,a.deliverables,file.id,inspections)){job.reportReviews[file.id]={status:'awaiting_review',verificationHash:file.verificationHash};return;}
   job.reportDeliverySet={files:files.map(f=>({fileId:f.id,verificationHash:f.verificationHash})),at:new Date().toISOString()};
   for(const component of files)job.reportReviews[component.id]={status:'accepted',verificationHash:component.verificationHash,issues:[],at:new Date().toISOString(),result:structuredClone(result)};
  }else delete job.reportDeliverySet;

 }else if(!previous)job.reportReviews[file.id]={status:'awaiting_review',verificationHash:file.verificationHash};
}
export function reportEligible(job,file){if(job.reportDeliverySet?.files?.some(f=>f.fileId===file?.id)&&job.reportDeliverySet.files.some(f=>job.reportReviews?.[f.fileId]?.status!=='accepted'||job.reportReviews[f.fileId].verificationHash!==f.verificationHash))return false;return proof(file)&&(!job.reportReviews||(['accepted','accepted_partial'].includes(job.reportReviews[file.id]?.status)&&job.reportReviews[file.id]?.verificationHash===file.verificationHash));}
export function acceptedReportResult(job){
 const f=[...(job.reportFiles??[])].reverse().find(f=>job.reportReviews?.[f.id]?.status==='accepted'&&reportEligible(job,f));
 if(!f)return null;const r=job.reportReviews[f.id].result;
 return r?.outcome==='ready'?{...structuredClone(r),environmentQuery:null,websiteQuery:null,environmentSetup:null}:null;
}

function validDeliverables(job,requested,primary,transportEvidence=[]){
 if(!Array.isArray(requested)||!requested.length||!requested.some(x=>x.fileId===primary)||new Set(requested.map(x=>x.fileId)).size!==requested.length)return false;
 const evidence=job.reportEvidence?[job.reportEvidence,...(job.reportEvidence.relatedReports??[])]:transportEvidence.filter(e=>e?.status==='verified'&&job.reportFiles?.some(f=>e.binding?.fileId===f.id&&e.binding.sha256===f.sha256&&e.binding.rowCount===f.rowCount&&(!f.sourceJobId||e.binding.sourceJobId===f.sourceJobId)));
 return requested.every(x=>typeof x.evidence==='string'&&x.evidence.trim()&&job.reportFiles?.some(f=>f.id===x.fileId&&proof(f)&&evidence.some(e=>e?.status==='verified'&&e.binding?.fileId===f.id&&e.binding?.verificationHash===f.verificationHash&&(f.kind==='document'?(job.tabularDelivery&&isWorkbook(f)?verifiedWorkbook(f,e):(!job.tabularDelivery||requestedDocumentFormats(currentUserQuestion(job)).includes(f.format))&&e.contentAudit?.structure==='passed'):e.calculationAudit?.status==='passed'))));
}

// Filtered tabs can be exact for their own audited population while omitting
// rows of the separately delivered master. Verify both bindings and counts.
// Never accept undercoverage of the selected population or foreign keys.
function verifiedSubsetReview(files,inspections,review){
 const evidence=new Map();
 for(const f of files){
  const e=inspections.find(e=>e.status==='verified'&&e.binding?.fileId===f.id&&
   e.binding.sha256===f.sha256&&e.binding.verificationHash===f.verificationHash&&
   e.binding.rowCount===f.rowCount&&(!f.sourceJobId||e.binding.sourceJobId===f.sourceJobId));
  if(e)evidence.set(f.id,e);
 }
 const covered=x=>Array.isArray(review?.comparisons)&&review.comparisons.some(r=>
  r.datasetRef===x.datasetRef&&r.keyColumn===x.keyColumn&&r.decision==='covered'&&r.evidence?.trim());
 const exact=(s,n)=>s?.selected?.datasetRef&&s.selected.keyColumn&&s.selected.rowCount===n&&
  covered(s.selected)&&Array.isArray(s.comparisons)&&s.comparisons.some(x=>x.datasetRef===s.selected.datasetRef&&
   x.keyColumn===s.selected.keyColumn&&x.rowCount===n&&x.onlyFileCount===0&&x.onlyReferenceCount===0);
 return (id,scope)=>{
  const child=evidence.get(id),n=child?.binding.rowCount;
  if(!review?.evidence?.trim()||child?.calculationAudit?.status!=='passed'||!Number.isSafeInteger(n)||
    !exact(scope,n)||!exact(child.populationAudit,n)||child.populationAudit.selected.datasetRef!==scope.selected.datasetRef)return false;
  const sameBook=files.filter(f=>verifiedWorkbook(f,evidence.get(f.id))).map(f=>evidence.get(f.id).contentAudit.worksheets);
  const tab=(s,e)=>s.role==='data'&&s.id===e.binding.fileId&&s.sha256===e.binding.sha256&&
    s.verificationHash===e.binding.verificationHash&&s.rowCount===e.binding.rowCount;
  return scope.comparisons.every(x=>{
   if(x.onlyFileCount!==0)return false;
   if(x.onlyReferenceCount===0)return true;
   if(!Number.isSafeInteger(x.onlyReferenceCount)||x.onlyReferenceCount<=0||
      x.rowCount!==n+x.onlyReferenceCount||!x.datasetRef||!covered(x))return false;
   return [...evidence.values()].some(parent=>parent!==child&&parent.binding.datasetRef===x.datasetRef&&
    parent.binding.rowCount===x.rowCount&&parent.calculationAudit?.status==='passed'&&
    exact(parent.populationAudit,x.rowCount)&&parent.populationAudit.comparisons.every(c=>c.onlyFileCount===0&&c.onlyReferenceCount===0)&&
    sameBook.some(sheets=>sheets.some(s=>tab(s,child))&&sheets.some(s=>tab(s,parent))));
  });
 };
}

function componentScopeReviewed(scope,review){
 if(!scope?.selected?.datasetRef||!Array.isArray(scope.comparisons))return false;
 const differences=scope.comparisons.filter(c=>c.onlyReferenceCount||c.onlyFileCount);
 return !differences.length||review?.populationRef===scope.selected.datasetRef&&review.evidence?.trim()
  &&Array.isArray(review.comparisons)&&differences.every(c=>review.comparisons.some(r=>r.datasetRef===c.datasetRef
    &&r.keyColumn===c.keyColumn&&r.decision==='out_of_scope'&&r.evidence?.trim()));
}

export function pendingDocumentReview(job,result){
 const files=[...(job.reportFiles??[]),...(result.exportFiles??[])].filter(f=>f.kind==='document'&&proof(f));
 if(job.taskIntent!=='analysis'||(job.tabularDelivery&&!requestedDocumentFormats(currentUserQuestion(job)).some(format=>format!=='xlsx'&&format!=='csv'))||result?.outcome!=='partial'||result.sourceSyncBlocked||result.handoffGate?.passed===false||!files.length||assessment({...job,reportFiles:files},result))return result;
 const pending=files.filter(f=>!['accepted','accepted_partial','revision_required'].includes(job.reportReviews?.[f.id]?.status));
 if(!pending.length)return result;
 return {...result,reportReviewRequired:true,environmentQuery:null,websiteQuery:null,investigation:{...result.investigation,status:'continue',blocker:null,nextStep:'先审阅已经生成且由内置渲染器核验的文档，不重复查询业务。按实际文件哈希、contentAudit、目的与源码证据填写reportAssessment；完整交付用deliver，整体仍缺其它内容但文档准确覆盖自身已核实范围时显式deliver_partial/coverage=incomplete，deliverables逐份列出fileId和范围证据，只将其它尚缺输出记required_output。保持原问题缺口和黄色状态；当前文件内容错误或来源不实仍需revise。文件：'+pending.map(f=>f.id+' ('+f.title+')').join('、')}};
}

// An explicit partial file decision must really be deliverable before ending the
// turn. Preserve the business gaps; repair only the file review, not the query.
export function pendingPartialReportReview(job,result){
 if(job.taskIntent!=='analysis'||result?.outcome!=='partial'||result.handoffGate?.passed!==true||result.reportAssessment?.decision!=='deliver_partial')return result;
 const reviewed={...job,reportReviews:structuredClone(job.reportReviews??{})};delete reviewed.reportPartialDeliverySet;
 const inspections=[...(result.reportInspections??[]),job.reportEvidence,...(job.reportEvidence?.relatedReports??[])].filter(e=>e?.status==='verified');
 recordReportReview(reviewed,{...result,reportInspections:inspections});
 if(reviewed.reportPartialDeliverySet?.files?.length)return result;
 return {...result,reportReviewRequired:true,environmentQuery:null,websiteQuery:null,environmentSetup:null,
  investigation:{...result.investigation,status:'continue',blocker:null,nextStep:'部分文件交付审核尚未接通；先修正当前文件的review，不重复查询业务。reportAssessment.deliverables必须逐份列出fileId和自身覆盖范围，包含主文件。每份文件须登记且实际核验、hash相符；统计主表还需计算和完整对象范围核验，只有文档结构校验不能替代。复用已有compose_report草稿和finalization资料，finalize_report产生本轮可交付CSV；若用户明确要求其他格式，须补齐该格式实际内容核验。原问题真实历史/外部证据缺口仍保留required_output与partial，不改成已查清。'}};
}

// A user may explicitly accept labelled unknowns. Keep the failed business
// check on record. Only independently verified components can leave as partial.
export function markedUnknownDelivery(job,result){
 const a=result?.reportAssessment;
 if(job.taskIntent!=='analysis'||result?.outcome!=='partial'||result.sourceSyncBlocked||
    result.reportReviewRequired||a?.decision!=='deliver_partial'||a.coverage!=='incomplete'||
    !Array.isArray(a.issues)||!a.issues.some(i=>i?.kind==='required_output')||
    !result.investigation?.goals?.some(g=>g.id==='original-question'&&g.required&&g.status==='open')||
    !/(?:无法核实|确认不了|核实不了|不确定|未核实|不能确认|查不到|未知).{0,20}(?:标[记注明]|注明|待核实)|标[注记].{0,8}待核实/.test(currentUserQuestion(job))||
    !/待核实|未核实|尚未核实|无法确认/.test(result.finalMessage??''))return false;
 const trial={...job,reportReviews:{},reportPartialDeliverySet:null};
 recordReportReview(trial,{...result,handoffGate:{passed:true},reportInspections:[
   ...(result.reportInspections??[]),job.reportEvidence,...(job.reportEvidence?.relatedReports??[])
 ].filter(e=>e?.status==='verified')});
 return Boolean(trial.reportPartialDeliverySet?.files?.length);
}
