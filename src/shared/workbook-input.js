import {createHash} from 'node:crypto';
import {openValueSheets} from './workbook-values.js';
import {loadWorkbookSource} from './workbook-revision.js';

const fail=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};
const fields=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
const name=v=>typeof v==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v)&&!['__proto__','prototype','constructor'].includes(v);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const scalar=v=>v===null||typeof v==='boolean'||typeof v==='string'||Number.isFinite(v);
const normalized=(v,mode)=>mode==='ignore_spaces'&&typeof v==='string'?v.replace(/[ \u3000]/g,''):v;

function projection(headers,args){
 const {columns,filters=[],expand,rowKey='input_row'}=args;
 if(!fields(args,['attachmentId','sheetName','columns','filters','expand','rowKey'])
  ||!Array.isArray(columns)||!columns.length||columns.some(c=>!fields(c,['index','as','type','normalization'])||
   !Number.isSafeInteger(c.index)||c.index<0||c.index>=headers.length||![undefined,'string','scalar_text'].includes(c.type)||
   ![undefined,'none'].includes(c.normalization)))fail('请提供原工作表的列索引（从 0 开始）和输出列名，禁止未知参数');
 if(!Array.isArray(filters)||filters.some(f=>!fields(f,['column','op','value','normalization'])||
  !headers.includes(f.column)||!['eq','ne'].includes(f.op)||!scalar(f.value)||
  ![undefined,'none','ignore_spaces'].includes(f.normalization)||f.normalization==='ignore_spaces'&&typeof f.value!=='string')){
  fail('筛选须按实际表头指定 eq/ne 和类型一致的值，忽略空格仅用于文字');
 }
 const names=[rowKey,...columns.map(c=>c.as)];
 if(expand!==undefined){
  if(!fields(expand,['column','separator','as','ordinal','unwrapSingleton','trim'])
   ||!columns.some(c=>c.as===expand.column)||typeof expand.separator!=='string'||!expand.separator.length
   ||['trim','unwrapSingleton'].some(k=>expand[k]!==undefined&&typeof expand[k]!=='boolean')){
   fail('展开需指定一个已选文本列、明确分隔符、元素列名和项次列名');
  }
  names.push(expand.as,expand.ordinal);
 }
 if(!names.every(name)||names.length!==new Set(names).size)fail('导入列、行号和展开列需为唯一的合法标识');
 const predicates=filters.map(f=>({...f,index:headers.indexOf(f.column),value:normalized(f.value,f.normalization)}));
 function match(row){
  return predicates.every(f=>(normalized(row[f.index],f.normalization)===f.value)===(f.op==='eq'));
 }
 function* project(row,number){
  const result={[rowKey]:String(number)};
  for(const c of columns){
   const v=row[c.index];
   if(v===null||typeof v==='string')result[c.as]=v;
   else if(c.type==='scalar_text'&&(typeof v==='boolean'||Number.isSafeInteger(v)))result[c.as]=String(v);
   else fail('第 '+number+' 行含非文本值。需显式指定 scalar_text 才能把布尔或安全整数转为文本，金额不自动转码');
  }
  if(!expand){yield result;return;}
  const raw=result[expand.column];
  if(typeof raw!=='string'||!raw.trim())fail('第 '+number+' 行展开列为空，须先核对范围');
  let ordinal=0;
  for(let token of raw.split(expand.separator)){
   if(expand.trim)token=token.trim();
   if(expand.unwrapSingleton&&token.trimStart().startsWith('[')){
    let array;
    try{array=JSON.parse(token);}catch{fail('第 '+number+' 行的数组格式无效，请核实原始编号');}
    if(!Array.isArray(array)||array.length!==1||typeof array[0]!=='string')fail('第 '+number+' 行不是单元素字符串数组，不猜选编号');
    token=array[0];
   }
   if(!token.trim())fail('第 '+number+' 行存在空项，不静默丢弃');
   yield {...result,[expand.as]:token,[expand.ordinal]:String(++ordinal)};
  }
 }
 return {names,match,project};
}

// The passed bytes have just travelled through the live attachment guard.
// Reopen the local receipt too: uploaded files, paths and adjacent jobs are
// not evidence of delivery, even when the display names happen to match.
export async function workbookInput(dataDir,job,attachment,bytes,args,signal){
 const s=attachment?.source;
 if(!dataDir||!s||s.kind!=='delivered-report'||s.uploadedCopy||!s.sourceJobId||!s.questionId||
   !Number.isFinite(Date.parse(s.deliveredAt))||s.report?.format!=='xlsx'||s.report.kind!=='document'
   ||!job?.chatId||s.chatId!==job.chatId||!job.originProfile||s.originProfile!==job.originProfile
   ||!job.projectId||s.projectId!==job.projectId||args.attachmentId!==attachment.id
   ||s.report.sourceJobId&&s.report.sourceJobId!==s.sourceJobId
   ||(s.sourceEnvironment??null)!==(job.sourceEnvironment??null)
   ||s.report.sha256!==s.sha256||sha(bytes)!==s.sha256)fail('原工作簿与当前任务、机器人、群、项目、环境或摘要不一致');
 let source;
 try{source=await loadWorkbookSource(dataDir,s.sourceJobId,s.report);}
 catch(error){
  if(error.code==='REPORT_INPUT')throw error;
  fail('原工作簿或核验回执不可用，不能按文件名或其他任务猜选');
 }
 const b=source.receipt.binding;
 if(!b||b.projectId!==s.projectId||b.profile!==s.originProfile||b.jobId!==s.sourceJobId||
  b.questionId!==s.questionId||(b.sourceEnvironment??null)!==(s.sourceEnvironment??null))fail('原工作簿回执与已投递文件来源不一致');
 const reader=await openValueSheets(source);
 if(args.describe===true){
  if(!fields(args,['attachmentId','describe']))fail('工作簿目录读取不接受筛选或选列参数');
  const worksheets=[];
  for(const b of reader.bindings){
   let headers;
   for await(const row of reader.rows(b.name)){
    signal?.throwIfAborted();
    headers??=row;
   }
   worksheets.push({name:b.name,rowCount:b.rowCount,headers,proof:b.proofKind});
  }
  return {kind:'workbook_catalog',worksheets,note:'仅目录和表头。请指定 sheetName 导入数据，不能用目录回答业务问题。'};
 }
 const sheetName=args.sheetName??(reader.bindings.length===1?reader.bindings[0].name:null);
 if(!sheetName)fail('有多个数据页，须指定 sheetName，可先使用 describe:true 核对目录');
 const sheet=reader.select(sheetName),iterator=reader.rows(sheetName);
 const {value:headers}=await iterator.next();
 let selected;
 try{selected=projection(headers,args);}catch(error){await iterator.return();throw error;}
 const evidence={kind:'delivered-report',format:'xlsx',fileId:s.report.id,sourceJobId:s.sourceJobId,
  sha256:s.sha256,verificationHash:s.report.verificationHash,deliveredAt:s.deliveredAt??null,
  sheetName,originalRows:sheet.rowCount,headers,filteredRows:0,rowCount:0,proof:sheet.proofKind,
  recipe:structuredClone({...args,sheetName})};
 async function* rows(){
  let number=1;
  for await(const row of iterator){
   signal?.throwIfAborted();
   number++;
   if(!selected.match(row))continue;
   evidence.filteredRows++;
   for(const item of selected.project(row,number)){evidence.rowCount++;yield item;}
  }
  if(number!==sheet.rowCount+1)fail('工作表未完整读回');
 }
 return {columns:selected.names,inputEvidence:evidence,rows:rows()};
}
