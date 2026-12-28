import {verifyDeliveredSummary} from './delivered-summary.js';
import {writeResumableDraft} from './report-progress.js';
import {pendingReports,publishReceipt,reportBinding} from './report-recovery.js';
import {runWorkspace,workspace,external,bulkKeys,bulkIndex,rowSet,rowMap,orderedKeys,rowList,difference,tick} from '../shared/report-workspace.js';
import {sequence,isSequence} from '../shared/report-sequence.js';
import {draftKeys} from './report-chunks.js';
import {reportPlan} from './report-cost.js';
import {mysqlJsonText} from '../shared/mysql-json-text.js';
import {sampleDataset} from '../shared/dataset-sample.js';
import {extendDimension} from '../shared/dimension-extension.js';
import {datasetHash,datasetBytes,datasetJsonStatsCooperative} from '../shared/dataset-json.js';
import {buildWindowDataset} from '../shared/window-dataset.js';
import {summarizeInWorkspace,percentage,divide} from '../shared/dataset-summary.js';
import {streamDatasetTransform,transformDataset} from '../shared/dataset-transform.js';
import {buildRelationalDataset} from '../shared/dataset-relation.js';
import {deploymentEvidence} from '../shared/deployment-evidence.js';
import {queryEvidenceIdentity} from '../shared/query-evidence.js';
import {buildPeriodDataset,verifyPeriodDataset} from '../shared/period-dataset.js';
import {datasetDependencies,TaskDatasetStore,rowDigest} from './task-dataset-store.js';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {open,mkdir,rename,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import {csvChunks,streamReportCsv} from '../shared/report-csv-stream.js';
import {hashFile} from '../shared/file-digest.js';
import {reportColumns,validateReportHeaders} from '../shared/report-headers.js';

export class ReportInputError extends Error {constructor(message){super(message);this.code='REPORT_INPUT';}}

// Task-scoped evidence can resume under renewed authorization; never shared as knowledge.
// An operation can contain nested work by more than one scoped dataset owner.
// Never share a handle just because a ref string happens to match.
function localSources(owner){
 const w=workspace();if(!w)return;
 if(!w.sources.has(owner))w.sources.set(owner,{handles:new Map(),metadata:new Map(),receipts:new WeakMap()});
 return w.sources.get(owner);
}
export class ReportDatasets {
 #verifiedDerivations=new Map();
 constructor({dataDir,reportJob,forceExternal=false,signal,maxRows,previewRows=20,directory,authorize=async()=>{},active=()=>true,secrets=[],scope,datasetScopes=[],originalQuestion='',cacheBytes=16_000_000,snapshotWindowMs=null,dataBudgetBytes=Number.MAX_SAFE_INTEGER,reuseQueries=false,deploymentScope={},onProgress=async()=>{}}){
  this.job=reportJob;this.dataDir=dataDir;this.signal=signal;this.forceExternal=forceExternal||reportJob?.executorRecovery?.reason==='task_worker_memory';
  this.cachedDigests=new WeakMap();this.scanCounts=new Map();this.onProgress=onProgress;this.scope=scope;this.sourceScopes=new Map();this.datasetScopes=[...new Set([scope,...datasetScopes].filter(Boolean))];this.deploymentScope=deploymentScope;this.reuseQueries=reuseQueries;this.cacheBytes=cacheBytes;this.snapshotWindowMs=snapshotWindowMs;this.originalQuestion=originalQuestion;this.snapshotId=randomUUID();this.storage=directory&&scope?new TaskDatasetStore(directory,scope,{maxBytes:dataBudgetBytes,additionalScopes:datasetScopes}):null;
  this.secrets=secrets.filter(Boolean);this.maxRows=maxRows==='all'?Number.MAX_SAFE_INTEGER:maxRows;this.previewRows=Math.min(previewRows,20);this.directory=directory;this.authorize=authorize;this.active=active;this.collected=new Map();this.datasets=new Map();this.bytes=0;this.files=0;
 }
 async work(operation,args,fn){
  if(workspace()||!this.storage)return fn();
  await this.check();
  const plan=await reportPlan(this.storage,operation,args,this.forceExternal);
  return runWorkspace({...plan,operation,dataDir:this.dataDir,signal:this.signal,onProgress:this.onProgress,check:()=>this.check()},fn);
 }
 async check(){if(!this.active())throw new ReportInputError('报表查询已结束');await this.authorize();if(!this.active())throw new ReportInputError('报表查询已结束');}
 async importWorkbook(input){
  await this.check();
  if(input.kind==='workbook_catalog')return input;
  if(!this.storage||!input.inputEvidence)throw new ReportInputError('工作簿导入需要当前任务已授权的数据集目录');
  const ref='dataset-'+randomUUID(),trial=[],self=this;
  const {inputEvidence,columns}=input;
  async function* rows(){
   let count=0;
   for await(const row of input.rows){
    if(++count>self.maxRows)throw new ReportInputError('展开后的行数超过当前授权范围，未保存部分结果');
    if(trial.length<self.previewRows)trial.push(row);
    yield row;
   }
  }
  // The manifest is published only after the reader has verified EOF, not
  // when the last matching row (possibly long before EOF) was observed.
  const saved=await this.storage.saveQueryRows(ref,rows(),this.snapshotId,
   ()=>({columns,numericColumns:[],complete:true,inputEvidence,rows:[]}),()=>this.check());
  this.sourceScopes.set(ref,this.scope);
  return {datasetRef:ref,kind:'input',columns,rowCount:saved.storage.rowCount,readAt:saved.readAt,
   dataHash:saved.dataHash,complete:true,inputEvidence,preview:preview(trial,this.previewRows),
   note:'工作簿完整回读。行号对应原工作表，展开项次从 1 开始。输入用于限定范围和关联，不能用作独立金额基准或当前数据库快照。'};
 }
 async importInput(data){
  await this.check();if(!this.storage||!data.inputEvidence||!data.complete)throw new ReportInputError('缺少本任务已核验的输入数据集');
  const ref='dataset-'+randomUUID(),saved=await this.storage.save(ref,data,this.snapshotId);await this.check();this.remember(ref,{...data,snapshotId:saved.snapshotId,readAt:saved.readAt});this.sourceScopes.set(ref,this.scope);
  return {datasetRef:ref,kind:'input',columns:data.columns,rowCount:data.rows.length,readAt:saved.readAt,dataHash:saved.dataHash,complete:true,inputEvidence:data.inputEvidence,preview:preview(data.rows,this.previewRows),note:'原始用户输入，不是SQL查询、独立金额基准或同事务快照；没有自动表头、去重或补零。仅汇总已交付CSV时可直接summarize_dataset，按完整原文件逐组复核。需补查时用collect_dataset_values完整生成in_set，再从当前已批准数据库取证。'};
 }
 newSnapshot(){this.snapshotId=randomUUID();this.collected.clear();this.#verifiedDerivations.clear();}
 cleanRow(statement,row){
    const clean=Object.fromEntries(statement.columns.map(c=>{const v=statement.jsonColumns?.includes(c)&&row[c]!==null?mysqlJsonText(row[c]):row[c];if(v!==null&&!['string','number','bigint'].includes(typeof v))throw new ReportInputError(`报表含不支持的字段值：列${c}，类型${v instanceof Date?'Date':Array.isArray(v)?'array':typeof v}；日期应由驱动dateStrings保留原值，结构化字段须先核实类型，不可猜值或删列`);if(typeof v==='number'&&!Number.isSafeInteger(v))throw new ReportInputError('报表数值未以精确字符串返回，停止导出');return [c,v===null?null:this.secrets.reduce((text,secret)=>text.split(secret).join('[已隐藏]'),String(v))];}));
    if(statement.rowKey)clean[statement.rowKey.column]=hash(statement.rowKey.fields.map(c=>clean[c]));
    return clean;
 }
 scanMetadata(statement,queryHash,rows,complete){
  const data={rows,columns:[...statement.columns,...(statement.rowKey?[statement.rowKey.column]:[])],complete,numericColumns:statement.numericColumns??[],...(statement.jsonColumns?.length?{columnEncoding:Object.fromEntries(statement.jsonColumns.map(c=>[c,'mysql-json-text-v1']))}:{}),queryHash,queryDefinition:{sql:statement.sql,params:statement.params.map(v=>this.secrets.reduce((text,secret)=>text.split(secret).join('[已隐藏]'),String(v)))}};
  if(statement.recipe){const original=JSON.stringify(statement.recipe),safe=this.secrets.reduce((text,secret)=>text.split(secret).join('[已隐藏]'),original);data.recipe={...JSON.parse(safe),replayable:original===safe};}
  return data;
 }
 async collectStream(statement,reader,onCollected,queryHash,signature,boundary){
  const ref='dataset-'+randomUUID(),previewRows=[],snapshotId=this.snapshotId;
  const sql=statement.sql,parts=sql.split(' FROM ');
  // Reuse only a cardinality hint for identical filters in this tool session.
  // It cannot prove coverage. A fresh scan still has to reach its own EOF.
  const scope=hash([parts.slice(1).join(' FROM ').split(' GROUP BY ')[0].split(' ORDER BY ')[0],statement.params]);
  const metric=statement.recipe?.args?.aggregates?.find(a=>a.op==='count'&&a.column==null);
  const grouped=sql.includes(' GROUP BY ');
  const hint=!grouped&&this.scanCounts.get(scope);
  const plan=hint?{rows:hint,costly:hint>5000}:await reader.estimate(statement);
  const max=this.maxRows,limited=max<Number.MAX_SAFE_INTEGER;
  const total=plan.rows?Math.min(plan.rows,max):null;
  const started=Date.now(),self=this;
  let rows=0,pages=0,lastProgress=0,prior=null,sum=0,complete=true;
  const progress=async phase=>{
   if(phase==='reading'&&Date.now()-lastProgress<5000)return;
   lastProgress=Date.now();
   try{await this.onProgress({phase,rows,pages,elapsedMs:Date.now()-started,pagination:'stream',total,costly:plan.costly});}
   catch{/* UI delivery cannot make a failed data operation successful. */}
  };
  await progress('starting');
  async function* scan(){
   await self.check();
   for await(const batch of reader.batches(sql+(limited?' LIMIT '+(max+1):''),statement.params,plan)){
    await self.check();
    await boundary?.();
    if(!Array.isArray(batch)||!batch.length)throw new ReportInputError('无效的流式取数批次');
    pages++;
    for(const row of batch){
     if(rows===max){complete=false;continue;}
     if(statement.cursor){
      const key=statement.cursor.columns.map(c=>row[c]);
      if(key.some(v=>v==null)||prior?.every((v,i)=>String(v)===String(key[i])))throw new ReportInputError('游标主键为空或分页边界出现重复；本次结果不能作为完整数据集，请核验后重读');
      prior=key;
     }
     const clean=self.cleanRow(statement,row);
     if(metric&&grouped)sum+=Number(clean[metric.as]);
     if(previewRows.length<self.previewRows)previewRows.push(clean);
     rows++;yield clean;
    }
    await progress('reading');
   }
   await onCollected?.();
   await self.check();
   await progress('collected');
  }
  const saved=await this.storage.saveQueryRows(ref,scan(),snapshotId,()=>this.scanMetadata(statement,queryHash,[],complete),()=>this.check());
  await this.check();
  if(complete&&metric&&grouped&&Number.isSafeInteger(sum)&&sum>0)this.scanCounts.set(scope,sum);
  const result={datasetRef:ref,queryHash,dataHash:saved.dataHash,snapshotId,readAt:saved.readAt,queryDefinition:queryPreview(saved.data.queryDefinition),rowCount:rows,complete,truncated:!complete,partial:!complete,columns:saved.data.columns,preview:preview(previewRows,this.previewRows),stage:complete?'数据已流式完整读取':'达到报表行数上限；数据不完整，不能合成完整报表'};
  if(complete&&this.reuseQueries)this.collected.set(signature,result);
  return result;
 }
 async collect(statement,execute,onCollected,reader,boundary){
  await this.check();
  const queryHash=createHash('sha256').update(JSON.stringify([statement.sql,statement.params])).digest('hex');
  const signature=hash([queryHash,statement.columns,statement.numericColumns??[],statement.rowKey??null]);
  const previous=this.reuseQueries?this.collected.get(signature):null;
  if(previous){const d=await this.readDatasetRange(previous.datasetRef,0,0);if(d?.complete)return {...previous,reused:true,stage:'复用本轮同一只读事务中已完成的相同查询；保留原取数时间'};}
  if(reader&&this.storage&&this.maxRows>=5000)return this.collectStream(statement,reader,onCollected,queryHash,signature,boundary);
  const rows=[];let batch=Number.isInteger(statement.batchSize)&&statement.batchSize>=1&&statement.batchSize<=5000?statement.batchSize:500;let complete=false;
  let cursor=null,pages=0,lastProgress=0;const started=Date.now();
  const progress=async(phase)=>{if(phase==='reading'&&Date.now()-lastProgress<5000)return;lastProgress=Date.now();try{await this.onProgress({phase,rows:rows.length,pages,elapsedMs:Date.now()-started,pagination:statement.cursor?'keyset':'offset'});}catch{/* Progress delivery cannot invalidate a successful authorized database read. */}};
  await progress('starting');
  for(let offset=0;offset<=this.maxRows;){
   await this.check();const size=Math.min(batch,this.maxRows-offset+1);
   const keyset=statement.cursor,cursorParams=[];
   const bindCursor=index=>{
    cursorParams.push(cursor[index]);
    return keyset.exactIntegers?.[index]?'CAST(? AS DECIMAL(65,0))':'?';
   };
   const after=keyset&&cursor?keyset.expressions.map((expression,i)=>{
    const equal=keyset.expressions.slice(0,i).map((previous,j)=>previous+' = '+bindCursor(j));
    return '(' + [...equal,expression+' > '+bindCursor(i)].join(' AND ') + ')';
   }).join(' OR '):null;
   const marker=statement.sql.includes(' GROUP BY ')?' GROUP BY ':' ORDER BY ';
   const sql=after?statement.sql.replace(marker,` AND (${after})${marker}`):statement.sql;
   let page;try{[page]=await execute({sql:`${sql} LIMIT ${size}${keyset?'':` OFFSET ${offset}`}`},[...statement.params,...cursorParams]);}catch(error){if(error.code==='REMOTE_PAGE_TOO_LARGE'&&batch>1){batch=Math.max(1,Math.floor(batch/2));continue;}throw error;}
   await this.check();pages++;if(!Array.isArray(page)||page.length>size)throw new ReportInputError('报表分页返回异常');
   let next=cursor;
   for(const row of page){
    if(keyset){
     const key=keyset.columns.map(column=>row[column]);
     if(key.some(value=>value===null||value===undefined)||next?.every((value,index)=>String(value)===String(key[index])))
      throw new ReportInputError('游标主键为空或分页边界出现重复；本次结果不能作为完整数据集，请核验后重读');
     next=key;
    }
    if(rows.length===this.maxRows)break;
    const clean=this.cleanRow(statement,row);
    rows.push(clean);
   }
   await progress('reading');
   if(page.length<size){complete=true;break;}
   if(page.length>this.maxRows-offset)break;
   await boundary?.();
   offset+=page.length;
   if(keyset&&page.length)cursor=next;
   if(statement.batchSize&&page.length){const average=Buffer.byteLength(JSON.stringify(page))/page.length;batch=Math.max(1,Math.min(statement.cursor?5000:500,Math.floor(2000000/Math.max(1,average*1.5))));}
  }
  await onCollected?.();
  await progress('collected');
  // A short final page proves completion; exactly-at-cap requires one look-ahead.
  const ref=`dataset-${randomUUID()}`,data=this.scanMetadata(statement,queryHash,rows,complete);
  let dataHash;
  let readAt=new Date().toISOString();if(complete&&this.storage){await this.check();const saved=await this.storage.save(ref,data,this.snapshotId);readAt=saved.readAt;dataHash=saved.dataHash;await this.check();}
  dataHash??=datasetHash(data);
  this.remember(ref,{...data,snapshotId:this.snapshotId,readAt});
  const result={datasetRef:ref,queryHash,dataHash,snapshotId:this.snapshotId,readAt,queryDefinition:queryPreview(data.queryDefinition),rowCount:rows.length,complete,truncated:!complete,partial:!complete,columns:data.columns,preview:preview(rows,this.previewRows),stage:complete?'分组数据已完整读取':'达到报表行数上限；数据不完整，不能合成完整报表'};
  if(complete&&this.reuseQueries)this.collected.set(signature,result);return result;
 }
 async list({offset=0,limit=20,kind,columns=[]}={}){
  await this.check();
  if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>20||kind!==undefined&&!['query','input','derived','report_draft','sample'].includes(kind)||!Array.isArray(columns)||columns.some(c=>typeof c!=='string'))throw new ReportInputError('Invalid dataset catalog offset/limit/kind/columns');
  const all=(this.storage?await this.storage.list({includePartial:kind==='sample',lightweight:true}):[]).filter(d=>(kind===undefined||d.kind===kind)&&columns.every(c=>d.columns.includes(c)));
  await this.check();
  all.sort((a,b)=>Number(b.kind==='report_draft')-Number(a.kind==='report_draft')||(b.createdAt??b.readAt).localeCompare(a.createdAt??a.readAt)||a.datasetRef.localeCompare(b.datasetRef));
  this.catalogHints=all;
  const datasets=[];let bytes=0;
  for(const item of all.slice(offset,offset+limit)){const size=Buffer.byteLength(JSON.stringify(item));if(datasets.length&&bytes+size>16000)break;datasets.push(item);bytes+=size;}
  return {datasets,totalCount:all.length,nextOffset:offset+datasets.length<all.length?offset+datasets.length:null,note:kind==='sample'?'Saved partial evidence only. Inspect sample rows and columns for structure; never use samples as full report populations.':'Catalog only. manifest_only validates metadata, not row contents. Full reads and finalization recheck every block. Use kind=sample to locate saved partial evidence. createdAt is artifact creation; readAt is source acquisition.'};
 }
 async finalizationHints(data,loaded=new Map()){
  const required=requiredChecks(data);
  if(external()&&!loaded.size)return {expectedColumns:data.columns,requiredChecks:required,checkCandidates:[],populationCandidates:[],populationCandidatesLimited:true,checkCandidatesLimited:true,note:'范围提示只读配方；未核对整表。请从当前授权目录选择实际范围和独立合计基准。'};
  const validation={},keys=external()?{size:data.reportDraft.file.rowCount}:rowSet(data.reportDraft.keys??draftKeys(data.datasetRef,data.reportDraft,this.storage.root)),sourceKeys=new Set(data.reportDraft.sources.map(s=>s.keyColumn)),populations=[],checks=[];
  const catalog=[...new Map([...(this.catalogHints??[]),...[...this.datasets].map(([datasetRef,d])=>({datasetRef,complete:d.complete,rowCount:d.rows.length,kind:d.reportDraft?'report_draft':d.queryDefinition?'query':'derived',columns:d.columns,numericColumns:d.numericColumns??[],queryIdentity:queryEvidenceIdentity(d),readAt:d.readAt,queryHash:d.queryHash}))].map(x=>[x.datasetRef,x])).values()];
  for(const c of required){const source=loaded.get(c.source)??await this.restore(data.reportDraft.sources.find(s=>s.name===c.source).datasetRef);checks.push({...c,sourceProof:await this.windowEvidence(source,c.column,validation),referenceCandidates:[]});}
  for(const item of catalog){
   if(!item.complete||!['query','input'].includes(item.kind)||!(item.rowCount===keys.size||required.some(c=>item.columns.includes(c.column))))continue;
   // Suggestions reuse the previously verified catalog; they are not receipts.
   // Never rescan or retain every large raw dataset merely to build tool hints.
   if(external()&&item.rowCount===keys.size&&!data.reportDraft.population){
    // The composition pass already checked key uniqueness and formed the union.
    for(const s of data.reportDraft.sources)if(item.datasetRef===s.datasetRef&&loaded.has(s.name))
      populations.push({datasetRef:item.datasetRef,populationKey:s.keyColumn,rowCount:item.rowCount,queryHash:item.queryHash,readAt:item.readAt});
   }
   if(!external()&&item.rowCount===keys.size){
    const full=await this.restore(item.datasetRef);
    const candidates=full.columns;
    for(const keyColumn of candidates){
     const values=rowSet();let match=true;
     for(const row of full.rows){
      const key=row[keyColumn];if(typeof key!=='string'||!keys.has(key)||values.has(key)){match=false;break;}
      values.add(key);if(values.size%4096===0)await tick();
     }
     if(match&&values.size===keys.size)populations.push({datasetRef:item.datasetRef,populationKey:keyColumn,rowCount:full.rows.length,queryHash:full.queryHash,readAt:full.readAt});
     values.clear();
    }
   }
   for(const check of checks){if(!item.numericColumns?.includes(check.column)||!item.queryIdentity||check.sourceProof.ids.includes(item.queryIdentity))continue;check.referenceCandidates.push({referenceRef:item.datasetRef,referenceColumn:check.column,referenceKeyCandidates:item.columns.filter(c=>sourceKeys.has(c)),rowCount:item.rowCount,readAt:item.readAt});}
  }
  return {expectedColumns:data.columns,requiredChecks:required,checkCandidates:checks.map(({sourceProof,referenceCandidates,...c})=>({...c,referenceCandidates:referenceCandidates.slice(0,8),referenceCandidatesLimited:referenceCandidates.length>8})),populationCandidates:populations.slice(0,12),populationCandidatesLimited:populations.length>12,note:'Previously verified catalog/resident datasets only; refresh list_datasets for additional saved evidence. Structural candidates only: matching draft keys or distinct raw-query provenance does not establish the original business scope, filters or amounts. Verify original requirements and definitions; do not shrink scope to match the draft. Different aliases and derived baselines remain supported explicitly. Use list_datasets pagination for additional saved candidates. No query executed and no verification receipt issued.'};
 }
 async inspect(args={}){return this.work('inspect',args,()=>this._inspect(args));}
 async _inspect({datasetRef,offset=0,limit=20,columns,sections}={}){
  await this.check();
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100)throw new ReportInputError('Inspect needs nonnegative offset and limit 1..100');
  const data=await this.readDatasetRange(datasetRef,offset,limit,true,true);
  if(!data)throw new ReportInputError('Invalid dataset reference');
  columns??=data.columns;
  const allowedSections=['preview','queryDefinition','derivation','dependencies','reportDraft'];
  if(sections!==undefined&&(!Array.isArray(sections)||!sections.length||sections.some(s=>!allowedSections.includes(s))))throw new ReportInputError('sections须为preview/queryDefinition/derivation/dependencies/reportDraft的非空数组');
  if(offset>data.rowCount||!Array.isArray(columns)||!columns.length||new Set(columns).size!==columns.length||columns.some(c=>!data.columns.includes(c)))throw new ReportInputError('Inspect needs actual columns and nonnegative offset, limit 1..100');
  const rows=[];let bytes=0;
  for(const row of data.rows){const selected=Object.fromEntries(columns.map(c=>[c,row[c]])),size=Buffer.byteLength(JSON.stringify(selected));if(bytes+size>8000)break;rows.push(selected);bytes+=size;}
  const dependencies=[];
  for(const ref of datasetDependencies(data)){const d=await this.readDatasetRange(ref,0,0,false,true);if(d)dependencies.push({datasetRef:ref,kind:d.reportDraft?'report_draft':d.derivation?.kind??'query',columns:d.columns,rowCount:d.rowCount,queryHash:d.queryHash,dependencies:datasetDependencies(d)});}
  const populationPlans=[];
  for(const source of data.reportDraft?.sources??[]){const d=await this.readDatasetRange(source.datasetRef,0,0,false,true);if(d?.derivation?.kind==='period_grid'){const a=d.derivation.args;populationPlans.push({tool:'period_dataset',arguments:{populationRef:a.populationRef,keyColumns:a.keyColumns,period:a.period,rowKey:a.rowKey??'period_key',sources:[]},keyColumn:a.rowKey??'period_key'});}}
  const q=data.queryDefinition;
  await this.check();
  const result={datasetRef,verification:data.verification??'resident',inputEvidence:data.inputEvidence??null,columns:data.columns,rowCount:data.rowCount,complete:data.complete,historical:Date.now()-Date.parse(data.readAt)>86400000,preview:rows,previewOffset:offset,nextOffset:offset+rows.length<data.rowCount?offset+rows.length:null,previewBlocked:rows.length===0&&offset<data.rowCount,previewNote:'Saved evidence only, no database read; old readAt is historical, not current. If previewBlocked, select fewer columns or use read_dataset for a long cell. Preview is not a complete population.',readAt:data.readAt,snapshotId:data.snapshotId,queryHash:data.queryHash,sourceRead:data.sourceRead,queryDefinition:q?{sql:q.sql.slice(0,6000),params:q.params.slice(0,50),limited:q.sql.length>6000||q.params.length>50}:null,derivation:data.derivation,dependencies,reportDraft:data.reportDraft?{sources:data.reportDraft.sources,columns:data.reportDraft.columns,finalization:{...await this.finalizationHints({...data,datasetRef}),populationPlans,snapshotWindowMs:this.snapshotWindowMs,note:'Each numeric check requires a different raw query. A period coverage population is a separate period_dataset with sources=[], not a metric grid. populationPlans only describe existing population/range; verify business scope and raw provenance before use.'}}:undefined};
  if(sections)for(const section of allowedSections)if(!sections.includes(section))delete result[section];
  result.omittedSections=[];
  for(const section of ['preview','dependencies','derivation','queryDefinition','reportDraft']){
   if(Buffer.byteLength(JSON.stringify(result))<=22000)break;
   if(result[section]!==undefined){delete result[section];result.omittedSections.push(section);}
  }
  if(result.omittedSections.length)result.sectionNote='响应过大；omittedSections未展示，不代表为空。用sections指定其中一项读取；预览改选更少columns。';
  if(result.omittedSections.includes('preview')){result.nextOffset=offset;result.previewBlocked=true;}
  return result;
 }
 async restore(ref){
  const local=localSources(this),memo=local?.handles;
  if(memo?.has(ref)){await this.check();return memo.get(ref);}
  const cached=this.datasets.get(ref);
  if(cached){
   await this.check();
   if(this.storage&&this.cachedDigests.get(cached)!==(await datasetJsonStatsCooperative({...cached,readAt:undefined},tick)).hash)
    throw new ReportInputError('内存副本与原始查询或派生数据摘要重算不一致，保留磁盘来源待核对');
   if(!this.storage){this.datasets.delete(ref);this.datasets.set(ref,cached);return cached;}
   // Even an intact memory copy cannot prove the backing files still match.
  }
  await this.check();if(!this.storage)return null;
  let saved;try{saved=await this.storage.get(ref,{lazy:workspace()?external():'auto'});}catch{throw new ReportInputError('数据集范围、文件或摘要校验失败；先调用list_datasets核对本任务已有成果，必要时重新取数。');}await this.check();
  if(saved.data.rows.length>this.maxRows)throw new ReportInputError('恢复数据集超过当前授权行数上限');
  this.sourceScopes.set(ref,saved.scope);
  const data={...saved.data,readAt:saved.readAt,snapshotId:saved.snapshotId};
  // An earlier observation in this phase can widen the evidence window. A
  // newer timestamp in memory can never supersede a persisted observation.
  if(cached&&cached.readAt!==undefined&&cached.readAt!==saved.readAt){
   const start=Date.parse(cached.readAt),recorded=Date.parse(saved.readAt);
   if(!Number.isFinite(start)||start>recorded)throw new ReportInputError('不能用缓存改写原始查询的取数时间');
   data.readAt=cached.readAt;
   data.readThroughAt=new Date(Math.max(recorded,Date.parse(data.readThroughAt??saved.readAt))).toISOString();
  }
  if(isSequence(data.rows)){
   memo?.set(ref,data);
   if(local&&!data.reportDraft){
    // Issued only after TaskDatasetStore has checked all chunk paths, bytes,
    // hashes, scope and complete logical digest, in this operation.
    local.receipts.set(data,{ref,rows:Object.freeze(data.rows),signature:datasetHash([
     ref,saved.scope,saved.snapshotId,saved.readAt,saved.dataHash,saved.storage
    ])});
   }
  }else this.remember(ref,data);
  return data;
 }
 async readDatasetRange(ref,offset,limit,allowPartial=false,previewOnly=false){
  const data=this.datasets.get(ref);
  if(data&&!this.storage)return {...data,rows:data.rows.slice(offset,offset+limit),rowCount:data.rows.length};
  await this.check();
  if(!this.storage)return null;
  let saved;
  try{saved=previewOnly?await this.storage.preview(ref,{offset,limit,allowPartial}):await this.storage.get(ref,{range:{offset,limit},allowPartial});}
  catch{throw new ReportInputError('数据集范围、文件或摘要校验失败；先调用list_datasets核对本任务已有成果，必要时重新取数。');}
  await this.check();
  this.sourceScopes.set(ref,saved.scope);
  if(saved.storedRowCount>this.maxRows)throw new ReportInputError('恢复数据集超过当前授权行数上限');
  return {...saved.data,...(previewOnly?{verification:saved.verification}:{}),rowCount:saved.storedRowCount,readAt:saved.readAt,snapshotId:saved.snapshotId};
 }
 // Only evict memory copies backed by validated task storage; disk references stay immutable.
 remember(ref,data){
  if(isSequence(data.rows)||isSequence(data.reportDraft?.keys))return;
  const size=datasetBytes(data,this.cacheBytes);
  if(this.datasets.has(ref)){this.bytes-=Buffer.byteLength(JSON.stringify(this.datasets.get(ref)));this.datasets.delete(ref);}
  if(this.storage){while(this.bytes+size>this.cacheBytes&&this.datasets.size){const oldest=this.datasets.keys().next().value;this.bytes-=Buffer.byteLength(JSON.stringify(this.datasets.get(oldest)));this.datasets.delete(oldest);}if(size>this.cacheBytes)return;}
  else if(this.bytes+size>this.cacheBytes)throw new ReportInputError('无持久存储时数据超过内存预算；请配置任务输出目录后接续');
  if(this.storage)this.cachedDigests.set(data,hash({...data,readAt:undefined}));
  this.datasets.set(ref,data);this.bytes+=size;
 }
 async compare(args){return this.work('compare',args,()=>this._compare(args));}
 async _compare(args){
  await this.check();const left=await this.restore(args.leftRef),right=await this.restore(args.rightRef);
  if(!left?.complete||!right?.complete||!left.columns.includes(args.leftKey)||!right.columns.includes(args.rightKey))throw new ReportInputError('差集核对需要两个本任务完整数据集及各自实际主键列');
  const index=async(data,key)=>{
   const invalid=()=>{throw new ReportInputError('差集核对主键必须非空且唯一');};
   const index=bulkIndex(invalid,{sortable:true});
   for(const row of data.rows){
    const value=row[key];if(value==null||value==='')invalid();
    index.append(value,row);if(index.map.size%4096===0)await tick();
   }
   return index.seal();
  };
  const validation={};await this.verifyDerived(left,validation);await this.verifyDerived(right,validation);
  const l=await index(left,args.leftKey),r=await index(right,args.rightKey);
  const diff=async(a,b)=>{
   const out=rowList();let n=0;
   for(const [key,row] of a){if(!b.has(key))out.push(row);if(++n%4096===0)await tick();}
   return out;
  };
  const onlyLeft=await diff(l,r),onlyRight=await diff(r,l);
  const dataHash=datasetHash({left:orderedKeys(l,true),right:orderedKeys(r,true),onlyLeft,onlyRight});
  await this.check();
  return {leftCount:l.size,rightCount:r.size,matchedCount:l.size-onlyLeft.length,onlyLeftCount:onlyLeft.length,onlyRightCount:onlyRight.length,onlyLeft:preview(onlyLeft,this.previewRows),onlyRight:preview(onlyRight,this.previewRows),dataHash,previewLimited:onlyLeft.length>this.previewRows||onlyRight.length>this.previewRows,note:'差异按真实主键比较；两份数据的业务范围和取数时间仍需核对，不能仅凭行数推断缺少谁。'};
 }
 async deployment(args){await this.check();const data=await this.restore(args.datasetRef);const result=deploymentEvidence(args,data,this.deploymentScope);await this.check();return result;}
 async captureRows(rows,columns,{complete,queryDefinition,numericColumns=[],recipe,sourceRead}){
  await this.check();if(!this.storage)throw new ReportInputError('长字段已读取但未配置任务证据存储；需要维护者配置本任务输出目录，不能截断后冒充完整字段');
  queryDefinition={...queryDefinition,sql:queryDefinition.sql,params:queryDefinition.params.map(v=>this.secrets.reduce((text,secret)=>text.split(secret).join('[已隐藏]'),String(v)))};
  const ref='dataset-'+randomUUID(),data={rows,columns,complete,numericColumns,queryDefinition,queryHash:hash(queryDefinition),...(recipe?{recipe:{...structuredClone(recipe),replayable:true}}:{}),...(sourceRead?{sourceRead:structuredClone(sourceRead)}:{})};
  const saved=await this.storage.save(ref,data,this.snapshotId);await this.check();
  this.sourceScopes.set(ref,this.scope);return {datasetRef:ref,evidenceRef:ref,queryHash:data.queryHash,rowCount:rows.length,columns,readAt:saved.readAt,complete,partial:!complete,rows:[],resultLimited:true,stage:'完整字段已保存到本任务证据；用read_dataset按行/列与textOffset读取，未重新查询，有限行样本不能当完整对象范围'};
 }
 async readDataset({datasetRef,offset=0,column,textOffset=0,limit=1024}){
  await this.check();if(!Number.isInteger(offset)||offset<0||!Number.isInteger(textOffset)||textOffset<0||!Number.isInteger(limit)||limit<1||limit>4000)throw new ReportInputError('证据分页位置须为非负整数，limit为1至4000字符；按nextTextOffset续读');
  const data=await this.readDatasetRange(datasetRef,offset,1,true,true);
  if(!data||offset>=data.rowCount)throw new ReportInputError('证据引用或行号无效；请用 inspect_dataset 核对已保存行数');
  if(!data.columns.includes(column))throw new ReportInputError('列名与已保存字段不符；请用 inspect_dataset 核对实际列名和大小写');
  const value=data.rows[0][column],text=value===null?null:String(value);if(textOffset>(text?.length??0))throw new ReportInputError('字段分页位置超出实际长度');
  const part=text===null?null:text.slice(textOffset,textOffset+limit),nextTextOffset=text!==null&&textOffset+limit<text.length?textOffset+limit:null;
  await this.check();return {datasetRef,verification:data.verification??'resident',offset,column,value:part,totalCharacters:text?.length??0,nextTextOffset,nextRowOffset:nextTextOffset===null&&offset+1<data.rowCount?offset+1:null,rowCount:data.rowCount,complete:data.complete,readAt:data.readAt,snapshotId:data.snapshotId,note:'仅分段显示；null仍为null，完整性沿用原查询，未取新数据。'};
 }
 async summarize(args){return this.work('summarize',args,()=>this._summarize(args));}
 async _summarize(args){
  await this.check();const base=await this.restore(args.datasetRef);if(base)await this.verifyDerived(base);
  const data=await summarizeInWorkspace(args,base),ref='dataset-'+randomUUID();
  await this.check();if(this.storage)await this.storage.save(ref,data,data.snapshotId,data.readAt);await this.check();this.remember(ref,data);
  return {datasetRef:ref,complete:true,rowCount:data.rows.length,columns:data.columns,readAt:data.readAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:preview(data.rows,this.previewRows),stage:'按完整来源整理并保存配方；仍须核验范围、文件及原要求'};
 }
 async openTransformRows(ref){
  await this.check();
  let source;
  try{source=await this.storage.openRows(ref,{check:()=>this.check()});}
  catch{throw new ReportInputError('来源数据集文件或授权范围无法核验，请用list_datasets确认任务已保存的引用');}
  if(source.rowCount>this.maxRows)throw new ReportInputError('恢复数据集超过当前授权行数上限');
  this.sourceScopes.set(ref,source.scope);
  // Only a complete digest-checked disk sequence can be bound to a prior
  // derivation proof. Arbitrary streams keep their own end-of-stream checks.
  if(external()&&['dataset_relation','dataset_summary'].includes(source.data.derivation?.kind)){
   const data=await this.restore(ref);
   if(data?.complete&&isSequence(data.rows)){
    if(data.rows.length!==source.rowCount||source.scope!==this.sourceScopes.get(ref))throw new ReportInputError('数据集在校验期间已变更');
    return {data,scope:source.scope,rowCount:source.rowCount,rows:()=>data.rows,verifiedSequence:true};
   }
  }
  return source;
 }
 async transform(args){return this.work('transform',args,()=>this._transform(args));}
 async _transform(args){
  await this.check();
  const ref='dataset-'+randomUUID();
  let data,samples=[],dataHash;
  if(this.storage&&!args.hierarchy){
   const base=await this.openTransformRows(args.datasetRef);
   await this.verifyDerived(base.data,{ref:args.datasetRef,rowStream:base.verifiedSequence?undefined:base.rows});
   const transform=streamDatasetTransform(args,base.data,base.rows());
   const write=async function*(rows,previewRows){
    let bytes=0;
    for await(const row of rows){
     if(bytes<8000&&samples.length<previewRows){
      bytes+=Buffer.byteLength(JSON.stringify(row));
      if(bytes<=8000)samples.push(row);
     }
     yield row;
    }
   };
   const saved=await this.storage.saveRows(ref,write(transform.rows(),this.previewRows),transform.finish);
   data=saved.data;dataHash=saved.dataHash;
  }else{
   const base=await this.restore(args.datasetRef);if(base)await this.verifyDerived(base);
   data=transformDataset(args,base);
   if(this.storage)await this.storage.save(ref,data,data.snapshotId,data.readAt);
   this.remember(ref,data);samples=preview(data.rows,this.previewRows);
  }
  await this.check();
  return {datasetRef:ref,...(dataHash?{dataHash}:{}),complete:true,rowCount:data.derivation.audit.outputCount,columns:data.columns,readAt:data.readAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:samples,stage:'按完整来源整理并保存配方；仍须核验范围、文件及原要求'};
 }
 async extendDimension(args){return this.work('extendDimension',args,()=>this._extendDimension(args));}
 async _extendDimension(args){
  await this.check();const base=await this.restore(args.datasetRef);if(base)await this.verifyDerived(base);
  const data=extendDimension(args,base),ref='dataset-'+randomUUID();
  if(data.rows.length>this.maxRows)throw new ReportInputError('扩展维度超过当前已配置的数据集容量');
  if(this.storage)await this.storage.save(ref,data,data.snapshotId,data.readAt);await this.check();this.remember(ref,data);
  return {datasetRef:ref,complete:true,rowCount:data.rows.length,columns:data.columns,readAt:data.readAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:preview(data.rows,this.previewRows),stage:'显式展示维度已保存；数量/金额仍需完整业务来源和独立核验，不把新增标签当数据库记录'};
 }
 async sample(args){return this.work('sample',args,()=>this._sample(args));}
 async _sample({datasetRef,keyColumn,size}){
  await this.check();
  const source=await this.restore(datasetRef);
  await this.verifyDerived(source);
  if(!this.storage)throw new ReportInputError('随机样本需要本任务持久化证据空间');
  const data=sampleDataset({datasetRef,keyColumn,size,seed:randomBytes(32).toString('hex')},source);
  const ref='dataset-'+randomUUID();
  await this.check();
  await this.storage.save(ref,data,data.snapshotId,data.readAt);
  await this.check();
  this.remember(ref,data);
  return {datasetRef:ref,complete:true,rowCount:data.rows.length,columns:data.columns,readAt:data.readAt,
   audit:data.derivation.audit,preview:preview(data.rows,this.previewRows),
   stage:'无放回随机样本已保存；仅代表样本范围。可用样本键关联明细并逐行核验。'};
 }
 async relate(args){return this.work('relate',args,()=>this._relate(args));}
 async _relate(args){
  await this.check();const validation={};
  const load=async ref=>{const d=await this.restore(ref);if(d)await this.verifyDerived(d,validation);return d;};
  const ref='dataset-'+randomUUID(),samples=[];
  const writeRows=this.storage?async (rows,finish)=>{
   const limit=this.previewRows;
   async function* withPreview(){
    for await(const row of rows){if(samples.length<limit)samples.push(row);yield row;}
   }
   const saved=await this.storage.saveRows(ref,withPreview(),finish);
   return saved.data;
  }:undefined;
  const data=await buildRelationalDataset(args,load,{check:()=>this.check(),maxRows:this.maxRows,writeRows});
  await this.check();
  if(!this.storage)this.remember(ref,data);
  return {datasetRef:ref,complete:true,rowCount:data.derivation.audit.outputRows,columns:data.columns,readAt:data.readAt,readThroughAt:data.readThroughAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:preview(this.storage?samples:data.rows,this.previewRows),stage:'完整保存数据按显式粒度关联展开，配方可重算；仍需范围、计算分量及实际文件核验'};
 }
 async period(args){return this.work('period',args,()=>this._period(args));}
 async _period(args){
  await this.check();const data=await buildPeriodDataset(args,ref=>this.restore(ref),{check:()=>this.check(),maxRows:this.maxRows}),ref='dataset-'+randomUUID();
  if(this.storage)await this.storage.save(ref,data,data.snapshotId,data.readAt);await this.check();this.remember(ref,data);
  return {datasetRef:ref,dataHash:(await datasetJsonStatsCooperative(data,tick)).hash,complete:true,rowCount:data.rows.length,columns:data.columns,numericColumns:data.numericColumns,readAt:data.readAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:preview(data.rows,this.previewRows),stage:'完整对象期间表已生成并精确累计；需独立基准核对及原问题审阅后交付'};
 }
 async window(args){return this.work('window',args,()=>this._window(args));}
 async _window(args){
  await this.check();const data=await buildWindowDataset(args,ref=>this.restore(ref),{check:()=>this.check()}),ref='dataset-'+randomUUID();
  if(this.storage)await this.storage.save(ref,data,data.snapshotId,data.readAt);await this.check();this.remember(ref,data);
  return {datasetRef:ref,dataHash:(await datasetJsonStatsCooperative(data,tick)).hash,complete:true,rowCount:data.rows.length,columns:data.columns,numericColumns:data.numericColumns,readAt:data.readAt,snapshotId:data.snapshotId,audit:data.derivation.audit,preview:preview(data.rows,this.previewRows),stage:'完整主对象的所有显式窗口已一次去重统计，保留零发生组；仍需独立核验与原问题审阅'};
 }
 // Keep only one digest per verified derived ref, never rows or an on-disk
 // "trusted" flag. The next operation must revalidate the files and grant.
 #derivationReceipt(output,inputs){
  const local=localSources(this);
  if(!local||!this.storage)return;
  const signatures=[];
  for(const data of [output,...inputs]){
   const receipt=local.receipts.get(data);
   if(!receipt||receipt.rows!==data.rows)return;
   signatures.push([receipt.signature,{...data,rows:undefined}]);
  }
  const ref=local.receipts.get(output).ref;
  const digest=datasetHash([this.snapshotId,this.maxRows,signatures]);
  return {reusable:this.#verifiedDerivations.get(ref)===digest,record:()=>this.#verifiedDerivations.set(ref,digest)};
 }
 async verifyDerived(data,validation={}){
  await verifyPeriodDataset(data,ref=>this.restore(ref),Object.assign(validation,{
   check:()=>this.check(),maxRows:this.maxRows,openRows:this.storage?ref=>this.openTransformRows(ref):undefined,
   derivationReceipt:(output,inputs)=>this.#derivationReceipt(output,inputs)
  }));
 }
 async rawEvidence(data,column,validation={},ref){
  await this.verifyDerived(data,ref?{...validation,ref}:validation);
  if(data.derivation?.kind==='window_counts'){
   const proof=await this.windowEvidence(data,column,validation);return proof.ids.length===1?proof.ids[0]:proof.ids.length?hash(proof.ids):null;
  }
  if(data.derivation?.kind==='period_grid'){
   const p=data.derivation.provenance[column]??{datasetRef:data.derivation.args.populationRef,column};
   return this.rawEvidence(await this.restore(p.datasetRef),p.column,validation);
  }
  if(data.derivation?.kind==='dataset_summary'){
   const proof=await this.windowEvidence(data,column,validation);return proof.ids.length===1?proof.ids[0]:proof.ids.length?hash(proof.ids):null;
  }
  if(data.derivation?.kind==='dimension_extension')return null;
  if(['dataset_transform','random_sample'].includes(data.derivation?.kind)){
   const sourceRef=data.derivation.args.datasetRef;
   if(this.storage&&validation.state?.done.has(sourceRef)){
    return this.rawEvidence((await this.openTransformRows(sourceRef)).data,column,validation,sourceRef);
   }
   return this.rawEvidence(await this.restore(sourceRef),column,validation);
  }
  if(data.derivation?.kind==='dataset_relation'){
   const p=data.derivation.provenance[column];return p?this.rawEvidence(await this.restore(p.datasetRef),p.column,validation):null;
  }
  if(data.derivation?.kind==='left_lookup'){
   for(const lookup of data.derivation.lookups){const field=lookup.fields.find(f=>f.as===column);if(field)return this.rawEvidence(await this.restore(lookup.datasetRef),field.column,validation);}
   return this.rawEvidence(await this.restore(data.derivation.datasetRef),column,validation);
  }
  return queryEvidenceIdentity(data);
 }
 async describeEvidence(ref){
  if(!this.storage)return this.restore(ref);
  const local=localSources(this);
  if(!local)return this.readDatasetRange(ref,0,0);
  await this.check();
  const data=local.handles.get(ref);
  if(data){
   workspace().metadataReuses++;
   return {...data,rowCount:data.rows.length,rows:[]};
  }
  if(local.metadata.has(ref)){workspace().metadataReuses++;return local.metadata.get(ref);}
  const verified=this.readDatasetRange(ref,0,0);
  local.metadata.set(ref,verified);
  try{return await verified;}catch(e){local.metadata.delete(ref);throw e;}
 }
 async windowEvidence(data,column,validation={}){
  const d=data.derivation;
  if(d?.kind==='window_counts'){
   const refs=column===(d.args.denominatorColumn??'population_count')?[d.args.populationRef]:d.args.sources.map(s=>s.datasetRef),ids=[];
   for(const ref of refs){const p=await this.windowEvidence(await this.describeEvidence(ref),column,validation);ids.push(...p.ids);}
   return {window:true,ids:[...new Set(ids)].sort()};
  }
  if(d?.kind==='dataset_summary'){
   const a=d.args.aggregates.find(a=>a.as===column),base=await this.describeEvidence(d.args.datasetRef);
   if(a?.op==='count')return {window:false,ids:await this.rowEvidence(base)};
   const fields=a?(a.op==='weighted_sum'?[a.column,a.weightColumn]:[a.column]):d.args.groupColumns.includes(column)?[column]:[];
   const proofs=await Promise.all(fields.map(c=>this.windowEvidence(base,c,validation)));
   return {window:proofs.some(p=>p.window),ids:[...new Set(proofs.flatMap(p=>p.ids))].sort()};
  }
  if(d?.kind==='dataset_transform')return this.windowEvidence(await this.describeEvidence(d.args.datasetRef),column,validation);
  if(d?.kind==='dataset_relation'){const p=d.provenance[column],proof=p?await this.windowEvidence(await this.describeEvidence(p.datasetRef),p.column,validation):{window:false,ids:[]};return {...proof,ids:p?[...new Set([...proof.ids,...await this.rowEvidence(data)])].sort():[]};}
  if(d?.kind==='period_grid'){const p=d.provenance[column]??{datasetRef:d.args.populationRef,column};return this.windowEvidence(await this.describeEvidence(p.datasetRef),p.column,validation);}
  if(d?.kind==='left_lookup'){const lookup=d.lookups.find(l=>l.fields.some(f=>f.as===column)),field=lookup?.fields.find(f=>f.as===column);return this.windowEvidence(await this.describeEvidence(lookup?.datasetRef??d.datasetRef),field?.column??column,validation);}
  const id=queryEvidenceIdentity(data);return {window:false,ids:id?[id]:[]};
 }
 async rowEvidence(data,visited=new Set()){
  const ids=[];for(const ref of datasetDependencies(data)){if(visited.has(ref))continue;visited.add(ref);ids.push(...await this.rowEvidence(await this.describeEvidence(ref),visited));}
  const own=queryEvidenceIdentity(data);if(own)ids.push(own);return [...new Set(ids)].sort();
 }
 async windowField(data,column){
  const d=data.derivation;if(!d)return null;
  if(d.kind==='window_counts'){const w=d.args.windows.find(w=>w.percentageColumn===column);return w?{count:w.countColumn,denominator:d.args.denominatorColumn??'population_count',precision:w.precision??2,zeroDenominator:w.zeroDenominator??'empty'}:null;}
  if(['dataset_summary','dataset_transform'].includes(d.kind))return this.windowField(await this.describeEvidence(d.args.datasetRef),column);
  if(d.kind==='dataset_relation'){const p=d.provenance[column];return p?this.windowField(await this.describeEvidence(p.datasetRef),p.column):null;}
  if(d.kind==='left_lookup'){
   const lookup=d.lookups.find(l=>l.fields.some(f=>f.as===column));if(!lookup)return this.windowField(await this.describeEvidence(d.datasetRef),column);
   const original=lookup.fields.find(f=>f.as===column).column,w=await this.windowField(await this.describeEvidence(lookup.datasetRef),original);
   return w?{...w,count:lookup.fields.find(f=>f.column===w.count)?.as,denominator:lookup.fields.find(f=>f.column===w.denominator)?.as}:null;
  }return null;
 }
 async compose(args){return this.work('compose',args,()=>this._compose(args));}
 async _compose(args){
  if(!args||Object.keys(args).some(k=>!['sources','columns','population','rowOrder'].includes(k)))throw new ReportInputError('compose_report存在未支持的参数；未忽略或执行。显式未归类等维度请extend_dimension后用population，不能使用appendRows');
  const validation={};
  await this.check();if(!this.directory)throw new ReportInputError('本次执行未配置报表输出目录');
  if(!Array.isArray(args.sources)||!args.sources.length||!Array.isArray(args.columns)||!args.columns.length)throw new ReportInputError('报表需要非空来源和列定义');
  try{args={...args,columns:reportColumns(args.columns,this.originalQuestion)};}catch(error){throw new ReportInputError(error.message);}
  const sources=new Map(),single=args.sources.length===1&&!args.population;
  const streamSource=external()&&single&&args.rowOrder==='source';
  let keys=single?null:rowSet(null,{sortable:args.rowOrder!=='source'}),streamed;
  const invalidKey=()=>{throw new ReportInputError('来源主键为空或重复，不能直接拼接金额；请先按同一业务对象粒度汇总');};
  for(const s of args.sources){
   if(!s||!/^s[0-9]+$/.test(s.name)||sources.has(s.name))throw new ReportInputError('来源name必须为不重复的s1、s2等');
   const data=await this.restore(s.datasetRef);if(!data?.complete||!data.columns.includes(s.keyColumn))throw new ReportInputError('来源必须为本任务完整数据集，并指定实际业务主键列');
   const index=bulkIndex(invalidKey,{sortable:single&&args.rowOrder!=='source'});
   for(const row of data.rows){
    if(index.map.size%4096===0)await tick();
    const key=row[s.keyColumn];
    if(key==null||key==='')invalidKey();
    index.append(key,streamSource?null:row);
    if(!single&&!args.population)keys.add(key);
   }
   let map=index.seal();
   if(single)keys=map;
   if(streamSource){
    // With one source in source order, keep just the current row. Re-reading
    // a verified lazy block also verifies its digest before yielding the key.
    let current;
    streamed=sequence(data.rows.length,function*(){
     for(const row of data.rows){current=row;yield row[s.keyColumn];}
    });
    map={get(k){if(!current||current[s.keyColumn]!==k)invalidKey();return current;}};
   }
   await this.verifyDerived(data,validation);sources.set(s.name,{...data,map});
  }
  if(args.population){const population=await this.restore(args.population.datasetRef);if(!population?.complete||!population.columns.includes(args.population.keyColumn))throw new ReportInputError('population需要完整范围数据集及主键');keys=await uniqueKeys(population,args.population.keyColumn,{sortable:args.rowOrder!=='source'});}
  if(keys.size>this.maxRows)throw new ReportInputError('合并后超过报表行数上限；未生成文件');
  const headers=args.columns.map(c=>c?.label);if(headers.some(x=>typeof x!=='string'||!x.trim()||x.length>80)||new Set(headers).size!==headers.length)throw new ReportInputError('列标题应唯一且不超过80字符');
  const expandWindow=async e=>{
   if(e?.op==='concat')return e;
   if(e?.op==='field'){
    const source=sources.get(e.source);const w=source&&await this.windowField(source,e.column);
    if(w){if(!source.columns.includes(w.count)||!source.columns.includes(w.denominator))throw new ReportInputError('窗口占比需要原始去重数量和分母分量参与核验；使用包含这两列的窗口来源，不只复制百分比文本');return {op:'percentage',args:[{...e,column:w.count},{...e,column:w.denominator}],precision:w.precision,zeroDenominator:w.zeroDenominator};}
   }
   return Array.isArray(e?.args)?{...e,args:await Promise.all(e.args.map(expandWindow))}:e;
  };
  args={...args,columns:await Promise.all(args.columns.map(async c=>({...c,value:await expandWindow(c.value)})))};
  const validate=(e,depth=0,text=false)=>{if(!e||typeof e!=='object')throw new ReportInputError('报表列计算过于复杂');
   if(e.op==='constant'){
    if(!depth)throw new ReportInputError('常量只允许作为计算参数');
    if(text){if(typeof e.value!=='string'||e.value.length>32767)throw new ReportInputError('拼接常量必须是文本且不超过32767字符');}
    else decimal(e.value);
    return;
   }
   if(e.op==='key')return;
   if(e.op==='field'){const s=sources.get(e.source);if(!s?.columns.includes(e.column)||e.missing!==undefined&&!['zero','empty',...(text?['null']:[])].includes(e.missing))throw new ReportInputError('报表字段引用无效');return;}
   if(e.op==='concat'){
    if(depth||!Array.isArray(e.args)||e.args.length<2||e.args.length>32||e.args.some(part=>!['key','field','constant'].includes(part?.op)))throw new ReportInputError('concat仅支持作为文本列使用，需提供2至32个字段、主键或文本常量');
    e.args.forEach(part=>validate(part,1,true));
    return;
   }
   if(!['add','subtract','min','percentage','divide'].includes(e.op)||!Array.isArray(e.args)||e.args.length<2)throw new ReportInputError('仅支持key、field、add、subtract、min固定计算，不接受表达式');e.args.forEach(x=>validate(x,depth+1));};
  args.columns.forEach(c=>{validate(c.value);if(c.value.op==='concat'&&c.total===true)throw new ReportInputError('文本拼接列不能标记total');if(c.value.op==='percentage')percentage('0','1',c.value);if(c.value.op==='divide')divide('0','1',c.value);});
  const evaluate=(e,key)=>{
   if(e.op==='key')return key;
   if(e.op==='field'){const row=sources.get(e.source).map.get(key);const v=row?.[e.column];if(v===undefined||v===null){if(e.missing==='zero')return '0';if(e.missing==='empty')return '';if(e.missing==='null')return null;throw new ReportInputError('报表有缺失值；必须明确缺失值的业务处理规则');}return v;}
   if(e.op==='concat'){
    const parts=e.args.map(part=>evaluate(part,key));
    if(parts.includes(null))return null;
    if(parts.some(value=>!['string','number','boolean'].includes(typeof value)))throw new ReportInputError('文本拼接仅支持标量字段；请先提取具体字段');
    const value=parts.join('');
    if(value.length>32767)throw new ReportInputError('拼接结果超过32767字符，未截断或生成文件');
    return value;
   }
   if(e.op==='constant')return String(e.value);if(e.op==='divide'){if(e.args.length!==2)throw new Error('divide requires two operands');return divide(evaluate(e.args[0],key),evaluate(e.args[1],key),e);}if(e.op==='percentage'){if(e.args.length!==2)throw new ReportInputError('percentage requires two operands');return percentage(evaluate(e.args[0],key),evaluate(e.args[1],key),e);}
   const values=e.args.map(x=>decimal(evaluate(x,key)));let v=values[0];for(const n of values.slice(1))v=e.op==='add'?v+n:e.op==='subtract'?v-n:v<n?v:n;return format(v);
  };
  if(args.rowOrder!==undefined&&!['key','source'].includes(args.rowOrder))throw new ReportInputError('rowOrder仅支持key或source，source保留完整来源/显式population的行顺序');
  const ordered=streamed??orderedKeys(keys,args.rowOrder!=='source');
  const totalsConfig=args.columns.flatMap((c,i)=>['add','subtract','min'].includes(c.value.op)||c.total===true
   ?[{label:c.label,index:i,empty:c.value.op==='field'&&c.value.missing==='empty',sum:0n,known:false}]:[]);
  let datasetRef=`dataset-${randomUUID()}`;const composed={rows:[],columns:headers,complete:true,numericColumns:args.columns.filter(c=>c.total===true||['add','subtract','min','divide'].includes(c.value.op)||(c.value.op==='field'&&sources.get(c.value.source).numericColumns?.includes(c.value.column))).map(c=>c.label)};
  const previewRows=[],previewLimit=this.previewRows;
  const compute=key=>args.columns.map(c=>evaluate(c.value,key));
  function account(row){
    for(const total of totalsConfig){
     const value=row[total.index];
     if(total.empty&&value==='')continue;
     total.sum+=decimal(value);total.known=true;
    }
    if(previewRows.length<previewLimit)previewRows.push(row);
  }
  function* rows(){
   for(const key of ordered){
    const row=compute(key);account(row);
    composed.rows.push(Object.fromEntries(headers.map((h,i)=>[h,row[i]])));
    yield row;
   }
  }
  const snapshotIds=[...new Set([...sources.values()].map(d=>d.snapshotId))].sort(),snapshotId=snapshotIds.length===1?snapshotIds[0]:createHash('sha256').update(JSON.stringify(snapshotIds)).digest('hex');
  const readAt=[...sources.values()].map(d=>d.readAt).filter(Boolean).sort()[0]??new Date().toISOString();
  let id=`report-${randomUUID()}`,filename=id+'.csv';await this.check();await mkdir(this.directory,{recursive:true,mode:0o700});
  const temp=path.join(this.directory,filename+'.tmp'),file=path.join(this.directory,filename);
  const rowCount=ordered.length,large=this.storage&&(external()||rowCount>=10000);
  let fileDigest,dataHash;
  const attachDraft=()=>{
  composed.readThroughAt=[...sources.values()].map(d=>d.readThroughAt??d.readAt).sort().at(-1);
  composed.authorizedDatasetScopes=this.datasetScopes;
  composed.reportDraft={...(args.population?{population:args.population}:{}),...(args.rowOrder?{rowOrder:args.rowOrder}:{}),keys:ordered,file:{id,filename,...fileDigest,rowCount,complete:true},sources:args.sources,columns:args.columns,sourceSnapshots:[...sources].map(([name,data])=>({name,readAt:data.readAt,snapshotId:data.snapshotId}))};
   return composed;
  };
  const check=()=>this.check(),binding=large&&reportBinding(this);
  let resumed=0;
  try{
   if(binding){
    const out=await writeResumableDraft(this,args,binding,{
     ordered,headers,evaluate:compute,account,empty:{...composed},readAt,snapshotId,datasetRef,id,
     attach(ref,report,description){
      datasetRef=ref;id=report;filename=id+'.csv';fileDigest=description;
      return attachDraft();
     }
    });
    dataHash=out.dataHash;resumed=out.resumed;
   }else if(large){
    // One pass over the ordered keys. Each CSV chunk drains only the rows
    // which produced those bytes; the store publishes its manifest last.
    const digest=rowDigest(composed),csv=createHash('sha256');
    async function* writeDraft(){
     const handle=await open(temp,'wx',0o600);
     let bytes=0;
     try{
      for(const text of csvChunks(headers,rows())){
       await check();
       const chunk=Buffer.from(text);
       await handle.writeFile(chunk);csv.update(chunk);bytes+=chunk.length;
       const batch=composed.rows;
       composed.rows=[];
       if(batch.length){digest.add(JSON.stringify(batch));yield* batch;}
      }
     }finally{await handle.close();}
     fileDigest={bytes,sha256:csv.digest('hex')};dataHash=digest.finish();
     await check();await rename(temp,file);await check();
    }
    await this.storage.saveQueryRows(datasetRef,writeDraft(),snapshotId,attachDraft,check,readAt);
   }else{
    fileDigest=await streamReportCsv(headers,rows(),{file:temp,check});
    await check();await rename(temp,file);await check();
    dataHash=datasetHash(composed);attachDraft();
    if(this.storage){await check();await this.storage.save(datasetRef,composed,snapshotId,readAt);}
    this.remember(datasetRef,{...composed,snapshotId,readAt});
   }
  }catch(error){if(!binding){await rm(temp,{force:true});await rm(file,{force:true});}throw error;}
  await check();this.files++;
  const totals=Object.fromEntries(totalsConfig.map(total=>[total.label,total.empty&&!total.known?null:format(total.sum)]));
  return {datasetRef,dataHash,...(resumed?{resumedPartitions:resumed}:{}),readAt,snapshotId,sourceSnapshots:[...sources].map(([name,data])=>({name,readAt:data.readAt,snapshotId:data.snapshotId})),snapshotConsistency:new Set([...sources.values()].map(d=>d.snapshotId)).size>1?'multiple_read_times':'single_transaction',complete:true,truncated:false,rowCount,columns:headers,totals,preview:preview(previewRows,this.previewRows),draftFile:composed.reportDraft.file,finalization:await this.finalizationHints(composed,sources),stage:'CSV草稿已生成，尚不可交付；先用finalize_report核验原要求、完整对象范围及各计算分量合计'};
 }
 async enrich(args){return this.work('enrich',args,()=>this._enrich(args));}
 async _enrich(args){
  await this.check();const base=await this.restore(args.datasetRef);
  if(!base?.complete||!base.columns.includes(args.keyColumn)||!Array.isArray(args.lookups)||!args.lookups.length)throw new ReportInputError('enrich_dataset需要完整主数据集、实际主键和非空lookups');
  await uniqueKeys(base,args.keyColumn);
  let rows=base.rows;const columns=[...base.columns],lookupChecks=[],inputs=[base],numericColumns=[...(base.numericColumns??[])];
  for(const lookup of args.lookups){
   await this.check();if(!lookup||typeof lookup!=='object'||Array.isArray(lookup))throw new ReportInputError('lookup必须为对象');const right=await this.restore(lookup.datasetRef);
   if(!/^[a-z][a-z0-9_]{0,19}$/.test(lookup.name??'')||!right?.complete||!columns.includes(lookup.sourceColumn)||!right.columns.includes(lookup.targetColumn)||!['empty','error'].includes(lookup.missing)||!Array.isArray(lookup.fields)||!lookup.fields.length||lookup.fields.some(f=>!f||typeof f!=='object'||Array.isArray(f)))throw new ReportInputError('lookup需要唯一名称、实际关联列、非空字段以及明确missing=empty或error');
   const outputs=lookup.fields.map(f=>f.as),status=lookup.name+'_status';
   if(lookup.fields.some(f=>!right.columns.includes(f.column)||typeof f.as!=='string'||!f.as.trim()||f.as.length>80||['__proto__','constructor','prototype'].includes(f.as))||outputs.includes(status)||columns.includes(status)||new Set(outputs).size!==outputs.length||outputs.some(c=>columns.includes(c)))throw new ReportInputError('lookup字段无效、重复或试图覆盖已有列');
   const index=rowMap();for(const row of right.rows){const key=row[lookup.targetColumn];if(key===null||key==='')continue;if(index.has(key))throw new ReportInputError('lookup关联键重复，不能猜测选哪条记录或重复累计；enrich_dataset只查唯一维度。一对多明细须用linked_group_dataset按明细粒度分组，保留无明细主对象用join.type=left；核实关联键及右表筛选，不可去重丢记录');index.set(key,row);}
   if(lookup.fallbackKey!==undefined&&(typeof lookup.fallbackKey!=='string'||!lookup.fallbackKey||lookup.fallbackKey.length>2000||!index.has(lookup.fallbackKey)))throw new ReportInputError('fallbackKey必须指向本次完整维度数据中实际存在且唯一的默认配置，不能猜测或填常量');
   let matchedCount=0,fallbackCount=0;const unmatched=rowList(),misses=new Set(),joined=rowList();
   for(const input of rows){if(joined.length%4096===0)await tick();const row={...input};const specific=index.get(row[lookup.sourceColumn]),fallback=!specific&&lookup.fallbackKey!==undefined?index.get(lookup.fallbackKey):null,found=specific??fallback;if(specific)matchedCount++;else if(fallback)fallbackCount++;else unmatched.push(row[args.keyColumn]);for(const f of lookup.fields){const value=found?found[f.column]:'';row[f.as]=value;}row[status]=specific?'已匹配':fallback?'沿用默认配置':'未匹配';if(!specific&&misses.size<this.previewRows)misses.add(row[lookup.sourceColumn]);joined.push(row);}
   rows=joined;
   const joinDiagnostic=unmatched.length?{sourceColumn:lookup.sourceColumn,targetColumn:lookup.targetColumn,sourceValuePreview:[...misses],targetValuePreview:sequence(index.size,()=>index.keys()).slice(0,this.previewRows),note:'关联值来自已保存数据；核对编码列/名称列和实际类型，不扩大授权，不将未匹配补零'}:undefined;
   if(unmatched.length&&lookup.missing==='error')throw new ReportInputError(`lookup ${lookup.name}有${unmatched.length}个对象未匹配；核对关联键或明确允许保留空值；${JSON.stringify(joinDiagnostic)}`);
   columns.push(...outputs,status);numericColumns.push(...lookup.fields.filter(f=>right.numericColumns?.includes(f.column)).map(f=>f.as));lookupChecks.push({name:lookup.name,matchedCount,...(joinDiagnostic?{joinDiagnostic}:{}),...(lookup.fallbackKey!==undefined?{fallbackCount,fallbackKey:lookup.fallbackKey}:{}),unmatchedCount:unmatched.length,unmatchedKeys:unmatched.slice(0,this.previewRows),previewLimited:unmatched.length>this.previewRows});inputs.push(right);
  }
  const data={rows,columns,numericColumns,complete:true,readThroughAt:inputs.map(d=>d.readThroughAt??d.readAt).sort().at(-1),derivation:{kind:'left_lookup',datasetRef:args.datasetRef,keyColumn:args.keyColumn,lookups:args.lookups,lookupChecks}};
  const readAt=inputs.map(d=>d.readAt).sort()[0],snapshotIds=[...new Set(inputs.map(d=>d.snapshotId))].sort(),snapshotId=snapshotIds.length===1?snapshotIds[0]:hash(snapshotIds),ref='dataset-'+randomUUID();
  await this.check();if(this.storage)await this.storage.save(ref,data,snapshotId,readAt);await this.check();this.remember(ref,{...data,readAt,snapshotId});
  return {datasetRef:ref,dataHash:(await datasetJsonStatsCooperative({rows,columns,numericColumns},tick)).hash,readAt,snapshotId,complete:true,rowCount:rows.length,columns,lookupChecks,preview:preview(rows,this.previewRows),stage:'主对象完整保留，维度字段已组合；未匹配和多时点不代表业务数据已验收'};
 }
 async refresh(args,{begin,reload,finishSql}){
  await this.check();if(!Array.isArray(args.checks)||typeof args.populationRef!=='string')throw new ReportInputError('refresh_report需要与finalize_report相同的范围、列定义及独立基准参数');
  const root=await this.restore(args.datasetRef);if(!root?.reportDraft)throw new ReportInputError('refresh_report需要已有草稿引用');
  const graph=new Map(),visiting=new Set();
  const visit=async(ref,depth=0)=>{
   if(graph.has(ref))return;if(visiting.has(ref))throw new ReportInputError('报表来源图循环，不能安全集中刷新');
   visiting.add(ref);const d=await this.describeEvidence(ref);if(!d?.complete)throw new ReportInputError('刷新来源不完整');
   if(d.derivation?.kind==='random_sample')throw new ReportInputError('随机样本刷新须从新范围重新抽样');
   if(d.reportDraft){for(const source of d.reportDraft.sources)await visit(source.datasetRef,depth+1);if(d.reportDraft.population)await visit(d.reportDraft.population.datasetRef,depth+1);}
   else if(['dataset_summary','dataset_transform','dimension_extension'].includes(d.derivation?.kind)){await visit(d.derivation.args.datasetRef,depth+1);}
   else if(d.derivation?.kind==='dataset_relation'){await visit(d.derivation.args.datasetRef,depth+1);for(const j of d.derivation.args.joins)await visit(j.datasetRef,depth+1);}
   else if(['period_grid','window_counts'].includes(d.derivation?.kind)){await visit(d.derivation.args.populationRef,depth+1);for(const source of d.derivation.args.sources)await visit(source.datasetRef,depth+1);}
   else if(d.derivation?.kind==='left_lookup'){await visit(d.derivation.datasetRef,depth+1);for(const lookup of d.derivation.lookups)await visit(lookup.datasetRef,depth+1);}
   else{
    const recipe=d.recipe;
    const temporary=value=>value&&typeof value==='object'&&(value.op==='in_set'||Object.values(value).some(temporary));
    if(!recipe||recipe.replayable===false||!['group_dataset','linked_group_dataset','mongo_dataset'].includes(recipe.tool)||!recipe.args||temporary(recipe.args))throw new ReportInputError('来源缺少可重放的固定工具recipe，或依赖临时in_set集合；先在当前授权下补齐来源，不执行保存的SQL');
    if(recipe.tool==='mongo_dataset'&&recipe.args.cohort)await visit(recipe.args.cohort.datasetRef,depth+1);
   }
   visiting.delete(ref);graph.set(ref,d);
  };
  await visit(args.populationRef);for(const c of args.checks){if(!c||typeof c.referenceRef!=='string')throw new ReportInputError('checks缺少referenceRef');await visit(c.referenceRef);}await visit(args.datasetRef);
  // Finish the entire dependency check before touching the live connection.
  await this.check();await begin();await this.check();this.newSnapshot();
  // Replayable SQL leaves have no dataset dependencies (in_set was rejected
  // above). Read them in one transaction before switching source or doing
  // local work. Keep the dependency order for every other node, e.g. cohorts.
  const localSql=new Set();
  if(finishSql)for(const [ref,d] of graph){
    if(!d.reportDraft&&!d.derivation && ['group_dataset','linked_group_dataset'].includes(d.recipe?.tool)
      && (this.sourceScopes.get(ref)??this.scope)===this.scope)localSql.add(ref);
  }
  const order=[...localSql,...[...graph.keys()].filter(ref=>!localSql.has(ref))];
  const mapped=new Map();let rawCount=0;
  for(const ref of order){const d=graph.get(ref);await this.check();let output;
   if(d.reportDraft){output=await this.compose({sources:d.reportDraft.sources.map(x=>({...x,datasetRef:mapped.get(x.datasetRef)})),columns:d.reportDraft.columns,...(d.reportDraft.rowOrder?{rowOrder:d.reportDraft.rowOrder}:{}),...(ref===args.datasetRef?{population:{datasetRef:mapped.get(args.populationRef),keyColumn:args.populationKey}}:d.reportDraft.population?{population:{...d.reportDraft.population,datasetRef:mapped.get(d.reportDraft.population.datasetRef)}}:{})});}
   else if(['dataset_summary','dataset_transform','dimension_extension'].includes(d.derivation?.kind))output=await this[d.derivation.kind==='dataset_summary'?'summarize':d.derivation.kind==='dimension_extension'?'extendDimension':'transform']({...d.derivation.args,datasetRef:mapped.get(d.derivation.args.datasetRef)});
   else if(d.derivation?.kind==='dataset_relation')output=await this.relate({...d.derivation.args,datasetRef:mapped.get(d.derivation.args.datasetRef),joins:d.derivation.args.joins.map(j=>({...j,datasetRef:mapped.get(j.datasetRef)}))});
   else if(d.derivation?.kind==='window_counts')output=await this.window({...d.derivation.args,populationRef:mapped.get(d.derivation.args.populationRef),sources:d.derivation.args.sources.map(x=>({...x,datasetRef:mapped.get(x.datasetRef)}))});
   else if(d.derivation?.kind==='period_grid')output=await this.period({...d.derivation.args,populationRef:mapped.get(d.derivation.args.populationRef),sources:d.derivation.args.sources.map(x=>({...x,datasetRef:mapped.get(x.datasetRef)}))});
   else if(d.derivation?.kind==='left_lookup')output=await this.enrich({...d.derivation,datasetRef:mapped.get(d.derivation.datasetRef),lookups:d.derivation.lookups.map(x=>({...x,datasetRef:mapped.get(x.datasetRef)}))});
   else {const recipe=structuredClone(d.recipe);if(recipe.tool==='mongo_dataset'&&recipe.args.cohort)recipe.args.cohort.datasetRef=mapped.get(recipe.args.cohort.datasetRef);output=await reload(recipe,{scope:this.sourceScopes.get(ref)??this.scope});rawCount++;if(!output?.complete)throw new ReportInputError('集中刷新返回不完整来源，不能定稿');}
   mapped.set(ref,output.datasetRef);
   if(localSql.delete(ref)&&!localSql.size)await finishSql();
  }
  const refreshedDatasetRef=mapped.get(args.datasetRef);
  const final=await this.finalize({...args,datasetRef:refreshedDatasetRef,populationRef:mapped.get(args.populationRef),checks:args.checks.map(c=>({...c,referenceRef:mapped.get(c.referenceRef)}))});
  return {...final,refreshedDatasetRef,refresh:{sourceCount:rawCount,mode:[...graph].some(([ref,d])=>d.recipe && (d.recipe.tool==='mongo_dataset'||(this.sourceScopes.get(ref)??this.scope)!==this.scope))?'renewed_authorized_sources_with_read_times':'new_readonly_transaction',previousDatasetRef:args.datasetRef},stage:'已按各授权来源集中刷新、重算并通过程序核验；跨来源不是同一事务，仍需按原问题审阅'};
 }
 async recoverReports(){
  await this.check();
  if(!this.directory||!this.job)return [];
  try{await lstat(path.join(this.directory,'pending-reports'));}catch(e){if(e.code==='ENOENT')return [];throw e;}
  return this.work('recover',{},()=>pendingReports(this));
 }
 async finalize(args){return this.work('finalize',args,()=>this._finalize(args));}
 async _finalize(args){
  const validation={};
  await this.check();const data=await this.readDatasetRange(args.datasetRef,0,0),draft=data?.reportDraft;
  if(!draft)throw new ReportInputError('finalize_report需要本任务compose_report产生的草稿引用');
  const text=(v)=>typeof v==='string'&&v.trim().length>=3&&v.length<=1200;
  if(!text(args.requirement)||!text(args.scopeEvidence)||!Array.isArray(args.expectedColumns)||JSON.stringify(args.expectedColumns)!==JSON.stringify(data.columns))throw new ReportInputError('须按原问题登记requirement、scopeEvidence及完全一致的expectedColumns，缺列、额外列或顺序不同应重做草稿');
  if(!Array.isArray(args.columnRules)||args.columnRules.length!==data.columns.length||args.columnRules.some((c,i)=>c?.label!==data.columns[i]||!text(c.definition)||!text(c.evidence)))throw new ReportInputError('每一列都要登记业务定义/公式与源码或文档依据，不得用项目名称包含某词替代已核实业务条件');
  try{validateReportHeaders(data.columns,this.originalQuestion);}catch(error){throw new ReportInputError(error.message);}
  const population=await this.restore(args.populationRef);
  await this.verifyDerived(population??{},validation);
  const samplePopulation=population?.derivation?.kind==='random_sample';
  if(samplePopulation&&(!/(?:抽样|随机|random|sample)/i.test(this.originalQuestion)||population.derivation.args.keyColumn!==args.populationKey))throw new ReportInputError('随机样本仅可验收用户明确要求的抽样，并使用保存的抽样键');
  const periodPopulation=population?.derivation?.kind==='period_grid'&&population.derivation.args.sources.length===0;
  let populationBase=periodPopulation?await this.restore(population.derivation.args.populationRef):population;
  const populationVisited=new Set();while(['dataset_summary','dataset_transform','dataset_relation','dimension_extension','random_sample'].includes(populationBase?.derivation?.kind)){const ref=populationBase.derivation.args.datasetRef;if(populationVisited.has(ref))throw new ReportInputError('范围依赖循环');populationVisited.add(ref);populationBase=await this.describeEvidence(ref);}
  const delivered=population?.derivation?.kind==='dataset_summary'&&populationBase?.inputEvidence?.kind==='delivered-report';
  if(!population?.complete||population.reportDraft||!(delivered||populationBase?.queryHash&&populationBase.queryDefinition||[1,2].includes(populationBase?.inputEvidence?.version)&&populationBase.inputEvidence.kind==='native-cloud-sheet'&&populationBase.inputEvidence.rowKey===args.populationKey&&populationBase.inputEvidence.rowCount===(populationBase.rowCount??populationBase.rows.length))||!population.columns.includes(args.populationKey))throw new ReportInputError('完整对象范围必须来自独立原始查询数据集，不能拿草稿自身当覆盖证明；期间覆盖请从原始对象集合单独period_dataset，sources=[]，populationKey使用其period_key；inspect_dataset的finalization.populationCandidates和populationPlans可定位已有来源及范围，不需重查整套数据');
  const expected=await uniqueKeys(population,args.populationKey);
  const ids=draftKeys(args.datasetRef,draft,this.storage?.root);
  const invalidKey=()=>{throw new ReportInputError('草稿缺少完整内部主键索引；重新生成草稿后核验');};
  const scan=bulkKeys(invalidKey);
  let visited=0;
  for(const key of ids){
   if(typeof key!=='string'||!key)invalidKey();
   scan.append(key);if(++visited%4096===0)await tick();
  }
  const actual=scan.seal();
  if(actual.size!==data.rowCount)throw new ReportInputError('草稿缺少完整内部主键索引；重新生成草稿后核验');
  const missing=difference(expected,actual,0).count,extra=difference(actual,expected,0).count;
  if(missing||extra)throw new ReportInputError(`清单覆盖未通过：应有${expected.size}个对象，实际${actual.size}个；遗漏${missing}个、多出${extra}个。补齐后重做草稿，不能把单户抽样当完整清单。`);
  const sources=new Map();for(const s of draft.sources){const source=s.datasetRef===args.populationRef?population:await this.restore(s.datasetRef);if(source)await this.verifyDerived(source,validation);if(!source?.complete)throw new ReportInputError('来源已失效，需要重新取数');sources.set(s.name,source);}
  const required=new Set();
  const leaves=(e,numeric)=>{if(e.op==='concat')return;if(e.op==='field'&&numeric)required.add(e.source+':'+e.column);for(const child of e.args??[])leaves(child,true);};
  for(const c of draft.columns)leaves(c.value,data.numericColumns?.includes(c.label)||c.total===true);
  if(!Array.isArray(args.checks))throw new ReportInputError('checks必须为分量合计核验数组');
  const totals=[],proofs=[],checkErrors=[],seenChecks=new Set();const times=[population,data,...sources.values()];
  let previousReference,deliveredSummary;
  if(delivered){
   const verified=await verifyDeliveredSummary(this,draft,args,sources,population);
   deliveredSummary=verified.deliveredSummary;
   totals.push(...verified.totals);
  }else for(const [checkIndex,c] of args.checks.entries()){
   try{
   if(!c||typeof c!=='object'||typeof c.source!=='string'||typeof c.column!=='string'||typeof c.referenceRef!=='string'||typeof c.referenceColumn!=='string')throw new ReportInputError('checks每项必须明确source、column、referenceRef和referenceColumn');
   const source=sources.get(c.source),ref=previousReference&&previousReference.id===c.referenceRef?previousReference.data:await this.restore(c.referenceRef),name=c.source+':'+c.column;
   previousReference={id:c.referenceRef,data:ref};
   // Separate input mistakes from provenance failures. A single generic error
   // made the planner inspect every dataset repeatedly to discover which check
   // was wrong; none of these diagnostics changes the verification criteria.
   const issues=[];
   if(!required.has(name))issues.push('source/column不是草稿requiredChecks要求的分量；inspect_dataset选择reportDraft核对来源别名与实际字段');
   if(!source?.columns.includes(c.column))issues.push('source或column不存在于草稿实际来源；不要把输出中文列名当作来源字段');
   if(!ref?.complete)issues.push('referenceRef不存在、范围不符或不是完整数据集；list_datasets定位已保存的完整基准');
   if(ref?.reportDraft)issues.push('referenceRef指向report_draft；需要原始查询基准，不能拿草稿自证');
   if(ref&&!ref.columns.includes(c.referenceColumn))issues.push('referenceColumn不存在于referenceRef；inspect_dataset核对该基准实际列名，不重跑业务查询');
   if(!text(c.evidence))issues.push('evidence缺少有效的基准口径依据文字');
   const prefix='分量合计需引用不同原始查询的完整基准集和实际数值列：';
   if(issues.length)throw new ReportInputError(prefix+issues.join('；'));
   const referenceEvidence=await this.rawEvidence(ref,c.referenceColumn,validation),sourceEvidence=await this.rawEvidence(source,c.column,validation);
   const diagnostic=` source=${c.source}, column=${c.column}, referenceRef=${c.referenceRef}, referenceColumn=${c.referenceColumn}`;
   if(!referenceEvidence)throw new ReportInputError(prefix+'基准无法追溯到原始查询；'+diagnostic+'；inspect_dataset核对该列聚合/改名及dependencies，只补缺失来源，不重跑整套取数');
   const sourceProof=await this.windowEvidence(source,c.column,validation),referenceProof=await this.windowEvidence(ref,c.referenceColumn,validation);
   if(sourceProof.ids.some(id=>referenceProof.ids.includes(id)))throw new ReportInputError('分量与基准来自同一查询（共享同一原始查询）；不能从同一批来源重算后自证；'+diagnostic+'；复用已有不同来源的基准，不重复全部明细；关联展开后的行数也属于依赖');
   if(referenceEvidence===sourceEvidence)throw new ReportInputError(prefix+'基准与分量来自同一查询，另存datasetRef或改列名不能自证；复用已有不同原始查询的完整基准，没有时按同口径补一次独立聚合，不重复全部明细');
   if(seenChecks.has(name))throw new ReportInputError('同一分量不能重复核验');
   seenChecks.add(name);
   const sourceKey=draft.sources.find(s=>s.name===c.source).keyColumn;
   if(sourceProof.window&&source.derivation?.kind!=='period_grid'){
    // A keyed raw aggregate is also a per-object independent baseline. A scalar
    // with no object key cannot prove which object it describes, even for one row.
    const refKey=c.referenceKey??(ref.columns.includes(sourceKey)?sourceKey:ref.derivation?.args?.rowKey??'group_key');
    if(!ref.columns.includes(refKey))throw new ReportInputError(`窗口基准键不存在：source=${c.source}, sourceKey=${sourceKey}, referenceRef=${c.referenceRef}, referenceKey=${refKey}；需要不同原始查询、同对象键的完整基准，可用带键原始聚合或独立window_dataset；无对象键的总计不能证明逐对象结果。显式指定实际referenceKey，不重查已有来源`);
    const index=indexRows(ref.rows,refKey),sourceKeys=rowSet();for(const row of source.rows)if(expected.has(row[sourceKey]))sourceKeys.add(row[sourceKey]);
    if(index.size!==ref.rows.length||difference(sourceKeys,index).count)throw new ReportInputError(`窗口独立基准范围重复或不完整：source=${c.source}, sourceKey=${sourceKey}, referenceKey=${refKey}, sourceObjects=${sourceKeys.size}, referenceObjects=${index.size}；核对键名及类型，referenceKey可显式指定`);
    for(const row of source.rows)if(expected.has(row[sourceKey])){const other=index.get(row[sourceKey]);if(!other||decimal(row[c.column])!==decimal(other[c.referenceColumn]))throw new ReportInputError(`窗口独立基准逐对象数值不一致，不能用总数相等代替：source=${c.source}, column=${c.column}, sourceKey=${sourceKey}, referenceKey=${refKey}, object=${JSON.stringify(row[sourceKey])}, actual=${row[c.column]}, reference=${other?.[c.referenceColumn]??'未匹配'}；仅修正本分量，不重查已保存来源`);}
   }
   if(source.derivation?.kind==='period_grid'){
    if(ref.derivation?.kind!=='period_grid')throw new ReportInputError('期间金额需独立查询后按相同对象期间规则展开的基准，不能用全年总数代替累计行核验');
    const refKey=ref.derivation.args.rowKey??'period_key',index=indexRows(ref.rows,refKey);
    for(const row of source.rows)if(expected.has(row[sourceKey])){const other=index.get(row[sourceKey]);if(!other||row[c.column]!==other[c.referenceColumn])throw new ReportInputError('期间分量逐行核对不一致，检查对象、期间、空值、累计和独立来源口径');}
    if(index.size!==expected.size||difference(expected,index).count)throw new ReportInputError('期间独立基准覆盖不完整');
   }

   const uses=[];const findUses=e=>{if(e.op==='concat')return;if(e.op==='field'&&e.source===c.source&&e.column===c.column)uses.push(e);for(const child of e.args??[])findUses(child);};draft.columns.forEach(col=>findUses(col.value));
   const missingPolicy=uses.length&&uses.every(e=>e.missing==='zero')?'zero':uses.length&&uses.every(e=>e.missing==='empty')?'empty':'error';
   const sum=async(d,col,filter=()=>true,policy='error')=>{
    let value=0n,known=0,missing=0;
    for(const [i,row] of d.rows.entries()){
     if(i%4096===0)await tick();
     if(!filter(row))continue;
     if(row[col]===null){missing++;if(policy==='error')throw new ReportInputError(`分量${col}第${i+1}行为空；须明确保留空值或有业务依据补零，不能当作金额格式错误反复重查`);continue;}
     try{value+=decimal(row[col]);known++;}catch{throw new ReportInputError(`分量${col}第${i+1}行不是受支持的精确金额；核对类型/精度，不输出原值，不通过改精度或补零绕过`);}
    }
    return {value,known,missing};
   };
   const actual=await sum(source,c.column,row=>expected.has(row[sourceKey]),missingPolicy),reference=await sum(ref,c.referenceColumn,()=>true,missingPolicy==='empty'?'empty':'error');
   if(Boolean(actual.known)!==Boolean(reference.known))throw new ReportInputError(`分量与独立基准的已知金额范围不一致；全为空不能当作已知零合计；${diagnostic}；sourceKnown=${actual.known}, sourceMissing=${actual.missing}, referenceKnown=${reference.known}, referenceMissing=${reference.missing}；核对已声明口径与实际筛选，不把未知费用替换为零`);
   if(actual.value!==reference.value)throw new ReportInputError(`分量合计不一致：${name}为${format(actual.value)}，独立基准为${format(reference.value)}；不能交付，先核对期间、状态、费用范围及关联重复。`);
   times.push(ref);totals.push({name,total:missingPolicy==='empty'&&!actual.known?null:format(actual.value),referenceRef:c.referenceRef,referenceColumn:c.referenceColumn,evidence:c.evidence,...(actual.missing||reference.missing?{knownCount:actual.known,missingCount:actual.missing,referenceMissingCount:reference.missing,missingPolicy,note:missingPolicy==='empty'?'仅核对已知金额合计，空值保留为空，不代表零或完整金额已知':'缺失按明确补零规则处理'}:{})});proofs.push({datasetRef:c.referenceRef,dataHash:(await datasetJsonStatsCooperative(ref,tick)).hash,queryHash:ref.queryHash});
   }catch(error){
    // Collect correctable component problems in one pass. Authorization, IO and
    // integrity failures must still abort immediately; no receipt is written.
    if(!(error instanceof ReportInputError))throw error;
    checkErrors.push({checkIndex,source:c?.source??null,column:c?.column??null,message:error.message});
   }
  }
  if(checkErrors.length)throw new ReportInputError('独立分量核验未通过（一次列出所有失败项；保留已保存来源，只修正列明分量）：'+JSON.stringify(checkErrors));
  if([...required].some(k=>!totals.some(c=>c.name===k)))throw new ReportInputError('计算或标记total的每个来源分量都必须通过独立合计核验；缺少基准：'+[...required].filter(k=>!totals.some(c=>c.name===k)).join('、')+'；补充这些分量的checks，不重复已核验取数');
  const timestamps=times.flatMap(d=>[Date.parse(d.readAt),Date.parse(d.readThroughAt??d.readAt)]);
  if(timestamps.some(t=>!Number.isFinite(t))||(this.snapshotWindowMs!==null&&Math.max(...timestamps)-Math.min(...timestamps)>this.snapshotWindowMs))throw new ReportInputError(`取数时点相差超过${this.snapshotWindowMs/60000}分钟（管理员配置窗口）；复用不变规则，集中刷新受影响来源与独立基准后重做草稿，不逐轮盲目刷新。`);
  const info=await lstat(path.join(this.directory,draft.file.filename));
  if(!info.isFile()||info.isSymbolicLink()||info.size!==draft.file.bytes||await hashFile(path.join(this.directory,draft.file.filename))!==draft.file.sha256)throw new ReportInputError('草稿文件已变化，不能交付');
  const receipt={version:1,datasetRef:args.datasetRef,formulas:draft.columns,status:'verified',originalQuestion:this.originalQuestion,verifiedAt:new Date().toISOString(),file:draft.file,requirement:args.requirement,scopeEvidence:args.scopeEvidence,columnRules:args.columnRules,coverage:{populationRef:args.populationRef,populationKey:args.populationKey,rowCount:actual.size},totals,sources:[...sources].map(([name,d])=>({name,dataHash:hash(d),queryHash:d.queryHash,queryDefinition:queryPreview(d.queryDefinition),derivation:d.derivation,readAt:d.readAt,snapshotId:d.snapshotId})),proofs,readWindow:{earliest:new Date(Math.min(...timestamps)).toISOString(),latest:new Date(Math.max(...timestamps)).toISOString(),spreadMs:Math.max(...timestamps)-Math.min(...timestamps),maxSpreadMs:this.snapshotWindowMs},snapshotNote:this.snapshotWindowMs===null?'记录全部来源真实取数起止时间，未设置固定跨来源时间窗口；不代表同一事务，业务定义仍须审阅。':'按管理员配置的取数窗口核验，不代表多轮属于同一事务；业务定义依据由Agent核实，程序不能理解并证明业务语义正确。'};
  if(deliveredSummary){
   receipt.deliveredSummary=deliveredSummary;
   receipt.readWindow=deliveredSummary.readWindow;
   receipt.snapshotNote='按已交付原文件的完整数据逐组复算，沿用原文件取数时点，未刷新数据库。';
  }
  const registered=await publishReceipt(this,receipt,args);
  return {...registered,coverage:receipt.coverage,totals,readWindow:receipt.readWindow,snapshotNote:receipt.snapshotNote,stage:'列、对象覆盖和计算分量合计核验通过；业务语义仍以所列依据为准，可在最终任务通过后回复文件'};
 }
 clear(){this.#verifiedDerivations.clear();this.collected.clear();this.datasets.clear();this.bytes=0;}
}
const scale=10n**12n;
function decimal(value){const s=String(value);if(!/^-?\d{1,40}(?:\.\d{1,12})?$/.test(s))throw new ReportInputError('金额必须为最多12位小数的精确十进制值');const negative=s[0]==='-',parts=s.replace(/^-/,'').split('.');return (negative?-1n:1n)*(BigInt(parts[0])*scale+BigInt((parts[1]??'').padEnd(12,'0')));}
function format(n){const sign=n<0n?'-':'';if(n<0n)n=-n;const frac=String(n%scale).padStart(12,'0').replace(/0+$/,'');return sign+String(n/scale)+(frac?'.'+frac:'');}

function preview(rows,limit){const out=[];let bytes=0;for(const row of rows.slice(0,limit)){bytes+=Buffer.byteLength(JSON.stringify(row));if(bytes>8000)break;out.push(row);}return out;}

const hash=datasetHash;
async function uniqueKeys(data,column,options){
 const invalid=()=>{throw new ReportInputError('覆盖核验主键必须为非空唯一字符串；同一对象多月份/分类不是唯一维度，不要丢弃重复行；一对多请用linked_group_dataset按实际明细粒度分组，保留无明细主对象用join.type=left');};
 const keys=bulkKeys(invalid,options);let n=0;
 for(const row of data.rows){
  const key=row[column];if(typeof key!=='string'||!key)invalid();
  keys.append(key);if(++n%4096===0)await tick();
 }
 return keys.seal();
}
function queryPreview(definition){return definition?{sql:definition.sql.slice(0,200),params:definition.params.slice(0,3).map(v=>v.slice(0,80)),limited:definition.sql.length>200||definition.params.length>3||definition.params.some(v=>v.length>80)}:undefined;}

function requiredChecks(data){const required=new Map();const walk=(e,numeric)=>{if(e.op==='concat')return;if(e.op==='field'&&numeric)required.set(e.source+':'+e.column,{source:e.source,column:e.column});for(const c of e.args??[])walk(c,true);};for(const c of data.reportDraft.columns)walk(c.value,data.numericColumns?.includes(c.label)||c.total===true);return [...required.values()];}

function indexRows(rows,column){const index=rowMap();for(const row of rows)index.set(row[column],row);return index;}
