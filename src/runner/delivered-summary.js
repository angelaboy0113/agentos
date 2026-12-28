import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {reportFile} from '../shared/report-files.js';
import {records} from '../shared/report-parts.js';
import {reportCsvRecord} from '../shared/report-revision.js';
import {rowMap,rowSet,tick} from '../shared/report-workspace.js';
import {amount,format} from '../shared/dataset-summary.js';

const fail=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};
const mismatch=()=>fail('原文件逐组复算未通过，请核对完整行、分组维度、指标及对应原列');
const scale=10n**12n;

// Resolve column aliases separately for each import. Only raw CSV offsets
// identify a dimension or measure across two independently projected inputs.
async function plan(owner,data,key){
 const recipe=data?.derivation;
 if(recipe?.kind!=='dataset_summary'||recipe.version!==1)fail('仅支持直接按已交付原CSV汇总，不接受过滤、拼接或其他中间转换');
 const {datasetRef,groupColumns,aggregates,rowKey='group_key'}=recipe.args;
 const raw=await owner.describeEvidence(datasetRef),input=raw?.inputEvidence;
 if(key!==rowKey||!raw?.complete||raw.derivation||raw.reportDraft||input?.kind!=='delivered-report')mismatch();
 const aliases=new Map(input.columns.map(c=>[c.as,c.index]));
 const offset=name=>{
  const i=aliases.get(name);
  if(!Number.isSafeInteger(i)||i<0||i>=input.headers.length)mismatch();
  return i;
 };
 const dimensions=groupColumns.map(offset);
 if(new Set(dimensions).size!==dimensions.length)mismatch();
 const measures=aggregates.map(({as,op,column,weightColumn})=>{
  if(!['count','count_distinct','sum','weighted_sum'].includes(op))fail('原文件汇总仅核验计数、去重计数、求和及加权求和');
  return {as,op,index:op==='count'?null:offset(column),weight:op==='weighted_sum'?offset(weightColumn):null};
 });
 return {input,dimensions,measures,groupColumns,rowKey,data};
}

function resolveParent(job,input){
 const s=job?.attachments?.map(a=>a.source).find(a=>a?.kind==='delivered-report'&&
  a.sourceJobId===input.sourceJobId&&a.report?.id===input.fileId&&a.sha256===input.sha256&&a.report.sha256===input.sha256&&
  a.deliveredAt===input.deliveredAt&&Number.isFinite(Date.parse(a.deliveredAt))&&a.sourceJobId!==job.id&&
  a.projectId&&a.projectId===job.projectId&&a.originProfile&&a.originProfile===job.originProfile&&a.chatId&&a.chatId===job.chatId&&
  (!a.sourceEnvironment||a.sourceEnvironment===job.sourceEnvironment));
 if(!s||s.report.kind==='document'||s.report.rowCount!==input.rowCount)fail('原交付CSV未绑定到本任务或已超出当前授权范围');
 return s;
}

// Reopen the registered parent and reduce the bytes independently. Neither
// the imported rows nor any digest of the proposed summary is a baseline.
async function recalculate(owner,parent,plans){
 const {file,receipt}=await reportFile(owner.dataDir,parent.sourceJobId,parent.report,{includeContent:false,includeReceipt:true});
 const groups=rowMap(),seen=rowSet(),hash=createHash('sha256');
 const metrics=[];
 for(const p of plans)for(const m of p.measures){
  const id=JSON.stringify([m.op,m.index,m.weight]);
  m.slot=metrics.findIndex(x=>x.id===id);
  if(m.slot<0)m.slot=metrics.push({...m,id})-1;
 }
 const empty=()=>metrics.map(()=>'0');
 const {dimensions,input}=plans[0];
 if(!dimensions.length)groups.set('[]',empty());
 let rows=0,header;
 for await(const chunk of records(file,Number.MAX_SAFE_INTEGER)){
  hash.update(chunk);
  const row=reportCsvRecord(chunk,{first:!header});
  if(!header){
   header=row;
   if(!same(input.headers,header)||new Set(header).size!==header.length)mismatch();
   continue;
  }
  if(row.length!==header.length)mismatch();
  if(++rows%2048===0){await owner.check();await tick();}
  const key=JSON.stringify(dimensions.map(i=>row[i])),values=groups.get(key)??empty();
  for(const [i,{op,index,weight}] of metrics.entries()){
   let delta=scale;
   if(op==='count_distinct'){
    const token=JSON.stringify([key,i,row[index]]);
    if(seen.has(token))continue;
    seen.add(token);
   }else if(op!=='count'){
    delta=amount(row[index]);
    if(weight!==null){
     delta*=amount(row[weight]);
     if(delta%scale)mismatch();
     delta/=scale;
    }
   }
   values[i]=String(BigInt(values[i])+delta);
  }
  groups.set(key,values);
 }
 if(!header||rows!==input.rowCount||hash.digest('hex')!==parent.sha256)mismatch();
 const totals=metrics.map(()=>0n);
 let count=0;
 for(const [,v] of groups){
  if(++count%2048===0)await tick();
  v.forEach((n,i)=>{totals[i]+=BigInt(n);});
 }
 for(const p of plans){
  const checked=rowSet();
  let n=0;
  for(const row of p.data.rows){
   if(++n%2048===0)await tick();
   const key=JSON.stringify(p.groupColumns.map(c=>row[c])),values=groups.get(key);
   if(!values||checked.has(key)||row[p.rowKey]!==createHash('sha256').update(key).digest('hex'))mismatch();
   checked.add(key);
   for(const m of p.measures)if(row[m.as]!==format(BigInt(values[m.slot])))mismatch();
  }
  if(n!==count)mismatch();
 }
 return {totals:totals.map(format),groups:count,readWindow:receipt.readWindow??null};
}

