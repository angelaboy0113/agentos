import {sequence} from './report-sequence.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createRequire} from 'node:module';
import {lstatSync,mkdirSync,statfsSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as yieldIO,setTimeout as delay} from 'node:timers/promises';
import {getHeapStatistics} from 'node:v8';

// Long-lived state is always in the task store. These anonymous SQLite files
// are disposable indexes. Closing a client (including SIGKILL) releases them.
const storage=new AsyncLocalStorage();
const require=createRequire(import.meta.url);
export const workspace=()=>storage.getStore();
export const external=()=>workspace()?.external===true;
const MiB=1024*1024;
const safeFolder=p=>{if(!lstatSync(p).isDirectory())throw Error('本地计算目录无效');};
const capacity=()=>Object.assign(Error('本地索引临时空间不足，原始分块与已完成的核验记录保留'),{code:'DATASET_CAPACITY'});
const signalClosed=()=>Object.assign(Error('任务已取消'),{code:'ABORT_ERR'});

// This is separate from production-read-slots. Queue only local computation,
// never while holding a remote database connection. A lock is held by the OS.
async function localReservation({dataDir,check,signal},notice){
 if(!dataDir)return;
 const folder=path.join(dataDir,'report-work-slots');
 mkdirSync(folder,{mode:0o700,recursive:true});safeFolder(folder);
 const {DatabaseSync}=require('node:sqlite');
 let notified=false;
 for(;;){
  signal?.throwIfAborted();await check?.();
  for(let i=0;i<2;i++){
   const file=path.join(folder,'local-'+i+'.sqlite');
   const st=lstatSync(file,{throwIfNoEntry:false});
   if(st&&(!st.isFile()||st.nlink!==1))throw Error('本地计算名额文件无效');
   const db=new DatabaseSync(file);
   try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');return db;}
   catch(e){db.close();if(![5,6].includes(e.errcode))throw e;}
  }
  if(!notified){await notice('local-waiting');notified=true;}
  await delay(250,undefined,{signal});
 }
}

export function memoryAllowance(){
 const h=getHeapStatistics();
 return Math.max(0,Math.min(64*MiB,Math.floor((h.heap_size_limit-h.used_heap_size)/8)));
}

class Workspace {
 constructor(opts){
  this.external=opts.external;this.operation=opts.operation;this.check=opts.check;
  this.onProgress=opts.onProgress;this.signal=opts.signal;this.estimatedBytes=opts.estimatedBytes??0;
  this.start=Date.now();this.serial=0;this.readBytes=0;this.readRows=0;this.partitions=0;
  this.committed=0;this.resumed=0;this.peakRssBytes=0;this.peakHeapBytes=0;this.scratchBytes=0;
  this.sources=new Map();this.relationReplays=0;this.relationReuses=0;this.summaryReplays=0;this.summaryReuses=0;this.metadataReuses=0;this.last=0;this.lastCheck=0;this.lastYield=0;
 }
 database(){
  if(!this.db){
   const {DatabaseSync}=require('node:sqlite');
   this.db=new DatabaseSync('');
   this.db.exec('PRAGMA temp_store=FILE; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA mmap_size=0; PRAGMA cache_size=-32768; PRAGMA cache_spill=ON; BEGIN');
  }
  return this.db;
 }
 table(){return 'w'+(++this.serial);}
 async notice(phase){
  const {rss,heapUsed}=process.memoryUsage();
  this.peakRssBytes=Math.max(this.peakRssBytes,rss);this.peakHeapBytes=Math.max(this.peakHeapBytes,heapUsed);
  if(this.db){
   this.scratchBytes=this.db.prepare('PRAGMA page_count').get().page_count*this.db.prepare('PRAGMA page_size').get().page_size;
  }
  this.last=Date.now();
  const event={phase,operation:this.operation,strategy:this.external?'external':'memory',estimatedBytes:this.estimatedBytes,
   readBytes:this.readBytes,rows:this.readRows,pages:this.partitions,committed:this.committed,resumed:this.resumed,elapsedMs:this.last-this.start,
   relationReplays:this.relationReplays,relationReuses:this.relationReuses,summaryReuses:this.summaryReuses,summaryReplays:this.summaryReplays,metadataReuses:this.metadataReuses,
   peakRssBytes:this.peakRssBytes,peakHeapBytes:this.peakHeapBytes,scratchBytes:this.scratchBytes};
  try{await this.onProgress?.(event);}catch{/* A transient display failure is not authority to bypass validation. */}
 }
 async tick(){
  if(this.signal?.aborted)throw this.signal.reason??signalClosed();
  const now=Date.now();
  if(now-this.lastYield>=50){this.lastYield=now;await yieldIO();}
  if(now-this.lastCheck>=1000){this.lastCheck=now;await this.check?.();}
  if(now-this.last>=5000){
   if(this.db){const st=statfsSync(tmpdir());if(st.bavail*st.bsize<16*MiB)throw capacity();}
   await this.notice('local-running');
  }
 }
}

