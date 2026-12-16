import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {LocalRetention, exportCandidates, expiredExport, retentionSettings} from '../src/shared/local-retention.js';

const hour=3600000, day=24*hour;
const now=Date.now()+15*day, at=n=>new Date(now-n*hour).toISOString();
const settings={exportDays:7,releaseHours:48};
const id=n=>'JOB-20261001000000-'+n.toString(16).padStart(6,'0');
const qid=n=>'QST-20261001000000-'+n.toString(16).padStart(6,'0');
const old=at(240);
function snapshot(count=1){
 const s={jobs:[],questions:{},cardMessages:{},conversations:[],reportDeliveries:{}};
 for(let i=1;i<=count;i++){
  s.jobs.push({id:id(i),questionId:qid(i),status:'completed',createdAt:old,updatedAt:old,result:{outcome:'ready'}});
  s.questions[qid(i)]={id:qid(i),createdAt:old,chatId:'c',threadRootId:'thread'+i};
  s.cardMessages['question:'+qid(i)]={terminal:true,revision:3,deliveredRevision:3,sentAt:old,messageId:'m'+i};
 }
 return s;
}
async function fixture(t,count=1){
 const runtime=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'os-local-expiry-')));
 t.after(()=>fs.rm(runtime,{recursive:true,force:true}));
 const dataDir=path.join(runtime,'data'),migration=path.join(runtime,'migration'),state=snapshot(count);
 const registry=path.join(runtime,'maintenance-cleanup.local.json');
 const config={version:1,enabled:true,localRetention:settings,managedRoot:migration,pins:[],candidates:[],checkpoints:[]};
 await fs.mkdir(migration);await fs.mkdir(dataDir);await fs.writeFile(registry,JSON.stringify(config),{mode:0o600});
 const dir=n=>path.join(dataDir,'exports',id(n));
 for(let i=1;i<=count;i++){await fs.mkdir(dir(i),{recursive:true});await fs.writeFile(path.join(dir(i),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),'amount\n12');}
 const context={config:{runtimeDir:runtime,dataDir},store:{inspectExclusive:async cb=>cb(state)},reports:{workers:new Map()},cards:{workers:new Map()}};
 const make=(opts={})=>new LocalRetention(context,{now:()=>now,openFiles:async()=>new Set(),...opts});
 const release=async (label,age,{healthy=true,shape='agentos.json.gz'}={})=>{
  const parent=path.join(migration,'rollout-'+label),time=at(age),commit=label.repeat(40);
  const backup=path.join(parent,'before-'+time.replace(/[:.]/g,'-'));
  await fs.mkdir(backup,{recursive:true});await fs.writeFile(path.join(backup,shape),'snapshot');
  await fs.writeFile(path.join(parent,'deployment.json'),JSON.stringify({time,backup,commit}));
  if(healthy)await fs.writeFile(path.join(parent,'accept.json'),JSON.stringify({commit,serviceHealthy:true,time}));
  return backup;
 };
 return {runtime,dataDir,dir,context,state,registry,config,make,release,migration};
}
const exists=p=>fs.lstat(p).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
test('age policies require an explicit opt-in and reject unsafe numbers',()=>{
 assert.equal(retentionSettings({enabled:true}),null);
 assert.equal(retentionSettings({enabled:false,localRetention:settings}),null);
 for(const v of [0,-1,1.1,'7',NaN,Infinity])assert.throws(()=>retentionSettings({enabled:true,localRetention:{...settings,exportDays:v}}));
 assert.throws(()=>retentionSettings({enabled:true,localRetention:{...settings,releaseHours:0}}));
});
test('export age honors active jobs, new follow-ups, outstanding parts and timestamps',()=>{
 const s=snapshot(11);
 s.jobs[1].status='running';s.jobs[2].updatedAt=at(168);
 s.questions[qid(4)].parentQuestionId=qid(2);
 s.reportDeliveries.a={sourceJobId:id(5),messageId:'one',parts:[{messageId:'one'},{}]};
 s.cardMessages['question:'+qid(6)].sentAt=at(1);
 s.questions[qid(7)].prd={};
 s.jobs[7].sourceJobId=id(3);
 s.recoveryEvents={x:{jobId:id(9),status:'diagnosing'}};
 s.questions[qid(10)].threadRootId='thread2';
 s.reportDeliveries.b={sourceJobId:id(11),messageId:'recent',deliveredAt:at(3)};
 assert.deepEqual([...exportCandidates(s,now-7*day)], [id(1)]);
});
test('expiry leaves card history, delivery receipts, unrelated folders and recent output intact',async t=>{
 const f=await fixture(t,4);
 f.state.reportDeliveries.a={messageId:'delivered',deliveredAt:old,sourceJobId:id(1)};
 f.state.jobs[1].status='awaiting_clarification';f.state.jobs[2].status='queued';
 await fs.utimes(path.join(f.dir(4),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),new Date(now),new Date(now));
 await fs.mkdir(f.dir(9));const keep=structuredClone(f.state),service=f.make();
 const preview=await service.tick({apply:false,force:true});assert.equal(preview.exports,1);assert(await exists(f.dir(1)));
 const r=await service.tick({force:true});assert.equal(r.exports,1);assert.equal(await exists(f.dir(1)),false);
 for(const n of [2,3,4,9])assert(await exists(f.dir(n)));
 assert.deepEqual(keep,f.state);assert(await expiredExport(f.dataDir,id(1)));
 assert.equal((await service.tick({force:true})).exports,0);
});
test('worker, transferred path, late inbound activity and old open handles block only their own exports',async t=>{
 const f=await fixture(t,6);
 f.context.reports.workers.set(id(1)+':report',true);
 f.context.cards.workers.set('question:'+qid(2),true);
 f.state.jobs[2].status='running';f.state.jobs[2].data=path.join(f.dir(4),'report-01234567-89ab-cdef-abcd-0123456789ab.csv');
 const service=f.make({openFiles:async()=>{f.state.jobs[0].sourceJobId=id(6);return new Set([path.join(f.dir(5),'report-01234567-89ab-cdef-abcd-0123456789ab.csv')]);}});
 assert.equal((await service.tick({force:true})).exports,0);
 for(let i=1;i<=6;i++)assert(await exists(f.dir(i)));
});
test('cannot traverse links, unrecognized Git data or alternate roots',async t=>{
 const f=await fixture(t,4);const outside=path.join(f.runtime,'keep');await fs.writeFile(outside,'alive');
 await fs.symlink(outside,path.join(f.dir(1),'link'));await fs.link(outside,path.join(f.dir(2),'link'));
 await fs.mkdir(path.join(f.dir(3),'.git'));await fs.rename(f.dir(4),f.dir(9));await fs.symlink(f.dir(9),f.dir(4));
 assert.equal((await f.make().tick({force:true})).exports,0);
 assert.equal(await fs.readFile(outside,'utf8'),'alive');
});
test('only superseded deployment backups retire, accounting for pins and nested files',async t=>{
 const f=await fixture(t,0);const purge=await f.release('a',80);
 const latest=await f.release('b',3);const recent=await f.release('c',37);
 const pinned=await f.release('d',90);f.config.pins=[pinned];await fs.writeFile(f.registry,JSON.stringify(f.config));
 const invalid=await f.release('e',100,{healthy:false});await fs.rm(path.join(path.dirname(invalid),'deployment.json'));
 const foreign=await f.release('f',101);await fs.writeFile(path.join(foreign,'personal.txt'),'keep');
 const changed=await f.release('1',102);await fs.utimes(path.join(changed,'agentos.json.gz'),new Date(now),new Date(now));
 const result=await f.make().tick({force:true});assert.equal(result.backups,1);assert.equal(await exists(purge),false);
 for(const p of [latest,recent,pinned,invalid,foreign,changed])assert(await exists(p));
});
test('preserve a sole recovery point and a linked deployment even past the retention period',async t=>{
 const f=await fixture(t,0);const p=await f.release('d',90);assert.equal((await f.make().tick({force:true})).backups,0);
 await f.release('e',72);f.state.references=[path.join(p,'agentos.json.gz')];
 assert.equal((await f.make().tick({force:true})).backups,0);
});
test('missing registry, switched-off configuration, changed settings or unavailable open-file check fail closed',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.make({openFiles:async()=>{throw Error('cannot check');}}).tick({force:true}));
 const r=await f.make({openFiles:async()=>{await fs.writeFile(f.registry,JSON.stringify({...f.config,enabled:false}));return new Set();}}).tick({force:true});
 assert.equal(r.exports,0);assert(await exists(f.dir(1)));
 assert.equal((await f.make().tick()).enabled,false);
 await fs.unlink(f.registry);assert.equal((await f.make().tick()).enabled,false);
});

