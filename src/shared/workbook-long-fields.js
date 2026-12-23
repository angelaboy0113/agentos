import {createHash} from 'node:crypto';
import {reportCsvRecord} from './report-revision.js';

const limit=32767, pageRows=1048575;
const sha=()=>createHash('sha256');
const mismatch=()=>{throw Object.assign(Error('长字段明细未能逐格还原，保留完整源表'),{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason:'detail'});};
export function exceedsCell(value){
 if(value.length>limit)return true;
 if(value.length<=253)return false;
 let p=-1;
 for(let n=0;n<254;n++)if((p=value.indexOf('\n',p+1))<0)return false;
 return true;
}

// Never bisect a Unicode scalar or CRLF. The limit is in UTF-16 units, so
// supplementary characters are counted conservatively.
function chunks(s){
 const result=[];
 let start=0,breaks=0;
 for(let i=0;i<s.length;){
  const width=s.codePointAt(i)>65535||s[i]==='\r'&&s[i+1]==='\n'?2:1;
  const newline=s[i+width-1]==='\n';
  if(i-start+width>limit||newline&&breaks===253){
   result.push(s.slice(start,i));start=i;breaks=0;
  }
  if(newline)breaks++;
  i+=width;
 }
 if(start<s.length)result.push(s.slice(start));
 return result;
}

// Parsing is an optional display convenience. Keep the lexical source when
// reserialization would alter whitespace, duplicate keys, numbers or escapes.
// Bound object expansion per cell even for very large, deeply nested input.
function split(value){
 if(value.startsWith('[')&&value.endsWith(']')&&value.length<=2*1024*1024){
  try{
   const items=JSON.parse(value);
   if(items.length&&items.length<=50000&&JSON.stringify(items)===value){
    const parts=items.map(v=>JSON.stringify(v));
    if(!parts.some(exceedsCell))return {type:'数组',parts,items};
   }
  }catch{/* Noncanonical or deeply nested data is preserved as text. */}
 }
 return {type:'文本',parts:chunks(value)};
}
const letters=i=>{let s='';while(i){i--;s=String.fromCharCode(65+i%26)+s;i=Math.floor(i/26);}return s;};
const keyFor=(sheet,n,c)=>'S'+sheet.id+'-'+letters(c+1)+n;
const labelFor=key=>key==='code'?'编码（code）':key==='name'?'名称（name）':key;
const isRecord=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function keyPriority(h,index){
 const name=h.replace(/[（(][^()（）]*[）)]$/u,'');
 if(/(?:版本|创建人|更新人|修改人|操作人|审计|手机号|电话|证件|身份证)/u.test(name))return 0;
 if(/(?:ID|编号|号|编码|代码)$/i.test(name)||/(?:^|[（(])(?:[\w]+_)?id[）)]?$/i.test(h)){
  if(index===0)return 5;
  if(/ID$/i.test(name))return 4;
  if(/号$/.test(name)&&name!=='行号')return 3;
  return name==='行号'?1:2;
 }
 return 0;
}
const usable=s=>s.length<=128&&s.trim().length>0&&!/^[\s]*[+@=\-]|[\x00-\x1f]/u.test(s);
const keyDigest=(hash,key,type,count,sum)=>hash.update(JSON.stringify([key,type,count,sum])+'\n');

// Iterate only potentially large records on the fallback pass. No index of
// data rows or cell values is retained across records.
async function* cells(plans){
 for(const plan of plans){
  let h,n=1,index=0;
  for await(const raw of plan.records(plan.file)){
   if(!h){h=reportCsvRecord(raw,{first:true});continue;}
   let sheet=plan.sheets[index];
   if(n>sheet.count){sheet=plan.sheets[++index];n=1;}
   if(!sheet)mismatch();
   n++;
   if(raw.length<=253)continue;
   if(raw.length<=limit){
    const firstLF=raw.indexOf(10);
    if(firstLF===-1||firstLF===raw.length-1)continue;
   }
   const row=reportCsvRecord(raw,{first:false});
   if(row.length!==h.length)mismatch();
   for(let c=0;c<row.length;c++)if(exceedsCell(row[c])){
   yield {h,row,sheet,n,c,key:keyFor(sheet,n,c),...split(row[c])};
   }
  }
 }
}

function display(item,key){
 if(!isRecord(item)||!Object.hasOwn(item,key))return '';
 const v=item[key];
 if(typeof v==='string'&&v.isWellFormed()&&!exceedsCell(v))return v;
 return JSON.stringify(v);
}
function addHeader(headers,label){
 let name=label,k=2;
 while(headers.includes(name))name=label+' '+k++;
 headers.push(name);
}

