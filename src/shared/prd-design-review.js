import {createHash} from 'node:crypto';
import {needsPrdAnswer,prdDelivered,prdIntentDigest,prdFinalContentIssue,prdFlowchartIssue} from './prd-workspace.js';

const hash=/^[a-f0-9]{64}$/;
const keysOf=body=>[...body.matchAll(/^\[\[PROTOTYPE:([a-z][a-z0-9-]{0,63})\]\][ \t]*$/gm)].map(m=>m[1]);

// This is a review-only snapshot. It never makes a result ready, fills in a
// decision, grants permission to send attachments or replaces a final gate.
export function designReviewWait(job,result) {
  const p=job?.prd;
  return Boolean(job?.taskIntent==='analysis' && p?.auto && p.businessFinal && p.inlinePrototypes
    && p.fixedFinalSections && p.independentReview && p.revision>0 && p.exportRevision===p.revision
    && job.analysisSourceSnapshot?.cacheKey && job.originProfile && job.senderId && job.chatId
    && job.projectId && job.questionId && job.id && job.originMessageId
    && result?.outcome==='needs_clarification' && result.investigation?.status==='wait'
    && result.investigation.blocker?.kind==='user_input' && result.investigation.blocker.needed?.trim()
    && !result.environmentConflict && !result.documentFailure && !result.browserCheckpoint
    && needsPrdAnswer({prd:p,status:'awaiting_clarification',result}));
}

export function reviewFigureKeys(job,body){
  if(typeof body!=='string'||!body.includes('评审待定')||prdFinalContentIssue(body,true)||prdFlowchartIssue(job,body))return null;
  const keys=keysOf(body);
  return keys.length && keys.length===new Set(keys).size && keys.length===(body.match(/\[\[PROTOTYPE:/g)??[]).length ? keys : null;
}

function binding(job,result,files,figures,review){
  return prdIntentDigest([job.id,job.questionId,job.prd.revision,job.originProfile,job.projectId,
    job.chatId,job.senderId,job.originMessageId,job.sourceEnvironment,job.analysisSourceSnapshot.cacheKey,
    job.originalQuestion,job.currentQuestion,job.prd.confirmations,result.investigation.blocker.needed,
    files.map(f=>[f.id,f.sha256,f.verificationHash]),figures,review]);
}

function verified(files,figures,review) {
  return Array.isArray(files)&&Array.isArray(figures)&&figures.length>0&&files.length===figures.length+1
    &&files.every((f,i)=>f?.id&&f.complete===true&&hash.test(f.sha256)&&hash.test(f.verificationHash)
      &&f.format===(i===0?'md':'png'))&&new Set(files.map(f=>f.id)).size===files.length
    &&review?.status==='pass'&&Array.isArray(review.findings)&&!review.findings.length&&review.digest===files[0].sha256
    &&figures.every((f,i)=>/^[a-z][a-z0-9-]{0,63}$/.test(f?.key??'')&&f.sha256===files[i+1].sha256
      &&typeof f.evidence==='string'&&f.evidence.trim())
    &&new Set(figures.map(f=>f.key)).size===figures.length;
}

export function createPrdDesignReview({job,result,files,figures,review,body}){
  if(!designReviewWait(job,result)||!verified(files,figures,review))throw Error('PRD_DESIGN_REVIEW_INCOMPLETE');
  const keys=reviewFigureKeys(job,body);
  if(!keys||keys.length!==figures.length||keys.some((key,i)=>key!==figures[i].key)
     ||createHash('sha256').update(body).digest('hex')!==review.digest)throw Error('PRD_DESIGN_REVIEW_MISMATCH');
  return {version:1,revision:job.prd.revision,jobId:job.id,files,figures,review,
    digest:binding(job,result,files,figures,review)};
}

export function currentDesignReview(q,job){
  const result=job?.result,cp=result?.prdDesignReview;
  if(!cp||cp.version!==1||!q?.prd||q.withdrawnAt||q.archivedAt||q.prd.closed||q.prd.intake
    ||!Number.isSafeInteger(q.generation)||cp.generation!==q.generation||job.questionId!==q.id||cp.jobId!==job.id||cp.revision!==job.prd?.revision
    ||job.originProfile!==q.profile||job.projectId!==q.projectId||job.senderId!==q.senderId
    ||job.chatId!==q.chatId||job.originMessageId!==q.messageId||prdDelivered(q,job)
    ||!needsPrdAnswer(job)||!designReviewWait(job,result)||result.handoffGate?.passed!==true
    ||!verified(cp.files,cp.figures,cp.review)
    ||cp.digest!==binding(job,result,cp.files,cp.figures,cp.review))return null;
  return cp;
}