test('require a newer healthy release with usable state, not just a directory or weak status',async t=>{
 const f=await fixture(t,0);
 const older=await f.release('4',120),empty=await f.release('5',28);
 await fs.rm(path.join(empty,'agentos.json.gz'));
 assert.equal((await f.make().tick({force:true})).backups,0);
 assert(await exists(older));
});
test('a failed deployment is not a confirmed rollback to retire',async t=>{
 const f=await fixture(t,0);
 const earlier=await f.release('a',130,{healthy:false}),later=await f.release('b',60);
 const r=await f.make().tick({force:true});
 assert.equal(r.backups,0);assert(await exists(earlier));assert(await exists(later));
});
test('an edited descendant, pending handoff or external state reference survives the writer fence',async t=>{
 const f=await fixture(t,3);
 f.state.attachmentOwners={copy:path.join(f.dir(3),'report-01234567-89ab-cdef-abcd-0123456789ab.csv')};
 const changes=async()=>{
  await fs.writeFile(path.join(f.dir(1),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),'new data');
  await fs.utimes(path.join(f.dir(1),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),new Date(now),new Date(now));
  f.state.reportDeliveries.new={sourceJobId:id(2),createdAt:old};
  return new Set();
 };
 assert.equal((await f.make({openFiles:changes}).tick({force:true})).exports,0);
 for(let i=1;i<=3;i++)assert(await exists(f.dir(i)));
});
test('the local sweep runs in the existing maintenance cycle without forcing unrelated work to stop',async t=>{
 const {BackupMaintenance}=await import('../src/control-plane/maintenance-backups.js');
 const f=await fixture(t);f.state.conversations.push({id:'recent',status:'thinking',createdAt:at(0)});
 const maintenance=new BackupMaintenance(f.context);
 maintenance.localRetention=f.make();
 await maintenance.cycle();
 assert.equal(maintenance.localRetention.lastRun.exports,1);
 assert.equal((await maintenance.localRetention.tick()).deferred,true);
 assert.equal(f.state.conversations[0].status,'thinking');
 await maintenance.stop();
});
test('report follow-up explains a local expiry without suggesting that the recipient lost their file',async t=>{
 const {deliveredReportInputs}=await import('../src/shared/report-followup.js');
 const f=await fixture(t);const job=f.state.jobs[0],q=f.state.questions[job.questionId];
 const item={id:'file',sha256:'proof',verificationHash:'reviewed'};
 const actor={profile:'bot',chatId:'c',questionId:q.id,senderId:'person'};
 Object.assign(q,{profile:'bot',projectId:'sandbox'});
 Object.assign(job,{originProfile:'bot',chatId:'c',projectId:'sandbox',reportFiles:[item]});
 f.state.reportDeliveries.a={sourceJobId:job.id,item,messageId:'sent',deliveredAt:old};
 assert.equal((await f.make().tick({force:true})).exports,1);
 const result=await deliveredReportInputs(f.state,actor,'sandbox',f.dataDir);
 assert.equal(result.inputs.length,0);assert.match(result.unavailable[0].reason,/到期清理/);
 assert.deepEqual(await deliveredReportInputs(f.state,{...actor,chatId:'different'},'sandbox',f.dataDir),{inputs:[],unavailable:[]});
});
test('replacing an approved path, even with an older-looking directory, fails closed',async t=>{
 const f=await fixture(t);
 const activity=async()=>{
  await fs.rename(f.dir(1),f.dir(9));await fs.mkdir(f.dir(1));
  await fs.writeFile(path.join(f.dir(1),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),'replacement');
  return new Set();
 };
 assert.equal((await f.make({openFiles:activity}).tick({force:true})).exports,0);
 assert.equal(await fs.readFile(path.join(f.dir(1),'report-01234567-89ab-cdef-abcd-0123456789ab.csv'),'utf8'),'replacement');
 assert(await exists(f.dir(9)));
});
test('a forged receipt escaping the release root never authorizes a removal',async t=>{
 const f=await fixture(t,0);
 const oldBackup=await f.release('6',80),out=path.join(f.runtime,path.basename(oldBackup));await fs.rename(oldBackup,out);
 const file=path.join(path.dirname(oldBackup),'deployment.json');
 await fs.writeFile(file,JSON.stringify({...JSON.parse(await fs.readFile(file)),backup:out}));
 await f.release('9',30);assert.equal((await f.make().tick({force:true})).backups,0);assert(await exists(out));
});

