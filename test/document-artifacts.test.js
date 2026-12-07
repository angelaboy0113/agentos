import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink,mkdir,realpath} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import JSZip from 'jszip';import ExcelJS from 'exceljs';
import {createDocuments,documentInputText,documentFormats} from '../src/shared/document-artifacts.js';
import {reportFile,validateReportFiles} from '../src/shared/report-files.js';
import {recordReportFiles,recordReportReview,reportEligible,assessReportDelivery} from '../src/shared/report-acceptance.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {prepareReportParts} from '../src/shared/report-parts.js';
import {documentOutputInstructions} from '../src/runner/codex-executor.js';
const job={id:'JOB-doc-test',questionId:'QST-doc',projectId:'alpha',originProfile:'bot-alpha',sourceEnvironment:'prd',taskIntent:'analysis',stage:'developer'};
const content={html:'<h1>生产服务架构</h1><table><tr><td>gateway</td><td>两实例</td></tr></table>',pptx:JSON.stringify({slides:[{title:'生产架构',paragraphs:['实际证据及范围'],table:[['应用','数量'],['gateway','2']]}]}),docx:JSON.stringify({sections:[{title:'生产架构',paragraphs:['实际证据及范围'],tables:[[['应用','数量'],['gateway','2']]]}]}),pdf:'<h1>生产架构</h1><p>gateway two instances</p>',png:'<h1>生产架构</h1>',xlsx:JSON.stringify({sheets:[{name:'实际服务',rows:[['编号','精确金额'],['9007199254740993','1234567890123.45']]}]}),json:'{"实际":"服务"}',txt:'实际服务',md:'# 实际服务',csv:'"编号","金额"\r\n"9007199254740993","1.20"\r\n',svg:'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><text x="5" y="40">gateway</text></svg>',zip:JSON.stringify({entries:[{name:'services.json',content:'{"gateway":2}'}]})};
const request=f=>({format:f,title:'架构与接口',purpose:'核对固定源码及实例证据后按要求交付',content:content[f]});
for(const format of documentFormats)test('actual '+format+' generation and digest-bound followup',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));
 try{const [item]=await createDocuments(dir,format==='png'?{...job,originalQuestion:'用HTML截图生成PNG'}:job,[request(format)]),files=await validateReportFiles(dir,job.id,[item]);assert.equal(files[0].format,format);const {content:bytes}=await reportFile(dir,job.id,item);assert.ok(bytes.length);assert.equal(JSON.parse(await documentInputText(dir,job.id,item)).content,content[format]);
 const view=await inspectReport(dir,{...job,reportFiles:[item]},{fileId:item.id});assert.equal(view.contentAudit.structure,'passed');
 if(format==='xlsx'){const wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);assert.equal(wb.worksheets[0].getCell('A2').value,'9007199254740993');assert.equal(wb.worksheets[0].getCell('B2').value,'1234567890123.45');}
 if(format==='pptx'){const zip=await JSZip.loadAsync(bytes);assert.match(await zip.file('ppt/slides/slide1.xml').async('string'),/生产架构/);}
 if(format==='docx'){const zip=await JSZip.loadAsync(bytes);assert.match(await zip.file('word/document.xml').async('string'),/实际证据及范围/);}
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('document receipts do not accept blocked/partial as successful delivery',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));try{const [file]=await createDocuments(dir,job,[request('html')]);const j=structuredClone(job);recordReportFiles(j,[file],1);const result={exportFiles:[file],handoffGate:{passed:true},outcome:'partial',investigation:{status:'continue',goals:[{id:'original-question',required:true,status:'open'}]}};recordReportReview(j,result);assert.equal(reportEligible(j,file),false);result.outcome='ready';result.investigation={status:'complete',goals:[{id:'original-question',required:true,status:'verified'}]};recordReportReview(j,result);assert.equal(reportEligible(j,file),true);}finally{await rm(dir,{recursive:true,force:true});}});
test('reject cross-task receipt, tampering, symlink and unsafe format instead of fallback',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));try{await assert.rejects(createDocuments(dir,job,[{...request('html'),format:'exe'}]));await assert.rejects(createDocuments(dir,job,[{...request('xlsx'),content:'{"sheets":[{"name":"n","rows":[[9007199254740993]]}]}'}]));const [f]=await createDocuments(dir,job,[request('html')]);await writeFile(path.join(dir,'exports',job.id,f.filename),'tamper');await assert.rejects(reportFile(dir,job.id,f));const other=path.join(dir,'outside');await mkdir(other);await symlink(other,path.join(dir,'exports','other'));await assert.rejects(createDocuments(dir,{...job,id:'other'},[request('html')]));}finally{await rm(dir,{recursive:true,force:true});}});
test('binary Office/PDF transport splits byte-exactly, never scans as CSV',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));try{const [f]=await createDocuments(dir,job,[request('pptx')]);const {file,content:bytes}=await reportFile(dir,job.id,f),parts=await prepareReportParts(file,{maxBytes:2000});try{const bin=parts.parts.filter(p=>p.name.endsWith('.bin'));assert.deepEqual(Buffer.concat(await Promise.all(bin.map(p=>readFile(p.file)))),bytes);}finally{await parts.close();}}finally{await rm(dir,{recursive:true,force:true});}});
test('source planner sees actual formats and non-hosting boundary',()=>{assert.match(documentOutputInstructions(),/documentRequests/);assert.match(documentOutputInstructions(),/公开托管链接/);assert.match(documentOutputInstructions(),/独立证据/);});
test('requested HTML and PPT cannot be declared delivered with plain text',async()=>{const {enforceDocumentOutput}=await import('../src/shared/document-artifacts.js');const result={outcome:'ready',handoff:{returnTo:'none'},investigation:{status:'complete'},finalMessage:'调查事实已确认'};assert.equal(enforceDocumentOutput({...job,originalQuestion:'按源码输出一份HTML'},result).outcome,'partial');assert.equal(enforceDocumentOutput({...job,originalQuestion:'不要HTML，只要文字'},result).outcome,'ready');});
test('two systems and environments generate isolated outputs concurrently',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));try{const other={...job,id:'JOB-other',questionId:'QST-other',projectId:'beta',originProfile:'bot-beta',sourceEnvironment:'sit'};const [[a],[b]]=await Promise.all([createDocuments(dir,job,[request('html')]),createDocuments(dir,other,[request('html')])]);assert.notEqual(a.id,b.id);await assert.rejects(reportFile(dir,job.id,b));await assert.rejects(reportFile(dir,other.id,a));assert.ok(await documentInputText(dir,other.id,b));}finally{await rm(dir,{recursive:true,force:true});}});
test('multi-format delivery persists original topic/profile and retry key, without rerunning generation',async()=>{
 const {ReportDelivery}=await import('../src/control-plane/report-delivery.js');const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));
 try{const files=await createDocuments(dir,job,[request('html'),request('pptx')]);const j={...structuredClone(job),status:'completed',result:{outcome:'ready',handoffGate:{passed:true},investigation:{status:'complete',goals:[{id:'original-question',required:true,status:'verified'}]}}};recordReportFiles(j,files,1);j.result.exportFiles=files;recordReportReview(j,j.result);
 const state={jobs:[j],questions:{[job.questionId]:{generation:1,messageId:'original',profile:'bot-alpha',replyInThread:true}}},calls=[];
 const store={read:async()=>structuredClone(state),transact:async f=>f(state)};
 const service=new ReportDelivery({store,config:{dataDir:dir},feishu:{replyFile:async(root,file,opts)=>{calls.push({root,file,opts,bytes:await readFile(file)});if(calls.length===1)throw Error('temporary transport');return {message_id:'delivered-'+calls.length};}}});await service.enqueue(j);const entry=Object.values(state.reportDeliveries).find(x=>!x.messageId);assert.ok(entry);entry.retryAt=0;await service.retry();assert.equal(Object.values(state.reportDeliveries).filter(x=>x.messageId).length,1);assert.equal(calls.length,2);assert.deepEqual(calls[0].bytes,calls[1].bytes);const bundle=await JSZip.loadAsync(calls[1].bytes,{checkCRC32:true});assert.deepEqual(Object.keys(bundle.files).sort(),['架构与接口.html','架构与接口.pptx']);assert.equal(calls[0].opts.idempotencyKey,calls.at(-1).opts.idempotencyKey);assert.ok(calls.every(x=>x.root==='original'&&x.opts.profile==='bot-alpha'&&x.opts.replyInThread));await service.close();
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('verified monetary CSV converts to actual XLSX without float loss or database replay',async()=>{
 const {ReportDatasets}=await import('../src/runner/report-datasets.js');const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));
 try{const d=new ReportDatasets({maxRows:10,directory:path.join(dir,'exports',job.id),scope:'env',originalQuestion:'导出中文表格'});const data=await d.collect({sql:'SELECT source',params:[],columns:['id','amount'],numericColumns:['amount']},async()=>[[{id:'9007199254740993',amount:'1234567890123.45'}]]),base=await d.collect({sql:'SELECT independent',params:[],columns:['id','amount']},async()=>[[{id:'total',amount:'1234567890123.45'}]]);const draft=await d.compose({sources:[{name:'s1',datasetRef:data.datasetRef,keyColumn:'id'}],columns:[{label:'编号',value:{op:'key'}},{label:'金额',value:{op:'field',source:'s1',column:'amount'}}]});const final=await d.finalize({datasetRef:draft.datasetRef,requirement:'all rows',expectedColumns:draft.columns,scopeEvidence:'all actual objects',populationRef:data.datasetRef,populationKey:'id',columnRules:draft.columns.map(label=>({label,definition:'actual source',evidence:'fixed spec'})),checks:[{source:'s1',column:'amount',referenceRef:base.datasetRef,referenceColumn:'amount',evidence:'independent raw total'}]});const j={...job,tabularDelivery:true,reportFiles:[final.exportFile]};const [f]=await createDocuments(dir,j,[{...request('xlsx'),content:JSON.stringify({sourceReportId:final.exportFile.id})}]);const {content:bytes}=await reportFile(dir,job.id,f);const wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);assert.equal(wb.worksheets[0].getCell('A2').value,'9007199254740993');assert.equal(wb.worksheets[0].getCell('B2').value,'1234567890123.45');await assert.rejects(createDocuments(dir,j,[request('xlsx')]));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('CSV formulas are neutralized and unsafe SVG external resources are rejected',async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-'));try{const [f]=await createDocuments(dir,job,[{...request('csv'),content:'"列"\r\n"=HYPERLINK(1)"\r\n'}]);const r=await reportFile(dir,job.id,f);assert.match(r.content.toString(),/'=HYPERLINK/);await assert.rejects(createDocuments(dir,job,[{...request('svg'),content:'<svg><image href="https://invalid.example/leak"/></svg>'}]));}finally{await rm(dir,{recursive:true,force:true});}});