export async function runWorkspace(options,fn){
 if(workspace())return fn();
 const work=new Workspace(options);
 return storage.run(work,async()=>{
  let slot;
  try{
   await work.check?.();
   if(work.external)slot=await localReservation(options,p=>work.notice(p));
   if(work.external)await work.notice('local-starting');
   const result=await fn();
   if(work.external)await work.notice('local-complete');
   return result;
  }catch(error){
   if(work.external)await work.notice('local-interrupted').catch(()=>{});
   if(error.code==='ENOSPC'||error.code==='ERR_SQLITE_ERROR'&&error.errcode===13)throw capacity();
   throw error;
  }finally{try{work.sources.clear();work.db?.close();}finally{slot?.close();}}
 });
}
export const tick=async()=>{await workspace()?.tick();};

// JSON encoding round-trips null, embedded NUL, quotes and lone surrogates.
// Numeric and string keys stay distinct. Only key-sort uses UTF-16 code units.
const encode=k=>k===undefined?'':JSON.stringify(k);
const decode=s=>s===''?undefined:JSON.parse(s);
function sortKey(k){return Buffer.from(String(k),'utf16le').swap16();}
class DiskMap {
 constructor({sortable=false,batch=false}={}){
  const w=workspace(),db=w.database(),t=w.table();this.db=db;this.t=t;this.size=0;this.sortable=sortable;
  db.exec('CREATE TABLE '+t+'(id INTEGER PRIMARY KEY,k TEXT'+(batch?'':' UNIQUE')+',v TEXT'+(sortable?',ord BLOB':'')+')');
  this.batch=batch;
  const insert='INSERT INTO '+t+'(k,v'+(sortable?',ord':'')+') VALUES(?,?'+(sortable?',?':'')+')';
  this.put=db.prepare(insert+(batch?'':' ON CONFLICT(k) DO UPDATE SET v=excluded.v RETURNING id'));
  this.find=db.prepare('SELECT v FROM '+t+' WHERE k=?');
  this.exists=db.prepare('SELECT 1 FROM '+t+' WHERE k=?');
 }
 has(k){return !!this.exists.get(encode(k));}
 set(k,v){
  const key=encode(k),value=encode(v);
  if(this.batch){
   if(this.sortable)this.put.run(key,value,sortKey(k));else this.put.run(key,value);
   this.size++;return this;
  }
  const {id}=this.sortable?this.put.get(key,value,sortKey(k)):this.put.get(key,value);
  this.size=Math.max(this.size,id);
  if(key===this.lastKey)this.lastKey=null;
  return this;
 }
 get(k){
  const name=encode(k);
  if(this.lastKey!==name){const r=this.find.get(name);this.lastValue=r?decode(r.v):undefined;this.lastKey=name;}
  return this.lastValue;
 }
 *entries(){for(const {k,v} of this.db.prepare('SELECT k,v FROM '+this.t+' ORDER BY id').iterate())yield [decode(k),decode(v)];}
 *keys(sorted=false){
  if(sorted&&!this.sortable)throw Error('缺少键序索引');
  for(const {k} of this.db.prepare('SELECT k FROM '+this.t+' ORDER BY '+(sorted?'ord,id':'id')).iterate())yield decode(k);
 }
 *values(){for(const {v} of this.db.prepare('SELECT v FROM '+this.t+' ORDER BY id').iterate())yield decode(v);}
 [Symbol.iterator](){return this.entries();}
 clear(){this.db.exec('DELETE FROM '+this.t);this.size=0;this.lastKey=null;this.lastValue=null;}
}
class DiskSet {
 constructor(opts){this.map=new DiskMap(opts);}
 add(k){this.map.set(k,null);return this;}
 has(k){return this.map.has(k);}
 get size(){return this.map.size;}
 values(){return this.map.keys();}
 keys(){return this.values();}
 [Symbol.iterator](){return this.values();}
 clear(){this.map.clear();}
}

