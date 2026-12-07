import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDocuments,documentDirectory} from '../src/shared/document-artifacts.js';
import {prepareArtifactWorkspace} from '../src/shared/artifact-workspace.js';
import {encodeReportCsv} from '../src/shared/report-revision.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {validateNewCsvArtifact} from '../src/shared/verified-csv-artifact.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
const job={id:'target',projectId:'one',chatId:'chat',originProfile:'bot',sourceEnvironment:'prd',tabularDelivery:true};
async function source(dir,jobId,headers,rows){
 const output=await documentDirectory(dir,jobId),id='report-'+randomUUID(),filename=id+'.csv',bytes=encodeReportCsv(headers,rows);
 const item={id,filename,sourceJobId:jobId,rowCount:rows.length,bytes:bytes.length,sha256:sha(bytes),complete:true};
 const receipt=JSON.stringify({version:1,status:'verified',file:item,coverage:{rowCount:item.rowCount}});
 await writeFile(path.join(output,filename),bytes);
 await writeFile(path.join(output,id+'.verification.json'),receipt);
 return {...item,verificationHash:sha(receipt)};
}

test('business CSV artifact replays matching rows from different bound sources and verifies grouped actual content',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-artifact-csv-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const a=await source(dir,'parent',['ID','Value'],[['0001','A'],['0001','B'],['0002','X']]);
 const b=await source(dir,'target',['Code','Name'],[['0001','B'],['0003','C']]);
 const input={...job,reportFiles:[b],attachments:[{id:'delivered-verified-parent',source:{kind:'delivered-report',sourceJobId:'parent',report:a,sha256:a.sha256,projectId:job.projectId,chatId:job.chatId,originProfile:job.originProfile,sourceEnvironment:job.sourceEnvironment}}]};
 const {directory}=await prepareArtifactWorkspace(dir,job.id);
 const spec={artifactFile:'grouped.csv',headers:['Identifier','Name'],sources:[
  {fileId:'delivered-verified-parent',filters:[{column:'Value',values:['A','B']}],columns:[{from:'ID'},{from:'Value'}]},
  {fileId:b.id,filters:[{column:'Name',values:['B','C']}],columns:[{from:'Code'},{from:'Name'}]}
 ],group:{keys:['Identifier'],collect:'Name',label:'Values',separator:'；'}};
 const request={format:'csv',title:'Grouped data',purpose:'Filter approved sources',content:JSON.stringify(spec)};
 const working=path.join(directory,spec.artifactFile);
 await writeFile(working,encodeReportCsv(['Identifier','Values'],[['0001','A；B']]));
 await assert.rejects(createDocuments(dir,input,[request]),/实际CSV/);
 await writeFile(working,encodeReportCsv(['Identifier','Values'],[['0001','A；B'],['0003','C']]));
 await assert.rejects(createDocuments(dir,{...input,sourceEnvironment:'sit'},[request]),/CSV来源/);
 const [file]=await createDocuments(dir,input,[request]);
 await validateNewCsvArtifact(dir,input,file);
 const duplicate={...spec,sources:[spec.sources[0],{...spec.sources[0],fileId:a.id}]};
 await assert.rejects(createDocuments(dir,input,[{...request,content:JSON.stringify(duplicate)}]),/不重复/);
 await assert.rejects(createDocuments(dir,{...input,chatId:'other'},[request]),/CSV来源/);

 await assert.rejects(validateNewCsvArtifact(dir,{...input,attachments:[]},file),/CSV来源/);
 const view={...job,reportFiles:[file]};
 assert.equal((await inspectReport(dir,view,{fileId:file.id})).calculationAudit.checkedRows,2);
 const rows=await inspectReport(dir,view,{fileId:file.id,section:'rows',limit:1,columns:['Identifier']});
 assert.deepEqual(rows.items[0].values,['0001']);
 assert.equal(rows.nextOffset,1);
 await rm(working);
 assert.equal((await inspectReport(dir,view,{fileId:file.id})).status,'verified');
 await assert.rejects(createDocuments(dir,input,[{...request,content:{artifactFile:'old.csv',sourceFile:null}}]),error=>error.code==='DOCUMENT_INPUT'&&/业务CSV/.test(error.message)&&!/XLSX/.test(error.message));
});

