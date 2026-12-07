import test from 'node:test';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID,createHash,randomBytes} from 'node:crypto';
import {validateHandoff} from '../src/runner/harness.js';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {reportFile} from '../src/shared/report-files.js';
import {prepareReportParts,prepareReportAttachment,reportDisplayStem,FEISHU_FILE_PART_BYTES} from '../src/shared/report-parts.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
const digest=x=>createHash('sha256').update(x).digest('hex');
async function root(t){const r=await mkdtemp(path.join(os.tmpdir(),'aos-transport-'));t.after(()=>rm(r,{recursive:true,force:true}));return r;}
const result=artifacts=>({outcome:'ready',handoff:{artifacts,checks:[{id:'complete',required:true,status:'passed',evidence:'verified'}],risks:[],returnTo:'none'}});
async function registered(root,content){const jobId='JOB-source',id='report-'+randomUUID(),filename=id+'.csv',dir=path.join(root,'exports',jobId);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,filename),content);const receipt=Buffer.from(JSON.stringify({version:1,status:'verified',file:{id,sha256:digest(content)},coverage:{rowCount:12000}}));await writeFile(path.join(dir,id+'.verification.json'),receipt);return {id,filename,sha256:digest(content),bytes:content.length,rowCount:12000,verificationHash:digest(receipt),complete:true,sourceJobId:jobId,questionGeneration:1};}
test('report handoff resolves registered task output separately, rejects forged/foreign/tampered paths; source >5MiB streams',async t=>{
 const r=await root(t),workspace=path.join(r,'source');await mkdir(workspace);await writeFile(path.join(workspace,'large.txt'),Buffer.alloc(6*1024*1024,97));const item=await registered(r,Buffer.from('\uFEFF"key"\r\n"1"\r\n')),job={id:'JOB-review',taskIntent:'analysis',reportFiles:[item]};
 const handoff=result([{kind:'code',path:'large.txt'},{kind:'report',path:item.filename}]);const gate=await validateHandoff(job,handoff,workspace,{dataDir:r});assert.deepEqual(gate.issues,[]);assert.equal(gate.verifiedArtifacts[1].namespace,'task-report');assert.equal(gate.verifiedArtifacts[1].sourceJobId,'JOB-source');
 assert.ok((await validateHandoff({...job,reportFiles:[]},handoff,workspace,{dataDir:r})).issues.length);
 for(const p of ['../exports/JOB-source/'+item.filename,'/tmp/'+item.filename,'.env'])assert.ok((await validateHandoff(job,result([{kind:'report',path:p}]),workspace,{dataDir:r})).issues.length);
 assert.ok((await validateHandoff({...job,questionGeneration:2},handoff,workspace,{dataDir:r})).issues.length);
 await writeFile(path.join(r,'exports','JOB-source',item.filename),'changed');assert.ok((await validateHandoff(job,handoff,workspace,{dataDir:r})).issues.length);
 await rm(path.join(r,'exports','JOB-source',item.filename));await symlink(path.join(workspace,'large.txt'),path.join(r,'exports','JOB-source',item.filename));assert.ok((await validateHandoff(job,handoff,workspace,{dataDir:r})).issues.length);
});
test('complete datasets over16MB and reports over10MB and10000 rows persist, finalize and register',async t=>{
 const r=await root(t),rows=Array.from({length:17001},(_,i)=>({id:String(i),text:'值'.repeat(340)}));const d=new ReportDatasets({maxRows:'all',directory:path.join(r,'exports','JOB-large'),scope:'scope'});
 const collected=await d.collect({sql:'all source',params:[],columns:['id','text']},async({sql})=>{const [,n,offset]=sql.match(/LIMIT (\d+) OFFSET (\d+)/);return [rows.slice(+offset,+offset+(+n))];});assert.equal(collected.rowCount,17001);assert.equal(collected.complete,true);
 const draft=await d.compose({sources:[{name:'s1',datasetRef:collected.datasetRef,keyColumn:'id'}],columns:[{label:'编号',value:{op:'key'}},{label:'描述',value:{op:'field',source:'s1',column:'text'}}]});assert.ok(draft.draftFile.bytes>16_000_000);
 const final=await d.finalize({datasetRef:draft.datasetRef,requirement:'all rows',expectedColumns:draft.columns,scopeEvidence:'all source objects',populationRef:collected.datasetRef,populationKey:'id',columnRules:draft.columns.map(label=>({label,definition:'original source value',evidence:'verified source'})),checks:[]});
 const v=await reportFile(r,'JOB-large',final.exportFile,{includeContent:false});assert.equal(v.content,undefined);assert.equal((await d.storage.get(collected.datasetRef)).data.rows.length,17001);
});
test('CSV parts retain quoted newlines, escaped quotes, unicode and all rows; byte fallback reconstructs oversized records',async t=>{
 const r=await root(t),file=path.join(r,'example.csv'),header=Buffer.from('\uFEFF"编号","说明"\r\n'),row=Buffer.from('"a","换行\n含""引号"""\r\n'),content=Buffer.concat([header,...Array.from({length:40},()=>row)]);await writeFile(file,content);
 const p=await prepareReportParts(file,{maxBytes:160});try{const csv=p.parts.filter(p=>p.name.endsWith('.csv'));assert.ok(csv.length>1);const recovered=[];for(const [i,x]of csv.entries()){const b=await readFile(x.file);assert.ok(b.length<=160);assert.ok(b.subarray(0,header.length).equals(header));recovered.push(i?b.subarray(header.length):b);}assert.deepEqual(Buffer.concat(recovered),content);assert.equal(csv.reduce((n,p)=>n+p.rows,0),40);}finally{await p.close();}
 const wide=Buffer.from('\uFEFF"描述"\r\n"'+('文本'.repeat(1000))+'"\r\n');await writeFile(file,wide);const b=await prepareReportParts(file,{maxBytes:256});try{assert.equal(b.mode,'bytes');const parts=b.parts.filter(x=>x.name.endsWith('.bin'));assert.deepEqual(Buffer.concat(await Promise.all(parts.map(p=>readFile(p.file)))),wide);assert.ok(b.parts.every(x=>x.bytes<=256));}finally{await b.close();}
 assert.deepEqual(await readdir(r),['example.csv']);
});
test('a real >30MB CSV is sent as one named ZIP, with stable private retry and exact source bytes',async t=>{
 const r=await root(t),header=Buffer.from('\uFEFF"key","text"\r\n'),row=Buffer.from('"a","'+('x'.repeat(1000))+'"\r\n'),content=Buffer.concat([header,...Array.from({length:31000},()=>row)]);
 assert.ok(content.length>30_000_000);const item=await registered(r,content);
 const job={id:'JOB-source',questionId:'q',status:'completed',taskIntent:'analysis',originalQuestion:'导出旧统计表',result:{outcome:'ready'},reportFiles:[item],reportReviews:{[item.id]:{status:'accepted',verificationHash:item.verificationHash}}};
 const state={jobs:[job],conversations:[{id:'latest',content:'补充后重新导出，文件名叫「11月经销商业绩明细.csv」'}],questions:{q:{generation:1,messageId:'om-origin',latestTurnId:'latest',profile:'owner',visibility:'requester',senderId:'ou_sender'}}};
 const store={read:async()=>structuredClone(state),transact:async f=>f(state)};
 const attempts=[];
 const context={store,config:{dataDir:r},feishu:{replyFile:async(message,file,options)=>{
  attempts.push({options,message,bytes:await readFile(file),name:path.basename(file)});
  if(attempts.length===1)throw new Error('network');
  return {data:{message_id:'om-verified'}};
 }}};
 const first=new ReportDelivery(context);await first.enqueue(job);await first.close();
 const [entry]=Object.values(state.reportDeliveries);assert.equal(entry.messageId,undefined);
 entry.retryAt=0;state.questions.q.profile='changed';
 const second=new ReportDelivery(context);await second.retry();await second.retry();await second.close();
 assert.equal(entry.partCount,1);assert.equal(attempts.length,2);
 const [a,b]=attempts;
 assert.equal(b.message,'om-origin');assert.equal(b.options.profile,'owner');assert.equal(b.options.privateRecipient,'ou_sender');
 assert.equal(a.options.idempotencyKey,b.options.idempotencyKey);assert.deepEqual(a.bytes,b.bytes);
 assert.equal(b.name,'11月经销商业绩明细.zip');assert.ok(b.bytes.length<FEISHU_FILE_PART_BYTES);
 const zip=await JSZip.loadAsync(b.bytes,{checkCRC32:true});
 assert.deepEqual(Object.keys(zip.files),['11月经销商业绩明细.csv']);
 assert.equal(digest(await zip.file('11月经销商业绩明细.csv').async('nodebuffer')),item.sha256);
 assert.ok(!(await readdir(path.join(r,'exports','JOB-source'))).some(n=>n.startsWith('.delivery-')));
});