export const rowMap=(options)=>external()?new DiskMap(options):new Map();
// For large immutable maps append in source order. Building the unique
// index once avoids random writes for every UUID while retaining duplicates
// until they can be rejected. Do not read the map before seal().
export function bulkIndex(duplicate,{sortable=false}={}){
 const map=rowMap({batch:true,sortable});
 const disk=map instanceof DiskMap;
 return {map,append(k,v=null){
  if(!disk&&map.has(k))duplicate();
  map.set(k,v);
 },seal(){
  if(disk)makeIndex(map.db,map.t,'k',duplicate);
  return map;
 }};
}
function makeIndex(db,t,columns,duplicate){
 try{db.exec('CREATE '+(duplicate?'UNIQUE ':'')+'INDEX '+t+'lookup ON '+t+'('+columns+')');}
 catch(e){if([19,1555,2067].includes(e.errcode)&&duplicate)duplicate();throw e;}
}
export function bulkKeys(duplicate,options){
 const index=bulkIndex(duplicate,options),map=index.map;
 return {append:index.append,seal(){
  index.seal();
  return {index:map,keys:()=>map.keys(),[Symbol.iterator]:()=>map.keys(),size:map.size,has:k=>map.has(k)};
 }};
}
export function rowSet(values,options){
 if(!external())return new Set(values);
 const set=new DiskSet(options);if(values)for(const v of values)set.add(v);return set;
}
export function orderedKeys(index,sorted){
 if(index instanceof DiskSet)index=index.map;
 if(index.index instanceof DiskMap)index=index.index;
 if(!(index instanceof DiskMap)){const keys=[...index.keys()];return sorted?keys.sort():keys;}
 return sequence(index.size,()=>index.keys(sorted));
}

export function rowList(){
 if(!external())return [];
 const w=workspace(),db=w.database(),t=w.table();db.exec('CREATE TABLE '+t+'(n INTEGER PRIMARY KEY,v TEXT)');
 const insert=db.prepare('INSERT INTO '+t+' VALUES(?,?)'),at=db.prepare('SELECT v FROM '+t+' WHERE n=?');
 const rows=sequence(0,function*(){for(const {v} of db.prepare('SELECT v FROM '+t+' ORDER BY n').iterate())yield decode(v);});
 rows.push=value=>{insert.run(rows.length,encode(value));return ++rows.length;};
 rows.clear=()=>{db.exec('DELETE FROM '+t);rows.length=0;};
 rows.at=n=>decode(at.get(n)?.v??'');
 return rows;
}
export function difference(left,right,previewLimit=3){
 const a=left.index??left.map,b=right.index??right.map;
 if(a instanceof DiskMap&&b instanceof DiskMap&&a.db===b.db){
  const query=' FROM '+a.t+' a WHERE NOT EXISTS(SELECT 1 FROM '+b.t+' b WHERE b.k=a.k)';
  const count=a.db.prepare('SELECT count(*) n'+query).get().n;
  const preview=count&&previewLimit?a.db.prepare('SELECT k'+query+' ORDER BY id LIMIT ?').all(previewLimit).map(x=>decode(x.k)):[];
  return {count,preview};
 }
 const preview=[];let count=0;
 for(const key of left)if(!right.has(key)){count++;if(preview.length<previewLimit)preview.push(key);}
 return {count,preview};
}