test('terminal source event accepts a newly verified CSV and still rejects a missing handoff or changed digest',async t=>{
 const {createControlPlane}=await import('../src/control-plane/server.js');
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-terminal-csv-'));
 let app;
 t.after(async()=>{
  if(app){await app.conversations.stop();app.server.closeAllConnections();await new Promise(r=>app.server.close(r));}
  await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100});
 });
 const original=await source(dir,job.id,['编号','状态'],[['001','已核验']]);
 const lease={id:'lease',runnerId:'runner'};
 const j={...job,taskIntent:'analysis',status:'running',stage:'developer',lease,events:[],context:[],reportFiles:[original]};
 const {directory}=await prepareArtifactWorkspace(dir,j.id);
 await writeFile(path.join(directory,'out.csv'),encodeReportCsv(['编号'],[['001']]));
 const [file]=await createDocuments(dir,j,[{format:'csv',title:'已核验清单',purpose:'保留编号',content:JSON.stringify({artifactFile:'out.csv',headers:['编号'],sources:[{fileId:original.id,filters:[],columns:[{from:'编号'}]}]})}]);
 app=await createControlPlane({dataDir:dir,storeFile:path.join(dir,'state.json'),runnerToken:'synthetic-runner',projects:{projects:{one:{}},chatProjectMap:{}},agents:{agents:{}},feishuClient:{enabled:false},conversationModel:false});
 await app.store.transact(s=>s.jobs.push(j));
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const url='http://127.0.0.1:'+app.server.address().port+'/api/v1/jobs/'+j.id+'/events';
 const result={outcome:'ready',summary:'已核验编号',finalMessage:'已核验编号',handoffGate:{passed:true},exportFiles:[file]};
 const post=value=>fetch(url,{method:'POST',headers:{authorization:'Bearer synthetic-runner','content-type':'application/json'},body:JSON.stringify({type:'completed',leaseId:lease.id,runnerId:lease.runnerId,result:value})});
 assert.notEqual((await post({...result,handoffGate:{passed:false}})).status,200);
 assert.notEqual((await post({...result,exportFiles:[{...file,sha256:'a'.repeat(64)}]})).status,200);
 const done=await post(result);
 assert.equal(done.status,200,await done.text());
 const stored=await app.store.getJob(j.id);
 assert(stored.reportFiles.some(x=>x.id===file.id&&x.sha256===file.sha256));
});

test('CSV detail expansion replays aligned lists, original order and only-first-row amounts',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'aos-csv-expand-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const headers=['批次','位置列表','负责人列表','预算'],data=[['B-02','002;001','李;赵','12.30'],['B-01','010','王','-0.1']];
 const a=await source(dir,job.id,headers,data);
 const input={...job,reportFiles:[a]},working=await prepareArtifactWorkspace(dir,job.id);
 const output=['批次','位置','负责人','预算金额'];
 const spec={artifactFile:'detail.csv',headers:output,sources:[{fileId:a.id,filters:[],columns:[{from:'批次'},{item:'位置列表'},{item:'负责人列表'},{first:'预算'}],
  expand:{lists:[{column:'位置列表',separator:';'},{column:'负责人列表',separator:';'}],parentKey:['批次'],rowKey:['批次','位置'],checkTotals:['预算金额']}}]};
 const request={format:'csv',title:'巡检位点明细',purpose:'展开巡检地点并保留每批首行预算',content:JSON.stringify(spec)};
 const actual=[['B-02','002','李','12.30'],['B-02','001','赵',''],['B-01','010','王','-0.1']];
 const name=path.join(working.directory,'detail.csv');
 await writeFile(name,encodeReportCsv(output,[actual[1],actual[0],actual[2]]));
 await assert.rejects(createDocuments(dir,input,[request]),/行序/);
 await writeFile(name,encodeReportCsv(output,[actual[0],[...actual[1].slice(0,3),'12.30'],actual[2]]));
 await assert.rejects(createDocuments(dir,input,[request]),/实际CSV/);
 await writeFile(name,encodeReportCsv(output,actual));
 const [report]=await createDocuments(dir,input,[request]);
 await validateNewCsvArtifact(dir,input,report);
 const review=await inspectReport(dir,{...job,reportFiles:[report]},{fileId:report.id});
 assert.deepEqual(review.calculationAudit.expansion,{parentCount:2,detailCount:3,rowKey:['批次','位置'],totals:[{column:'预算金额',total:'12.2'}]});
 assert.equal(review.calculationAudit.checkedRows,3);
 for(const [list,people,pattern] of [['001;001','李;赵',/组合键/],['001;','李;赵',/空明细/],['001;002','李',/行数不一致/]]){
  const bad=await source(dir,job.id,headers,[['B-02',list,people,'7']]);
  const badSpec={...spec,sources:[{...spec.sources[0],fileId:bad.id}]};
  await assert.rejects(createDocuments(dir,{...job,reportFiles:[bad]},[{...request,content:JSON.stringify(badSpec)}]),pattern);
 }
});