test('an unowned file in the job directory or a missing release proof is never assumed disposable',async t=>{
 const f=await fixture(t);
 await fs.writeFile(path.join(f.dir(1),'personal-notes.txt'),'untouched');
 const bad=await f.release('b',90);await fs.rm(path.join(path.dirname(bad),'accept.json'));
 await f.release('d',12);
 const r=await f.make().tick({force:true});
 assert.equal(r.exports,0);assert.equal(r.backups,0);assert(await exists(bad));assert(await exists(f.dir(1)));
});
test('inbound replies preserve their parent before a new question has been created',()=>{
 const s=snapshot();
 s.conversations.push({id:'incoming',createdAt:old,status:'thinking',parentQuestionId:qid(1)});
 assert.equal(exportCandidates(s,now-7*day).size,0);
});
test('pin files and explicit registry checkpoints protect independently of receipt age',async t=>{
 const f=await fixture(t,0);
 const anchor=await f.release('b',90),registered=await f.release('a',130);await f.release('d',48);
 const dir=path.join(f.runtime,'maintenance-backups');await fs.mkdir(dir,{mode:0o700});
 await fs.writeFile(path.join(dir,'anchor-pins.json'),JSON.stringify([anchor]));
 await fs.writeFile(f.registry,JSON.stringify({...f.config,checkpoints:[{path:registered}]}));
 assert.equal((await f.make().tick({force:true})).backups,0);
});
test('while the deployment lock is held leave the file alone, then retry when the lock releases',async t=>{
 const f=await fixture(t);const lock=path.join(f.migration,'.backup-maintenance.lock');
 await fs.mkdir(lock);const service=f.make();assert.equal((await service.tick()).deferred,true);
 assert(await exists(f.dir(1)));await fs.rmdir(lock);
 assert.equal((await service.tick({force:true})).exports,1);
});
test('keep a registered export until delivery is evidenced, including composite recipients and parts',()=>{
 const s=snapshot(7);
 const item={id:'file',sha256:'proof',verificationHash:'verified'};
 for(const j of s.jobs)j.reportFiles=[item];
 const sent=n=>({sourceJobId:id(n),messageId:'ok',deliveredAt:old,item});
 s.reportDeliveries={
  expired:sent(1),other:{...sent(3),item:{...item,sha256:'other'}},
  bundle:{...sent(4),items:[{sourceJobId:id(4),item},{sourceJobId:id(5),item}]},
  pending:{...sent(6),parts:[{messageId:'one'}],partCount:2},
  unknown:{...sent(7),deliveredAt:undefined}
 };
 assert.deepEqual([...exportCandidates(s,now-7*day)],[id(1),id(4),id(5)]);
});
test('reception waiting for dispatch or a recent inbox entry protects the correct topic',()=>{
 const s=snapshot(4);
 s.receptionInbox={a:{questionId:qid(1),status:'queued',createdAt:old},b:{questionId:qid(2),status:'sent',createdAt:at(6)},
 c:{questionId:qid(3),status:'sent',createdAt:old},d:{questionId:qid(4),status:'waiting',createdAt:old}};
 assert.deepEqual([...exportCandidates(s,now-7*day)],[id(3)]);
});
