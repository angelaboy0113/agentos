import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {boundReportLineage} from '../src/shared/report-followup.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
async function fixture(t) {
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'report-lineage-'));
 t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const current={id:'JOB-current',questionId:'current',chatId:'chat',projectId:'project',originProfile:'app',sourceEnvironment:'prd',senderId:'user'};
 const state={jobs:[current],questions:{},reportDeliveries:{}};
 const store={read:async()=>state};
 async function file(n,derived={}){
  const job={...current,id:'JOB-'+n,questionId:'question-'+n};
  const id='report-'+String(n).padStart(8,'0')+'-1234-4123-8123-123456789abc';
  const bytes=Buffer.from('"编号"\r\n"1"\r\n');
  const item={id,filename:id+'.csv',sha256:hash(bytes),bytes:bytes.length,rowCount:1,complete:true,sourceJobId:job.id};
  const receipt=JSON.stringify({version:1,status:'verified',file:item,coverage:{rowCount:1},...derived});
  item.verificationHash=hash(receipt);
  const output=path.join(directory,'exports',job.id);await fs.mkdir(output,{recursive:true});
  await fs.writeFile(path.join(output,item.filename),bytes);
  await fs.writeFile(path.join(output,id+'.verification.json'),receipt);
  job.reportFiles=[item];state.jobs.push(job);
  state.questions[job.questionId]={id:job.questionId,chatId:'chat',profile:'app',projectId:'project'};
  return {job,item,output};
 }
 const query=await file(1,{requirement:'按提交日期导出',scopeEvidence:'生产环境，类型 0 和 1',readWindow:{earliest:'2026-12-07T06:25:00.000Z',latest:'2026-12-07T06:25:01.000Z'},totals:[{name:'原单金额',total:'50',evidence:'独立基准'}]});
 const renamed=await file(2,{csvArtifact:{sourceFiles:[query.item]}});
 const revised=await file(3,{revision:{sourceJobId:renamed.job.id,sourceFile:renamed.item}});
 const target=state.questions[revised.job.questionId];
 state.questions.current={id:'current',chatId:'chat',profile:'app',projectId:'project',parentQuestionId:target.id};
 target.parentQuestionId=renamed.job.questionId;
 state.questions[renamed.job.questionId].parentQuestionId=query.job.questionId;
 state.reportDeliveries.reply={item:revised.item,sourceJobId:revised.job.id,messageId:'sent',deliveredAt:null};
 const source={kind:'delivered-report',sha256:revised.item.sha256,sourceJobId:revised.job.id,report:revised.item,
  projectId:'project',originProfile:'app',chatId:'chat',questionId:revised.job.questionId,sourceEnvironment:'prd',deliveredAt:null};
 const attachment={id:'delivered-'+revised.job.id+'-'+revised.item.id,source};
 return {query,renamed,revised,directory,store,current,attachment};
}

test('report lineage follows verified rename and revision across task boundaries with exact paging',async t=>{
 const f=await fixture(t);
 const run=paging=>boundReportLineage(f.store,f.current,f.attachment,f.directory,paging);
 const summary=await run({limit:2});
 assert.equal(summary.status,'verified');assert.equal(summary.totalCount,3);assert.equal(summary.nextOffset,2);
 assert(summary.hasQueryEvidence);assert.deepEqual(summary.items.map(x=>x.kind),['revision','csv_artifact']);
 const original=(await run({offset:2,limit:2})).items[0];
 assert.equal(original.scopeEvidence,'生产环境，类型 0 和 1');
 assert.equal(original.verificationHash,f.query.item.verificationHash);
 assert.deepEqual(original.checks,[{name:'原单金额',total:'50',evidence:'独立基准'}]);
 assert.match(original.readWindow.earliest,/06:25/);
});

test('report lineage keeps scope fencing and reports a missing or changed original proof',async t=>{
 const f=await fixture(t);
 await assert.rejects(boundReportLineage(f.store,{...f.current,chatId:'other'},f.attachment,f.directory));
 f.query.job.sourceEnvironment='sit';
 let result=await boundReportLineage(f.store,f.current,f.attachment,f.directory);
 assert.equal(result.status,'partial');assert.equal(result.missingCount,1);assert.equal(result.hasQueryEvidence,false);
 f.query.job.sourceEnvironment='prd';
 await fs.appendFile(path.join(f.query.output,f.query.item.id+'.verification.json'),' ');
 result=await boundReportLineage(f.store,f.current,f.attachment,f.directory);
 assert.equal(result.status,'partial');assert.equal(result.missingCount,1);
 assert(!result.items.some(x=>x.sourceJobId===f.query.job.id));
});
