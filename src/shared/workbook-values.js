import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import path from 'node:path';
import {SaxesParser} from 'saxes';
import JSZip from 'jszip';
import {rowList,tick} from './report-workspace.js';

// Only used after the platform has verified the file and its receipt. Do not
// accept a model-supplied path, table width or assertion of verification.
const main='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg='http://schemas.openxmlformats.org/package/2006/relationships';
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const fail=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};
const attr=(node,name)=>node.attributes[name]?.value;
const hidden=node=>['true','1'].includes(attr(node,'hidden'));
const whole=n=>typeof n==='string'&&/^\d+$/.test(n)&&Number.isSafeInteger(Number(n));
const widthOk=n=>Number.isSafeInteger(n)&&n>=1&&n<=16384;

async function* parse(file,handlers,ns=main){
 if(!file)fail('缺少工作簿登记的 XML 部件');
 const parser=new SaxesParser({xmlns:true});
 parser.on('doctype',()=>fail('工作簿不能包含文档类型声明'));
 parser.on('error',()=>fail('工作簿 XML 结构无法核对'));
 parser.on('opentag',n=>{if(n.uri===ns)handlers.open?.(n.local,n);});
 parser.on('closetag',n=>{if(n.uri===ns)handlers.close?.(n.local);});
 if(handlers.text)for(const name of ['text','cdata'])parser.on(name,handlers.text);
 // SAX notifications are synchronous. Yield control at compressed-entry chunk
 // boundaries so consumers can apply backpressure and honour cancellation.
 const decoder=new TextDecoder('utf-8',{fatal:true});
 try{
  for await(const chunk of Readable.wrap(file.nodeStream())){
   parser.write(decoder.decode(chunk,{stream:true}));
   yield;
  }
  parser.write(decoder.decode()).close();
  yield;
 }catch(error){
  if(['REPORT_INPUT','DATASET_CAPACITY','ABORT_ERR','DELIVERY_INTEGRITY'].includes(error.code)||error.name==='AbortError')throw error;
  fail('工作簿 XML 编码或压缩内容无法核对');
 }
}
async function scan(...args){for await(const _ of parse(...args))await tick();}