// Append-only multimap. One iterator can visit a million matches without
// returning an array per join key. Positions are stable across disjoint keys.
export function rowGroups({rankText=false,batch=false}={}){
 if(!external()){
  const groups=new Map();
  return {
   has:k=>groups.has(k),
   seal(duplicate){if(duplicate)for(const values of groups.values())if(values.length>1)duplicate();},
   append(k,v,pos){if(!groups.has(k))groups.set(k,[]);groups.get(k).push({v,pos});},
   *get(k){
    const items=groups.get(k)??[];
    if(rankText)items.sort((a,b)=>a.v===b.v?0:a.v===null?-1:b.v===null?1:a.v<b.v?-1:1);
    for(const entry of items)yield entry.v;
   },
   *ordered(keys){const hits=[];for(const k of keys)for(const item of groups.get(k)??[])hits.push(item);hits.sort((a,b)=>a.pos-b.pos);for(const hit of hits)yield hit.v;},
   keys:()=>groups.keys(),clear:()=>groups.clear()
  };
 }
 const w=workspace(),db=w.database(),t=w.table();
 db.exec('CREATE TABLE '+t+'(k TEXT,pos INTEGER,v TEXT'+(rankText?',ord BLOB':'')+(batch?')':',PRIMARY KEY(k,pos)) WITHOUT ROWID'));
 if(rankText)db.exec('CREATE INDEX '+t+'ord ON '+t+'(k,ord,pos)');
 const add=db.prepare('INSERT INTO '+t+' VALUES(?,?,?'+(rankText?',?':'')+')');
 const find=db.prepare('SELECT v FROM '+t+' WHERE k=? ORDER BY '+(rankText?'ord,pos':'pos'));
 const exists=db.prepare('SELECT 1 FROM '+t+' WHERE k=? LIMIT 1');
 const sorted=db.prepare('SELECT v FROM '+t+' WHERE k IN (SELECT value FROM json_each(?)) ORDER BY pos');
 return {
  seal(duplicate){if(batch)makeIndex(db,t,duplicate?'k':'k,pos',duplicate);},
  has:k=>!!exists.get(encode(k)),append(k,v,pos){
   if(rankText)add.run(encode(k),pos,encode(v),v===null?null:sortKey(v));
   else add.run(encode(k),pos,encode(v));
  },
  *get(k){for(const {v} of find.iterate(encode(k)))yield decode(v);},
  *ordered(keys){for(const {v} of sorted.iterate(JSON.stringify([...keys].map(encode))))yield decode(v);},
  *keys(){for(const {k} of db.prepare('SELECT DISTINCT k FROM '+t).iterate())yield decode(k);},
  clear(){db.exec('DELETE FROM '+t);}
 };
}


// SQLite's BINARY/NOCASE order is different from localeCompare. Sort keys only
// in bounded runs, then perform a stable merge to retain the historic order.
export async function* localeEntries(map){
 if(!external()){
  yield* [...map].sort(([a],[b])=>a.localeCompare(b));
  return;
 }
 let from=rowList(),to=rowList(),keys=[],bytes=0,runs=[];
 function flush(){
  if(!keys.length)return;
  const start=from.length;
  for(const key of keys.sort((a,b)=>a.localeCompare(b)))from.push(key);
  runs.push([start,from.length]);keys=[];bytes=0;
 }
 for(const key of map.keys()){
  keys.push(key);bytes+=key.length*2;
  if(keys.length>=4096||bytes>=1024*1024){flush();await tick();}
 }
 flush();
 while(runs.length>1){
  const next=[];
  for(let n=0;n<runs.length;n+=2){
   let [i,mid]=runs[n],j=mid;const end=runs[n+1]?.[1]??mid;
   let a=i<mid?from.at(i):null,b=j<end?from.at(j):null;
   const first=to.length;
   while(i<mid||j<end){
    if(j===end||i<mid&&a.localeCompare(b)<=0){to.push(a);a=++i<mid?from.at(i):null;}
    else{to.push(b);b=++j<end?from.at(j):null;}
    if(!(to.length%4096))await tick();
   }
   next.push([first,to.length]);
  }
  from.clear();[from,to]=[to,from];runs=next;
 }
 let n=0;
 for(const key of from){if(!(++n%4096))await tick();yield [key,map.get(key)];}
 from.clear();
}