// Called only when a real data cell exceeds Excel limits. Normal exports keep
// their single streaming pass. An independent digest is rebuilt from the XLSX
// reader, across page boundaries, before the caller may send the file.
export async function planLongFields(plans,reserve,maxRows=pageRows){
 if(!Number.isSafeInteger(maxRows)||maxRows<1||maxRows>pageRows)mismatch();
 let count=0,total=0;
 const candidates=new Map(),fields=new Set(),source=sha(),written=sha(),restored=sha();
 let lastHeader;
 for await(const {key,h,row,c,items,type,parts,sheet} of cells(plans)){
  (sheet.longColumns??=new Set()).add(c);
  if(h!==lastHeader){
   lastHeader=h;
   h.forEach((header,i)=>{
    const rank=keyPriority(header,i);
    if(rank&&usable(header))candidates.set(header,Math.max(rank,candidates.get(header)??0));
   });
  }
  if(items)for(const item of items)if(isRecord(item))for(const name of Object.keys(item)){
   if(fields.size<16&&usable(name))fields.add(name);
  }
  count++;total+=parts.length;
  keyDigest(source,key,type,parts.length,sha().update(row[c]).digest('hex'));
 }
 if(!count||!Number.isSafeInteger(total))mismatch();
 const expected=source.digest('hex');
 const identities=[...candidates.keys()].sort((a,b)=>candidates.get(b)-candidates.get(a)).slice(0,8);
 const headers=['关联标识','序号','总数','存储方式','原表','原行号','原列','原字段','原始内容'];
 for(const id of identities)addHeader(headers,id);
 for(const key of fields)addHeader(headers,labelFor(key));
 // Keep the full raw value at the right edge, after filterable attributes.
 headers.splice(8,1);headers.push('原始内容');
 async function* rows(){
  yield headers;
  for await(const {key,h,row,c,sheet,n,type,items,parts} of cells(plans)){
   const ids=identities.map(id=>{
    const value=row[h.indexOf(id)]??'';
    return value.length<=256&&!exceedsCell(value)?value:'';
   });
   const info=[type,sheet.name,String(n),letters(c+1),h[c],...ids];
   for(const [i,raw] of parts.entries()){
    const values=[...fields].map(f=>display(items?.[i],f));
    // These sheets store identifiers as text. Pad within a cell so Excel's
    // ordinary A–Z sort also puts part 10 after part 9.
    yield [key,String(i+1).padStart(String(parts.length).length,'0'),String(parts.length),...info,...values,raw];
   }
  }
 }
 const sheets=[];
 while(sheets.length*maxRows<total){
  const first=sheets.length===0,remaining=total-sheets.length*maxRows;
  sheets.push({name:reserve('长字段明细'+(first?'':' '+(sheets.length+1))),
   count:Math.min(maxRows,remaining),first,last:remaining<=maxRows,verifyRow});
 }
 let offset=0,seen=0,active=null;
 for(const plan of plans)plan.relocate=(sheet,n,row)=>{
  for(let c=0;c<row.length;c++){
   if(!exceedsCell(row[c]))continue;
   const key=keyFor(sheet,n,c),{parts,type}=split(row[c]),size=parts.length;
   keyDigest(written,key,type,size,sha().update(row[c]).digest('hex'));
   const from=sheets[Math.floor(offset/maxRows)],to=sheets[Math.floor((offset+size-1)/maxRows)];
   if(!from||!to)mismatch();
   row[c]='见'+from.name+(from===to?'':' 至 '+to.name)+'｜'+key+'｜'+size+(type==='数组'?' 项':' 段');
   offset+=size;
  }
 };
 function verifyRow(row){
  const [key,ordinal,num,type]=row;
  if(!active){
   if(!['文本','数组'].includes(type)||!Number.isSafeInteger(+num)||+num<1)mismatch();
   active={key,type,num,i:0,hash:sha()};
   if(type==='数组')active.hash.update('[');
  }
  if(active.key!==key||active.type!==type||active.num!==num||ordinal!==String(++active.i).padStart(num.length,'0'))mismatch();
  if(type==='数组'&&active.i>1)active.hash.update(',');
  active.hash.update(row.at(-1));seen++;
  if(active.i===+num){
   if(type==='数组')active.hash.update(']');
   keyDigest(restored,key,type,active.i,active.hash.digest('hex'));
   active=null;
  }
 }
 return {sheets,rows,receipt(){
  if(active||seen!==total||offset!==total||written.digest('hex')!==expected||restored.digest('hex')!==expected)mismatch();
  return {sheet:sheets[0].name,pages:sheets.length,cells:count,rows:total};
 }};
}
