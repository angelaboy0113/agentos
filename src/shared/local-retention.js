// Retire local products separately from history. No database, API or remote deletion.
import fs from 'node:fs/promises';
import {lstatSync, readFileSync, realpathSync, renameSync, existsSync} from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {atomicJson,acquire,signature} from './maintenance-backups.js';
import {exportCandidates,realDirectory} from './retention.js';
export {exportCandidates};

const HOUR=3600000;
const jobPattern=/^JOB-\d{14}-[a-f0-9]{6}$/;
const backupPattern=/^before-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;
const receiptPattern=/^deployment(?:-[\w.-]+)?\.json$/;
const exportDirs=new Set(['datasets','working','tool-results','source-metadata','source-references']);
const reportPattern=/^report-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?:\.(?:verification|preview))?\.[a-z0-9]{1,12}$/;
function generated(entry){
 const name=entry.name;
 if(entry.isDirectory())return exportDirs.has(name)||/^office-preview-[A-Za-z0-9]{6}$/.test(name);
 return entry.isFile()&&(name==='.DS_Store'||reportPattern.test(name)||/^source-evidence-[a-f0-9]{64}\.json$/.test(name));
}
const backupFiles=new Set(['agentos.json','agentos.json.gz','instance.local.json','memory.json',
 'group-relay.local.json','preview.sqlite','card-updates.paused','codex-conversations.json',
 'meeting-pilot.local.json','environments.local.json','projects.local.json','maintenance-cleanup.local.json']);
const backupDirs=new Set(['app-config','runtime-secure','runtime-config']);
const hash=raw=>createHash('sha256').update(raw).digest('hex');
const within=(root,p)=>p===root||p.startsWith(root+path.sep);
const owned=s=>process.getuid&&s.uid===process.getuid();
const evidenceName=id=>hash(id)+'.json';
const nullable=err=>{if(err.code!=='ENOENT')throw err;return null;};

export function retentionSettings(registry){
 if(registry?.enabled!==true||registry.localRetention==null)return null;
 const {exportDays,releaseHours}=registry.localRetention;
 if(!Number.isInteger(exportDays)||exportDays<1||exportDays>3650||
    !Number.isInteger(releaseHours)||releaseHours<24||releaseHours>87600)
  throw Error('MAINTENANCE_LOCAL_PERIOD');
 return {exportDays,releaseHours};
}

async function readSmall(file){
 const info=await fs.lstat(file).catch(nullable);
 if(!info)return null;
 if(!owned(info)||!info.isFile()||info.nlink!==1||info.size>4194304||await fs.realpath(file)!==file)
  throw Error('MAINTENANCE_LOCAL_RECORD');
 const raw=await fs.readFile(file);
 return {raw,info,file,object:JSON.parse(raw)};
}
function unchanged(record){
 try{
  const s=lstatSync(record.file);
  return s.isFile()&&s.nlink===1&&signature(s)===signature(record.info)&&
   realpathSync(record.file)===record.file&&readFileSync(record.file).equals(record.raw);
 }catch{return false;}
}

export async function expiredExport(dataDir,jobId){
 if(!jobPattern.test(jobId))return false;
 try{
  const f=await readSmall(path.join(dataDir,'expired-exports',evidenceName(jobId)));
  return f?.object.jobId===jobId&&f.object.removed===true&&
    !await fs.lstat(path.join(dataDir,'exports',jobId)).catch(nullable);
 }catch{return false;}
}