test('actual executeJob return preserves rendered files across runner/controller/outbox boundary',async t=>{
 const {executeJob}=await import('../src/runner/codex-executor.js'),{execFile}=await import('node:child_process'),{promisify}=await import('node:util');const exec=promisify(execFile),dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-executor-'));t.after(()=>rm(dir,{recursive:true,force:true}));const root=path.join(dir,'workspace'),repo=path.join(root,'business'),origin=path.join(dir,'origin.git');await mkdir(repo,{recursive:true});const git=async(cwd,...args)=>exec('git',['-C',cwd,...args]);await git(dir,'init','--bare',origin);await git(repo,'init','-b','prd');await writeFile(path.join(repo,'main.js'),'export const service="gateway";');await git(repo,'add','.');await git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture');await git(repo,'remote','add','origin',origin);await git(repo,'push','-u','origin','prd');
 const j={...job,originalQuestion:'生成服务介绍PPTX',stage:'developer',workflow:'continuous_analysis',context:[]};delete j.sourceEnvironment;
 const generated={outcome:'ready',summary:'固定源码确认服务',finalMessage:'服务gateway已核实，准备PPTX',threadId:'synthetic-model-thread',environmentQuery:null,websiteQuery:null,environmentSetup:null,investigation:{status:'complete',blocker:null,nextStep:'',goals:[{id:'original-question',required:true,status:'verified',evidence:'fixed source and requested file recipe'}]},handoff:{artifacts:[{kind:'code',path:'business/main.js'}],checks:[{id:'original-question',required:true,status:'passed',evidence:'fixed source'}],risks:[],returnTo:'none'},documentRequests:[request('pptx')]};
 const result=await executeJob(j,{executor:'codex',dataDir:dir,worktreeRoot:path.join(dir,'worktrees'),projects:{alpha:{repoPath:root,analysisRepositories:[{path:'business',branch:'prd'}]}}},async()=>{},{runModel:async input=>{assert.match(input.prompt,/已加载设计技能 pptx/);assert.match(input.prompt,/PPT优先用现有pptxgenjs/);return structuredClone(generated);}});
 assert.equal(result.outcome,'ready',JSON.stringify(result));assert.equal(result.designSkills[0].id,'pptx');assert.equal(result.exportFiles?.length,1,'file metadata must survive the real executor result projection');await validateReportFiles(dir,j.id,result.exportFiles);const committed={...j,status:'completed',result};recordReportFiles(committed,result.exportFiles,1);recordReportReview(committed,result);assert.equal(reportEligible(committed,result.exportFiles[0]),true);
});
test('controller refuses successful text-only completion when requested document metadata was lost',async t=>{
 const {JsonStore}=await import('../src/shared/store.js'),dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-controller-'));t.after(()=>rm(dir,{recursive:true,force:true}));const store=new JsonStore(path.join(dir,'state.json'));const j={...job,originalQuestion:'生成服务介绍PPTX',status:'running',workflow:'continuous_analysis',events:[],createdAt:new Date().toISOString(),context:[]};await store.transact(s=>{s.jobs.push(j);});
 const r={outcome:'ready',summary:'生成请求已提交',finalMessage:'服务说明已完成',handoffGate:{passed:true},verifiedArtifacts:[{kind:'code',path:'business/main.js'}],sourceSync:{repositories:[{path:'business',branch:'prd',commit:'fixed'}]},handoff:{artifacts:[],checks:[],risks:[],returnTo:'none'},investigation:{status:'complete',blocker:null,goals:[{id:'original-question',required:true,status:'verified'}]}};
 const done=await store.appendEvent(j.id,{type:'completed',result:r});assert.notEqual(done.job.result.outcome,'ready');assert.match(done.job.result.finalMessage,/尚未生成/);assert.equal(done.job.reportFiles?.length??0,0);
});
test('source self-continuation persists verified files for next-turn review instead of regenerating them',async t=>{
 const {JsonStore}=await import('../src/shared/store.js'),dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-continuation-'));t.after(()=>rm(dir,{recursive:true,force:true}));const store=new JsonStore(path.join(dir,'state.json')),[file]=await createDocuments(dir,job,[request('html')]);const j={...job,originalQuestion:'生成架构HTML',continuousInvestigation:true,workflow:'continuous_analysis',status:'running',events:[],context:[],lease:{id:'lease',runnerId:'runner',expiresAt:new Date(Date.now()+60000).toISOString()},createdAt:new Date().toISOString()};await store.transact(s=>{s.jobs.push(j);});
 const result={outcome:'partial',summary:'内容已确认，实际文件等待最终审阅',finalMessage:'HTML已完成实际渲染核验，下一轮仅核对交付要求',threadId:'same-source-thread',exportFiles:[file],handoffGate:{passed:true},handoff:{artifacts:[],checks:[],risks:['remaining file review'],returnTo:'none'},investigation:{status:'continue',blocker:null,nextStep:'review saved file, do not regenerate',goals:[{id:'original-question',required:true,status:'open',evidence:'review saved artifact'}]}};
 const next=await store.continueContinuousAnalysis(j.id,{leaseId:'lease',runnerId:'runner'},result);assert.equal(next.continued,true);assert.equal(next.job.reportFiles.length,1);assert.equal(next.job.context.at(-1).result.exportFiles[0].id,file.id);assert.equal((await inspectReport(dir,next.job,{fileId:file.id})).status,'verified');
});

