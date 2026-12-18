import {openSync,closeSync,readSync,fstatSync,lstatSync,realpathSync,readFileSync} from 'node:fs';
import {open,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {isSequence,sequence} from '../shared/report-sequence.js';
import {workspace} from '../shared/report-workspace.js';

const digest=b=>createHash('sha256').update(b).digest('hex');
const invalid=()=>{throw Error('分块行数、路径或摘要校验失败');};
const BLOCK=1_048_576;
function record(part){
 const w=workspace();if(w){w.readBytes+=part.bytes;w.readRows+=part.rows;w.partitions++;}
}
export function readPart(root,part){
 const file=path.join(root,part.name),s=lstatSync(file);
 if(!s.isFile()||s.size!==part.bytes||realpathSync(file)!==file)invalid();
 const text=readFileSync(file,'utf8');
 if(digest(text)!==part.sha256)invalid();
 const batch=JSON.parse(text);
 if(!Array.isArray(batch)||batch.length!==part.rows)invalid();
 record(part);return batch;
}
export function blockSequence(root,storage){
 return sequence(storage.rowCount,function*(){
  let n=0;
  for(const part of storage.parts){const rows=readPart(root,part);n+=rows.length;yield* rows;}
  if(n!==storage.rowCount)invalid();
 });
}
export function draftKeys(id,draft,root){
 if(!draft)invalid();
 if(!draft.keyIndex){
  if(!Array.isArray(draft.keys)&&!isSequence(draft.keys))invalid();
  return draft.keys;
 }
 const index=draft.keyIndex;
 if(draft.keys!==undefined||index.format!=='keys-chunks-v1'||!Array.isArray(index.parts)||!Number.isSafeInteger(index.rowCount)||index.rowCount<0||index.rowCount!==draft.file?.rowCount)invalid();
 let rows=0;
 for(const [n,p] of index.parts.entries()){
  if(p.name!==keyName(id,n)||!Number.isSafeInteger(p.rows)||p.rows<=0||!Number.isSafeInteger(p.bytes)||p.bytes<2||!/^[a-f0-9]{64}$/.test(p.sha256))invalid();
  rows+=p.rows;
 }
 if(rows!==index.rowCount)invalid();
 return blockSequence(realpathSync(root),index);
}
const keyName=(id,n)=>id+'.keys-'+String(n).padStart(6,'0')+'.json';
export async function saveKeys(root,id,keys,{created,charge,chunkBytes,check}){
 const parts=[];let pending=[],size=2,count=0;
 const flush=async()=>{
  if(!pending.length)return;
  await check?.();
  const name=keyName(id,parts.length),file=path.join(root,name),text='['+pending.join(',')+']';
  const bytes=Buffer.byteLength(text);
  charge(bytes);
  const handle=await open(file,'wx',0o600);created.push(file);
  try{await handle.writeFile(text);}finally{await handle.close();}
  parts.push({name,bytes,rows:pending.length,sha256:digest(text)});
  count+=pending.length;pending=[];size=2;
 };
 for(const key of keys){
  if(typeof key!=='string'||!key)invalid();
  const value=JSON.stringify(key),bytes=Buffer.byteLength(value)+1;
  if(pending.length&&(pending.length>=10000||size+bytes>chunkBytes))await flush();
  pending.push(value);size+=bytes;
 }
 await flush();if(count!==keys.length)invalid();
 return {format:'keys-chunks-v1',rowCount:count,parts};
}

// The old manifest wrote a single very large flat array of JSON strings.
// Split only on unquoted delimiters, preserving escaped quotes, \\ and UTF-8.
// Both legacy hashes are still checked using the original JSON representation.
function slice(fd,offset,length){
 const b=Buffer.allocUnsafe(length);
 for(let n=0;n<length;){const got=readSync(fd,b,n,length-n,offset+n);if(!got)invalid();n+=got;}
 return b;
}
function legacyBlocks(fd,start,size){
 const parts=[];let quoted=false,escaped=false,from=start,rows=0;
 for(let offset=start;offset<size;){
  const bytes=slice(fd,offset,Math.min(BLOCK,size-offset));
  for(let i=0;i<bytes.length;i++){
   const ch=bytes[i];
   if(escaped){escaped=false;continue;}
   if(quoted&&ch===92){escaped=true;continue;}
   if(ch===34){quoted=!quoted;continue;}
   if(quoted||ch!==44&&ch!==93)continue;
   const n=offset+i-from;
   if(ch===44&&n<BLOCK)continue;
   if(n){
    const block=slice(fd,from,n),values=JSON.parse('['+block.toString('utf8')+']');
    if(!values.length||values.some(v=>typeof v!=='string'))invalid();
    parts.push({from,n,hash:digest(block)});rows+=values.length;
   }else if(ch===44||parts.length)invalid();
   from=offset+i+1;
   if(ch===93)return {parts,rows,end:from};
  }
  offset+=bytes.length;
 }
 invalid();
}
export async function readManifest(file,st){
 if(st.size<4*BLOCK)return JSON.parse(await readFile(file,'utf8'));
 const fd=openSync(file,'r');
 try{
  const prefix=slice(fd,0,BLOCK),marker=Buffer.from('"keys":[');
  const draft=prefix.indexOf('"reportDraft":{'),index=draft<0?-1:prefix.indexOf(marker,draft);
  if(index<0)return JSON.parse(await readFile(file,'utf8'));
  const start=index+marker.length,{parts,rows,end}=legacyBlocks(fd,start,st.size);
  const d=JSON.parse(prefix.subarray(0,start).toString('utf8')+']'+slice(fd,end,st.size-end).toString('utf8'));
  if(!Array.isArray(d.data?.reportDraft?.keys)||d.data.reportDraft.keys.length)invalid();
  d.data.reportDraft.keys=sequence(rows,function*(){
   if(!lstatSync(file).isFile())invalid();
   const handle=openSync(file,'r');
   try{
    const real=fstatSync(handle);if(real.ino!==st.ino||real.dev!==st.dev||real.size!==st.size)invalid();
    for(const part of parts){
     const buf=slice(handle,part.from,part.n);
     if(digest(buf)!==part.hash)invalid();
     yield* JSON.parse('['+buf.toString('utf8')+']');
    }
   }finally{closeSync(handle);}
  });
  return d;
 }finally{closeSync(fd);}
}
