import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,mkdir,open,readFile,readdir,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import {datasetHash} from '../shared/dataset-json.js';
import {reportFile} from '../shared/report-files.js';
import {datasetDependencies} from './task-dataset-store.js';
import {hashFile} from '../shared/file-digest.js';

const digest=body=>createHash('sha256').update(body).digest('hex');
const reportId=/^report-[a-f0-9-]{36}$/;
const hash=/^[0-9a-f]{64}$/;
const conflict=()=>Object.assign(new Error('该草稿已定稿；文件、口径或授权范围变化时请重新compose_report，保留旧核验记录'),{code:'REPORT_INPUT'});

// Only controller fields participate. A planner cannot supply a job, path,
// generation, or fingerprint; a renewal can change a lease but not the owner.
export function reportBinding(owner){
 const j=owner.job,generation=j?.reportGeneration??j?.questionGeneration;
 if(!j||!owner.storage||!owner.dataDir||!owner.scope||
    ![j.id,j.questionId,j.chatId,j.senderId,j.originProfile??j.agentProfile,j.projectId].every(v=>typeof v==='string'&&v)||
    !/^[A-Za-z0-9_-]{1,100}$/.test(j.id)||j.withdrawnAt||j.cancelReason||j.closedAt||
    ['cancelling','cancelled','completed'].includes(j.status)||j.reportRecoveryDisabled||
    !Number.isSafeInteger(generation)||generation<0||(j.questionGeneration??generation)!==generation||
    path.resolve(owner.directory)!==path.resolve(owner.dataDir,'exports',j.id))return null;
 return datasetHash([1,j.id,j.questionId,generation,j.originMessageId??null,j.chatId,j.senderId,
  j.originProfile??j.agentProfile,j.projectId,j.requestingProjectId??null,j.sourceEnvironment??null,
  j.analysisSourceSnapshot?.cacheKey??null,owner.originalQuestion,owner.scope,[...owner.datasetScopes].sort(),
  owner.maxRows,owner.snapshotWindowMs]);
}

// Bind every authorized manifest including raw ancestors and independent totals.
// Recovery reads and validates actual chunks, not only the manifest hashes.
export async function sourceFingerprint(owner,roots,{verify=false,verifiedRefs}={}){
 const todo=[...roots],seen=new Set(),items=[];
 while(todo.length){
  const ref=todo.pop();if(seen.has(ref))continue;
  await owner.check();
  const {d,root}=await owner.storage.manifest(ref,false);
  const rows=d.storage?.rowCount??d.data.rows.length;
  if(!Number.isSafeInteger(rows)||rows>owner.maxRows)throw conflict();
  if(verify&&!verifiedRefs?.has(ref))await owner.storage.get(ref,{metadataOnly:true});
  items.push([ref,await hashFile(path.join(root,ref+'.json'))]);
  seen.add(ref);todo.push(...datasetDependencies(d.data));
 }
 return datasetHash(items.sort(([a],[b])=>a<b?-1:a>b?1:0));
}

// Publish without replacing an existing receipt, even if another worker won a
// race. A process crash before link leaves only a non-discoverable scratch file.
export async function writeImmutable(file,body,check){
 const temp=file+'.'+randomUUID()+'.tmp';
 const handle=await open(temp,'wx',0o600);
 try{
  try{await handle.writeFile(body);await handle.sync();}finally{await handle.close();}
  await check();
  try{await link(temp,file);return true;}catch(e){if(e.code==='EEXIST')return false;throw e;}
 }finally{await rm(temp,{force:true});}
}

async function plain(file){
 const st=await lstat(file);
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw conflict();
 return readFile(file);
}

