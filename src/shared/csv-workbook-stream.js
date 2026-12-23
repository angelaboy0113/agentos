import archiver from 'archiver';
import unzipper from 'unzipper';
import JSZip from 'jszip';
import {createWriteStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import {reportCsvRecord} from './report-revision.js';
import {exceedsCell} from './workbook-long-fields.js';

const rowsPerSheet=1048575, columns=16384;
const layout=(message,layoutReason='shape')=>Object.assign(Error(message),{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason});
const invalid=()=>{throw layout('工作表内容、行号、列号或边界与原文件不符');};
const letters=i=>{let s='';while(i){i--;s=String.fromCharCode(65+i%26)+s;i=Math.floor(i/26);}return s;};
const entity={'&':'&amp;','<':'&lt;','>':'&gt;','\r':'&#13;'};
const literal={'amp':'&','lt':'<','gt':'>','#13':'\r'};
// Preserve CR before XML's mandatory EOL normalization. Protect literal
// OOXML escapes before encoding characters that are illegal in XML 1.0.
export function encodeSheetText(text){
 if(!/[&<>\r\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]|_x[\da-f]{4}_/i.test(text))return text;
 return text.replace(/[&<>\r\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]|_(?=x[\da-f]{4}_)/gi,ch=>
  entity[ch]??('_x'+ch.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')+'_'));
}
export function decodeSheetText(text){
 if(text.includes('&'))text=text.replace(/&([^;]*);|&/g,(_,k)=>Object.hasOwn(literal,k)?literal[k]:invalid());
 return text.includes('_')?text.replace(/_x([a-f\d]{4})_/gi,(_,k)=>String.fromCharCode(parseInt(k,16))):text;
}
const hash=()=>createHash('sha256');
const namespace='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const stamp=new Date('2000-01-01T00:00:00Z');
export async function planCsvSheets(f,records,reserve,label,maxRows=rowsPerSheet){
 let count=f.rowCount;
 if(count===undefined){
  count=-1;
  for await(const raw of records(f.file))count++;
 }
 if(!Number.isSafeInteger(count)||count<0||!Number.isInteger(maxRows)||maxRows<1||maxRows>rowsPerSheet)throw layout('合并工作簿缺少已核验表头或行数无效');
 const parts=Math.max(1,Math.ceil(count/maxRows)),sheets=[];
 for(let i=0;i<parts;i++){
  const name=reserve(label+(i?' '+(i+1):''));
  sheets.push({name,count:Math.min(maxRows,count-i*maxRows),first:i===0,last:i===parts-1});
 }
 return {sheets,file:f.file,records};
}
const opts=name=>({name,date:stamp,mode:0o600});
async function* render(plan,sheet,style){
 if(sheet.first){
  plan.input=(plan.rows?plan.rows():plan.records(plan.file))[Symbol.asyncIterator]();
  const first=await plan.input.next();if(first.done)throw layout('合并工作簿缺少已核验表头');
  plan.header=plan.rows?first.value:reportCsvRecord(first.value,{first:true});
 }
 const h=plan.header,digest=hash(),cols=h.map((_,i)=>letters(i+1));
 if(!h.length||h.length>columns)throw layout('表格列数超过 Excel 容量','columns');
 if(h.some(exceedsCell))throw layout('工作表表头超过 Excel 单元格容量','header');
 const range='A1:'+cols.at(-1)+(sheet.count+1);
 const widths=h.map((title,i)=>{
  const min=sheet.longColumns?.has(i)?44:plan.rows&&title==='原始内容'?56:plan.rows&&['名称（name）','原字段'].includes(title)?42:18;
  return '<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+Math.max(min,Math.min(50,Array.from(title).length*2+7))+'" customWidth="1"/>';
 }).join('');
 sheet.range=range;sheet.columns=cols;
 const pane=plan.rows?'xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight"':'ySplit="1" topLeftCell="A2" activePane="bottomLeft"';
 sheet.head='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="'+namespace+'"><dimension ref="'+range+'"/><sheetViews><sheetView workbookViewId="0"><pane '+pane+' state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols>'+widths+'</cols><sheetData>';
 sheet.tail='</sheetData><autoFilter ref="'+range+'"/></worksheet>';
 sheet.style=style?' s="'+style+'"':'';
 let block=sheet.head;
 for(let n=1;n<=sheet.count+1;n++){
  let row=h;
  if(n!==1){
   const next=await plan.input.next();if(next.done)invalid();
   row=plan.rows?next.value:reportCsvRecord(next.value,{first:false});
  }
  if(row.length!==cols.length)invalid();
  if(n!==1)plan.relocate?.(sheet,n,row);
  digest.update(JSON.stringify(row)+'\n');
  block+='<row r="'+n+'"'+(n===1?' ht="26" customHeight="1"':'')+'>';
  for(let c=0;c<row.length;c++){
   const text=row[c];
   if(exceedsCell(text))throw layout('单元格内容超过 Excel 容量',plan.rows||plan.relocate?'detail':'expand');
   if(!text)continue;
   block+='<c r="'+cols[c]+n+'" t="str"'+(n===1?sheet.style:'')+'><v>'+encodeSheetText(text)+'</v></c>';
  }
  block+='</row>';
  if(block.length>=128*1024){yield Buffer.from(block);block='';}
 }
 if(sheet.last&&!(await plan.input.next()).done)invalid();
 sheet.digest=digest.digest('hex');
 yield Buffer.from(block+sheet.tail);
}

// Parse just the strict text-only XML subset emitted above. Comparing every
// logical cell against its CSV digest avoids decoding entities twice, and
// avoids materializing the entire archive or a workbook's worth of objects.
async function verifySheet(file,sheet){
 const {head,tail,columns:cols,count,style}=sheet;
 const digest=hash(),seen=hash();
 let pending='',n=0,started=false;
 const indices=new Map(cols.map((c,i)=>[c,i]));
 const cell=/<c r="([A-Z]+)(\d+)" t="str"( s="\d+")?><v>([^<]*)<\/v><\/c>/y;
 const decoder=new TextDecoder('utf-8',{fatal:true});
 for await(const buf of file.stream()){
  seen.update(buf);pending+=decoder.decode(buf,{stream:true});
  if(!started){if(pending.length<head.length)continue;if(!pending.startsWith(head))invalid();started=true;pending=pending.slice(head.length);}
  let start=0,last;
  while((last=pending.indexOf('</row>',start))>=0){
   ++n;
   const prefix='<row r="'+n+'"'+(n===1?' ht="26" customHeight="1"':'')+'>';
   if(!pending.startsWith(prefix,start)||n>count+1)invalid();
   let p=start+prefix.length,previous=-1;
   const row=Array(cols.length).fill('');
   while(p<last){
    cell.lastIndex=p;
    const parsed=cell.exec(pending);if(!parsed)invalid();
    const c=indices.get(parsed[1]);
    if(c===undefined||c<=previous||+parsed[2]!==n||(parsed[3]??'')!==(n===1?style:''))invalid();
    previous=c;p=cell.lastIndex;row[c]=decodeSheetText(parsed[4]);
   }
   if(p!==last)invalid();
   if(n!==1)sheet.verifyRow?.(row);
   digest.update(JSON.stringify(row)+'\n');start=last+6;
  }
  pending=pending.slice(start);
 }
 pending+=decoder.decode();
 if(!started||pending!==tail||n!==count+1||sheet.digest!==digest.digest('hex')||sheet.xmlHash!==seen.digest('hex'))invalid();
}

// The shell contains only the already reviewed sheets and placeholders.
// Store ZIP entries in order, drain downstream writes, and read back with
// bounded buffers. Only an immutable local file is passed to the transport.
export async function writeCsvWorkbook({target,shell,plans,maxBytes=Infinity}){
 const replacements=new Map();
 for(const plan of plans)for(const sheet of plan.sheets){
  const name='xl/worksheets/sheet'+sheet.id+'.xml';
  if(replacements.has(name))invalid();
  replacements.set(name,{plan,sheet});
 }
 const zip=await JSZip.loadAsync(shell,{checkCRC32:true});
 const entries=Object.keys(zip.files).filter(name=>!zip.files[name].dir);
 for(const key of replacements.keys())if(!zip.file(key))invalid();
 const archive=archiver('zip',{zlib:{level:2}}),out=createWriteStream(target,{flags:'wx',mode:0o600});
 const done=pipeline(archive,out);done.catch(()=>{});
 const retained=new Map();
 let current;
 try{
  for(const name of entries){
   const part=replacements.get(name);
   if(!part){
    const data=await zip.file(name).async('nodebuffer');
    retained.set(name,hash().update(data).digest('hex'));
    archive.append(data,opts(name));
    continue;
   }
   const {sheet,plan}=part;
   const tpl=await zip.file(name).async('string');
   const style=/<(?:\w+:)?c\b[^>]*\br="A1"[^>]*\bs="(\d+)"/.exec(tpl)?.[1];
   async function* chunks(){
    const h=hash();
    for await(const data of render(plan,sheet,style)){h.update(data);yield data;}
    sheet.xmlHash=h.digest('hex');
   }
   current=Readable.from(chunks(),{objectMode:false});
   const step=new Promise((resolve,reject)=>{
    const error=e=>{archive.off('entry',finish);reject(e);};
    const finish=e=>{if(e.name===name){archive.off('entry',finish);current.off('error',error);resolve();}};
    archive.on('entry',finish);current.once('error',error);
   });
   archive.append(current,opts(name));
   await Promise.race([step,done]);current=null;
  }
  await Promise.all([archive.finalize(),done]);
 }catch(e){
  // abort() only drains pending entries. A rejected CSV generator cannot
  // produce an "end" event, so explicitly tear down both sides as well.
  current?.destroy();archive.abort();archive.destroy(e);out.destroy();
  await done.catch(()=>{});throw e;
 }finally{for(const p of plans)await p.input?.return?.();}
 if((await stat(target)).size>maxBytes)throw Object.assign(Error('交付文件超过飞书单附件上限'),{code:'DELIVERY_ATTACHMENT_TOO_LARGE'});
 const result=await unzipper.Open.file(target);
 if(result.files.length!==entries.length||new Set(result.files.map(e=>e.path)).size!==entries.length)invalid();
 for(const e of result.files){
  const part=replacements.get(e.path);
  if(part)await verifySheet(e,part.sheet);
  else if(!retained.has(e.path)||hash().update(await e.buffer()).digest('hex')!==retained.get(e.path))invalid();
 }
 return plans.find(p=>p.receipt)?.receipt();
}
