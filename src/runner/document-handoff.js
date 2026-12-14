import { prdBodyReviewPassed, prdBusinessWait, prdFinalContentIssue } from '../shared/prd-workspace.js';
import {prdCandidateDigest} from './prd-editorial-review.js';
import {createDocuments,documentFailureResult,resolvePrdMarkdown} from '../shared/document-artifacts.js';
import {validateHandoff,enforceHandoff} from './harness.js';
import {reportFile} from '../shared/report-files.js';

const incompleteAnalysis = '部分分析必须有可核验工件、已通过的检查及明确证据缺口';
const incompleteQuestion = '必需验收项失败：original-question';

// A model may explicitly accept an independently inspected report but omit its
// artifact list entry. Bind only that declared, hash-matched report; never infer
// passed checks, remove risks, waive business goals or claim delivery.
export async function bindReviewedReportArtifacts(job,result,dataDir){
 if(job.taskIntent!=='analysis'||!['ready','partial'].includes(result.outcome)||!result.handoff||!Array.isArray(result.handoff.artifacts)||!dataDir)return result;
 const assessment=result.reportAssessment;if(!assessment||!['deliver','deliver_partial'].includes(assessment.decision))return result;
 const ids=[assessment.fileId,...(assessment.deliverables??[]).map(x=>x.fileId)].filter(x=>typeof x==='string');
 const reviews=[job.reportEvidence,...(job.reportEvidence?.relatedReports??[])].filter(x=>x?.status==='verified');const added=[];
 for(const id of new Set(ids)){
  const file=job.reportFiles?.find(x=>x.id===id),e=reviews.find(x=>x.binding?.fileId===id);
  if(!file||!e||e.binding.sourceJobId!==(file.sourceJobId??job.id)||e.binding.sha256!==file.sha256||e.binding.verificationHash!==file.verificationHash)continue;
  if(job.questionGeneration!==undefined&&file.questionGeneration!==undefined&&job.questionGeneration!==file.questionGeneration)continue;
  if(result.handoff.artifacts.some(x=>x.kind==='report'&&[file.id,file.filename].includes(x.path)))continue;
  try{await reportFile(dataDir,file.sourceJobId??job.id,file,{includeContent:false});added.push({kind:'report',path:file.id});}catch{/* Ordinary gate reports missing/unreadable evidence. */}
 }
 return added.length?{...result,handoff:{...result.handoff,artifacts:[...result.handoff.artifacts,...added]}}:result;
}

// A failed visual check can authorize constructing a replacement PNG in this
// task. The original requirement remains open until the new picture is reviewed.
export function prdPrototypeRevision(job,result,gate) {
 if(!job.prd?.auto||result.outcome!=='partial'||result.reportAssessment?.decision!=='revise'
   ||result.investigation?.status!=='continue'||result.investigation?.blocker
   ||(!job.prd.inlinePrototypes && result.documentRequests?.length!==1)
   ||result.documentRequests?.some(request=>request.format!=='png')
   ||!gate.issues.length||gate.issues.some(issue=>issue!=='必需验收项失败：original-question'
      &&issue!=='部分分析必须有可核验工件、已通过的检查及明确证据缺口'))return null;
 const file=job.reportFiles?.find(f=>f.id===result.reportAssessment.fileId&&f.format==='png'
   &&(job.questionGeneration===undefined||f.questionGeneration===job.questionGeneration));
 if(!file)return null;
 const reviews=[job.reportEvidence,...(job.reportEvidence?.relatedReports??[])];
 if(!reviews.some(e=>e?.status==='verified'&&e.binding?.sourceJobId===job.id&&e.binding.fileId===file.id
   &&e.binding.sha256===file.sha256&&e.binding.verificationHash===file.verificationHash))return null;
 return file;
}

