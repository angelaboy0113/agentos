import {createDocuments,resolvePrdMarkdown} from '../shared/document-artifacts.js';
import {reportFile} from '../shared/report-files.js';
import {readPrdDesignReference} from '../shared/image-generation.js';
import {createPrdDesignReview,designReviewWait,reviewFigureKeys} from '../shared/prd-design-review.js';
import {reviewPrdCandidate} from './prd-editorial-review.js';

// During a business wait, reuse only inspected inputs or an already delivered,
// rechecked design. Never make a fresh generative edit and call it reviewed.
export async function preparePrdDesignReview({dataDir,job,result,requests,config,emit},adapters={}){
  if(!Array.isArray(requests)||requests.length<2||!designReviewWait(job,result)
    ||result.handoffGate?.passed!==true)return;
  const proof=result.handoff?.checks?.find(c=>c.id==='prd-design-review'&&c.status==='passed'&&c.required===false);
  if(!proof?.evidence?.trim())return;
  try{
    const {documentRequests}=await resolvePrdMarkdown(dataDir,job,{...result,documentRequests:requests});
    const md=documentRequests.find(r=>r.format==='md'),body=md?.content;
    const keys=reviewFigureKeys(job,body);
    if(!keys||documentRequests.length!==keys.length+1)return;
    const entries=new Map();
    for(const r of documentRequests){
      if(r===md)continue;
      if(r.format!=='png'||typeof r.content!=='string')return;
      const spec=JSON.parse(r.content);
      if(spec.mode!=='draft-reference'||!keys.includes(spec.prototypeKey)||entries.has(spec.prototypeKey)
        ||Object.keys(spec).some(k=>!['mode','referenceId','prototypeKey'].includes(k)))return;
      const evidence=proof.evidence.split(/\r?\n/).filter(line=>line.trim().split(/[:：]/,1)[0]===spec.prototypeKey);
      if(evidence.length!==1||!evidence[0].split(/[:：]/).slice(1).join('').trim())return;
      const ref=await readPrdDesignReference(dataDir,job,spec.referenceId);
      if(!['user-prototype-html','user-prototype-image','reviewed-prototype'].includes(ref?.kind))return;
      const figure={key:spec.prototypeKey,sha256:ref.sha256,evidence:evidence[0].trim()};
      entries.set(spec.prototypeKey,{figure,request:{format:'png',content:r.content,title:r.title,purpose:r.purpose}});
    }
    const figures=keys.map(key=>entries.get(key).figure);
    await emit?.({type:'progress',phase:'prd_design_review',message:'正在独立核对原型、已确认口径和本轮待选事项'});
    const review=await (adapters.reviewPrd??reviewPrdCandidate)({job,body,result,config,evidence:{figures}});
    if(review.status!=='pass')return;
    const files=await createDocuments(dataDir,job,[{format:'md',title:md.title,purpose:md.purpose,content:body},
      ...keys.map(k=>entries.get(k).request)]);
    for(const f of files)await reportFile(dataDir,job.id,f,{includeContent:false});
    return createPrdDesignReview({job,result,files,figures,review,body});
  }catch{
    // The form must still be shown if interim rendering/inspection is unavailable.
    await emit?.({type:'progress',phase:'prd_design_deferred',message:'图文稿尚未通过核验，保留已有内容和本轮问题'});
  }
}
