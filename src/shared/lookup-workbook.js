import {createHash} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {TaskDatasetStore} from '../runner/task-dataset-store.js';
import {documentDirectory,writeVerifiedDocument} from './document-artifacts.js';
import {reportFile} from './report-files.js';
import {inspectReport} from './report-inspection.js';
import {records} from './report-parts.js';
import {reportCsvRecord} from './report-revision.js';
import {workbookInput} from './workbook-input.js';
import {workspace,runWorkspace,tick} from './report-workspace.js';
import {makeValueBook,checkValueBook} from './verified-value-book.js';

const fail=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};
const text=v=>typeof v==='string'&&!!v.trim();
const nonEmptyKey=v=>text(v)&&!v.includes('\0');
function checkRecipe(args){
 const fields=['datasetRef','fileId','inputKey','rightKey','valueColumn','missing','missingEvidence','title'];
 if(!args||Object.keys(args).some(k=>!fields.includes(k))||fields.slice(0,5).some(k=>!text(args[k]))||
  !text(args.title)||args.title.length>160||!['error','keep'].includes(args.missing)||args.rightKey===args.valueColumn||
  args.missing==='keep'&&(!text(args.missingEvidence)||args.missingEvidence.length>1200)){
  fail('明确输入范围、右侧已核验文件、精确键、需要对照的列及标题。未匹配需 keep 并提供核实依据或 error 停止');
 }
}
async function sourceInput(dataDir,job,store,args,read,check,signal){
 let input;
 try{input=await store.openRows(args.datasetRef,{check});}
 catch{fail('请使用当前环境完整导入的原表数据集');}
 const ev=input.data.inputEvidence;
 if(input.scope!==store.scope||!input.data.complete||ev?.format!=='xlsx'||ev.kind!=='delivered-report'||!ev.recipe||
  !input.data.columns.includes(args.inputKey)||input.rowCount!==ev.rowCount||!input.rowCount)fail('需要同环境工作簿的非空明细与明确的关联键');
 const attachment=job.attachments?.find(f=>f.id===ev.recipe.attachmentId);
 if(!attachment||attachment.source?.report?.verificationHash!==ev.verificationHash||attachment.source?.sourceJobId!==ev.sourceJobId)fail('原工作簿已不在当前任务的可见输入中');
 const raw=await read(attachment);
 const replay=await workbookInput(dataDir,job,attachment,raw,ev.recipe,signal);
 return {input,replay,ev,attachment};
}
async function buildIndex(dataDir,job,store,args,csv,read,check,signal){
 checkRecipe(args);
 if(!csv||csv.kind==='document'||csv.id!==args.fileId||csv.sourceJobId&&csv.sourceJobId!==job.id)fail('只能选择本任务独立核验的 CSV');
 const {input,replay,ev,attachment}=await sourceInput(dataDir,job,store,args,read,check,signal);
 const audit=await inspectReport(dataDir,{...job,reportFiles:[csv]},{fileId:csv.id,section:'summary'});
 if(audit.status!=='verified'||audit.calculationAudit?.status!=='passed'||audit.binding?.sha256!==csv.sha256||
  audit.binding.verificationHash!==csv.verificationHash||audit.binding.rowCount!==csv.rowCount)fail('CSV 来源、计算或实际内容未通过独立核验');
 const {file}=await reportFile(dataDir,job.id,csv,{includeContent:false});
 const w=workspace(),db=w.database(),objects=w.table(),links=w.table();
 db.exec('CREATE TABLE '+objects+'(k TEXT UNIQUE NOT NULL, pos INTEGER, n INTEGER DEFAULT 1, payload TEXT);'+
  'CREATE TABLE '+links+'(seq INTEGER PRIMARY KEY,k TEXT NOT NULL,cols TEXT NOT NULL);');
 const add=db.prepare('INSERT INTO '+objects+'(k,pos) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET n=n+1');
 const link=db.prepare('INSERT INTO '+links+' VALUES(?,?,?)');
 const fields=[...ev.recipe.columns].sort((x,y)=>x.index-y.index);
 if(new Set(fields.map(c=>c.index)).size!==fields.length)fail('关联表请勿重复选择同一原始列');
 const originalHeaders=fields.map(c=>'原表 · '+ev.headers[c.index]);
 // Different assistants may project different context columns. Identity is
 // the exact ordered sequence of source rows, ordinals and business keys.
 const scope=createHash('sha256').update(JSON.stringify([ev.sha256,ev.sheetName])+'\n');
 const src=replay.rows;
 let seq=0;
 try{
  for await(const record of input.rows()){
   const again=await src.next();
   if(again.done||!isDeepStrictEqual(record,again.value))fail('输入行与工作簿重放不一致');
   const k=record[args.inputKey];
   if(!nonEmptyKey(k))fail('原表关联键为空或无效，不丢行');
   const ordinal=ev.recipe.expand?record[ev.recipe.expand.ordinal]:'1';
   const prefix=[record[ev.recipe.rowKey??'input_row'],ordinal,k,...fields.map(c=>record[c.as])];
   const raw=JSON.stringify(prefix);
   scope.update(JSON.stringify(prefix.slice(0,3))+'\n');
   add.run(k,++seq);link.run(seq,k,raw);
   if(seq%1024===0)await tick();
  }
  if(!(await src.next()).done||seq!==ev.rowCount||!isDeepStrictEqual(ev,replay.inputEvidence))fail('原始范围未完整核对');
 }finally{await src.return?.();}
 const update=db.prepare('UPDATE '+objects+' SET payload=? WHERE k=? AND payload IS NULL');
 const find=db.prepare('SELECT k FROM '+objects+' WHERE k=?');
 let header,keyIndex,valueIndex,matched=0;
 const fileHash=createHash('sha256');
 for await(const chunk of records(file,Number.MAX_SAFE_INTEGER)){
  fileHash.update(chunk);
  const values=reportCsvRecord(chunk,{first:!header});
  if(!header){
   header=values;
   keyIndex=header.indexOf(args.rightKey);valueIndex=header.indexOf(args.valueColumn);
   if(new Set(header).size!==header.length||keyIndex<0||valueIndex<0)fail('用实际 CSV 表头指定唯一关联键和对照列');
   continue;
  }
  const key=values[keyIndex];
  if(header.length!==values.length||!nonEmptyKey(key))fail('CSV 行宽或关联键无效');
  if(!update.run(JSON.stringify(values),key).changes)fail(find.get(key)?'右侧关联键重复，须先核对粒度':'右侧存在原表范围外的键');
  if(++matched%1024===0)await tick();
 }
 if(!header||fileHash.digest('hex')!==csv.sha256||matched!==csv.rowCount)fail('CSV 行数或摘要在核对时变化');
 const keys=db.prepare('SELECT count(*) AS n FROM '+objects).get().n;
 if(matched!==keys&&args.missing!=='keep')fail('原表有未匹配项，请先查明缺口再显式保留，不可删掉原始对象');
 const lookup={version:1,sourceSha256:ev.sha256,scopeHash:scope.digest('hex'),keys,matched,missing:keys-matched,links:seq,
  sheetName:ev.sheetName,valueColumn:args.valueColumn,missingEvidence:args.missingEvidence??null};
 const columns=header.map((h,i)=>i===keyIndex?null:h).filter(h=>h!==null);
 const status=p=>p?'已匹配':'未匹配';
 const plans=[
  {name:'对象核对',headers:['对象编码','关联行数','匹配情况',...columns],anchorColumns:2,populationAudit:audit.populationAudit,
   async *rows(){
    for(const obj of db.prepare('SELECT k,n,payload FROM '+objects+' ORDER BY pos').iterate()){
     const p=obj.payload&&JSON.parse(obj.payload);
     yield [obj.k,obj.n,status(p),...(p?p.filter((_,i)=>i!==keyIndex):columns.map(()=>null))];
    }
   }},
  {name:'原表关联',headers:['原表行号','项次','对象编码',...originalHeaders,'匹配情况',args.valueColumn],anchorColumns:3+originalHeaders.length,
   async *rows(){
    const query='SELECT l.cols,o.payload FROM '+links+' l JOIN '+objects+' o ON l.k=o.k ORDER BY l.seq';
    for(const row of db.prepare(query).iterate()){
     const p=row.payload&&JSON.parse(row.payload);
     yield [...JSON.parse(row.cols),status(p),p?p[valueIndex]:null];
    }
   }}
 ];
 const binding={version:1,scope:store.scope,attachment:{id:attachment.id,source:attachment.source},csv,args};
 return {plans,lookup,binding};
}

