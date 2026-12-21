import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {once} from 'node:events';
import {isDeepStrictEqual} from 'node:util';
import {openValueSheets} from './workbook-values.js';
import {inspectDocumentBytes} from './document-artifacts.js';
import {tick} from './report-workspace.js';

const sha=data=>createHash('sha256').update(data).digest('hex');
const fail=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};

export async function checkValueBook(source,plans){
 const reader=await openValueSheets(source);
 if(!isDeepStrictEqual(reader.bindings.map(b=>b.name),plans.map(t=>t.name)))fail('工作簿数据页与登记范围不符');
 let count=0;
 for(const plan of plans){
  const expected=plan.rows(),hash=createHash('sha256');
  let number=0;
  try{
   for await(const row of reader.rows(plan.name)){
    const value=number===0?plan.headers:(await expected.next()).value;
    if(!isDeepStrictEqual(row,value))fail('结果工作簿与来源不符，工作表 '+plan.name+' 第 '+(number+1)+' 行');
    if(number>0){hash.update(JSON.stringify(row)+'\n');count++;}
    if(++number%1024===0)await tick();
   }
   if(!(await expected.next()).done||reader.select(plan.name).sha256!==hash.digest('hex'))fail('结果工作簿缺少末行或行内容摘要不同');
  }finally{await expected.return?.();}
 }
 return {status:'passed',checkedRows:count};
}

// Derivations supply replayable row streams. Verify a second pass against
// actual cells before any receipt is created. No Excel formula evaluation.
export async function makeValueBook(directory,plans){
 const {default:ExcelJS}=await import('exceljs');
 const staging=await mkdtemp(path.join(directory,'.checked-xlsx-'));
 try{
  const filename=path.join(staging,'body.xlsx');
  const writer=new ExcelJS.stream.xlsx.WorkbookWriter({filename,useStyles:true,useSharedStrings:false,created:new Date('2000-01-01T00:00:00Z')});
  const worksheets=[];
  try{
   for(const [index,plan] of plans.entries()){
    const {name,headers}=plan;
    if(headers.length>16384||!headers.length||headers.some(h=>typeof h!=='string'||!h.trim()||h.length>32767)||new Set(headers).size!==headers.length)fail('结果表头重复、留空或超过 Excel 容量');
    const sh=writer.addWorksheet(name,{views:[{state:'frozen',xSplit:1,ySplit:1}]});
    sh.columns=headers.map(label=>({width:Math.min(60,Math.max(19,label.length*2+6))}));
    const head=sh.addRow(headers);
    head.height=25;
    head.eachCell(c=>{
     c.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF164166'}};
     c.font={bold:true,size:10,color:{argb:'FFFFFFFF'}};
     c.alignment={vertical:'middle'};
    });
    head.commit();
    const hash=createHash('sha256');
    let rowCount=0;
    for await(const row of plan.rows()){
     if(row.length!==headers.length||row.some(v=>!(v===null||typeof v==='string'&&v.length<=32767||Number.isSafeInteger(v))))fail('结果列数、单元格类型或长度超出可核验范围');
     if(++rowCount>=1048576)fail('结果超过 Excel 单页行数，请明确分表口径，不截断数据');
     sh.addRow(row).commit();
     hash.update(JSON.stringify(row)+'\n');
     if(rowCount%512===0){
      if(writer.stream.writableNeedDrain)await once(writer.stream,'drain');
      await tick();
     }
    }
    sh.autoFilter={from:{row:1,column:1},to:{row:rowCount+1,column:headers.length}};
    sh.commit();
    const digest=hash.digest('hex');
    worksheets.push({id:'value-table-'+(index+1),name,role:'data',rowCount,columnCount:headers.length,
     sha256:digest,verificationHash:sha(JSON.stringify([name,headers,rowCount,digest])),
     checkedCells:rowCount*headers.length,anchorColumns:plan.anchorColumns,
     ...(plan.populationAudit?{populationAudit:plan.populationAudit}:{})});
   }
   await writer.commit();
  }catch(error){writer.zip.abort();writer.stream.destroy();throw error;}
  const bytes=await readFile(filename);
  const contentAudit={...await inspectDocumentBytes('xlsx',bytes),worksheets,actualCellsVerified:true};
  const calculationAudit=await checkValueBook({content:bytes,receipt:{file:{sha256:sha(bytes)},contentAudit}},plans);
  return {bytes,contentAudit,calculationAudit};
 }finally{await rm(staging,{force:true,recursive:true});}
}