test('layout document cannot replace independent business dataset verification',async()=>{const {assessReportDelivery}=await import('../src/shared/report-acceptance.js');const j={...job,tabularDelivery:true,reportFiles:[{id:'layout-only',kind:'document',verificationHash:'a'.repeat(64)}]};assert.equal(assessReportDelivery(j,{outcome:'ready',investigation:{status:'complete'}}).outcome,'partial');});

test('final source review accepts prior-turn actual document without generating it again',async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'aos-doc-final-review-'));t.after(()=>rm(dir,{recursive:true,force:true}));const [file]=await createDocuments(dir,job,[request('html')]),j={...job,reportFiles:[],reportReviews:{}};recordReportFiles(j,[file],1);const view=await inspectReport(dir,j,{fileId:file.id});recordReportReview(j,{outcome:'ready',handoffGate:{passed:true},reportInspections:[view],investigation:{status:'complete',goals:[{id:'original-question',required:true,status:'verified'}]}});assert.equal(reportEligible(j,file),true);});

async function verifiedSheetFixture(dir,j,rows){
 const {ReportDatasets}=await import('../src/runner/report-datasets.js'),d=new ReportDatasets({maxRows:100,directory:path.join(dir,'exports',j.id),scope:'env-'+j.id,originalQuestion:'完整数据导出'});
 const data=await d.collect({sql:'SELECT source',params:[],columns:['id','amount'],numericColumns:['amount']},async()=>[rows]),total=rows.reduce((a,r)=>a+BigInt(r.amount.replace('.','')),0n),sum=(total/100n)+'.'+String(total%100n).padStart(2,'0');
 const base=await d.collect({sql:'SELECT independent',params:[],columns:['id','amount']},async()=>[[{id:'sum',amount:sum}]]),draft=await d.compose({sources:[{name:'s1',datasetRef:data.datasetRef,keyColumn:'id'}],columns:[{label:'编号',value:{op:'key'}},{label:'金额',value:{op:'field',source:'s1',column:'amount'}}]});
 return (await d.finalize({datasetRef:draft.datasetRef,requirement:'完整来源',expectedColumns:draft.columns,scopeEvidence:'固定对象',populationRef:data.datasetRef,populationKey:'id',columnRules:draft.columns.map(label=>({label,definition:'来源字段',evidence:'独立来源'})),checks:[{source:'s1',column:'amount',referenceRef:base.datasetRef,referenceColumn:'amount',evidence:'独立汇总'}]})).exportFile;
}
test('multi-sheet business XLSX preserves independent sources, notes, long IDs and native bytes',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-multisheet-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const a=await verifiedSheetFixture(dir,job,[{id:'9007199254740993',amount:'1234567890123.45'}]),b=await verifiedSheetFixture(dir,job,[{id:'line-1',amount:'0.00'},{id:'line-2',amount:'1.20'}]),j={...job,tabularDelivery:true,reportFiles:[a,b]};
 const sheets=[{name:'订单基础',sourceReportId:a.id},{name:'商品行明细',sourceReportId:b.id},{name:'字段说明',role:'notes',rows:[['字段','说明'],['编号','保持原始长编号']],evidence:'来源字段字典'}],request={format:'xlsx',title:'多表交付',purpose:'订单、明细与字段说明',content:JSON.stringify({sheets})};
 const [f]=await createDocuments(dir,j,[request]),r=await reportFile(dir,j.id,f),wb=new ExcelJS.Workbook();await wb.xlsx.load(r.content);assert.deepEqual(wb.worksheets.map(x=>x.name),sheets.map(x=>x.name));assert.equal(wb.worksheets[0].getCell('A2').value,'9007199254740993');assert.equal(wb.worksheets[0].getCell('B2').value,'1234567890123.45');assert.equal(wb.worksheets[1].rowCount,3);
 const {prepareArtifactWorkspace}=await import('../src/shared/artifact-workspace.js'),working=await prepareArtifactWorkspace(dir,j.id);await writeFile(path.join(working.directory,'original.xlsx'),r.content);
 const [native]=await createDocuments(dir,j,[{...request,content:JSON.stringify({artifactFile:'original.xlsx',sourceFile:null,sheets})}]);assert.deepEqual((await reportFile(dir,j.id,native)).content,r.content,'native workbook is preserved, not rebuilt');
 const view=await inspectReport(dir,{...j,reportFiles:[a,b,native]},{fileId:native.id});assert.equal(view.contentAudit.worksheets.length,3);assert.equal(view.contentAudit.worksheets[0].verificationHash,a.verificationHash);
 const reviewed={...j,reportFiles:[a,b,native],reportEvidence:view,reportReviews:{}};const decision={outcome:'ready',summary:'多表完整',handoffGate:{passed:true},reportInspections:[view],reportAssessment:{fileId:native.id,coverage:'complete',decision:'deliver',issues:[],scopeReview:null},investigation:{status:'complete',goals:[{id:'original-question',required:true,status:'verified'}]}};assert.equal(assessReportDelivery(reviewed,decision).outcome,'ready','derived workbook uses verified per-sheet sources, not a nonexistent CSV calculationAudit');
 assert.equal(assessReportDelivery({...reviewed,reportEvidence:{...view,contentAudit:{structure:'passed'}}},decision).outcome,'partial','layout-only structure cannot substitute source verification');
 const controllerJob={...reviewed,reportFiles:[a,b,{...native,sourceJobId:j.id}],reportReviews:{}};delete controllerJob.reportEvidence;
 const sourceView=await inspectReport(dir,j,{fileId:a.id});
 assert.equal(assessReportDelivery({...controllerJob,reportEvidence:{...sourceView,relatedReports:[view]}},{...decision,reportInspections:[]}).outcome,'ready','worksheet evidence can follow the primary CSV in the preloaded audit');
 const complete=assessReportDelivery(controllerJob,decision);
 assert.equal(complete.outcome,'ready','controller accepts the runner’s hash-bound worksheet audit without ephemeral runner state');
 recordReportReview(controllerJob,complete);assert.ok(reportEligible(controllerJob,native));
 const wrongBindings={fileId:a.id,sha256:a.sha256,verificationHash:a.verificationHash,rowCount:1,sourceJobId:'JOB-other'};
 for(const reportInspections of [undefined,[],[sourceView],...Object.entries(wrongBindings).map(([k,v])=>[{...view,binding:{...view.binding,[k]:v}}])]){
  const rejected=assessReportDelivery({...controllerJob,reportReviews:{}},{...decision,reportInspections});
  assert.equal(rejected.outcome,'partial');assert.equal(rejected.reportReviewRequired,true);
  assert.equal(rejected.investigation.status,'continue');
  assert.equal(rejected.investigation.goals[0].status,'open');
 }
 const gap=structuredClone(view);
 gap.contentAudit.worksheets[0].populationAudit.comparisons.push({datasetRef:'other-population',keyColumn:'id',onlyReferenceCount:1});
 assert.equal(assessReportDelivery(controllerJob,{...decision,reportInspections:[gap]}).outcome,'partial','transported worksheet population differences still block complete coverage');
 const partial={...decision,outcome:'partial',reportAssessment:{...decision.reportAssessment,coverage:'incomplete',decision:'deliver_partial',issues:[{kind:'required_output',evidence:'另需业务文档'}],deliverables:[{fileId:native.id,evidence:'工作簿完整覆盖自身来源'}]}};recordReportReview(reviewed,partial);assert.equal(reportEligible(reviewed,native),true,'verified workbook can be delivered as a complete component while another output stays pending');assert.equal(JSON.parse(await documentInputText(dir,j.id,native)).nativeSource.sha256,native.sha256);
 wb.worksheets[1].getCell('B2').value='999.00';await wb.xlsx.writeFile(path.join(working.directory,'wrong.xlsx'));await assert.rejects(createDocuments(dir,j,[{...request,content:JSON.stringify({artifactFile:'wrong.xlsx',sourceFile:null,sheets})}]),/单元格与来源不一致/);
 wb.addWorksheet('未绑定');await wb.xlsx.writeFile(path.join(working.directory,'extra.xlsx'));await assert.rejects(createDocuments(dir,j,[{...request,content:JSON.stringify({artifactFile:'extra.xlsx',sourceFile:null,sheets})}]),/工作表数量/);
 await assert.rejects(createDocuments(dir,j,[{...request,content:JSON.stringify({sheets:[sheets[0],{...sheets[1],name:sheets[0].name}]})}]),/名称无效或重复/);
 await assert.rejects(createDocuments(dir,j,[{...request,content:JSON.stringify({sourceReportId:a.id,sheets})}]),/不能同时指定/);
 await assert.rejects(createDocuments(dir,{...j,reportFiles:[a]},[request]),/当前任务/);
 await assert.rejects(createDocuments(dir,j,[{...request,content:JSON.stringify({sheets:[sheets[0],{name:'金额',rows:[['999']]}]})}]),/notes/);
});
test('native tool refresh preserves earlier and newly finalized workbook review evidence',async t=>{
 const {executeJob}=await import('../src/runner/codex-executor.js');
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-native-workbook-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const root=path.join(dir,'workspace'),repo=path.join(root,'business'),origin=path.join(dir,'origin.git');
 await mkdir(repo,{recursive:true});
 const git=(cwd,...args)=>promisify(execFile)('git',['-C',cwd,...args]);
 await git(dir,'init','--bare',origin);await git(repo,'init','-b','prd');
 await writeFile(path.join(repo,'main.js'),'export const fixture = true;');
 await git(repo,'add','.');await git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture');
 await git(repo,'remote','add','origin',origin);await git(repo,'push','-u','origin','prd');
 const j={...job,tabularDelivery:true,originalQuestion:'导出有多张工作表的业务数据',continuousInvestigation:true,context:[]};delete j.sourceEnvironment;
 const a=await verifiedSheetFixture(dir,j,[{id:'row-1',amount:'1.20'}]);
 recordReportFiles(j,[a],1);
 const [workbook]=await createDocuments(dir,j,[{...request('xlsx'),content:JSON.stringify({sheets:[{name:'业务表',sourceReportId:a.id},{name:'说明',role:'notes',rows:[['字段说明']],evidence:'字段字典'}]})}]);
 const config={executor:'codex',analysisEngine:'native-tools-v1',dataDir:dir,worktreeRoot:path.join(dir,'worktrees'),projects:{alpha:{repoPath:root,analysisRepositories:[{path:'business',branch:'prd'}]}}};
 const result=await executeJob(j,config,async()=>{},{runNative:async({job:host})=>{
  assert.equal(host.reportEvidence.binding.fileId,a.id);
  const refreshed=structuredClone(j);recordReportFiles(refreshed,[workbook],1);
  return {hostCurrentJob:refreshed,nativeTiming:{},sourceEvidenceReceipts:[],threadId:'test-native-workbook',
   outcome:'ready',summary:'已核对数据和说明表',finalMessage:'已核对数据和说明表',
   handoff:{artifacts:[{kind:'code',path:'business/main.js'}],checks:[{id:'original-question',required:true,status:'passed',evidence:'checked actual worksheet contents against original requirements'}],risks:[],returnTo:'none'},
   reportAssessment:{fileId:workbook.id,decision:'deliver',coverage:'complete',issues:[]}};
 }});
 assert.equal(result.outcome,'ready',result.finalMessage);
 assert.equal(result.reportInspections.find(e=>e.binding.fileId===workbook.id).contentAudit.worksheets.length,2);
 const persisted=structuredClone(j);recordReportFiles(persisted,[workbook],1);recordReportReview(persisted,result);
 assert.equal(reportEligible(persisted,workbook),true);
});