test('one attachment retains distinct report components and rejects a ZIP larger than the platform budget',async t=>{
 const r=await root(t);
 const files=await Promise.all(['明细','汇总'].map(async (name,index)=>{
  const file=path.join(r,index+'.csv'),content=Buffer.from('不同列\r\n'+name);
  await writeFile(file,content);return {file,name,bytes:content.length,sha256:digest(content)};
 }));
 const prepared=await prepareReportAttachment(files,'当期业绩清单');
 try{
  assert.equal(prepared.parts.length,1);
  assert.equal(prepared.parts[0].name,'当期业绩清单.xlsx');
  const workbook=new ExcelJS.Workbook();await workbook.xlsx.readFile(prepared.parts[0].file);
  assert.deepEqual(workbook.worksheets.map(sheet=>sheet.name),['明细','汇总']);
  assert.deepEqual(workbook.worksheets.map(sheet=>[sheet.getCell('A1').value,sheet.getCell('A2').value]),[['不同列','明细'],['不同列','汇总']]);
 }finally{await prepared.close();}
 const file=path.join(r,'wide.csv'),buffer=randomBytes(5000);
 await writeFile(file,buffer);
 await assert.rejects(prepareReportAttachment([{file,bytes:buffer.length,sha256:digest(buffer)}],'太大的文件',{maxBytes:500}),{code:'DELIVERY_ATTACHMENT_TOO_LARGE'});
 assert.ok(!(await readdir(r)).some(n=>n.startsWith('.delivery-')));
});