// File construction is an intermediate step, not delivery or business success.
// A partial analysis may need its first artifact constructed before the ordinary
// handoff can verify it. Never waive unrelated gate failures or final checks.
export async function prepareDocumentHandoff(job,result,workspace,{dataDir,editorialReview,emit=async()=>{},createFiles=createDocuments}){
 result=await bindReviewedReportArtifacts(job,prdBusinessWait(job,result),dataDir);
 try{result=await resolvePrdMarkdown(dataDir,job,result);}
 catch(error){
  if(error.code!=='PRD_BODY_FILE')throw error;
  result=documentFailureResult({...result,documentRequests:null},error);
  return {job,result:enforceHandoff(result,await validateHandoff(job,result,workspace,{dataDir}))};
 }
 const requests=result.documentRequests??[];
 const markdown=requests.find(request=>request.format==='md');
 const visualIssue=result.handoff?.checks?.find(check=>check.id==='prd-prototype-pending'
  &&check.status==='failed'&&check.required===false&&check.evidence?.trim());
 const canPreserveBody=typeof markdown?.content==='string'&&prdBodyReviewPassed(job,result)
  &&!prdFinalContentIssue(markdown.content,job.prd.fixedFinalSections)
  &&(!job.prd.independentReview||editorialReview?.status==='pass'&&editorialReview.digest===prdCandidateDigest(markdown.content))
  &&!result.handoff.checks.some(check=>check.required&&check.id!=='original-question'&&check.status!=='passed')
  &&!result.investigation?.goals?.some(goal=>goal.required&&goal.id!=='original-question'&&goal.status!=='verified');
 // A reviewed body with an explicitly missing visual cannot take the final
 // publication path even if the generated handoff accidentally says ready.
 if(result.outcome==='ready'&&visualIssue&&canPreserveBody&&requests.length===1
   &&result.investigation?.goals?.some(goal=>goal.id==='original-question'&&goal.required===true)){
  result={...result,outcome:'partial',
   summary:'正文已核验，原型待补。',finalMessage:'正文已核验，原型待补。'+visualIssue.evidence,
   investigation:{...result.investigation,status:'wait',
    goals:result.investigation.goals.map(goal=>goal.id==='original-question'?{...goal,status:'open'}:goal),
    blocker:{kind:'unavailable',needed:'补齐并复核现有页面的原型证据。',evidence:visualIssue.evidence}},
   handoff:{...result.handoff,
    checks:result.handoff.checks.map(check=>check.id==='original-question'?{...check,status:'not_run',evidence:visualIssue.evidence}:check),
    risks:[...new Set([...(result.handoff.risks??[]),visualIssue.evidence])]}};
 }
 let current=job,gate=await validateHandoff(current,result,workspace,{dataDir});
 // A V1 is not acceptance of the original task. Only the explicitly
 // outstanding visual can defer that check. Preserve the blocker and risks.
 const pendingPreview=canPreserveBody&&visualIssue&&requests.length===1&&result.outcome==='partial'
  &&(result.investigation?.status==='wait'&&result.investigation.blocker?.kind==='unavailable'
    ||result.investigation?.status==='continue'&&!result.investigation.blocker)
  &&result.investigation.goals?.some(goal=>goal.id==='original-question'&&goal.required===true&&goal.status==='open')
  &&gate.issues.every(issue=>[incompleteQuestion,incompleteAnalysis].includes(issue));
 if(pendingPreview&&gate.issues.includes(incompleteQuestion)){
  result={...result,handoff:{...result.handoff,checks:result.handoff.checks.map(check=>
   check.id==='original-question'?{...check,status:'not_run'}:check)}};
  gate=await validateHandoff(current,result,workspace,{dataDir});
 }
 const candidate=prdPrototypeRevision(job,result,gate);
 const draftWithOpenPrototypes=job.prd?.auto&&job.prd.inlinePrototypes&&result.outcome==='partial'
  &&result.investigation?.status==='continue'&&!result.investigation.blocker
  &&result.investigation.goals?.some(goal=>goal.id==='original-question'&&goal.required===true&&goal.status==='open')
  &&requests.some(request=>request.format==='png')&&requests.every(request=>['md','png'].includes(request.format))
  &&gate.issues.length>0&&gate.issues.every(issue=>[incompleteQuestion,incompleteAnalysis].includes(issue));
 const materializable=candidate||draftWithOpenPrototypes||gate.issues.every(issue=>issue===incompleteAnalysis);
 let preservedBody=[];
 if(canPreserveBody && (pendingPreview
   || (materializable&&requests.some(request=>request.format==='png')))) {
  try {
   preservedBody=await createFiles(dataDir,job,[markdown]);
  } catch (error) {
   result=documentFailureResult(result,error);
   return {job:current,result:enforceHandoff(result,await validateHandoff(current,result,workspace,{dataDir}))};
  }
 }
 if(candidate)await emit({type:'progress',phase:'prd_prototype_revision'});
 if(job.taskIntent==='analysis'&&result.documentRequests?.length&&materializable){
  try{
   if(job.prd?.businessFinal)for(const request of result.documentRequests){
    const issue=request.format==='md'&&prdFinalContentIssue(request.content, job.prd.fixedFinalSections);
    if(issue)throw Object.assign(Error(issue),{code:'PRD_FINAL_CONTENT'});
   }
   const remaining=preservedBody.length?requests.filter(request=>request!==markdown):requests;
   const files=[...preservedBody,...(remaining.length?await createFiles(dataDir,job,remaining,{onProgress:event=>emit({type:'progress',...event})}):[])];
   if(candidate&&files.some(f=>f.sha256===candidate.sha256))throw Object.assign(Error('修订原型与待修订文件一致'),{code:'PRD_IMAGE_UNCHANGED'});
   current={...job,reportFiles:[...(job.reportFiles??[]),...files]};
   result={...result,exportFiles:[...(result.exportFiles??[]),...files],handoff:{...result.handoff,artifacts:[...(result.handoff?.artifacts??[]),...files.map(f=>({kind:'report',path:f.id}))]}};
   if(draftWithOpenPrototypes&&!candidate&&files.some(file=>file.format==='png')) {
    result={...result,reportReviewRequired:true,handoff:{...result.handoff,
     checks:[...result.handoff.checks.filter(check=>check.id!=='prd-prototype-file').map(check=>
      check.id==='original-question'&&check.status==='failed'?{...check,status:'not_run'}:check),
     {id:'prd-prototype-file',required:false,status:'passed',evidence:'已生成并核验原型文件 '+files.filter(file=>file.format==='png').map(file=>file.id).join('、')}]}};
   }
   gate=await validateHandoff(current,result,workspace,{dataDir});
   if(pendingPreview&&!gate.issues.length)await emit({type:'progress',phase:'prd_body_checkpoint',prdBody:preservedBody[0]});
  }catch(error){
   if(preservedBody.length&&requests.some(request=>request.format==='png'))
    await emit({type:'progress',phase:'prd_body_checkpoint',prdBody:preservedBody[0]});
   result=documentFailureResult(result,error);
   gate=await validateHandoff(current,result,workspace,{dataDir});
   if(!candidate && job.prd?.inlinePrototypes && ['IMAGE_PROMPT','IMAGE_LIVE_SCREEN_REQUIRED'].includes(error.code)
     && gate.issues.every(issue=>['必需验收项失败：original-question','部分分析必须有可核验工件、已通过的检查及明确证据缺口'].includes(issue))){
    await emit({type:'progress',phase:'prd_prototype_revision'});
    return {job:current,result:{...result,reportReviewRequired:true,handoffGate:{passed:false,issues:gate.issues},
     investigation:{...result.investigation,status:'continue',blocker:null,
      nextStep:'沿用已确认业务口径，核对本题原型来源、截图引用和区域几何，按实际画面重试原型。需要现场取证时自行打开同环境授权页面。'}}};
   }
  }
 }
 if(candidate && !gate.issues.some(issue=>!['必需验收项失败：original-question','部分分析必须有可核验工件、已通过的检查及明确证据缺口'].includes(issue))){
   const files=result.exportFiles??[];
   const message=files.length?'修订图已生成，正在与对应底图逐张核对。':'原型仍需修订，正在沿本轮已核验的底图和正文继续处理。';
   result={...result,outcome:'partial',reportReviewRequired:true,handoff:{...result.handoff,
    artifacts:[...(result.handoff.artifacts??[]),{kind:'report',path:candidate.id}],
    risks:[...(result.handoff.risks??[]),message],
    checks:[...result.handoff.checks.filter(check=>check.id!=='prd-prototype-file').map(check=>
     check.id==='original-question'&&check.status==='failed'?{...check,status:'not_run'}:check),
    {id:'prd-prototype-file',required:false,status:'passed',evidence:'已核验的原型文件 '+[candidate,...files].map(f=>f.id).join('、')}]},
    investigation:{...result.investigation,status:'continue',blocker:null,
     nextStep:'沿用已确认业务口径及对应的用户设计稿或实拍，修正具体原型缺口并逐张回看。保留其他已通过文件；核对通过后明确选择正文及最终每张原型交付。'}};
   gate=await validateHandoff(current,result,workspace,{dataDir});
 }
 return {job:current,result:enforceHandoff(result,gate)};
}