export async function composeLookup(dataDir,job,store,args,adapters){
 const check=adapters.authorize,signal=adapters.signal;
 if(!store||!dataDir||!adapters.readTaskInput)fail('缺少授权输入或持久数据集目录');
 return runWorkspace({operation:'lookup-workbook',dataDir,external:true,check,signal,onProgress:adapters.onProgress},async()=>{
  const csv=job.reportFiles?.find(f=>f.id===args.fileId);
  const {plans,lookup,binding}=await buildIndex(dataDir,job,store,args,csv,a=>adapters.readTaskInput(a.id),check,signal);
  const directory=await documentDirectory(dataDir,job.id);
  const {bytes,contentAudit,calculationAudit}=await makeValueBook(directory,plans);
  await check?.();
  const exportFile=await writeVerifiedDocument(directory,job,{format:'xlsx',title:args.title,
   purpose:'按已核验工作簿保留完整对象及关联，按唯一标识补充本系统核验结果。'},bytes,{...contentAudit,lookup},{lookupWorkbook:binding});
  return {exportFile,lookup,calculationAudit,note:'已按原表逐项、按对象去重两种口径核验。关联页仅复述原对象的对照值，不得按重复关联行累计金额。需 inspect_report 后按本系统职责审阅交付。'};
 });
}

export async function inspectLookup(dataDir,jobId,verified){
 const {receipt}=verified,b=receipt.lookupWorkbook;
 if(b?.version!==1||receipt.binding.jobId!==jobId||b.csv?.kind==='document')fail('关联核验回执无效');
 const {profile,projectId,questionId,sourceEnvironment}=receipt.binding;
 const job={id:jobId,projectId,originProfile:profile,questionId,sourceEnvironment,chatId:b.attachment.source.chatId,attachments:[b.attachment]};
 const store=new TaskDatasetStore(path.dirname(verified.file),b.scope);
 return runWorkspace({operation:'inspect-lookup',external:true,dataDir},async()=>{
  const {plans,lookup}=await buildIndex(dataDir,job,store,b.args,b.csv,async a=>(await reportFile(dataDir,a.source.sourceJobId,a.source.report)).content);
  if(!isDeepStrictEqual(lookup,receipt.contentAudit.lookup))fail('关联范围与登记不一致');
  return {calculationAudit:await checkValueBook(verified,plans)};
 });
}
