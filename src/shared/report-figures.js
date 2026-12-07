import path from 'node:path';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {realDirectory} from './retention.js';
import {currentUserQuestion} from './user-request-scope.js';

// Control-plane generated manifests only; never accept Runner-supplied filesystem paths.
export async function websiteEvidenceFile(dataDir,jobId,item){
 if(!/^[A-Za-z0-9_-]+$/.test(jobId)||!/^[-a-f0-9]+\.png$/.test(item?.name??'')||!Number.isInteger(item.bytes)||item.bytes<8||item.bytes>10*1024*1024||!/^[a-f0-9]{64}$/.test(item.sha256??''))throw new Error('Invalid website evidence');
 const dir=path.join(dataDir,'website-evidence',jobId);if(!await realDirectory(dir))throw new Error('Invalid evidence directory');
 const file=path.join(dir,item.name),st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.size!==item.bytes)throw new Error('Invalid evidence file');
 const buffer=await readFile(file);if(buffer.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||createHash('sha256').update(buffer).digest('hex')!==item.sha256)throw new Error('Evidence integrity failed');return file;
}

export function reportScreenshotMode(job) {
 const latest=currentUserQuestion(job);
 if(/(?:单独|另发|额外发|另外发).{0,12}(?:截图|screenshot)|(?:separately|also send).{0,24}screenshots?|(?:不要|无需|不用|不做|别做).{0,8}(?:报告|手册|文档)/i.test(latest))return false;
 return !job.prd?.auto&&/(?:操作手册|使用手册|操作指南|操作说明|流程说明|复盘文档|(?:出|做|整理|写|生成|交付|给|附|放进|放在).{0,14}报告|\b(?:report|manual|runbook)\b|(?:生成|输出|制作|整理|交付).{0,14}(?:Word|DOCX|PDF|飞书文档))/i.test(
  latest+'\n'+(job.originalQuestion??''));
}

function scope(job) {
 return {jobId:job.id,questionId:job.questionId??null,projectId:job.projectId,
  profile:job.originProfile??job.agentProfile,sourceEnvironment:job.sourceEnvironment??null};
}
export async function saveReportFigure(dataDir,job,item) {
 const file=await websiteEvidenceFile(dataDir,job.id,item);
 const referenceId=item.name.slice(0,-4);
 await writeFile(file+'.report.json',JSON.stringify({scope:scope(job),item}),{mode:0o600,flag:'wx'});
 return {delivery:'document',referenceId};
}
export async function readReportFigure(dataDir,job,id) {
 if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)||!/^[\w-]+$/.test(job.id))
  throw new Error('无效的报告截图引用');
 const dir=path.join(dataDir,'website-evidence',job.id);
 if(!await realDirectory(dir))throw new Error('报告截图必须来自当前任务');
 const receiptPath=path.join(dir,id+'.png.report.json'),st=await lstat(receiptPath).catch(()=>null);
 if(!st?.isFile()||st.isSymbolicLink())throw new Error('报告截图必须来自当前任务');
 const receipt=JSON.parse(await readFile(receiptPath,'utf8'));
 if(JSON.stringify(receipt.scope)!==JSON.stringify(scope(job))||receipt.item?.name!==id+'.png')
  throw new Error('报告截图的任务、系统或环境不一致');
 const file=await websiteEvidenceFile(dataDir,job.id,receipt.item);
 const bytes=await readFile(file);
 if(createHash('sha256').update(bytes).digest('hex')!==receipt.item.sha256)throw new Error('报告截图校验失败');
 return bytes;
}