export async function verifyDeliveredSummary(owner,draft,args,sources,population){
 const request=owner.job?.currentQuestion||owner.originalQuestion;
 if(!/(?:文件|附件|表格|表中|上[述一份次个张]|原表|明细表|csv|report|file|attachment)/i.test(request)||
    /(?:重新取数|刷新数据|从库重查|实时数据|最新数据|refresh data)/i.test(request))fail('仅在用户要求沿用原交付文件时按文件汇总，需要刷新时必须核验当前查询');
 if(draft.sources.length!==1)fail('原交付CSV汇总只允许一个直接汇总来源');
 const {name,keyColumn}=draft.sources[0];
 const source=await plan(owner,sources.get(name),keyColumn);
 const base=population===source.data?source:await plan(owner,population,args.populationKey);
 const parent=resolveParent(owner.job,source.input);
 if(args.populationKey!==base.rowKey||parent!==resolveParent(owner.job,base.input)||
    !same(base.input.headers,source.input.headers)||!same(source.dimensions,base.dimensions))mismatch();
 const output=draft.columns.map(({value})=>{
  if(value.op!=='field'||value.source!==name)fail('原交付汇总列须直接引用分组维度和指标');
  return value.column;
 });
 const selected=source.measures.filter(m=>output.includes(m.as));
 if(!selected.length||new Set(output).size!==output.length||!source.groupColumns.every(c=>output.includes(c))||
    output.length!==source.groupColumns.length+selected.length)mismatch();
 const audit=await recalculate(owner,parent,[...new Set([source,base])]);
 const supplied=new Set();
 for(const c of args.checks){
  const metric=selected.find(m=>m.as===c?.column),other=base.measures.find(m=>m.as===c?.referenceColumn);
  if(!metric||!other||metric.slot!==other.slot||c.source!==name||c.referenceRef!==args.populationRef||
     (c.referenceKey??base.rowKey)!==base.rowKey||supplied.has(c.column))fail('原文件基准分量必须绑定同一维度与同一原列，不得重复或替换指标');
  supplied.add(c.column);
 }
 const totals=selected.map(m=>({name:name+':'+m.as,total:audit.totals[m.slot],referenceRef:args.populationRef,
  referenceColumn:base.measures.find(x=>x.slot===m.slot)?.as??null,evidence:'从已交付原CSV逐组独立复算，未刷新数据库'}));
 const deliveredSummary={version:1,sourceJobId:parent.sourceJobId,sourceFile:parent.report,deliveredAt:parent.deliveredAt,
  dimensions:source.dimensions,measures:selected.map(({slot,...m})=>m),groups:audit.groups,readWindow:audit.readWindow};
 return {totals,deliveredSummary};
}

// Recovery must not turn a past file grant into a new one.
export async function checkSummaryParent(owner,summary){
 const {sourceFile,sourceJobId,deliveredAt}=summary;
 const parent=resolveParent(owner.job,{sourceJobId,deliveredAt,fileId:sourceFile.id,sha256:sourceFile.sha256,rowCount:sourceFile.rowCount});
 if(summary.version!==1||parent.report.verificationHash!==sourceFile.verificationHash)mismatch();
 await reportFile(owner.dataDir,sourceJobId,sourceFile,{includeContent:false});
}
