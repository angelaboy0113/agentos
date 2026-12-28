import {pipeline} from 'node:stream/promises';
import {createReadStream,createWriteStream} from 'node:fs';
import {copyFile,mkdtemp,open,stat,rm,writeFile,readdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {hashFile} from './file-digest.js';
import {planCsvSheets,writeCsvWorkbook} from './csv-workbook-stream.js';
import {planLongFields} from './workbook-long-fields.js';
// Feishu IM upload accepts at most 30 MB per file. This is a transport chunk,
// never a maximum report size. Leave room for the multipart envelope.
export const FEISHU_FILE_PART_BYTES=29_000_000;

const extension=/\.(?:csv|tsv|xlsx|xls|docx|doc|pdf|zip|html?|pptx|ppt|png|jpe?g|webp|gif|svg|txt|md|json)$/i;

function displayText(value){
 const cleaned=String(value??'').normalize('NFC').replace(/https?:\/\/\S+|!\[[^\]]*\]\([^)]*\)|report-[\da-f-]{36}/gi,'')
  .replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/^[.\s]+|[.\s]+$/g,'')
  .replace(/\s+/g,' ').trim();
 if(!cleaned||/^(?:能不能|可不可以|是否|怎么|如何|改一下|修改一下|改个名|换个名|重命名|另存一下|same file\b)/i.test(cleaned))return '';
 const chars=[...cleaned].slice(0,65);
 while(Buffer.byteLength(chars.join(''))>220)chars.pop();
 return chars.join('').replace(/[.\s]+$/g,'');
}