// One process inventory, not an lsof tree walk per file. A failed or truncated
// inventory must not be mistaken for an empty set. Null delimiters preserve spaces.
async function openPaths(){
 if(!process.getuid)throw Error('MAINTENANCE_OPEN_CHECK');
 const {stdout,stderr}=await promisify(execFile)('/usr/sbin/lsof',
  ['-nP','-F0n','-u',String(process.getuid())],{maxBuffer:32*1024*1024});
 const names=stdout.split('\0').map(s=>s.replace(/^\n/,'')).filter(s=>s.startsWith('n/'));
 if(stderr||!names.length)throw Error('MAINTENANCE_OPEN_CHECK');
 return new Set(names.map(s=>s.slice(1)));
}
function busy(context){
 return {busyJobs:new Set([...(context.reports?.workers?.keys()??[])].map(k=>k.split(':')[0])),
  busyCards:new Set(context.cards?.workers?.keys()??[])};
}
async function inventory(folder,kind,cutoff){
 if(!await realDirectory(folder))return null;
 const top=await fs.lstat(folder);
 const digest=createHash('sha256');
 let bytes=0,files=0,state=false;
 async function walk(p){
  const s=await fs.lstat(p);
  if(!owned(s)||s.dev!==top.dev||s.isSymbolicLink()||s.mtimeMs>=cutoff||s.birthtimeMs>=cutoff)return false;
  // A rename changes the root ctime. All descendants must be unchanged.
  const rel=path.relative(folder,p);
  digest.update(JSON.stringify([rel,rel?signature(s):[s.dev,s.ino,s.mtimeMs]]));
  if(s.isFile()){
   if(s.nlink!==1)return false;
   if(rel==='agentos.json'||rel==='agentos.json.gz')state=s.size>0;
   files++;bytes+=s.size;return true;
  }
  if(!s.isDirectory())return false;
  for(const entry of (await fs.readdir(p,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
   const name=entry.name;
   if(name==='.git'||entry.isSymbolicLink())return false;
   if(!rel&&kind==='exports'&&!generated(entry))return false;
   if(!rel&&kind==='backups'&&name!=='.DS_Store'&&
     !(entry.isDirectory()?backupDirs:backupFiles).has(name))return false;
   if(!await walk(path.join(p,name)))return false;
  }
  return true;
 }
 if(!await walk(folder)||kind==='backups'&&!state)return null;
 return {bytes,files,digest:digest.digest('hex'),stamp:signature(top)};
}

async function findReleases(root,now){
 const found=[];
 // Only deployment receipts in a run directory or its release/ subdirectory.
 // Do not recurse through historical snapshots or interpret instructions in them.
 async function inspect(dir){
  if(!await realDirectory(dir))return;
  for(const entry of await fs.readdir(dir,{withFileTypes:true})){
   if(!entry.isFile()||!receiptPattern.test(entry.name))continue;
   try{
    const manifest=await readSmall(path.join(dir,entry.name)),r=manifest.object;
    const time=Date.parse(r.time);
    if(!Number.isFinite(time)||time>now||!(/^[a-f0-9]{40}$/.test(r.commit))||
       typeof r.backup!=='string'||r.ok===false||r.success===false)continue;
    const name=path.basename(r.backup);
    if(!backupPattern.test(name)||path.join(dir,name)!==r.backup||
        !await realDirectory(r.backup))continue;
    const created=Date.parse(name.slice(7).replace(/T(\d\d)-(\d\d)-(\d\d)-/,'T$1:$2:$3.'));
    if(!Number.isFinite(created)||created>time||time-created>24*HOUR)continue;
    const accepted=await readSmall(path.join(dir,'accept.json'));
    const a=accepted?.object;
    const healthy=a?.commit===r.commit&&a?.ok!==false&&a?.serviceHealthy!==false&&a?.verifiedHealth!==false&&
     (a?.serviceHealthy===true||a?.verifiedHealth===true)&&
     Date.parse(a.time)>=time&&Date.parse(a.time)<=now;
    const inputs=await Promise.all(['agentos.json','agentos.json.gz'].map(async name=>{
     const file=path.join(r.backup,name);
     const info=await fs.lstat(file).catch(nullable);
     return info&&owned(info)&&info.isFile()&&info.nlink===1&&info.size>0?{file,stamp:signature(info)}:null;
    }));
    const state=inputs.find(Boolean);
    if(healthy&&state)found.push({dir:r.backup,manifest,accepted,healthy,state,time,commit:r.commit});
   }catch{ /* Missing or ambiguous evidence never grants deletion. */ }
  }
 }
 for(const entry of await fs.readdir(root,{withFileTypes:true})){
  if(!entry.isDirectory()||entry.name.startsWith('.')||entry.name==='backup-maintenance-runs')continue;
  const dir=path.join(root,entry.name);
  await inspect(dir);await inspect(path.join(dir,'release'));
 }
 return found.sort((a,b)=>b.time-a.time);
}

function referencedBackups(state,candidates,aliases){
 const protectedDirs=new Set();
 if(!candidates.length)return protectedDirs;
 const targets=candidates.map(({dir})=>[dir,[dir,...aliases.map(a=>dir.replace(a.current,a.previous))]]);
 function visit(x){
  if(typeof x==='string'){
   if(x.includes('before-'))for(const [dir,names] of targets)if(names.some(n=>x.includes(n)))protectedDirs.add(dir);
  }else if(x&&typeof x==='object')for(const y of Object.values(x))visit(y);
 }
 visit(state);return protectedDirs;
}
function stableDirectory(item){
 try{
  return realpathSync(item.dir)===item.dir&&signature(lstatSync(item.dir))===item.stamp;
 }catch{return false;}
}
function protection(c,anchors){
 if(!Array.isArray(c.checkpoints)||!Array.isArray(c.pins)||!Array.isArray(anchors))throw Error('MAINTENANCE_PINS');
 const pins=[...c.pins,...anchors,...c.checkpoints.flatMap(b=>[b.path,b.proof?.path].filter(Boolean))];
 if(pins.some(p=>typeof p!=='string'||!path.isAbsolute(p)||path.resolve(p)!==p))throw Error('MAINTENANCE_PINS');
 return dir=>pins.some(p=>within(dir,p)||within(p,dir));
}
async function privateDir(p){
 await fs.mkdir(p,{recursive:true,mode:0o700});
 const st=await fs.lstat(p);
 if(!owned(st)||!await realDirectory(p)||st.mode&0o077)throw Error('MAINTENANCE_LOCAL_DIRECTORY');
}


// The service's existing maintenance tick is the only scheduler. The separate
// eligibility decision avoids one unrelated failed notification blocking cleanup.
export class LocalRetention {
 constructor(context,{now=Date.now,openFiles=openPaths}={}){
  this.context=context;this.now=now;this.openFiles=openFiles;this.next=0;
 }
 async stop(){this.closed=true;await this.running?.catch(()=>{});}
 async tick({force=false,apply=true}={}){
  if(this.closed||this.running||(!force&&this.now()<this.next))return {deferred:true};
  this.running=this.collect(apply);
  try{
   const result=await this.running;
   if(apply){
    this.lastRun=result;
    this.next=this.now()+(result.enabled&&!result.deferred?HOUR:60000);
   }
   return result;
  }catch(e){
   this.lastRun={at:new Date(this.now()).toISOString(),ok:false,code:'LOCAL_RETENTION_FAILED'};
   this.next=this.now()+60000;throw e;
  }finally{this.running=null;}
 }
 async collect(apply){
  const c=this.context,{runtimeDir:runtime,dataDir:data}=c.config;
  if(!runtime)return {enabled:false};
  const file=path.join(runtime,'maintenance-cleanup.local.json');
  const record=await readSmall(file);
  const cfg=record?.object,settings=retentionSettings(cfg);
  if(!settings)return {enabled:false};
  const now=this.now(),root=path.join(runtime,'migration');
  const exportRoot=path.join(data,'exports'),admin=path.join(runtime,'maintenance-backups');
  const anchors=path.join(admin,'anchor-pins.json');
  if(record.info.mode&0o077||cfg.version!==1||cfg.managedRoot!==root||
     !await realDirectory(runtime)||!await realDirectory(root)||!await realDirectory(data)||
     data!==path.join(runtime,'data')||!c.store?.inspectExclusive)throw Error('MAINTENANCE_LOCAL_ROOT');
  const pinRecord=await readSmall(anchors);
  const pinned=protection(cfg,pinRecord?pinRecord.object:[]);
  const cutoff=now-settings.exportDays*24*HOUR,releaseCutoff=now-settings.releaseHours*HOUR;
  const result={at:new Date(now).toISOString(),ok:true,enabled:true,apply,...settings,
    exports:0,backups:0,logicalBytes:0,skipped:0,failures:0};
  const stable=()=>!this.closed&&unchanged(record)&&
    (pinRecord?unchanged(pinRecord):!existsSync(anchors));
  const plan=[];
  const add=async item=>{
   const checked=await inventory(item.dir,item.kind,item.cutoff).catch(()=>null);
   if(!checked){result.skipped++;return;}
   plan.push({...item,...checked});
  };
  if(await realDirectory(exportRoot)){
   const available=(await fs.readdir(exportRoot)).filter(name=>jobPattern.test(name));
   const candidates=available.length?await c.store.inspectExclusive(s=>exportCandidates(s,cutoff,busy(c))):new Set();
   for(const name of available){
    if(this.closed)return {...result,deferred:true};
    if(!candidates.has(name))continue;
    await add({dir:path.join(exportRoot,name),id:name,kind:'exports',cutoff});
   }
  }
  const releases=await findReleases(root,now);
  const latest=releases.find(r=>r.healthy);
  if(latest){
   for(const r of releases){
    if(this.closed)return {...result,deferred:true};
    if(r.time>=releaseCutoff||r.time>=latest.time||r.commit===latest.commit||pinned(r.dir)||
       releases.filter(b=>b.dir===r.dir).length!==1)continue;
    await add({dir:r.dir,id:path.relative(root,r.dir),kind:'backups',cutoff:releaseCutoff,proof:r.manifest,accepted:r.accepted});
   }
  }
  if(!plan.length)return result;
  let unlock;
  const auditRoot=path.join(admin,'local-expiry');
  const batch=randomUUID();
  try{
   if(apply){
    unlock=await acquire(root);
    if(!unlock)return {...result,deferred:true};
    await privateDir(admin);await privateDir(auditRoot);
    await privateDir(path.join(data,'expired-exports'));
   }
   const pending=path.join(auditRoot,batch+'.json');
   const stage=path.join(auditRoot,batch);
   const items=plan.map(({id,kind,stamp,digest,bytes,files})=>({id,kind,stamp,digest,bytes,files}));
   if(apply){
    await privateDir(stage);
    await atomicJson(pending,{batch,at:result.at,status:'planned',items});
   }
   const open=await this.openFiles();
   const eligible=plan.filter(p=>![...open].some(f=>within(p.dir,f)));
   result.skipped+=plan.length-eligible.length;
   const moves=[];
   // Re-evaluate under the owner after asynchronous disk I/O. Only rename
   // while holding the writer. Hashing and recursive removal happen outside.
   await c.store.inspectExclusive(s=>{
    if(!stable()){result.deferred=true;return;}
    const fresh=eligible.some(x=>x.kind==='exports')?exportCandidates(s,cutoff,busy(c)):new Set();
    const pinnedByState=referencedBackups(s,eligible.filter(x=>x.kind==='backups'),cfg.referenceAliases??[]);
    const known=latest&&unchanged(latest.manifest)&&unchanged(latest.accepted)&&
     realpathSync(latest.dir)===latest.dir&&signature(lstatSync(latest.state.file))===latest.state.stamp;
    if(apply&&realpathSync(stage)!==stage)throw Error('MAINTENANCE_LOCAL_DIRECTORY');
    for(const item of eligible){
     if(!stableDirectory(item)||(item.kind==='exports'?!fresh.has(item.id):
        !known||pinnedByState.has(item.dir)||!unchanged(item.proof)||!unchanged(item.accepted))){
      result.skipped++;continue;
     }
     const destination=path.join(stage,evidenceName(item.id));
     if(apply){
      try{renameSync(item.dir,destination);}catch{result.failures++;continue;}
     }
     moves.push({...item,destination});
    }
   });
   const details=[];
   for(const item of moves){
    const {id,kind,destination,bytes,digest}=item;
    if(apply){
     try{
      const final=await inventory(destination,kind,item.cutoff);
      if(final?.digest!==digest){
       if(existsSync(item.dir)||realpathSync(path.dirname(item.dir))!==path.dirname(item.dir))
        throw Error('MAINTENANCE_LOCAL_REVIEW');
       renameSync(destination,item.dir);
       result.skipped++;details.push({id,kind,status:'changed'});continue;
      }
      await fs.rm(destination,{recursive:true});
      if(kind==='exports')await atomicJson(path.join(data,'expired-exports',evidenceName(id)),
       {jobId:id,removed:true,at:result.at,bytes});
      details.push({id,kind,status:'removed',bytes});
     }catch{result.failures++;details.push({id,kind,status:'review'});continue;}
    }
    result[kind]++;result.logicalBytes+=bytes;
   }
   if(result.failures)result.ok=false;
   if(apply){
    await atomicJson(pending,{batch,...result,status:result.ok?'finished':'review',items,details});
    await fs.rmdir(stage).catch(e=>{if(e.code!=='ENOTEMPTY')throw e;});
    await atomicJson(path.join(auditRoot,'latest.json'),{batch,...result});
   }
   return result;
  }finally{await unlock?.();}
 }
}
