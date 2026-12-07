import {percentage,divide} from './dataset-summary.js';
import {verifyPeriodDataset} from './period-dataset.js';
import {readFile,readdir,lstat} from 'node:fs/promises';
import path from 'node:path';
import {reportFile} from './report-files.js';
import {reportCsvCell as cell,streamReportCsv} from './report-csv-stream.js';
import {TaskDatasetStore} from '../runner/task-dataset-store.js';
export class ReportInspectionError extends Error {constructor(message){super(message);this.code='REPORT_INSPECTION';}}
const fail=message=>{throw new ReportInspectionError(message);};
const scale=10n**12n;
const decimal=v=>{const s=String(v);if(!/^-?\d{1,40}(?:\.\d{1,12})?$/.test(s))fail('报表来源金额格式无效');const [a,b='']=s.replace(/^-/,'').split('.');return (s.startsWith('-')?-1n:1n)*(BigInt(a)*scale+BigInt(b.padEnd(12,'0')));};
const format=n=>{const sign=n<0n?'-':'';if(n<0n)n=-n;const frac=String(n%scale).padStart(12,'0').replace(/0+$/,'');return sign+String(n/scale)+(frac?'.'+frac:'');};
// Only a file already registered to this job/question can select a path.
export async function inspectReport(dataDir,job,args={}){
 try{return await inspectBoundReport(dataDir,job,args);}
 catch(error){if(error instanceof ReportInspectionError)throw error;throw new ReportInspectionError('当前登记文件、核验记录或绑定来源无法读取或校验；保留成果，由维护者核对本机文件，不能据此认定业务公式错误。');}
}
async function inspectBoundReport(dataDir,job,{fileId,section='summary',offset=0,limit=4,columns:requestedColumns}={}){
 const item=job.reportFiles?.find(f=>f.id===fileId);if(!item)fail('文件未登记在当前任务，不能猜测路径或读取其他任务');
 if(!['summary','columns','sources','checks','scope','rows'].includes(section)||!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||section!=='rows'&&limit>4)fail('inspect_report的section或分页参数无效');
 if(section==='summary'&&offset!==0)fail('summary只有摘要预览，不支持行偏移；逐行读取请使用section=rows并沿nextOffset分页');
 if(requestedColumns!==undefined&&section!=='rows')fail('columns选择仅适用于section=rows的实际文件单元格');
 const sourceJobId=item.sourceJobId??job.id;
 const verified=await reportFile(dataDir,sourceJobId,item,{includeContent:item.kind==='document',includeReceipt:true});
 const {receipt}=verified;
 if(item.kind==='document'){
  const workbook=receipt.workbookRevision?await (await import('./workbook-revision.js')).inspectWorkbookRevision(dataDir,sourceJobId,item,verified):null;
  const {officePreviewEvidence}=await import('./office-preview.js');
  const preview=await officePreviewEvidence(verified.content,item.format,path.dirname(verified.file),item.id,receipt.contentAudit?.preview);
  return {status:'verified',binding:{sourceJobId,fileId:item.id,sha256:item.sha256,verificationHash:item.verificationHash,rowCount:0},contentAudit:{...receipt.contentAudit,...(preview?{preview}:{})},purpose:receipt.purpose,format:item.format,note:receipt.businessVerification,...workbook};
 }
 if(receipt.csvArtifact)return (await import('./verified-csv-artifact.js')).inspectVerifiedCsvArtifact(dataDir,job,item,{...verified,content:await readFile(verified.file)},{section,offset,limit,columns:requestedColumns});
 if(receipt.revision)return (await import('./report-revision.js')).inspectRevision(dataDir,job,item,receipt,{fileId,section,offset,limit,columns:requestedColumns});
 const directory=path.dirname(verified.file),datasetRoot=path.join(directory,'datasets');
 if((await lstat(datasetRoot)).isSymbolicLink())fail('报表数据集目录不能是符号链接');
 const names=receipt.datasetRef?[receipt.datasetRef+'.json']:(await readdir(datasetRoot)).filter(n=>/^dataset-[a-f0-9-]{36}\.json$/.test(n));
 let bound=null,storage;
 for(const name of names){
  if(!/^dataset-[a-f0-9-]{36}\.json$/.test(name))fail('核验记录数据集引用无效');
  const file=path.join(datasetRoot,name),info=await lstat(file);if(!info.isFile()||info.isSymbolicLink())continue;
  const candidate=JSON.parse(await readFile(file,'utf8'));if(candidate.data?.reportDraft?.file?.id!==item.id)continue;
  const store=new TaskDatasetStore(directory,candidate.scope,{additionalScopes:candidate.data.authorizedDatasetScopes??[]}),saved=await store.get(candidate.id,{range:{offset:0,limit:0}}),draft=saved.data.reportDraft;
  if(draft.file.sha256!==item.sha256||draft.file.rowCount!==item.rowCount||draft.file.bytes!==item.bytes)fail('文件与计算配方绑定不一致');
  if(bound)fail('同一文件出现多个计算配方，不能猜选');bound=saved;storage=store;
 }
 if(!bound)fail('未找到与当前文件摘要绑定的计算配方；不重复生成或查询数据库');
 const data=bound.data,draft=data.reportDraft;
 if(JSON.stringify(data.columns)!==JSON.stringify(receipt.columnRules.map(c=>c.label))||bound.storedRowCount!==item.rowCount||draft.keys.length!==item.rowCount)fail('文件列或对象数量与核验记录不一致');
 const sources=new Map();for(const s of draft.sources){const saved=await storage.get(s.datasetRef);const d=saved.data,index=new Map();for(const row of d.rows){const key=row[s.keyColumn];if(typeof key!=='string'||!key||index.has(key))fail('计算来源主键为空或重复');index.set(key,row);}sources.set(s.name,{...d,index,readAt:saved.readAt,keyColumn:s.keyColumn,datasetRef:s.datasetRef});}
 const validate=(v,depth=0)=>{if(!v||typeof v!=='object')fail('计算配方超出固定表达式范围');if(v.op==='constant'){decimal(v.value);return;}if(v.op==='key')return;if(v.op==='field'){if(!sources.get(v.source)?.columns.includes(v.column))fail('计算配方字段不存在');return;}if(!['add','subtract','min','percentage','divide'].includes(v.op)||!Array.isArray(v.args)||v.args.length<2)fail('计算配方包含不支持的表达式');v.args.forEach(c=>validate(c,depth+1));};draft.columns.forEach(c=>validate(c.value));
 const evaluate=(e,key)=>{if(e.op==='key')return key;if(e.op==='field'){const v=sources.get(e.source).index.get(key)?.[e.column];if(v===undefined||v===null){if(e.missing==='zero')return '0';if(e.missing==='empty')return '';fail('计算缺失值没有明确规则');}return v;}if(e.op==='constant')return String(e.value);if(e.op==='divide'){if(e.args.length!==2)throw new Error('divide requires two operands');return divide(evaluate(e.args[0],key),evaluate(e.args[1],key),e);}if(e.op==='percentage'){if(e.args.length!==2)fail('percentage requires two operands');return percentage(evaluate(e.args[0],key),evaluate(e.args[1],key),e);}const values=e.args.map(x=>decimal(evaluate(x,key)));return format(values.slice(1).reduce((a,b)=>e.op==='add'?a+b:e.op==='subtract'?a-b:a<b?a:b,values[0]));};
 const rowAt=index=>draft.columns.map(c=>evaluate(c.value,draft.keys[index]));
 const previewRows=[];
 function* rows(){for(let i=0;i<draft.keys.length;i++){const row=rowAt(i);if(i<3)previewRows.push(row);yield row;}}
 const recomputed=await streamReportCsv(data.columns,rows());
 if(recomputed.bytes!==item.bytes||recomputed.sha256!==item.sha256)fail('实际CSV与绑定配方的逐行重算不一致，不能认定已修正');
 const columns=draft.columns.map((c,i)=>({label:c.label,value:c.value,definition:receipt.columnRules[i].definition,evidence:receipt.columnRules[i].evidence}));
 const sourceList=[...sources].map(([name,d])=>({name,datasetRef:d.datasetRef,keyColumn:d.keyColumn,columns:d.columns,rowCount:d.rows.length,readAt:d.readAt,queryDefinition:d.queryDefinition??null,inputEvidence:d.inputEvidence??null,derivation:d.derivation??null}));
 const population=await storage.get(receipt.coverage.populationRef),fileKeys=new Set(draft.keys),comparisons=[],visited=new Set();
 const describe=(ref,key,d)=>({datasetRef:ref,keyColumn:key,rowCount:d.rowCount??d.rows.length,inputEvidence:d.inputEvidence??null,queryDefinition:d.queryDefinition?{sql:d.queryDefinition.sql.slice(0,1400),params:d.queryDefinition.params.slice(0,20)}:null});
 const compareScope=async(ref,key,include=false)=>{
  const identity=ref+':'+key,traversed=visited.has(identity);if(traversed&&(!include||comparisons.some(c=>c.datasetRef===ref&&c.keyColumn===key)))return;visited.add(identity);
  const saved=await storage.openRows(ref),d=saved.data,derivation=d.derivation;
  if(!d.columns.includes(key))fail('范围依赖主键不存在');
  const keys=new Set();for await(const row of saved.rows())keys.add(row[key]);
  const unique=keys.size===saved.rowCount&&!keys.has(null)&&!keys.has('');
  if(unique&&include){const onlyReference=[...keys].filter(k=>!fileKeys.has(k)),onlyFile=[...fileKeys].filter(k=>!keys.has(k));comparisons.push({...describe(ref,key,{...d,rowCount:saved.rowCount}),onlyReferenceCount:onlyReference.length,onlyFileCount:onlyFile.length,onlyReferencePreview:onlyReference.slice(0,3).map(k=>String(k).slice(0,80)),onlyFilePreview:onlyFile.slice(0,3).map(k=>String(k).slice(0,80))});}
  if(traversed)return;
  if(['dataset_transform','dimension_extension'].includes(derivation?.kind)&&key===derivation.args.keyColumn)await compareScope(derivation.args.datasetRef,key,true);
  if(derivation?.kind==='left_lookup'&&key===derivation.keyColumn){await compareScope(derivation.datasetRef,key);for(const lookup of derivation.lookups.filter(l=>l.sourceColumn===key))await compareScope(lookup.datasetRef,lookup.targetColumn,true);}
 };
 await compareScope(receipt.coverage.populationRef,receipt.coverage.populationKey,true);for(const source of draft.sources)await compareScope(source.datasetRef,source.keyColumn);
 const loadPeriodSource=async ref=>{const saved=await storage.get(ref);return {...saved.data,readAt:saved.readAt,snapshotId:saved.snapshotId};};
 const validation={openRows:ref=>storage.openRows(ref)};
 for(const ref of new Set([receipt.coverage.populationRef,...draft.sources.map(source=>source.datasetRef)])){
  const saved=await validation.openRows(ref);
  await verifyPeriodDataset(saved.data,loadPeriodSource,{...validation,state:validation.state??={visiting:new Set(),done:new Set()},ref,rowStream:saved.rows});
 }
 const populationAudit={selected:{...describe(receipt.coverage.populationRef,receipt.coverage.populationKey,population.data),scopeEvidence:receipt.scopeEvidence,...(population.data.derivation?.kind==='random_sample'?{sampling:population.data.derivation.audit}:{})},comparisons,note:'这些是实际来源与主键直接关联的完整集合，不自动等于应纳入的业务范围。逐项对照原问题和源码确定全集/子集，不能把有金额记录自动当全部对象，也不能因有零金额而排除对象；多层组织维度可能本来不属于同一全集。差异须明确审阅，不因名称相似猜测。'};
 const checks=receipt.totals??[];
 const binding={fileId:item.id,sourceJobId,datasetRef:bound.id,sha256:item.sha256,verificationHash:item.verificationHash,rowCount:item.rowCount};
 const audit={status:'passed',checkedRows:item.rowCount,checkedCells:item.rowCount*columns.length,note:'实际CSV逐行等于绑定固定公式的计算结果；业务口径仍需对照原问题和来源依据审阅。'};
 if(section==='rows'){
  const selected=requestedColumns??data.columns;if(!Array.isArray(selected)||!selected.length||new Set(selected).size!==selected.length||selected.some(c=>!data.columns.includes(c)))fail('实际文件行审阅须选择已存在且唯一的表头');
  const indices=selected.map(c=>data.columns.indexOf(c)),items=[];let bytes=0;
  for(let i=offset;i<Math.min(item.rowCount,offset+limit);i++){const row=rowAt(i);const entry={rowNumber:i+1,key:draft.keys[i],values:indices.map(n=>cell(row[n]).slice(1,-1).replaceAll('""','"'))},size=Buffer.byteLength(JSON.stringify(entry));if(items.length&&bytes+size>16000)break;items.push(entry);bytes+=size;}
  return {binding,section,headers:selected,offset,items,totalCount:item.rowCount,nextOffset:offset+items.length<item.rowCount?offset+items.length:null,calculationAudit:audit,note:'实际CSV已逐行核验，页内保留真实值；空值展示沿文件配方，不是新查询，不以预览冒充完整读取。'};
 }
 if(section!=='summary'){const all=section==='columns'?columns:section==='sources'?sourceList:section==='scope'?comparisons:checks;const items=all.slice(offset,offset+limit);const result={binding,section,items,totalCount:all.length,nextOffset:offset+items.length<all.length?offset+items.length:null,calculationAudit:audit};return result;}
 const result={binding,status:'verified',delivery:{owner:'AgentOS outbox',requiresModelDownloadUrl:false,trigger:'final accepted review and completed ready job',deliveryReceiptProvided:false,note:'这是实际文件核验资料；发送回执由系统单独记录，不能要求先出现下载URL才接受文件。'},headers:data.columns,columns:columns.map(c=>({...c,definition:c.definition.slice(0,240),evidence:c.evidence.slice(0,200)})),sources:sourceList.map(d=>({...d,queryDefinition:d.queryDefinition?{sql:d.queryDefinition.sql.slice(0,1000),params:d.queryDefinition.params.slice(0,20)}:null,derivation:d.derivation?{kind:d.derivation.kind,lookupChecks:d.derivation.lookupChecks,audit:d.derivation.audit,args:d.derivation.args}:null})),coverage:receipt.coverage,populationAudit,checks,readWindow:receipt.readWindow,calculationAudit:audit,preview:previewRows,limited:true,note:'按文件ID绑定的实际配方与CSV审阅资料，不是新的数据库查询。文本和来源为有界摘要；细节可用inspect_report的columns/sources/checks分页读取。不因未查询数据库把已有文件说成无记录。'};
 if(Buffer.byteLength(JSON.stringify(result))>22000){result.preview=[];result.populationAudit.comparisons=result.populationAudit.comparisons.map(c=>({...c,queryDefinition:c.queryDefinition?{sql:c.queryDefinition.sql.slice(0,300),params:c.queryDefinition.params.slice(0,3)}:null}));result.sources=result.sources.map(s=>({...s,queryDefinition:s.queryDefinition?{sql:s.queryDefinition.sql.slice(0,200),params:s.queryDefinition.params.slice(0,3)}:null}));}
 if(Buffer.byteLength(JSON.stringify(result))>22000){result.populationAudit.comparisons=result.populationAudit.comparisons.map(c=>({...c,queryDefinition:null,onlyReferencePreview:[],onlyFilePreview:[],detailsPaged:true}));}
 if(Buffer.byteLength(JSON.stringify(result))>22000){result.columns=result.columns.slice(0,4);result.columnPaging={totalCount:columns.length,shownCount:result.columns.length,nextOffset:4,tool:'inspect_report',section:'columns'};}
 if(Buffer.byteLength(JSON.stringify(result))>22000){result.headers=result.headers.slice(0,12);result.headersLimited=true;}
 if(Buffer.byteLength(JSON.stringify(result))>22000){
  result.sources=result.sources.slice(0,3);result.sourcePaging={totalCount:sourceList.length,shownCount:result.sources.length,nextOffset:result.sources.length<sourceList.length?result.sources.length:null,tool:'inspect_report',section:'sources'};
  result.checks=result.checks.slice(0,4);result.checkPaging={totalCount:checks.length,shownCount:result.checks.length,nextOffset:result.checks.length<checks.length?result.checks.length:null,tool:'inspect_report',section:'checks'};
  result.populationAudit={selected:{datasetRef:populationAudit.selected.datasetRef,keyColumn:populationAudit.selected.keyColumn,rowCount:populationAudit.selected.rowCount},comparisons:populationAudit.comparisons.slice(0,2).map(({datasetRef,keyColumn,rowCount,onlyReferenceCount,onlyFileCount})=>({datasetRef,keyColumn,rowCount,onlyReferenceCount,onlyFileCount})),note:'完整范围证据已保存；摘要超限时只展示结论，用inspect_report的scope分页读取细节。'};
 }
 if(Buffer.byteLength(JSON.stringify(result))>22000){
  return {binding,status:'verified',delivery:result.delivery,headers:result.headers.slice(0,12),headersLimited:data.columns.length>12,calculationAudit:audit,coverage:{populationRef:receipt.coverage.populationRef,populationKey:receipt.coverage.populationKey,rowCount:receipt.coverage.rowCount},paging:{columns:{totalCount:columns.length,tool:'inspect_report',section:'columns'},sources:{totalCount:sourceList.length,tool:'inspect_report',section:'sources'},scope:{totalCount:comparisons.length,tool:'inspect_report',section:'scope'},checks:{totalCount:checks.length,tool:'inspect_report',section:'checks'},rows:{totalCount:rows.length,tool:'inspect_report',section:'rows'}},limited:true,note:'实际CSV、固定配方、来源范围和校验记录已全部验证通过。完整证据较大，此处提供有界摘要；按需用inspect_report分页读取，不重复查询业务数据。'};
 }
 return result;
}
export async function reportReviewEvidence(dataDir,job){
 const verified=job.reportFiles?.filter(f=>f.verificationHash)??[];
 const item=verified.filter(f=>f.kind!=='document').at(-1)??verified.at(-1);if(!item)return null;
 try{
  const primary=await inspectReport(dataDir,job,{fileId:item.id});
  primary.relatedReports=[];let reviewBytes=Buffer.byteLength(JSON.stringify(primary));
  for(const file of (job.reportFiles??[]).filter(f=>f.verificationHash&&f.id!==item.id)){
   // The final source-review phase cannot call environment tools directly.  Carry
   // the same bounded, hash-bound summary for every component file so a
   // multi-file report does not lose its columns, sources or checks merely
   // because another file happened to be finalized last.
   try{const r=await inspectReport(dataDir,job,{fileId:file.id}),bytes=Buffer.byteLength(JSON.stringify(r));
    if(reviewBytes+bytes<=96000){primary.relatedReports.push(r);reviewBytes+=bytes;}
    else {
     const worksheetAudit=r.contentAudit?.worksheets;
     primary.relatedReports.push({status:r.status,binding:r.binding,headers:r.headers,calculationAudit:r.calculationAudit,populationAudit:r.populationAudit,
      ...(worksheetAudit?{contentAudit:{structure:r.contentAudit.structure,worksheets:worksheetAudit}}:{}),
      limited:true,note:'多文件审阅资料已精简，保留文件哈希及适用的计算、范围和逐表审计。'});
    }
   }
   catch{primary.relatedReports.push({status:'unavailable',binding:{fileId:file.id}});}
  }
  primary.reviewAccess={mode:'controller_preloaded',sourceStageToolRequired:false,
   note:'每份文件已由控制面按fileId、哈希、配方和实际CSV预载有界审阅资料；源码汇总阶段不需要也不能再次调用环境inspect_report。'};
  return primary;
 }catch{return {status:'unavailable',binding:{fileId:item.id},note:'本机文件审阅校验失败；这是读取/绑定缺口，不是已证实的计算公式错误。请用inspect_report核对该文件，不能要求用户提供本机已有CSV或重复取数。'};}
}