test('multi-sheet exports remain isolated across concurrent systems and environments',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-multisheet-isolation-'));t.after(()=>rm(dir,{recursive:true,force:true}));const other={...job,id:'JOB-other-sheets',questionId:'QST-other-sheets',projectId:'beta',originProfile:'bot-beta',sourceEnvironment:'sit'};
 const [a,b]=await Promise.all([verifiedSheetFixture(dir,job,[{id:'a',amount:'1.00'}]),verifiedSheetFixture(dir,other,[{id:'b',amount:'2.00'}])]),req=id=>({format:'xlsx',title:'多表',purpose:'完整数据',content:JSON.stringify({sheets:[{name:'data',sourceReportId:id},{name:'copy',sourceReportId:id}]})});
 const [[fa],[fb]]=await Promise.all([createDocuments(dir,{...job,tabularDelivery:true,reportFiles:[a]},[req(a.id)]),createDocuments(dir,{...other,tabularDelivery:true,reportFiles:[b]},[req(b.id)])]);assert.notEqual(fa.id,fb.id);await assert.rejects(reportFile(dir,job.id,fb));await assert.rejects(createDocuments(dir,{...job,tabularDelivery:true,reportFiles:[a]},[req(b.id)]));
});

test('multi-sheet followup reuses a hash-bound delivered CSV attachment and rejects another environment or bot',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-sheet-followup-'));t.after(()=>rm(dir,{recursive:true,force:true}));const f=await verifiedSheetFixture(dir,job,[{id:'old-order',amount:'2.00'}]);
 const input={id:'delivered-input',source:{kind:'delivered-report',projectId:job.projectId,originProfile:job.originProfile,chatId:'chat',sourceEnvironment:'prd',sourceJobId:job.id,sha256:f.sha256,report:f}},follow={...job,id:'JOB-follow-sheets',chatId:'chat',tabularDelivery:true,attachments:[input]},request={format:'xlsx',title:'原表',purpose:'保留原表追加说明',content:JSON.stringify({sheets:[{name:'原数据',sourceReportId:f.id},{name:'说明',role:'notes',evidence:'原字段说明',rows:[['金额','原币种原值']]}]})};
 const [out]=await createDocuments(dir,follow,[request]);assert.ok(await reportFile(dir,follow.id,out));await assert.rejects(createDocuments(dir,{...follow,sourceEnvironment:'sit'},[request]));await assert.rejects(createDocuments(dir,{...follow,originProfile:'another-bot'},[request]));
});