async function catalogue(zip){
 const targets=new Map(),sheets=new Map();
 await scan(zip.file('xl/_rels/workbook.xml.rels'),{open(tag,node){
  if(tag!=='Relationship')return;
  const id=attr(node,'Id'),type=attr(node,'Type'),target=attr(node,'Target');
  if(!id||targets.has(id)||!target)fail('工作簿部件关系不唯一');
  if(attr(node,'TargetMode')==='External'||/^[a-z]+:|[\\?#]|(^|\/)\.\.(\/|$)/i.test(target))fail('工作簿含外部或越界部件');
  const name=path.posix.resolve('/xl',target).slice(1);
  if(!name.startsWith('xl/'))fail('工作簿部件路径无效');
  targets.set(id,{name,type});
 }},pkg);
 await scan(zip.file('xl/workbook.xml'),{open(tag,node){
  if(tag!=='sheet')return;
  const name=attr(node,'name'),id=Object.values(node.attributes).find(a=>a.uri===rel&&a.local==='id')?.value;
  const target=targets.get(id);
  if(!name||sheets.has(name)||!target||target.type!==rel+'/worksheet'||[...sheets.values()].some(s=>s.path===target.name))fail('工作表与实际数据部件无法唯一对应');
  sheets.set(name,{name,path:target.name,visible:!attr(node,'state')||attr(node,'state')==='visible'});
 }});
 const part=type=>{
  const matches=[...targets.values()].filter(e=>e.type===rel+'/'+type);
  if(matches.length>1)fail('工作簿部件重复');
  if(matches.length&&!zip.file(matches[0].name))fail('工作簿部件缺失');
  return matches.length?zip.file(matches[0].name):null;
 };
 return {sheets,strings:part('sharedStrings'),formats:part('styles')};
}
async function sharedStrings(file){
 const strings=rowList();
 if(!file)return strings;
 let value=null,capture=false;
 await scan(file,{
  open(tag){
   if(tag==='si')value='';
   if(tag==='t'&&value!==null)capture=true;
   if(tag==='rPh'&&value!==null)fail('共享字符串含拼音注解，须先核对原始文本');
  },
  text(t){if(capture)value+=t;},
  close(tag){
   if(tag==='t')capture=false;
   if(tag==='si'){strings.push(value);value=null;}
  }
 });
 return strings;
}
async function numberFormats(file){
 if(!file)return [false];
 const formats=new Map(),dates=[];let cells=false;
 await scan(file,{open(tag,n){
  if(tag==='numFmt')formats.set(Number(attr(n,'numFmtId')),attr(n,'formatCode'));
  if(tag==='cellXfs')cells=true;
  if(cells&&tag==='xf'){
   const id=Number(attr(n,'numFmtId')??0);
   const custom=formats.get(id)?.replace(/"[^"]*"|\\./g,'');
   dates.push((id>=14&&id<=22)||(id>=27&&id<=36)||(id>=45&&id<=47)||(id>=50&&id<=58)
    ||(id>=164&&!custom)||Boolean(custom&&/[ymdhs]/i.test(custom)));
  }
 },close(tag){if(tag==='cellXfs')cells=false;}});
 return dates.length?dates:[false];
}
function scalar(cell,strings,dates){
 const {type,value,style}=cell;
 if(type==='inlineStr'||type==='str')return value;
 if(type==='s'){
  if(!whole(value)||Number(value)>=strings.length)fail('共享字符串索引无效');
  return strings.at(Number(value));
 }
 if(type==='b'&&/^[01]$/.test(value))return value==='1';
 if(type==='n'){
  if(value==='')return null;
  if(!whole(style)||dates[Number(style)]!==false)fail('日期或未知数字格式不能作为原始标量导入');
  const number=Number(value);
  if(/^[+-]?(\d+(\.\d*)?|\.\d+)([Ee][+-]?\d+)?$/.test(value)&&Number.isFinite(number)&&(!Number.isInteger(number)||Number.isSafeInteger(number)))return number;
 }
 fail('日期、错误值、非安全整数或非标量单元格不能静默转换');
}
function column(ref,row){
 const match=/^([A-Z]{1,3})(\d+)$/.exec(ref??'');
 if(!match||Number(match[2])!==row)fail('单元格与行号不一致');
 let n=0;
 for(const c of match[1])n=n*26+c.charCodeAt(0)-64;
 return n;
}
export function worksheetBindings(receipt){
 const audit=receipt?.contentAudit;
 if(audit?.structure!=='passed'||!Array.isArray(audit.worksheets))fail('工作簿需要已通过实际单元格核验的数据工作表');
 const data=audit.worksheets.filter(s=>s?.role==='data');
 if(!data.length||new Set(audit.worksheets.map(s=>s?.name)).size!==audit.worksheets.length)fail('工作簿缺少唯一的已核验数据工作表');
 return data.map(s=>{
  if(!s.name||!Number.isSafeInteger(s.rowCount)||s.rowCount<0||s.rowCount>=1048576)fail('登记工作表的行数无效');
  if(audit.actualCellsVerified===true&&widthOk(s.columnCount))return {...s,proofKind:'cells'};
  // Historical row digests did not record the width or an aggregate verified
  // flag. Require the independent binding and re-prove *all* rows at EOF.
  const width=s.checkedCells/s.rowCount;
  if(audit.actualCellsVerified===false||!s.rowCount||!Number.isSafeInteger(s.checkedCells)||!widthOk(width)
   ||s.columnCount!==undefined&&s.columnCount!==width||!hex(s.sha256)||!hex(s.verificationHash)
   ||!hex(receipt.maintenance?.auditHash)||!hex(receipt.file?.sha256))fail('工作簿需要已通过实际单元格核验的数据工作表或可完整复算的逐行证明');
  return {...s,columnCount:width,proofKind:'row-digest'};
 });
}
export async function openValueSheets(source){
 const {receipt,content}=source,bindings=worksheetBindings(receipt);
 if(sha(content)!==receipt.file.sha256)fail('原工作簿摘要变化');
 let zip;
 try{zip=await JSZip.loadAsync(content);}catch{fail('核验工作簿无法读取');}
 const {sheets,strings,formats}=await catalogue(zip);
 const values=await sharedStrings(strings),dates=await numberFormats(formats);
 function select(name){
  const binding=bindings.find(b=>b.name===name),sheet=sheets.get(name);
  if(!binding||!sheet?.visible)fail('所选工作表没有匹配的已核验数据范围，请指定可见数据页');
  return binding;
 }
 async function* rows(name){
  const binding=select(name),width=binding.columnCount,hash=createHash('sha256');
  let index=0,col=0,record=null,cell=null,capture=false,headers,ready=[];
  const stream=parse(zip.file(sheets.get(name).path),{
   open(tag,node){
    if(tag==='mergeCell'||tag==='f'||tag==='hyperlink')fail('工作表含公式、合并单元格或链接，请使用已核验值表');
    if((tag==='col'||tag==='row')&&hidden(node)||tag==='sheetFormatPr'&&['1','true'].includes(attr(node,'zeroHeight')))fail('所选数据页含隐藏行列');
    if(tag==='row'){
     if(record||Number(attr(node,'r'))!==++index||index>binding.rowCount+1)fail('工作表行号或实际行数与核验范围不一致');
     record=new Array(width).fill(null);col=0;
    }
    if(tag==='c'){
     const next=column(attr(node,'r'),index);
     if(!record||cell||next<=col||next>width)fail('工作表含未登记的额外列或重复单元格');
     col=next;
     cell={type:attr(node,'t')??'n',value:'',style:attr(node,'s')??'0'};
    }
    if(cell&&(tag==='v'||tag==='t')){
     if(capture||tag==='t'&&cell.type!=='inlineStr'||cell.seen)fail('工作表含复杂单元格，请核对值表');
     capture=true;cell.seen=true;
    }
   },
   text(value){if(capture)cell.value+=value;},
   close(tag){
    if(tag==='v'||tag==='t')capture=false;
    if(tag==='c'){record[col-1]=scalar(cell,values,dates);cell=null;}
    if(tag==='row'){
     if(index===1){
      headers=record;
      if(headers.some(h=>typeof h!=='string'||!h.trim())||new Set(headers).size!==width)fail('工作表须有唯一、非空的文本表头');
     }else if(binding.proofKind==='row-digest')hash.update(JSON.stringify(record.map(v=>v===''?null:v))+'\n');
     ready.push(record);record=null;
    }
   }
  });
  for await(const _ of stream){
   await tick();
   yield* ready;
   ready=[];
  }
  if(index!==binding.rowCount+1||!headers)fail('工作表实际行数与核验范围不一致');
  if(binding.proofKind==='row-digest'){
   const digest=hash.digest('hex');
   const proof=sha(JSON.stringify([receipt.file.sha256,digest,name,binding.rowCount,receipt.maintenance.auditHash,headers]));
   if(digest!==binding.sha256||proof!==binding.verificationHash)fail('工作表完整行序、表头或单元格摘要复算不一致');
  }
 }
 return {bindings,select,rows};
}