test('display names prefer the latest user title and remove path and internal identifier text',()=>{
 assert.equal(reportDisplayStem('帮我导出一份经销商 11 月份实际业绩明细，全量导出','导出旧表'),'经销商 11 月份实际业绩明细');
 assert.equal(reportDisplayStem('追加经销商层级','导出经销商名单'),'经销商名单 - 追加经销商层级');
 assert.equal(reportDisplayStem('文件名改为「本月进销存.xlsx」','导出旧表'),'本月进销存');
 assert.equal(reportDisplayStem('文件名为「../report-c88cd3a7-1bfa-4c4f-87cd-c0f8662b97df.csv」','','汇总'),'汇总');
});

test('CSV and an existing workbook keep exact multiline text, number types and formulas on separate sheets',async t=>{
 const r=await root(t),csv=path.join(r,'table.csv'),xlsx=path.join(r,'source.xlsx');
 const longText='这是一段可跨 UTF-8 流边界的备注。'.repeat(47);
 const extraRows=Array.from({length:600},(_,i)=>'"'+(902+i)+'","'+longText+'"\r\n').join('');
 const table=Buffer.from('\uFEFF"编号","备注"\r\n"000901","原值换行\n含引号""保留"""\r\n'+extraRows);
 await writeFile(csv,table);
 const input=new ExcelJS.Workbook(),totals=input.addWorksheet('明细');
 totals.addRows([['笔数','合计'],[4,{formula:'A2*2',result:8}]]);
 totals.getCell('A2').numFmt='0.00';
 await input.xlsx.writeFile(xlsx);
 const other=await readFile(xlsx);
 const prepared=await prepareReportAttachment([
  {file:csv,name:'明细',bytes:table.length,sha256:digest(table)},
  {file:xlsx,bytes:other.length,sha256:digest(other)},
 ],'最新核对结果');
 try{
  const workbook=new ExcelJS.Workbook();await workbook.xlsx.readFile(prepared.parts[0].file);
  assert.deepEqual(workbook.worksheets.map(sheet=>sheet.name),['明细','明细 2']);
  const [left,right]=workbook.worksheets;
  assert.equal(left.getCell('A2').value,'000901');assert.equal(left.getCell('B2').value,'原值换行\n含引号"保留"');
  assert.equal(left.rowCount,602);assert.equal(left.getCell('B602').value,longText);
  assert.equal(right.getCell('A2').value,4);assert.equal(right.getCell('A2').numFmt,'0.00');
  assert.deepEqual(right.getCell('B2').value,{formula:'A2*2',result:8});
 }finally{await prepared.close();}
});

test('report titles remain business filenames for conversational rename, image and office exports',()=>{
 assert.equal(reportDisplayStem('这个文件名能不能改一下，我统计的不是新疆大区12月了，是南区事业部12月。','导出新疆大区12月订单','南区事业部2026年12月新增订单明细_按提交日期.csv'),'南区事业部2026年12月新增订单明细_按提交日期');
 assert.equal(reportDisplayStem('能不能改一下？','','门店筛选原型.png'),'门店筛选原型');
 assert.equal(reportDisplayStem('文件名叫「交互流程截屏.png」','','通用原型.png'),'交互流程截屏');
 assert.equal(reportDisplayStem('文件名是旧版表格，文件名改为「新版报表.xlsx」','','原始业务清单.xlsx'),'新版报表');
 assert.equal(reportDisplayStem('帮我改一下文件名能不能换掉','','活动明细.xlsx'),'活动明细');
 assert.equal(reportDisplayStem('参考「旧版.csv」，请新增一列','','门店新清单.csv'),'门店新清单');
 assert(Buffer.byteLength(reportDisplayStem('','', '报📊'.repeat(100)+'.csv'))<=220);
});