test('report screenshots stay in the requested section, with task and integrity checks',async t=>{
 const {createHash}=await import('node:crypto');
 const {saveReportFigure,reportScreenshotMode}=await import('../src/shared/report-figures.js');
 const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'aos-report-figure-')));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const active={...job,originalQuestion:'整理一份操作手册，包含页面截图和流程图'};
 const id='15da7e11-fc1a-40e3-af39-ffa04825e47b',name=id+'.png';
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j19kAAAAASUVORK5CYII=','base64');
 const source=path.join(dir,'website-evidence',job.id);
 await mkdir(source,{recursive:true});await writeFile(path.join(source,name),png);
 const item={name,bytes:png.length,sha256:createHash('sha256').update(png).digest('hex')};
 assert.equal(reportScreenshotMode(active),true);
 assert.equal(reportScreenshotMode({...active,originalQuestion:'发一下这个页面的截图'}),false);
 assert.equal(reportScreenshotMode({...active,currentQuestion:'另外发一张截图'}),false);
 assert.equal(reportScreenshotMode({...active,prd:{auto:true}}),false);
 assert.deepEqual(await saveReportFigure(dir,active,item),{delivery:'document',referenceId:id});
 const req={...request('docx'),content:JSON.stringify({title:'现场手册',sections:[{title:'查看入口',blocks:[
  {type:'text',text:'进入列表'},
  {type:'screenshot',ref:id,caption:'图 1 查看入口'},
  {type:'flow',caption:'图 2 查询流程',steps:[{label:'确认身份',next:'确认后进入列表'},{label:'查看列表',next:'核对结果'}]},
  {type:'text',text:'核对结果记录'}
 ]}]})};
 const [compiled]=await createDocuments(dir,active,[req]);
 const {content:bytes}=await reportFile(dir,job.id,compiled);
 const zip=await JSZip.loadAsync(bytes),xml=await zip.file('word/document.xml').async('string');
 assert.ok(Object.keys(zip.files).some(n=>/^word\/media\/.+\.png$/.test(n)));
 assert.ok(xml.indexOf('进入列表')<xml.indexOf('<w:drawing>')&&xml.indexOf('<w:drawing>')<xml.indexOf('核对结果记录'));
 assert.match(xml,/图 1 查看入口/);
 assert.match(xml,/↓/);
 const [html]=await createDocuments(dir,active,[{...request('html'),content:'<p>进入列表</p><img src="report-screenshot:'+id+'" alt="入口">'}]);
 assert.match((await reportFile(dir,job.id,html)).content.toString(),/data:image\/png;base64/);
 await assert.rejects(createDocuments(dir,{...active,sourceEnvironment:'uat'},[req]),/任务、系统或环境/);
 await assert.rejects(createDocuments(dir,{...active,id:'JOB-cross'},[req]),/当前任务/);
 await writeFile(path.join(source,name),Buffer.alloc(png.length));
 await assert.rejects(createDocuments(dir,active,[req]),/integrity/);
});