export async function privateSubdir(owner,name,create){
 const base=path.resolve(owner.directory),folder=path.join(base,name);
 if(!(await lstat(base)).isDirectory()||path.dirname(await realpath(base))!==await realpath(path.join(owner.dataDir,'exports')))throw conflict();
 if(create)await mkdir(folder,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 if(!(await lstat(folder)).isDirectory()||path.dirname(await realpath(folder))!==await realpath(base))throw conflict();
 return realpath(folder);
}
function roots(args){return [args.datasetRef,args.populationRef,...args.checks.map(c=>c.referenceRef)];}

export async function publishReceipt(owner,receipt,args){
 const id=receipt.file.id;
 if(!reportId.test(id)||receipt.file.filename!==id+'.csv')throw conflict();
 const binding=reportBinding(owner),check=()=>owner.check();
 const target=path.join(owner.directory,id+'.verification.json');
 let folder;
 if(binding){
  folder=await privateSubdir(owner,'pending-reports',true);
  const refs=roots(args);
  receipt.recovery={version:1,binding,argsHash:datasetHash(args),refs,inputs:await sourceFingerprint(owner,refs)};
 }
 const body=JSON.stringify(receipt),verificationHash=digest(body);
 // Write the intent first. An intent alone cannot restore a file. Recovery
 // requires both the final receipt and a matching, immutable digest.
 const marker=folder&&path.join(folder,id+'.'+verificationHash+'.pending');
 if(marker)await writeImmutable(marker,binding,check);
 const fresh=await writeImmutable(target,body,check);
 await check();
 if(fresh)return {exportFile:{...receipt.file,verificationHash}};
 if(!binding)throw conflict();
 const bytes=await plain(target),prior=JSON.parse(bytes);
 const priorHash=digest(bytes);
 if(priorHash!==verificationHash)await rm(marker,{force:true});
 if(!Number.isFinite(Date.parse(prior.verifiedAt))||
    JSON.stringify({...receipt,verifiedAt:prior.verifiedAt})!==bytes.toString()||
    (await plain(path.join(folder,id+'.'+priorHash+'.pending'))).toString()!==binding)throw conflict();
 return {exportFile:{...receipt.file,verificationHash:priorHash},reused:true};
}

export async function pendingReports(owner){
 await owner.check();
 const binding=reportBinding(owner);
 if(!binding)return [];
 let dir;
 try{dir=await privateSubdir(owner,'pending-reports',false);}
 catch(e){if(e.code==='ENOENT')return [];throw e;}
 const items=[],known=new Set((owner.job.reportFiles??[]).map(x=>x.id));
 for(const name of (await readdir(dir)).sort()){
  const [id,sha,suffix,...extra]=name.split('.');
  if(!reportId.test(id)||!hash.test(sha)||suffix!=='pending'||extra.length||known.has(id))continue;
  await owner.check();
  try{
   if((await plain(path.join(dir,name))).toString()!==binding)continue;
   const bytes=await plain(path.join(owner.directory,id+'.verification.json'));
   if(digest(bytes)!==sha)continue;
   const receipt=JSON.parse(bytes),r=receipt.recovery;
   if(r?.version!==1||r.binding!==binding||!hash.test(r.argsHash)||receipt.file.id!==id||
      !Array.isArray(r.refs)||r.refs[0]!==receipt.datasetRef||r.refs[1]!==receipt.coverage.populationRef)continue;
   const item={...receipt.file,verificationHash:sha};
   await reportFile(owner.dataDir,owner.job.id,item,{includeContent:false});
   if(receipt.deliveredSummary){
    const {checkSummaryParent}=await import('./delivered-summary.js');
    await checkSummaryParent(owner,receipt.deliveredSummary);
   }
   if(await sourceFingerprint(owner,r.refs,{verify:true})!==r.inputs)continue;
   items.push(item);known.add(id);
  }catch(e){
   // Partial, damaged or out-of-scope receipts are not deliverable.
   // Cancellation, expired authority and resource exhaustion must propagate.
   await owner.check();
   if(['ABORT_ERR','DATASET_CAPACITY','ENOSPC','EIO','EMFILE'].includes(e.code))throw e;
  }
 }
 await owner.check();
 return items;
}
