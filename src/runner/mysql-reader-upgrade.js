import {createHash} from 'node:crypto';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import * as builtin from './mysql-stream.js';

// The deployment owns both paths. Never resolve a module from a job, an
// attachment, a repository being analysed, an environment or a tool argument.
const marker = new URL('./mysql-stream.release.json',import.meta.url);
const entry = new URL('./mysql-stream.js',import.meta.url);
async function localFile(url) {
  const s=await lstat(url);
  if(!s.isFile()||s.isSymbolicLink()||await realpath(url)!==fileURLToPath(url))throw Error('invalid reader path');
  return s;
}
const sha=async()=>createHash('sha256').update(await readFile(entry)).digest('hex');
export async function verifyReaderRelease(){
  await localFile(marker);await localFile(entry);
  const m=JSON.parse(await readFile(marker,'utf8'));
  if(m.protocol!==1||!Number.isSafeInteger(m.revision)||m.revision<1||
      !/^[0-9a-f]{64}$/.test(m.sha256)||m.sha256!==await sha())throw Error('Inconsistent MySQL reader release');
  return m;
}

// Only compatible, strictly newer reader revisions can replace a live scan.
// A code rollout may be in progress. Missing/incomplete metadata never
// interrupts the current reader. Do not cache failed probes across batches.
export function mysqlReaderUpdates(){
  let revision=builtin.mysqlReaderRevision,last;
  return async()=>{
    try{
      const info=await lstat(marker,{bigint:true});
      const stamp=[info.dev,info.ino,info.ctimeNs,info.size].join('/');
      if(stamp===last)return null;
      const m=await verifyReaderRelease();
      if(m.revision<=revision){last=stamp;return null;}
      const url=new URL(entry);url.searchParams.set('release',m.sha256);
      const candidate=await import(url.href);
      if(candidate.mysqlReaderRevision!==m.revision||typeof candidate.streamReader!=='function'||
         (await verifyReaderRelease()).sha256!==m.sha256)return null;
      last=stamp;revision=m.revision;
      return candidate;
    }catch{return null;}
  };
}

// The model turn, lease, issuer, statement and parameters remain in the
// original process. No re-entry into planning, file delivery or writes.
export function createMysqlCollector({session,datasets,mysql,updates=mysqlReaderUpdates(),timeout,checkBindings}){
  let engine=builtin;
  return async (statement,inRefresh)=>{
    checkBindings(statement.params.length);
    const eligible=session.production&&!inRefresh&&datasets.storage&&datasets.maxRows>=5000;
    if(eligible)engine=await updates()??engine;
    for(;;){
      session.signal.throwIfAborted();
      await datasets.check();
      const c=await mysql();
      let reader,replacement;
      const handover=new Error('MySQL reader upgrade');
      const boundary=eligible?async()=>{
        replacement=await updates();
        if(replacement)throw handover;
      }:undefined;
      try{
        reader=engine.streamReader(c,timeout,session.signal);
        return await datasets.collect(statement,(s,p)=>{
          checkBindings(p.length);return c.execute({...s,timeout},p);
        },session.production&&!inRefresh?()=>session.finish():undefined,reader,boundary);
      }catch(error){
        // Iterators and the temporary chunk writer must unwind before the
        // lock is returned. A transport/disk/auth failure is never a signal
        // to rerun the query, even if a new release is available.
        if(reader||error===handover)await session.finish(true);
        if(error!==handover||!replacement)throw error;
        session.signal.throwIfAborted();
        const progress={phase:'upgrading',from:engine.mysqlReaderRevision,to:replacement.mysqlReaderRevision};
        try{await datasets.onProgress(progress);}catch{/* cosmetic */}
        engine=replacement;
        // mysql() will re-enter shared production admission, reauthorize,
        // check grants and create a new transaction and snapshot ID.
      }
    }
  };
}
