import {renderWordReport,resolveReportImageLinks} from './word-report.js';
import {readReportFigure} from './report-figures.js';
import {producePrdPrototype} from './prd-prototype.js';
import {htmlImageRequested,creativeImageRequested,generateNativeImage} from './image-generation.js';
import {currentUserQuestion,narrativeDocumentRoute,onlinePrdRevisionRequested} from './user-request-scope.js';
import {mkdir,writeFile,readFile,lstat,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
const hash=b=>createHash('sha256').update(b).digest('hex');
export const documentFormats=['html','pptx','docx','pdf','png','xlsx','json','txt','md','csv','svg','zip'];
export const documentMime={html:'text/html',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',pdf:'application/pdf',png:'image/png',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',json:'application/json',txt:'text/plain',md:'text/markdown',csv:'text/csv',svg:'image/svg+xml',zip:'application/zip'};
const fail=m=>{throw Object.assign(new Error(m),{code:'DOCUMENT_INPUT'});};
const text=v=>{if(typeof v!=='string')fail('文档文字必须为字符串，金额和长编号禁止自动转成浮点数');return v;};
const esc=v=>text(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const parse=s=>{try{return JSON.parse(s);}catch{fail('该格式需要有效JSON内容，不能只改扩展名');}};
const csp="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox";
export function offlineHtml(content){
 text(content);if(!content.trim())fail('HTML内容为空');
 // Put policy ahead of every model-supplied node, including head/meta/script.
 content=content.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[\s\S]*?>/gi,'');
 return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+csp+'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Arial,"PingFang SC",sans-serif;margin:24px;line-height:1.55;overflow-wrap:anywhere}table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #bbb;padding:6px}pre{white-space:pre-wrap}img{max-width:100%}@media print{body{margin:0}}</style></head><body>'+content+'</body></html>';
}
async function visual(html,format){
 const {chromium}=await import('playwright');
 const browser=await chromium.launch({headless:true});
 try{const ctx=await browser.newContext({javaScriptEnabled:false,acceptDownloads:false,viewport:{width:1280,height:900}});await ctx.route('**/*',r=>r.abort());const p=await ctx.newPage();await p.setContent(html,{waitUntil:'load'});const content=await p.locator('body').innerText();if(!content.trim())fail('实际渲染内容为空');const overflow=await p.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth);if(overflow)fail('文档横向溢出，需调整布局后再生成');if(format==='check')return {visible:true,overflow:false};return format==='pdf'?await p.pdf({format:'A4',printBackground:true,margin:{top:'16mm',bottom:'16mm',left:'12mm',right:'12mm'}}):await p.screenshot({fullPage:true,type:'png'});}finally{await browser.close();}
}
async function encode(format,content,context){
 if(context&&['html','pdf'].includes(format))content=await resolveReportImageLinks(text(content),context.dataDir,context.job);
 if(format==='html'){const html=offlineHtml(content);await visual(html,'check');return Buffer.from(html);}
 if(['pdf','png'].includes(format))return visual(offlineHtml(content),format);
 if(['txt','md'].includes(format))return Buffer.from(text(content));
 if(format==='csv'){const {reportCsv}=await import('./report-revision.js');const table=reportCsv(Buffer.from(text(content))),cell=v=>'"'+(/^[\s\uFEFF]*[=+@-]/.test(v)&&!/^-[0-9]+(?:\.[0-9]+)?$/.test(v)?"'"+v:v).replaceAll('"','""')+'"';return Buffer.from('\uFEFF'+[table.headers,...table.rows].map(r=>r.map(cell).join(',')).join('\r\n')+'\r\n');}
 if(format==='json'){parse(content);return Buffer.from(content);}
 if(format==='svg'){if(/(?:https?|file|javascript):|@import|url\(\s*[^#]/i.test(content.replace(/xmlns(?::\w+)?=["'][^"']+["']/g,'')))fail('SVG不得含外部地址或脚本');if(!/^\s*<svg[\s>]/.test(content)||/<(?:script|foreignObject)|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?!#|data:)/i.test(content))fail('SVG需要自包含且无活动外链');return Buffer.from(content);}
 const spec=parse(content);
 if(format==='zip'){if(!Array.isArray(spec.entries)||!spec.entries.length)fail('ZIP需要entries');const {default:JSZip}=await import('jszip');const zip=new JSZip(),seen=new Set();for(const e of spec.entries){if(!/^[\w\u3400-\u9fff .-]+\.(?:txt|md|csv|json|html|svg)$/.test(e.name)||seen.has(e.name))fail('ZIP条目名称无效或重复');seen.add(e.name);zip.file(e.name,await encode(e.name.split('.').at(-1),text(e.content)));}return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});}
 if(format==='xlsx'){if(!Array.isArray(spec.sheets)||!spec.sheets.length)fail('XLSX需要sheets');const {default:ExcelJS}=await import('exceljs');const wb=new ExcelJS.Workbook();for(const sheet of spec.sheets){const ws=wb.addWorksheet(text(sheet.name));if(!Array.isArray(sheet.rows))fail('工作表缺少rows');for(const row of sheet.rows){if(!Array.isArray(row)||row.some(v=>v!==null&&typeof v!=='string'))fail('工作簿原始单元格必须为字符串或null，避免金额和长编号损失');ws.addRow(row);}ws.views=[{state:'frozen',ySplit:1}];}return Buffer.from(await wb.xlsx.writeBuffer());}
 if(format==='docx')return renderWordReport(spec,id=>{
  if(!context)fail('报告截图缺少当前任务范围');
  return readReportFigure(context.dataDir,context.job,id);
 });
 if(format==='pptx'){const {renderPresentation}=await import('./presentation-renderer.js');return renderPresentation(spec);}
 fail('未安装该格式渲染器；不能伪造扩展名或擅自替换用户要求');
}
export async function inspectDocumentBytes(format,bytes){
 if(!bytes.length)fail('文件为空');
 if(['pptx','docx','xlsx','zip'].includes(format)){const {default:JSZip}=await import('jszip');const z=await JSZip.loadAsync(bytes,{checkCRC32:true}),names=Object.keys(z.files);if(names.some(n=>n.startsWith('/')||n.split('/').includes('..')||/vbaProject\.bin$/i.test(n)))fail('归档包含危险路径或宏');for(const n of names.filter(n=>n.endsWith('.rels'))){if(/TargetMode=\"External\"/i.test(await z.file(n).async('string')))fail('Office文件不得依赖外部关系');}const required={pptx:'ppt/presentation.xml',docx:'word/document.xml',xlsx:'xl/workbook.xml'}[format];if(required&&!names.includes(required))fail('实际Office文件结构不符');return {format,bytes:bytes.length,entries:names.length,structure:'passed'};}
 if(format==='pdf'&&!bytes.subarray(0,5).equals(Buffer.from('%PDF-')))fail('实际文件不是PDF');
 if(format==='png'&&bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')fail('实际文件不是PNG');
 if(format==='json')parse(bytes.toString());
 if(format==='html'&&!bytes.toString().includes(csp))fail('HTML缺少离线隔离策略');
 return {format,bytes:bytes.length,structure:'passed'};
}
export async function documentDirectory(dataDir,jobId){
 if(!/^[\w-]{1,100}$/.test(jobId))fail('任务编号无效');
 await mkdir(dataDir,{recursive:true});let dir=await realpath(dataDir);
 for(const name of ['exports',jobId]){const next=path.join(dir,name);try{const s=await lstat(next);if(!s.isDirectory()||s.isSymbolicLink())fail('输出目录不能是链接或文件');}catch(e){if(e.code!=='ENOENT')throw e;await mkdir(next,{mode:0o700,recursive:true});}const after=await lstat(next);if(!after.isDirectory()||after.isSymbolicLink()||await realpath(next)!==next)fail('输出目录边界变化');dir=next;}return dir;
}
async function resolveDocumentRequest(dataDir,job,request){
 if(request.format!=='xlsx')return request;
 if(typeof request.content!=='string'){if(job.tabularDelivery)fail('业务XLSX文件引用需在JSON内容中声明sheets逐表来源；不限制工作表数量，原金额和范围仍需独立核验');return request;}
 const spec=parse(request.content);
 if(spec?.sourceReportId&&spec?.sheets)fail('单表sourceReportId与多表sheets不能同时指定；请逐表声明，避免丢失工作表');
 const sheets=spec?.sourceReportId?[{name:spec.sheetName??'核验数据',sourceReportId:spec.sourceReportId}]:spec?.sheets;
 if(!Array.isArray(sheets)||!sheets.some(x=>x?.sourceReportId)){if(job.tabularDelivery)fail('业务报表需已有核验CSV的逐表sourceReportId，不能跳过独立金额与范围核验');return request;}
 if(!Array.isArray(sheets)||!sheets.length)fail('XLSX需要非空sheets');
 const {inspectReport}=await import('./report-inspection.js'),{reportFile}=await import('./report-files.js'),{reportCsv}=await import('./report-revision.js');
 const cache=new Map(),names=new Set(),resolved=[],bindings=[];
 for(const sheet of sheets){
  const name=text(sheet.name);if(!name||name.length>31||/[\\/?:*\[\]]/.test(name)||names.has(name.toLocaleLowerCase()))fail('工作表名称无效或重复');names.add(name.toLocaleLowerCase());
  if(sheet.sourceReportId){
   let saved=cache.get(sheet.sourceReportId);
   if(!saved){
    const {boundVerifiedCsvSource}=await import('./verified-csv-artifact.js');
    const source=boundVerifiedCsvSource(job,sheet.sourceReportId);
    const view=await inspectReport(dataDir,{...job,reportFiles:[...(job.reportFiles??[]),source]},{fileId:source.id});if(view.calculationAudit?.status!=='passed')fail('工作表来源未通过实际内容独立核验');
    const original=await reportFile(dataDir,source.sourceJobId??job.id,source),table=reportCsv(original.content);
    saved={rows:[table.headers,...table.rows],populationAudit:view.populationAudit??null,proof:{id:source.id,sourceJobId:source.sourceJobId??job.id,sha256:source.sha256,verificationHash:source.verificationHash}};cache.set(sheet.sourceReportId,saved);
   }
   resolved.push({name,rows:saved.rows});bindings.push({name,role:'data',...saved.proof,rowCount:saved.rows.length-1,columnCount:saved.rows[0].length,populationAudit:saved.populationAudit?{selected:{datasetRef:saved.populationAudit.selected.datasetRef,keyColumn:saved.populationAudit.selected.keyColumn,rowCount:saved.populationAudit.selected.rowCount},comparisons:saved.populationAudit.comparisons.map(c=>({datasetRef:c.datasetRef,keyColumn:c.keyColumn,rowCount:c.rowCount,onlyReferenceCount:c.onlyReferenceCount,onlyFileCount:c.onlyFileCount}))}:null});
  }else{
   if(sheet.role!=='notes'||typeof sheet.evidence!=='string'||!sheet.evidence.trim()||!Array.isArray(sheet.rows)||sheet.rows.some(row=>!Array.isArray(row)||row.some(v=>v!==null&&typeof v!=='string')))fail('无CSV来源的表仅可显式声明notes、文字rows及evidence，用于字段说明等注释；不能冒充核验数据');
   resolved.push({name,rows:sheet.rows});bindings.push({name,role:'notes',evidence:sheet.evidence,rowsSha256:hash(Buffer.from(JSON.stringify(sheet.rows))),rowCount:sheet.rows.length});
  }
 }
 const sources=[...cache.values()].map(v=>v.proof);
 if(spec.artifactFile){
  const {readArtifactFile}=await import('./artifact-workspace.js'),artifact=await readArtifactFile(dataDir,job.id,spec.artifactFile);
  await inspectDocumentBytes('xlsx',artifact.bytes);
  await verifyWorkbookCells(artifact.bytes,resolved);
  return {...request,content:{artifactFile:spec.artifactFile,sourceFile:spec.sourceFile??null},sourceWorkbookSha256:artifact.sha256,sourceReports:sources,worksheetAudit:bindings};
 }
 return {...request,content:JSON.stringify({sheets:resolved}),sourceReport:spec.sourceReportId?sources[0]:undefined,sourceReports:sources,worksheetAudit:bindings};
}
async function verifyWorkbookCells(bytes,sheets){
  const {default:ExcelJS}=await import('exceljs'),wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);
  if(wb.worksheets.length!==sheets.length)fail('实际工作表数量与逐表来源声明不符');
  for(let i=0;i<sheets.length;i++){const expected=sheets[i],ws=wb.worksheets[i];if(ws.name!==expected.name||ws.rowCount!==expected.rows.length)fail('实际工作表名称、顺序或行数与来源不符');
   for(let r=0;r<expected.rows.length;r++){const row=ws.getRow(r+1),cells=expected.rows[r];if(row.cellCount>cells.length)fail('实际工作表含未绑定的额外列');for(let c=0;c<cells.length;c++){const value=row.getCell(c+1).value;if((value??'')!==(cells[c]??''))fail('实际工作表单元格与来源不一致；金额、编号、公式及行序不得静默变更');}}
  }
}
async function encodeNative(dataDir,job,request){
 const {readArtifactFile}=await import('./artifact-workspace.js');
 const content=request.content;if(!content||typeof content.artifactFile!=='string'||!Object.hasOwn(content,'sourceFile')||Object.keys(content).some(k=>!['artifactFile','sourceFile'].includes(k)))fail('原生产物引用无效');
 const artifact=await readArtifactFile(dataDir,job.id,content.artifactFile);
 if(request.sourceWorkbookSha256&&artifact.sha256!==request.sourceWorkbookSha256)fail('核验后工作簿已变化，不能投递旧核验结果');
 const source=content.sourceFile===null?null:await readArtifactFile(dataDir,job.id,content.sourceFile);
 const format=request.format;
 // Apply the same safe text encoders, including CSV formula escaping and HTML offline rendering.
 const bytes=['html','csv','json','txt','md','svg'].includes(format)?await encode(format,artifact.bytes.toString('utf8')):artifact.bytes;
 return {bytes,request:{...request,nativeSource:{sha256:artifact.sha256,...(source?{buildScript:source.bytes.toString('utf8'),buildScriptSha256:source.sha256}:{})}}};
}
// Resolve task-local Markdown before the independent review. Keep this exact
// snapshot for validation and rendering, even if the working copy changes.
export async function resolvePrdMarkdown(dataDir,job,result){
 const reviewWait=result.outcome==='needs_clarification'&&job.prd?.auto&&result.handoff?.checks?.some(
   c=>c.id==='prd-design-review'&&c.status==='passed'&&c.required===false);
 if(job.taskIntent!=='analysis'||(!reviewWait&&!['ready','partial'].includes(result.outcome))
    ||!result.documentRequests?.some(r=>r.format==='md'&&typeof r.content!=='string'))return result;
 if(!job.prd&&!onlinePrdRevisionRequested(currentUserQuestion(job)))return result;
 const documentRequests=[];
 for(const request of result.documentRequests){
  if(request.format!=='md'||typeof request.content==='string'){documentRequests.push(request);continue;}
  try{
   const {bytes,request:resolved}=await encodeNative(dataDir,job,request);
   if(!bytes.length||hash(bytes)!==resolved.nativeSource.sha256)throw Error('Invalid UTF-8');
   documentRequests.push({...resolved,content:bytes.toString('utf8')});
  }catch{
   throw Object.assign(Error('未能核验本任务的 PRD 正文文件，请检查工作区相对路径和 UTF-8 内容。'),{code:'PRD_BODY_FILE'});
  }
 }
 return {...result,documentRequests};
}
export async function writeVerifiedDocument(directory,job,request,bytes,contentAudit,extraReceipt={}){
 const id='report-'+randomUUID(),filename=id+'.'+request.format;
 const item={id,filename,format:request.format,kind:'document',title:request.title,contentType:documentMime[request.format],bytes:bytes.length,sha256:hash(bytes),rowCount:0,complete:true};
 const receipt={version:2,kind:'document',status:'verified',file:item,coverage:{rowCount:0},binding:{jobId:job.id,projectId:job.projectId,profile:job.originProfile??job.agentProfile,questionId:job.questionId,sourceEnvironment:job.sourceEnvironment??null},purpose:request.purpose,contentAudit,businessVerification:'结构和实际文件核验不等于业务金额核验；业务结论沿用任务独立证据与handoff门控',request,...extraReceipt};
 const body=Buffer.from(JSON.stringify(receipt)),target=path.join(directory,filename);
 await writeFile(target,bytes,{mode:0o600,flag:'wx'});
 try{await writeFile(path.join(directory,id+'.verification.json'),body,{mode:0o600,flag:'wx'});}
 catch(error){await rm(target);throw error;}
 return {...item,verificationHash:hash(body)};
}
export async function createDocuments(dataDir,job,requests,options={}){
 if(requests==null)return [];
 if(!Array.isArray(requests)||!requests.length)fail('documentRequests需要非空数组或null');
 const directory=await documentDirectory(dataDir,job.id),files=[];
 try{for(const originalRequest of requests){
 if(originalRequest.format==='csv'&&job.tabularDelivery){
  text(originalRequest.title);text(originalRequest.purpose);
  const {createVerifiedCsvArtifact}=await import('./verified-csv-artifact.js');
  files.push(await createVerifiedCsvArtifact(dataDir,directory,job,originalRequest));
  continue;
 }
 let request=await resolveDocumentRequest(dataDir,job,originalRequest);if(!documentFormats.includes(request.format))fail('不支持的格式；需安装并验证对应渲染器');text(request.title);text(request.purpose);const image=request.format==='png'?(job.prd?.auto?await producePrdPrototype(dataDir,job,request.content,options):!htmlImageRequested(job)?await generateNativeImage(dataDir,job,request.content,options):null):null;const native=!image&&typeof request.content==='object'?await encodeNative(dataDir,job,request):null;if(native)request=native.request;if(image)request={...request,imageGeneration:image.provenance};const bytes=image?.bytes??native?.bytes??await encode(request.format,text(request.content),{dataDir,job}),audit=await inspectDocumentBytes(request.format,bytes);if(request.format==='png')audit.generation=image?.provenance.provider??'explicit-html-screenshot';
 const {officePreview}=await import('./office-preview.js');const preview=await officePreview(bytes,request.format,directory);if(preview)audit.preview=preview;
 if(request.worksheetAudit){
  if(!native)await verifyWorkbookCells(bytes,parse(request.content).sheets);
  audit.worksheets=request.worksheetAudit;
  audit.actualCellsVerified=true;
 }
 files.push(await writeVerifiedDocument(directory,job,request,bytes,audit));
 }return files;}catch(e){for(const f of files)for(const n of [f.filename,f.id+'.verification.json'])await rm(path.join(directory,n),{force:true});throw e;}
}
export async function documentInputText(dataDir,jobId,item){
 const {reportFile}=await import('./report-files.js');const {file}=await reportFile(dataDir,jobId,item,{includeContent:false});const receipt=JSON.parse(await readFile(path.join(path.dirname(file),item.id+'.verification.json'),'utf8'));
 return JSON.stringify({format:item.format,title:item.title,purpose:receipt.purpose,...(receipt.request.nativeSource?{actualFile:file,buildScript:receipt.request.nativeSource.buildScript??null,nativeSource:receipt.request.nativeSource}:{content:receipt.request.content}),...(receipt.request.imageGeneration?{actualFile:file,imageGeneration:receipt.request.imageGeneration}:{}),...(receipt.request.worksheetAudit?{worksheetSources:receipt.request.worksheetAudit,sourceReports:receipt.request.sourceReports}:{}),sourceSha256:item.sha256,note:'这是已交付实际文件的哈希绑定生成配方；修改应派生新文件，不能改原件。'});
}
export function requestedDocumentFormats(question=''){
 const aliases={html:/\bhtml?\b|\bh5\b|网页文件/i,pptx:/\bpptx?\b|幻灯片|演示文稿/i,docx:/\bdocx\b|\bword\b/i,md:/\bmarkdown\b|\bmd\b/i,txt:/\btxt\b|纯文本文件/i};
 const clauses=String(question).split(/[，。；;\n]/);
 const output=/(?:生成|输出|产出|提供|给我|做成|制作|导出|整理成|交付|改成|转换|转成|存为|保存为|发(?:给我|我|出来))|\b(?:export|deliver|generate|output|send|save|convert)\b/i;
 return documentFormats.filter(format=>{
  const name=aliases[format]??new RegExp('\\b'+format+'\\b','i');
  return clauses.some(clause=>{
   if(!output.test(clause))return false;
   const match=name.exec(clause);
   if(!match)return false;
   const before=clause.slice(0,match.index), after=clause.slice(match.index+match[0].length);
   // A supplied design is an input; a separate explicit output stays binding.
   if(['html','png'].includes(format)&&/(?:PRD|需求(?:文档|稿|说明书))/i.test(question)
     &&(/(?:参考|参照|沿用|根据|基于|附件|附带|提供的|给的|上传的|使用|套用|用|已有|现有|按照|按|这个|这份)\s*(?:我的|这个|该|这份|附件|原|已有的)?\s*\.?$/i.test(before)
       ||/^\s*(?:文件|附件|图片)?\s*(?:原型|设计稿|初稿|底图|中的|里|作为参考|为基础)/.test(after))
     &&!/(?:另行|另外|生成|输出|制作|交付|给我|导出|做成|提供).{0,12}(?:PRD|需求文档)\s*(?:和|及|与|、|\+|以及|还有)\s*$/i.test(before)
     &&!/(?:输出|另[行外]?|生成|交付|导出|做成|转成|制作|返回|发我|给我)\s*(?:一份|一个|新的)?\s*\.?$/i.test(before)
     &&!new RegExp('(?:另行|另|输出|生成|交付|导出|做成|返回|给我).{0,6}'+name.source,'i').test(after))return false;
   if(/(?:不要|无需|不需要|不必|不能用|不接受|not|without)\s*(?:生成|输出|导出|制作|用|a\s+)?\s*\.?$/i.test(before))return false;
   return /(?:为|成|用|以|按|as|to)\s*\.?$/i.test(before)
     || /(?:生成|输出|产出|提供|给我|做成|制作|导出|交付|发我|文件|格式|\b(?:export|output|send|generate)\b)\s*\.?$/i.test(before)
     || /^\s*(?:格式|文件|附件|文档|清单|报告|表格|发|导出|\b(?:format|file)\b)/i.test(after)
     || ['html','pptx','docx','pdf','png','xlsx','svg','zip'].includes(format);
  });
 });
}
export function documentFailureResult(result,error){
 const code=error.code??'DOCUMENT_RENDER',message=String(error.message),imageWait=/^IMAGE_/.test(code)&&code!=='IMAGE_PROMPT';
 return {...result,outcome:'partial',documentFailure:{code,message},handoff:{...result.handoff,returnTo:'none',risks:[...(result.handoff?.risks??[]),'文件生成或实际核验未完成：'+message]},investigation:{...result.investigation,status:imageWait?'wait':'continue',blocker:imageWait?{kind:'unavailable',needed:code==='IMAGE_LIVE_SCREEN_REQUIRED'?'打开对应系统及环境的目标页面，取得当前轮的脱敏截图后接续':'维护者核对本次原生生图会话、已保存文件与请求收据后接续原问题，不重复业务查询或盲目重生',evidence:code+'：'+message}:null,goals:[{id:'original-question',required:true,status:'open',evidence:'文件步骤 '+code+'：'+message}],nextStep:imageWait?'核对原生生图具体失败环节和已有尝试；原结果保留，不降级截图或自动重放生图':'保留现有业务证据与产物工作区，修正文件构建或布局后重新提交documentRequests；内置渲染器完成实际核验，不重新业务查询。'},finalMessage:result.finalMessage+'\n文件生成或实际核验未完成：'+message+'。已有调查证据保留，不能声称文件已交付。'};
}
export function enforceDocumentOutput(job,result){
 if(result.outcome!=='ready')return result;
 const required=requestedDocumentFormats(currentUserQuestion(job));
 if(!job.prd&&narrativeDocumentRoute(currentUserQuestion(job))&&!required.length)required.push('md');
 if(creativeImageRequested(currentUserQuestion(job))&&!required.includes('png'))required.push('png');const files=[...(job.reportFiles??[]),...(result.exportFiles??[])];
 const missing=required.filter(format=>!files.some(f=>(f.format??(f.filename?.endsWith('.csv')?'csv':null))===format&&f.complete===true&&/^[a-f0-9]{64}$/.test(f.verificationHash??'')));
 if(!missing.length)return result;
 return {...result,outcome:'partial',reportReviewRequired:true,handoff:{...result.handoff,returnTo:'none',risks:[...(result.handoff?.risks??[]),'用户要求的实际文件尚未生成并核验']},investigation:{...result.investigation,status:'continue',blocker:null,goals:[{id:'original-question',required:true,status:'open',evidence:'用户要求的实际文件尚缺：'+missing.join(',')}],nextStep:'用documentRequests生成缺少的实际文件，复用已有证据，不重查业务。'},finalMessage:result.finalMessage+'\n用户要求的 '+missing.join('/')+' 文件尚未生成并核验，不能声称已完整交付。'};
}
