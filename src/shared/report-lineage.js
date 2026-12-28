import {reportFile} from './report-files.js';

function sourceReferences(receipt,item) {
 if(receipt.deliveredSummary)return [{...receipt.deliveredSummary.sourceFile,sourceJobId:receipt.deliveredSummary.sourceJobId}];
 if(receipt.csvArtifact)return receipt.csvArtifact.sourceFiles??[];
 const revision=receipt.revision??receipt.workbookRevision;
 if(revision)return [{...revision.sourceFile,sourceJobId:revision.sourceJobId}];
 if(item.format==='xlsx')return receipt.request?.sourceReports??[];
 return [];
}

const text=(value,length)=>typeof value==='string'?value.slice(0,length):null;
function summarize(receipt,item,jobId,parents) {
 const artifact=receipt.csvArtifact,revision=receipt.revision??receipt.workbookRevision;
 const summary=receipt.deliveredSummary;
 const transformations=summary?[{fileId:summary.sourceFile.id,dimensions:summary.dimensions,measures:summary.measures}]:artifact?.recipe?.sources?.map(({fileId,filters},i)=>({fileId,filters,enumMappings:artifact.coverage?.[i]?.enumMappings}))??
  (revision?[{fileId:revision.sourceFile?.id,filters:revision.recipe?.filters,sheetNames:revision.recipe?.sheetNames,enumMappings:revision.enumMappings}]:[]);

 return {
  fileId:item.id,sourceJobId:jobId,sha256:item.sha256,verificationHash:item.verificationHash,
  rowCount:item.rowCount,parents,kind:receipt.deliveredSummary?'delivered_summary':receipt.csvArtifact?'csv_artifact':receipt.revision||receipt.workbookRevision?'revision':item.kind??'query',
  requirement:text(receipt.requirement??receipt.originalQuestion,1000),
  scopeEvidence:text(receipt.scopeEvidence,1600),readWindow:receipt.readWindow??null,
  snapshotNote:text(receipt.snapshotNote,360),
  sourceCount:receipt.sources?.length??0,
  sources:(receipt.sources??[]).slice(0,16).map(s=>({name:s.name,queryHash:s.queryHash,readAt:s.readAt,snapshotId:s.snapshotId})),
  checkCount:receipt.totals?.length??0,
  checks:(receipt.totals??[]).slice(0,16).map(c=>({name:c.name,total:c.total,evidence:text(c.evidence,240)})),
  coverage:receipt.coverage??null,
  transformation:text(JSON.stringify(transformations.slice(0,12)),1800),
  transformationSourceCount:transformations.length,
  derivedCoverage:artifact?.coverage?.slice(0,12).map(({fileId,inputRows,matchedRows})=>({fileId,inputRows,matchedRows}))??null,

 };
}

// Start from a controller-authorized attachment. Every parent comes from a
// digest-checked receipt and is resolved through the same scoped file registry.
export async function reportLineage(dataDir,root,resolve,{offset=0,limit=4}={}) {
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>4)throw Error('报表来源分页参数无效');
 const visited=new Set(),queue=[root],items=[],missing=[];
 let totalCount=0,hasQueryEvidence=false;
 for(let index=0;index<queue.length;index++){
  const ref=queue[index],key=ref.sourceJobId+':'+ref.id;
  if(visited.has(key))continue;
  visited.add(key);
  const item=await resolve(ref);
  if(!item){if(index===0)throw Error('当前附件来源已失效');missing.push(ref.id);continue;}
  let saved;
  try{saved=await reportFile(dataDir,ref.sourceJobId,item,{includeContent:false,includeReceipt:true});}
  catch(error){if(index===0)throw error;missing.push(ref.id);continue;}
  const parents=sourceReferences(saved.receipt,item);
  queue.push(...parents);
  hasQueryEvidence||=Boolean(saved.receipt.scopeEvidence&&saved.receipt.readWindow);
  if(totalCount>=offset&&items.length<limit)items.push(summarize(saved.receipt,item,ref.sourceJobId,parents.map(({id,sourceJobId})=>({id,sourceJobId}))));
  totalCount++;
 }
 return {
  status:missing.length?'partial':'verified',fileId:root.id,offset,items,totalCount,
  missingCount:missing.length,hasQueryEvidence,nextOffset:offset+items.length<totalCount?offset+items.length:null,
  note:'来源和取数范围是历史核验记录。另存筛选、投影或合并的范围由各级文件分别保留；不把历史时点视为当前数据。',
 };
}