export function explicitReportStem(question){
 const text=String(question??'').replace(/<at\b[^>]*>.*?<\/at>/gi,' ');
 const matches=[...text.matchAll(/(?:文件名(?:称)?\s*(?:就叫|命名为|叫|设为|改成|改为|为|是|[:：])|命名为|命名成|另存为|rename\s+(?:it|the file)\s+to|(?:file\s*name|filename)\s*[:=])\s*[:：]?\s*[「『“"《`']?([^」』”"》`'，,。；;！!？?\n]{2,150})/gi)];
 const name=matches.at(-1)?.[1];
 const quoted=text.match(/(?:改成|改为|叫|保存为|命名为|文件叫|save as)\s*[「『“"《`']([^」』”"》`'\n]+)[」』”"》`']/i)?.[1];
 const selected=name??(extension.test(quoted??'')?quoted:'');
 return displayText(selected.trim().replace(extension,''));
}

// A verified label describes the actual deliverable. An affirmative filename
// in the current turn is the only user text that overrides that label.
export const verifiedReportStem=title=>displayText(String(title??'').trim().replace(extension,''));

// Legacy CSV receipts often have no file title. Use only the distinct short
// table labels from parallel verified requirements, never a prompt or an ID.
export function labelReportTables(files){
 if(files.length<2||files.some(f=>f.name||!f.file.endsWith('.csv')))return files;
 const titles=files.map(f=>f.requirement);
 if(titles.some(t=>typeof t!=='string'||!/^[\p{Script=Han}A-Za-z0-9 ]{3,48}$/u.test(t)||
    /(?:密码|密钥|口令|凭据|授权码|token|secret|password|\d{6})/i.test(t)))return files;
 let prefix=titles[0];
 while(prefix&&!titles.every(t=>t.startsWith(prefix)))prefix=prefix.slice(0,-1);
 if(prefix.length<2)return files;
 const names=titles.map(t=>t.slice(prefix.length).trim().replace(/(.{2,})明细$/u,'$1'));
 if(names.some(t=>!/^.{2,24}$/u.test(t)||!/\p{Script=Han}/u.test(t))||new Set(names).size!==names.length)return files;
 return files.map((f,i)=>({...f,name:names[i]}));
}

// Name a verified file-derived summary from its actual projection, never
// from example values, a task ID or the order of the measure columns.
export function summaryReportStem(receipt,parentStem){
 const summary=receipt?.deliveredSummary,recipe=receipt?.sources?.[0]?.derivation;
 const groups=recipe?.args?.groupColumns;
 if(summary?.version!==1||recipe?.kind!=='dataset_summary'||!Array.isArray(groups)
   ||groups.length!==summary.dimensions?.length||!Array.isArray(receipt.formulas))return '';
 const usable=value=>{
  const label=verifiedReportStem(value);
  return /(?:密码|密钥|口令|凭据|授权码|token|secret|password|(?:job|dataset|report|qst)-[\da-f-]{6,})/i.test(label)?'':label;
 };
 const names=groups.map(key=>usable(receipt.formulas.find(f=>f.value?.column===key)?.label));
 const by=names.length&&names.every(Boolean)?names.join('和'):'';
 const suffix=by&&[...by].length<=42?'按'+by+'汇总':groups.length?'分组汇总':'合计汇总';
 const parent=usable(parentStem).replace(/_按[^_]+汇总$/u,'').replace(/(?:明细表?|清单|汇总表?)$/u,'').replace(/[ _-]+$/u,'');
 if(!parent||/^(?:业务导出|数据导出|导出|报表|明细|文件|数据)$/u.test(parent))return suffix;
 return displayText([...parent].slice(0,64-[...suffix].length).join('')+'_'+suffix);
}

export function reportDisplayStem(question, originalQuestion, title){
 const explicit=explicitReportStem(question);
 if(explicit)return explicit;
 const verified=verifiedReportStem(title);
 if(verified)return verified;
 function topic(value){
  const text=String(value??'').replace(/<at\b[^>]*>.*?<\/at>/gi,' ').replace(/^@[^\n，,]+助手\s*/,'').trim();
  const named=explicitReportStem(text);
  if(named)return named;
  if(/文件名(?:称)?(?:能不能|可不可以|能否|怎么|如何|改一下|改一改)/.test(text))return '';
  const part=text.split(/[，,。；;？?\n]/).find(x=>/(?:导出|生成|输出|整理|追加|补充|新增|加上).{2,}/.test(x));
  const subject=displayText(part?.replace(/^.*?(?:导出|生成|输出|整理)(?:出|一下|一份|一个|一张)?\s*/,'')
   .replace(/^(?:一份|一个|一张|全量|完整的|当前的)\s*/,'')
   .replace(/(?:[，, ]*(?:给我|发给我|发我|就行|即可|格式为.*|用(?:Excel|CSV|XLSX)).*)$/i,''));
  if(/^.{2,}$/.test(subject)&&!/(?:密码|口令|凭据|token|secret)/i.test(subject))return subject;
  return '';
 }
 const latest=topic(question);
 // For a comparison follow-up the first export-shaped clause in the original
 // prompt may describe someone else's earlier attachment.
 if(!latest){
  const comparison=String(question??'').match(/(?:核对|比对|对比|比较|核查)(?:一下|下)?\s*([^\n，。；;、！!？?]{2,50})/u);
  const subject=comparison?.[1].replace(/(?:的信息|信息|数据)?(?:是否一致|有何不同|有无差异|有哪些差异|的差异).*$/u,'').trim();
  if(subject&&!/(?:密码|口令|凭据|token|secret|https?:|帮我|这个|哪些|一下|^是否)/i.test(subject)&&/(?:差异|不同|一致|比对|对比|比较)/.test(question)){
   const stem=displayText(subject.replace(/(?:主数据信息|明细信息)$/u,s=>s.slice(0,-2)));
   if(stem.length>=2)return stem+'差异核对';
  }
 }
 const previous=originalQuestion===question?'':topic(originalQuestion);
 if(/^(?:追加|补充|新增|加上)/.test(latest)&&previous)return displayText(previous+' - '+latest);
 return latest||previous||'业务导出清单';
}

export async function prepareReportAttachment(files,stem,{maxBytes=FEISHU_FILE_PART_BYTES,allowDownload=false}={}){
 if(!files.length||!Number.isSafeInteger(maxBytes)||maxBytes<16)throw new Error('交付文件配置无效');
 if(typeof stem!=='string'||!stem||/[/:\\\x00-\x1f]/.test(stem)||files.some(f=>f.name&&/[/:\\\x00-\x1f]/.test(f.name)))throw new Error('交付文件名称无效');
 const root=await mkdtemp(path.join(path.dirname(files[0].file),'.delivery-'));
 const close=()=>rm(root,{recursive:true,force:true});
 const extension=file=>path.extname(file.file).toLowerCase();
 const workbook=files.length>1&&files.every(file=>['.csv','.xlsx'].includes(extension(file)));
 const bundled=!workbook&&(files.length>1||!allowDownload&&files[0].bytes>maxBytes);
 const name=stem+(workbook?'.xlsx':bundled?'.zip':extension(files[0]));
 const target=path.join(root,name);
 try{
  let longFields;
  if(workbook){
   const cap=allowDownload?Infinity:maxBytes;
   try{await combineTables(files,target,cap);}
   catch(error){
    if(error.code!=='DELIVERY_WORKBOOK_LAYOUT'||error.layoutReason!=='expand')throw error;
    // Only a local, unsent draft can be replaced. Re-plan all inputs together
    // so that later tabs, multiple wide cells and name collisions all work.
    await rm(target,{force:true});
    longFields=await combineTables(labelReportTables(files),target,cap,true);
   }
  }
  else if(!bundled)await copyFile(files[0].file,target);
  else{
   const {default:JSZip}=await import('jszip'),zip=new JSZip();
   const used=new Set();
   for(const [i,file] of files.entries()){
    const component=files.length===1?stem:file.name||stem+(i===0?' - 主表':' - 附表'+(i+1));
    let itemName=component+extension(file),suffix=2;
    while(used.has(itemName.toLowerCase())){
     itemName=component+' ('+suffix+')'+extension(file);
     suffix++;
    }
    used.add(itemName.toLowerCase());
    zip.file(itemName,createReadStream(file.file),{date:new Date('2000-01-01T00:00:00Z'),createFolders:false});
   }
   await pipeline(zip.generateNodeStream({type:'nodebuffer',streamFiles:true,compression:'DEFLATE'}),createWriteStream(target,{flags:'wx',mode:0o600}));
  }
  const bytes=(await stat(target)).size;
  if(bytes>maxBytes&&!allowDownload)throw Object.assign(new Error('交付文件超过飞书单附件上限'),{code:'DELIVERY_ATTACHMENT_TOO_LARGE'});
  for(const file of files)if(await hashFile(file.file)!==file.sha256)throw new Error('交付期间原文件摘要发生变化');
  const sha256=await hashFile(target);
  if(!workbook&&!bundled&&sha256!==files[0].sha256)throw new Error('交付副本摘要不符');
  return {parts:[{file:target,name,bytes,sha256,...(longFields?{longFields}:{})}],close};
 }catch(error){await close();throw error;}
}


async function combineTables(files,target,maxBytes,expand=false){
 const {default:ExcelJS}=await import('exceljs');
 const used=new Set();
 const expected=[],plans=[];
 const shell=files.some(f=>path.extname(f.file).toLowerCase()==='.csv')?target+'.shell':target;
 async function* csvInput(file){
  try{yield* records(file,FEISHU_FILE_PART_BYTES);}
  catch(error){
   if(!(error instanceof WideRecord))throw error;
   throw Object.assign(Error('单条源记录超过合并读取容量'),{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason:'record'});
  }
 }
 function reserve(label){
  const clean=String(label).replace(/[\\/?*:\[\]\x00-\x1f]/g,' ').trim().replace(/^'+|'+$/g,'')||'数据';
  let name=clean.slice(0,31),index=2;
  while(used.has(name.toLowerCase())){
   const suffix=' '+index++;
   name=clean.slice(0,31-suffix.length)+suffix;
  }
  used.add(name.toLowerCase());
  return name;
 }
 const output=new ExcelJS.stream.xlsx.WorkbookWriter({filename:shell,useStyles:true,useSharedStrings:false,created:new Date('2000-01-01T00:00:00Z')});
 function addCsv(plan){
  plans.push(plan);
  for(const part of plan.sheets){
   const tab=output.addWorksheet(part.name,{views:[{state:'frozen',ySplit:1}]});
   part.id=tab.id;
   const header=tab.getCell('A1');
   header.value='Header';
   header.font={bold:true,color:{argb:'FFFFFFFF'}};
   header.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF164E72'}};
   tab.commit();
   expected.push({name:part.name});
  }
 }
 try{
  for(const [index,file] of files.entries()){
   if(path.extname(file.file).toLowerCase()==='.xlsx'){
    const input=new ExcelJS.Workbook();
    await input.xlsx.readFile(file.file);
    const tabs=input.worksheets.map(sheet=>({sheet,name:reserve(sheet.name)}));
    if(tabs.some(t=>t.name!==t.sheet.name)&&tabs.some(t=>{
     let references=false;
     t.sheet.eachRow(row=>row.eachCell(cell=>{if(cell.formula?.includes('!'))references=true;}));
     return references;
    }))throw Object.assign(new Error('工作表重名且存在跨表公式，需先核对工作表名和引用'),{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason:'references'});
    for(const {sheet,name} of tabs){
     expected.push({name});
     const tab=output.addWorksheet(name,{views:sheet.views});
     for(const column of sheet.columns??[])if(column.width)tab.getColumn(column.number).width=column.width;
     const merges=sheet.model.merges??[];
     for(const merge of merges)tab.mergeCells(merge);
     sheet.eachRow({includeEmpty:true},(row,number)=>{
      const copy=tab.getRow(number);
      if(row.height)copy.height=row.height;
      row.eachCell({includeEmpty:true},(cell,col)=>{
       if(cell.isMerged&&cell.master!==cell)return;
       const destination=copy.getCell(col);
       destination.value=cell.formula?{formula:cell.formula,result:cell.result}:cell.value;
       if(cell.style)destination.style=structuredClone(cell.style);
      });
      if(!merges.length)copy.commit();
     });
     // Keep merged ranges writable until their last row has been copied.
     tab.commit();
    }
    continue;
   }
   const label=file.name||(index===0?'主表':'附表 '+(index+1));
   addCsv(await planCsvSheets(file,csvInput,reserve,label));
  }
  if(expand)addCsv(await planLongFields([...plans],reserve));
  await output.commit();
 }catch(error){
  output.zip.abort();
  output.stream.destroy();
  throw error;
 }
 // Only the shell, never millions of CSV rows, goes through the object model.
 const [{default:JSZip},{default:WorkbookXform}]=await Promise.all([
  import('jszip'),import('exceljs/lib/xlsx/xform/book/workbook-xform.js')
 ]);
 const buffer=await readFile(shell);
 const archive=await JSZip.loadAsync(buffer);
 const model=await new WorkbookXform().parseStream(archive.file('xl/workbook.xml').nodeStream().setEncoding('utf8'));
 if(model.sheets.length!==expected.length||model.sheets.some((sheet,index)=>sheet.name!==expected[index].name||!archive.file('xl/worksheets/sheet'+sheet.id+'.xml')))
  throw Object.assign(Error('合并后工作表缺失或顺序与预期不符'),{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason:'tabs'});
 if(plans.length)return writeCsvWorkbook({target,shell:buffer,plans,maxBytes});
}
class WideRecord extends Error {}
export async function* records(file,maxBytes){
 let quoted=false,fragments=[],length=0;
 for await(const chunk of createReadStream(file)){
  let start=0;
  for(let i=0;i<chunk.length;i++){
   if(chunk[i]===34)quoted=!quoted; // escaped quotes toggle twice, also across chunks
   if(chunk[i]===10&&!quoted){const piece=chunk.subarray(start,i+1);length+=piece.length;if(length>maxBytes)throw new WideRecord();fragments.push(piece);yield Buffer.concat(fragments,length);fragments=[];length=0;start=i+1;}
  }
  if(start<chunk.length){const piece=chunk.subarray(start);fragments.push(piece);length+=piece.length;if(length>maxBytes)throw new WideRecord();}
 }
 if(quoted)throw new Error('CSV引号不完整，不能分卷');
 if(length)yield Buffer.concat(fragments,length);
}
// Temporary transport copies are derived only from an already verified report.
// No caller-selected destination or global download URL is accepted.
export async function prepareReportParts(file,{maxBytes=FEISHU_FILE_PART_BYTES}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<16)throw new Error('文件分卷大小无效');
 const info=await stat(file);
 if(info.size<=maxBytes)return {parts:[{file,name:path.basename(file),bytes:info.size,sha256:await hashFile(file)}],close:async()=>{}};
 const root=await mkdtemp(path.join(path.dirname(file),'.delivery-')),parts=[];let current;
 const close=()=>rm(root,{recursive:true,force:true});
 const finish=async()=>{if(!current)return;await current.handle.close();const {file,name,bytes,rows}=current;parts.push({file,name,bytes,rows,sha256:await hashFile(file)});current=null;};
 const start=async(header,suffix='.csv')=>{const name=path.basename(file,'.csv')+'.part'+String(parts.length+1).padStart(4,'0')+suffix;const target=path.join(root,name);current={file:target,name,handle:await open(target,'wx',0o600),bytes:header.length,rows:0};await current.handle.writeFile(header);};
 try{
  // HTML remains the verified original inside an ordinary ZIP. Stream it to
  // avoid holding large catalogues in the control-plane heap. Other formats
  // retain existing byte/CSV transport behaviour.
  if(file.endsWith('.html')){
   const {default:JSZip}=await import('jszip'),zip=new JSZip(),name=path.basename(file)+'.zip',target=path.join(root,name),originalSha256=await hashFile(file);
   zip.file(path.basename(file),createReadStream(file));zip.file('README.txt','解压后打开HTML文件；内容与已核验原文件一致。原文件SHA256：'+originalSha256);
   await pipeline(zip.generateNodeStream({type:'nodebuffer',streamFiles:true,compression:'DEFLATE'}),createWriteStream(target,{flags:'wx',mode:0o600}));
   const size=(await stat(target)).size;if(size<=maxBytes)return{parts:[{file:target,name,bytes:size,sha256:await hashFile(target)}],mode:'zip',originalSha256,close};
   await rm(target);
  }
  let header,mode='csv';
  try{
   if(!file.endsWith('.csv'))throw new WideRecord();
   for await(const record of records(file,maxBytes)){
    if(!header){header=record;if(header.length>=maxBytes)throw new WideRecord();continue;}
    if(header.length+record.length>maxBytes)throw new WideRecord();
    if(!current)await start(header);
    if(current.bytes+record.length>maxBytes){await finish();await start(header);}
    await current.handle.writeFile(record);current.bytes+=record.length;current.rows++;
   }
   await finish();if(!parts.length&&header){await start(header);await finish();}
  }catch(error){
   if(!(error instanceof WideRecord))throw error;
   if(current){await current.handle.close();current=null;}
   // A single record too large for the platform is preserved byte-for-byte.
   // Byte parts can be joined; they must never be advertised as standalone CSVs.
   for(const name of await readdir(root))await rm(path.join(root,name),{force:true});parts.length=0;mode='bytes';
   for await(const chunk of createReadStream(file)){
    let offset=0;while(offset<chunk.length){if(!current)await start(Buffer.alloc(0),'.bin');const n=Math.min(maxBytes-current.bytes,chunk.length-offset);await current.handle.writeFile(chunk.subarray(offset,offset+n));current.bytes+=n;offset+=n;if(current.bytes===maxBytes)await finish();}
   }await finish();
  }
  const originalSha256=await hashFile(file),name=path.basename(file,'.csv')+'.README.txt',instructions=mode==='csv'
   ? '这些CSV分卷均可用Excel独立打开，每卷重复表头。按part编号依次查看；合并时仅保留第一卷表头。单元格内换行保留，未截断或丢弃记录。'
   : '文件或单条CSV记录超过飞书单文件容量，故发送原文件的二进制分卷；.bin不能单独打开。在同一目录按文件名顺序拼接后恢复原文件。\nmacOS/Linux: cat '+path.basename(file,'.csv')+'.part*.bin > '+path.basename(file)+'\nWindows PowerShell: $o=[IO.File]::Create("'+path.basename(file)+'"); try { Get-ChildItem "'+path.basename(file,'.csv')+'.part*.bin" | Sort-Object Name | ForEach-Object { $s=[IO.File]::OpenRead($_.FullName); try {$s.CopyTo($o)} finally {$s.Dispose()} } } finally {$o.Dispose()}';
  const content='AgentOS完整文件分卷交付\n原文件：'+path.basename(file)+'\n原文件字节数：'+info.size+'\n原文件SHA-256：'+originalSha256+'\n'+instructions+'\n'+parts.map(p=>p.name+' | bytes='+p.bytes+(mode==='csv'?' | 数据行='+p.rows:'')+' | sha256='+p.sha256).join('\n')+'\n';
  // Manifests are also transport files, so even an unusually large manifest is chunked.
  const body=Buffer.from(content);for(let offset=0,index=1;offset<body.length;offset+=maxBytes,index++){const partName=body.length<=maxBytes?name:name+'.part'+String(index).padStart(4,'0')+'.txt',target=path.join(root,partName),chunk=body.subarray(offset,offset+maxBytes);await writeFile(target,chunk,{mode:0o600,flag:'wx'});parts.push({file:target,name:partName,bytes:chunk.length,sha256:await hashFile(target)});}
  return {parts,mode,originalSha256,close};
 }catch(error){if(current)await current.handle.close().catch(()=>{});await close();throw error;}
}
