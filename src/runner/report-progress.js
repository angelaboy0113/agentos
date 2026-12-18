import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {link,lstat,open,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {datasetHash} from '../shared/dataset-json.js';
import {reportCsvCell} from '../shared/report-csv-stream.js';
import {hashFile} from '../shared/file-digest.js';
import {workspace,tick} from '../shared/report-workspace.js';
import {readPart} from './report-chunks.js';
import {privateSubdir,sourceFingerprint,writeImmutable} from './report-recovery.js';
import {DatasetCapacityError,rowDigest} from './task-dataset-store.js';

const require=createRequire(import.meta.url);
const sha=text=>createHash('sha256').update(text).digest('hex');
const csvLine=row=>row.map(reportCsvCell).join(',')+'\r\n';
const invalid=()=>{throw Object.assign(Error('已保留的制表分块或顺序未通过校验；原始数据和历史核验记录保留'),{code:'REPORT_INPUT'});};
const info=file=>lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
function name(id,type,n){return id+'.'+type+'-'+String(n).padStart(6,'0')+'.json';}
const validate=(v,k)=>{if(v!==k)invalid();};

// The journal contains only a recipe digest and chunk descriptors. A sealed
// chunk is already in its final storage format; never copy an annual dataset
// to a second checkpoint store. An unpublished draft has no dataset manifest.
export async function writeResumableDraft(owner,recipe,binding,api){
 const {ordered,headers,evaluate,account,attach,readAt,snapshotId}=api;
 const refs=[...recipe.sources.map(s=>s.datasetRef),...(recipe.population?[recipe.population.datasetRef]:[])];
 const inputs=await sourceFingerprint(owner,refs),key=datasetHash(['compose-chunks-v1',binding,inputs,recipe]);
 const directory=await privateSubdir(owner,'report-progress',true);
 const file=path.join(directory,key+'.sqlite'),stat=await info(file);
 if(stat&&(!stat.isFile()||stat.nlink!==1))invalid();
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(file);
 let handle,temp;
 try{
  // Exclusive locking spans commits and is released by the OS after exit.
  db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS job(k TEXT PRIMARY KEY,dataset TEXT,report TEXT,created TEXT); CREATE TABLE IF NOT EXISTS parts(n INTEGER PRIMARY KEY,descriptor TEXT,sha TEXT); COMMIT');
  let state=db.prepare('SELECT * FROM job').get();
  if(!state){
   db.prepare('INSERT INTO job VALUES (?,?,?,?)').run(key,api.datasetRef,api.id,new Date().toISOString());
   state=db.prepare('SELECT * FROM job').get();
  }
  const {dataset:id,report,created}=state;
  if(state.k!==key||!/^dataset-[a-f0-9-]{36}$/.test(id)||!/^report-[a-f0-9-]{36}$/.test(report))invalid();
  const store=owner.storage,root=await privateSubdir(owner,'datasets',false);
  let used=await store.storageUsed(id);
  const check=()=>owner.check();
  const manifest=path.join(root,id+'.json'),target=path.join(owner.directory,report+'.csv');
  const published=!!(await info(manifest));
  const work=workspace();
  const lookup=db.prepare('SELECT * FROM parts WHERE n=?'),seal=db.prepare('INSERT INTO parts VALUES (?,?,?)');
  const parts=[],keyParts=[],digest=createHash('sha256'),canonical=rowDigest(api.empty);
  const keys=ordered[Symbol.iterator]();
  let count=0,csvBytes=0;
  temp=path.join(directory,report+'.partial');
  const stale=await info(temp);
  if(stale){if(!stale.isFile()||stale.nlink>2)invalid();await rm(temp);}
  handle=await open(temp,'wx',0o600);
  async function writeCsv(text){
   const buf=Buffer.from(text);
   await handle.writeFile(buf);digest.update(buf);csvBytes+=buf.length;
  }
  async function writePart(name,text,rows){
   const p=path.join(root,name),bytes=Buffer.byteLength(text),hash=sha(text);
   if(!(await info(p))&&used+bytes>store.maxBytes)throw new DatasetCapacityError('本地数据集容量不足，已完成分块保留');
   if(await writeImmutable(p,text,check))used+=bytes;
   else if(!(await lstat(p)).isFile()||await hashFile(p)!==hash)invalid();
   return {name,bytes,rows,sha256:hash};
  }
  await writeCsv('\uFEFF'+csvLine(headers));
  while(count<ordered.length){
   await tick();await check();
   const n=parts.length,saved=lookup.get(n),rowName=name(id,'rows',n),keyName=name(id,'keys',n);
   let descriptor,block,blockKeys;
   if(saved){
    validate(saved.sha,datasetHash([key,n,saved.descriptor]));
    descriptor=JSON.parse(saved.descriptor);
    validate(descriptor.start,count);validate(descriptor.rows.name,rowName);validate(descriptor.keys.name,keyName);
    block=readPart(root,descriptor.rows);blockKeys=readPart(root,descriptor.keys);
    if(!block.length||block.length!==blockKeys.length||count+block.length>ordered.length)invalid();
    for(const value of blockKeys){
     const next=keys.next();if(next.done||next.value!==value)invalid();
    }
    work.resumed++;
   }else{
    if(published)invalid();
    block=[];blockKeys=[];let bytes=0;
    while(block.length<10000&&count+block.length<ordered.length&&bytes<store.chunkBytes){
     const next=keys.next();
     if(next.done||typeof next.value!=='string'||!next.value)invalid();
     const values=evaluate(next.value);
     const row=Object.fromEntries(headers.map((h,i)=>[h,values[i]]));
     blockKeys.push(next.value);block.push(row);
     bytes+=Buffer.byteLength(JSON.stringify(row))+Buffer.byteLength(JSON.stringify(next.value))+2;
     if(block.length%2048===0)await tick();
    }
    descriptor={start:count,rows:await writePart(rowName,JSON.stringify(block),block.length),
     keys:await writePart(keyName,JSON.stringify(blockKeys),block.length)};
   }
   canonical.add(JSON.stringify(block));
   let out='';
   for(const row of block){
    const values=headers.map(h=>row[h]);
    account(values);out+=csvLine(values);
    if(out.length>=262144){await writeCsv(out);out='';}
   }
   if(out)await writeCsv(out);
   if(!saved){
    await check();
    const text=JSON.stringify(descriptor);
    seal.run(n,text,datasetHash([key,n,text]));
   }
   parts.push(descriptor.rows);keyParts.push(descriptor.keys);
   count+=block.length;work.committed=parts.length;
   if(parts.length<=2||Date.now()-work.last>=5000)await work.notice('local-checkpoint');
  }
  if(!keys.next().done||count!==ordered.length||db.prepare('SELECT count(*) AS n FROM parts').get().n!==parts.length)invalid();
  await handle.sync();await handle.close();handle=null;
  const csv={sha256:digest.digest('hex'),bytes:csvBytes};
  const data=attach(id,report,csv);
  data.reportDraft={...data.reportDraft,keyIndex:{format:'keys-chunks-v1',parts:keyParts,rowCount:count}};
  delete data.reportDraft.keys;
  const full=rowDigest(data);
  for(const p of parts){
   await tick();
   const text=await readFile(path.join(root,p.name),'utf8');
   if(sha(text)!==p.sha256)invalid();
   full.add(text);
  }
  const header={id,scope:store.scope,readAt,snapshotId,createdAt:created,data,dataHash:full.finish(),
    storage:{format:'rows-chunks-v1',rowCount:count,metadataHash:datasetHash(data),parts}};
  const text=JSON.stringify(header);
  if(!published&&used+Buffer.byteLength(text)>store.maxBytes)throw new DatasetCapacityError('本地数据集容量不足，已完成分块保留');
  validate(await sourceFingerprint(owner,refs),inputs);
  await check();
  try{await link(temp,target);}catch(e){if(e.code!=='EEXIST')throw e;}
  if(!(await lstat(target)).isFile()||await hashFile(target)!==csv.sha256)invalid();
  if(!await writeImmutable(manifest,text,check)&&(!(await lstat(manifest)).isFile()||await hashFile(manifest)!==sha(text)))invalid();
  await check();
  // Subsequent explicit edits get a fresh draft. Retain immutable final files.
  db.exec('BEGIN EXCLUSIVE; DELETE FROM parts; DELETE FROM job; COMMIT');
  return {id,report,csv,dataHash:canonical.finish(),resumed:work.resumed};
 }catch(error){
  if([5,6].includes(error.errcode))throw Object.assign(Error('同一报表正在接续，未启动第二次生成'),{code:'REPORT_INPUT'});
  throw error;
 }finally{
  try{await handle?.close();if(temp)await rm(temp,{force:true});}finally{db.close();}
 }
}
