import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink,link,access,rename} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {syncSnapshot,verifySnapshot,prepareSnapshotHistory,restoreSnapshot,restorePinnedCommit} from '../src/runner/source-snapshot.js';
import {prepareAnalysisSources} from '../src/runner/source-sync.js';
import {pruneSourceSnapshots,snapshotReferences} from '../src/shared/source-snapshot-gc.js';
import {runWithSourceHistory} from '../src/runner/source-history-runner.js';
import {JsonStore} from '../src/shared/store.js';
const exec=promisify(execFile),git=async(cwd,...args)=>(await exec('git',['-C',cwd,...args])).stdout.trim();
async function fixture(t,id='system-a',environment='qa-custom'){
 const base=await mkdtemp(path.join(os.tmpdir(),'pinned-history-'));t.after(()=>rm(base,{recursive:true,force:true}));
 const origin=path.join(base,'origin.git'),writer=path.join(base,'writer'),source=path.join(base,'source'),repo=path.join(source,'service');await mkdir(writer);await mkdir(source);await git(base,'init','--bare',origin);await git(writer,'init','-b','business');
 const commit=async value=>{await writeFile(path.join(writer,'rule.txt'),value);await git(writer,'add','.');await git(writer,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m',value);await git(writer,'push','origin','business');};
 await git(writer,'remote','add','origin',origin);await commit('first');await commit('second');await git(base,'clone','--no-local','--depth=1','--branch','business',origin,repo);
 const project={id,repoPath:source,analysisSourceMode:'isolated',analysisSnapshotRoot:path.join(base,'cache'),analysisEnvironments:{[environment]:{repositories:[{path:'service',branch:'business'}]}}};
 return {base,origin,writer,source,repo,project,environment,commit};
}
test('snapshot reuse and history accept only untracked Finder metadata and preserve the evidence', async t => {
 const f = await fixture(t);
 const report = await syncSnapshot(f.project, f.environment);
 const cwd = path.join(report.workspace, 'service');
 const nested = path.join(cwd, '资料 with space');
 const file = path.join(cwd, '.DS_Store');
 const metadata = Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]);
 await mkdir(nested);
 await writeFile(file, metadata);
 await writeFile(path.join(nested, '.DS_Store'), metadata);

 assert.equal((await syncSnapshot(f.project, f.environment)).workspace, report.workspace);
 assert.equal((await prepareSnapshotHistory(f.project, report)).repositories[0].status, 'complete');
 assert.deepEqual(await verifySnapshot(f.project, report), report);
 assert.deepEqual(await readFile(file), metadata);
 assert.equal(await git(cwd, 'rev-parse', 'HEAD'), report.repositories[0].commit);

 const rejected = () => assert.rejects(verifySnapshot(f.project, report), /源码快照存在本地修改/);
 await writeFile(path.join(nested, 'actual source.txt'), 'untracked source');
 await rejected();
 await rm(path.join(nested, 'actual source.txt'));
 await writeFile(file, 'not Finder metadata');
 await rejected();
 await writeFile(file, metadata);
 const outside = path.join(f.base, 'outside');
 await writeFile(outside, metadata);
 await rm(file);
 await symlink(outside, file);
 await rejected();
 await rm(file);
 await link(outside, file);
 await rejected();
 await rm(file);
 await writeFile(file, metadata);
 await git(cwd, 'add', '--', '.DS_Store');
 await rejected();
});

test('a changed bundle reuses unchanged repositories independently while remote rollback/update remains authoritative',async t=>{
 const f=await fixture(t);await git(f.writer,'branch','stable');await git(f.writer,'push','origin','stable');
 await git(f.base,'clone','--no-local','--depth=1','--branch','stable',f.origin,path.join(f.source,'stable'));
 f.project.analysisEnvironments[f.environment].repositories.push({path:'stable',branch:'stable'});
 const first=await syncSnapshot(f.project,f.environment);await f.commit('new business rule');
 const second=await syncSnapshot(f.project,f.environment);assert.notEqual(first.cacheKey,second.cacheKey);assert.equal(second.preparation.reusedRepositories,1);
 assert.equal(await readFile(path.join(second.workspace,'stable/rule.txt'),'utf8'),'second');assert.equal(await readFile(path.join(first.workspace,'service/rule.txt'),'utf8'),'second');
 const third=await syncSnapshot(f.project,f.environment);assert.equal(third.cacheKey,second.cacheKey);assert.equal(third.workspace,second.workspace);await verifySnapshot(f.project,second);
});
test('overlapping new questions coalesce one fresh remote observation without extending freshness into later questions',async t=>{
 const f=await fixture(t);const values=await Promise.all([syncSnapshot(f.project,f.environment),syncSnapshot(f.project,f.environment),syncSnapshot(f.project,f.environment)]);
 assert.ok(values.some(r=>r.preparationMetrics.remoteCheckCoalesced));for(const value of values){assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(value)),'preparationMetrics'),false);await verifySnapshot(f.project,JSON.parse(JSON.stringify(value)));}assert.equal(new Set(values.map(r=>r.remoteCheckedAt)).size,1);assert.equal(new Set(values.map(r=>r.workspace)).size,1);
 await new Promise(r=>setTimeout(r,3));await f.commit('later question needs new commit');const next=await syncSnapshot(f.project,f.environment);assert.equal(next.preparationMetrics.remoteCheckCoalesced,false);assert.notEqual(next.cacheKey,values[0].cacheKey);
});
test('fetch errors after publishing complete ancestry retain diagnostics but independently validate the fixed cache',async t=>{
 const f=await fixture(t),report=await syncSnapshot(f.project,f.environment),cwd=path.join(report.workspace,'service');
 const result=await prepareSnapshotHistory(f.project,report,{fetchHistory:async(dir,args)=>{await git(dir,...args);throw Object.assign(Error('synthetic post-fetch process failure'),{code:'SOURCE_GIT_UNAVAILABLE'});}});
 assert.equal(result.repositories[0].status,'complete');assert.equal(result.repositories[0].commits,2);assert.equal(result.repositories[0].fetchDiagnostic.code,'SOURCE_GIT_UNAVAILABLE');
 await verifySnapshot(f.project,report);assert.equal(await git(cwd,'rev-parse','HEAD'),report.repositories[0].commit);
 const reused=await prepareSnapshotHistory(f.project,report,{fetchHistory:()=>assert.fail('complete history must be reused')});assert.equal(reused.repositories[0].reused,true);
});
test('two systems and arbitrary environments hydrate pinned ancestors concurrently without selecting a newer tip',async t=>{
 const [a,b]=await Promise.all([fixture(t,'tpm','uat'),fixture(t,'ltx','sit')]);
 for(const f of [a,b]){
  const report=await syncSnapshot(f.project,f.environment),cwd=path.join(report.workspace,'service'),file=path.join(path.dirname(report.workspace),'source-manifest.json'),before=await readFile(file);
  await f.commit('newer remote');const out=await Promise.all([prepareSnapshotHistory(f.project,report,{repositories:['service']}),prepareSnapshotHistory(f.project,report,{repositories:['service']})]);
  assert.ok(out.every(r=>r.repositories[0].status==='complete'));assert.equal(await git(cwd,'rev-list','--count','HEAD'),'2');assert.equal(await git(cwd,'show','HEAD~1:rule.txt'),'first');assert.equal(await git(cwd,'rev-parse','HEAD'),report.repositories[0].commit);assert.deepEqual(await readFile(file),before);assert.equal(await readFile(path.join(cwd,'rule.txt'),'utf8'),'second');await verifySnapshot(f.project,report);
  assert.equal((await git(cwd,'log','--format=%s','HEAD')).split('\n').length,2);assert.match(await git(cwd,'blame','HEAD','--','rule.txt'),/second/);const difference=await git(cwd,'diff','HEAD~1','HEAD','--','rule.txt');assert.match(difference,/^-first$/m);assert.match(difference,/^\+second$/m);
  await rm(f.origin,{recursive:true});await rm(f.source,{recursive:true});assert.equal((await prepareSnapshotHistory(f.project,report)).repositories[0].status,'complete');
 }
});
test('history failure preserves current source, classifies missing origin, and rejects wrong repositories or environment switches',async t=>{
 const f=await fixture(t),report=await syncSnapshot(f.project,f.environment),cwd=path.join(report.workspace,'service');await rm(f.origin,{recursive:true});
 const failure=await prepareSnapshotHistory(f.project,report);assert.equal(failure.repositories[0].status,'unavailable');assert.match(failure.repositories[0].reason,/Git 操作失败/);await verifySnapshot(f.project,report);assert.equal(await readFile(path.join(cwd,'rule.txt'),'utf8'),'second');
 await assert.rejects(prepareSnapshotHistory(f.project,report,{repositories:['../outside']}),/当前问题/);
 await assert.rejects(prepareAnalysisSources({stage:'developer',sourceEnvironment:'another',analysisSourceSnapshot:report},f.project),/不能切换/);
});
test('Git metadata links, alternate stores, commondir and worktree redirection are rejected before writing outside cache',async t=>{
 const f=await fixture(t),report=await syncSnapshot(f.project,f.environment),root=path.join(report.workspace,'service/.git'),outside=path.join(f.base,'sentinel');await writeFile(outside,'keep');
 for(const name of ['commondir','objects/info/alternates','objects/info/http-alternates']){
  await writeFile(path.join(root,name),f.repo+'\n');await assert.rejects(prepareSnapshotHistory(f.project,report),/共享对象库|worktree|外部 Git/);await rm(path.join(root,name));
 }
 await symlink(outside,path.join(root,'unsafe-link'));await assert.rejects(prepareSnapshotHistory(f.project,report),/符号链接/);await rm(path.join(root,'unsafe-link'));
 await link(outside,path.join(root,'unsafe-hardlink'));await assert.rejects(prepareSnapshotHistory(f.project,report),/硬链接/);await rm(path.join(root,'unsafe-hardlink'));
 assert.equal(await readFile(outside,'utf8'),'keep');await verifySnapshot(f.project,report);
});
test('old metadata-free provenance remains readable, and reclaimed caches restore the exact old commit',async t=>{
 const f=await fixture(t),a=await syncSnapshot(f.project,f.environment);delete a.projectId;delete a.repositorySources;const {remoteCheckedAt,preparationMetrics,...manifest}=a;await writeFile(path.join(path.dirname(a.workspace),'source-manifest.json'),JSON.stringify(manifest));await verifySnapshot(f.project,a);
 await f.commit('third');const b=await syncSnapshot(f.project,f.environment);let state={jobs:[]};let projected=0;const gc=()=>pruneSourceSnapshots(f.project,{getState:async()=>{throw Error('Full history copy forbidden');},readReferences:async(p,root,ids)=>{projected++;return structuredClone(snapshotReferences(state,p,root,ids));},withState:fn=>fn(state),apply:true});
 const removed=await gc();assert.ok(projected>=2);assert.equal(removed.removed.length,1);await assert.rejects(access(a.workspace));const audit=JSON.parse(await readFile(path.join(f.project.analysisSnapshotRoot,'.snapshot-audit',path.basename(path.dirname(a.workspace))+'.json')));assert.equal(audit.status,'deleted');assert.deepEqual(audit.manifest,manifest);
 const restored=await restoreSnapshot(f.project,a);assert.equal(restored.workspace,a.workspace);assert.equal(await readFile(path.join(a.workspace,'service/rule.txt'),'utf8'),'second');await verifySnapshot(f.project,a);await access(b.workspace);
});
test('reclaimed multi-repository snapshots restore every original SHA independently after the remote advances',async t=>{
 const f=await fixture(t);await git(f.base,'clone','--no-local','--depth=1','--branch','business',f.origin,path.join(f.source,'sibling'));
 f.project.analysisEnvironments[f.environment].repositories.push({path:'sibling',branch:'business'});
 const original=await syncSnapshot(f.project,f.environment);await f.commit('advanced');const newer=await syncSnapshot(f.project,f.environment);
 await pruneSourceSnapshots(f.project,{getState:async()=>({jobs:[]}),withState:fn=>fn({jobs:[]}),apply:true});await assert.rejects(access(original.workspace));
 await rename(f.origin,f.origin+'.offline');
 const restored=await restoreSnapshot(f.project,original);assert.deepEqual(restored.repositories.map(r=>r.commit),original.repositories.map(r=>r.commit));
 for(const repo of original.repositories){assert.equal(await git(path.join(restored.workspace,repo.path),'rev-parse','HEAD'),repo.commit);assert.equal(await readFile(path.join(restored.workspace,repo.path,'rule.txt'),'utf8'),'second');}
 await verifySnapshot(f.project,original);await verifySnapshot(f.project,newer);
});
test('fixed restoration reuses exact local objects; missing objects fetch only that SHA and reject a mismatched result',async()=>{
 const sha='a'.repeat(40),calls=[];const run=async(cwd,args)=>{calls.push(args);return args[0]==='rev-parse'?sha:'';};
 assert.deepEqual(await restorePinnedCommit('/cache',sha,'true',run),{localObjectsReused:true,remoteFetchPerformed:false});assert.equal(calls.some(a=>a[0]==='fetch'),false);
 calls.length=0;const missing=async(cwd,args)=>{calls.push(args);if(args[0]==='cat-file')throw Error('missing');return args[0]==='rev-parse'?sha:'';};
 assert.deepEqual(await restorePinnedCommit('/cache',sha,'true',missing),{localObjectsReused:false,remoteFetchPerformed:true});assert.equal(calls.filter(a=>a[0]==='fetch').length,1);assert.equal(calls.find(a=>a[0]==='fetch').at(-1),sha);
 await assert.rejects(restorePinnedCommit('/cache',sha,'true',async(cwd,args)=>{if(args[0]==='cat-file')throw Error('missing');return args[0]==='rev-parse'?'b'.repeat(40):'';}),/提交不一致/);
});
test('GC observes the authoritative latest writer state and protects partial multi-part delivery and unsent mentions',async t=>{
 const f=await fixture(t),a=await syncSnapshot(f.project,f.environment);await f.commit('third');await syncSnapshot(f.project,f.environment);
 const baseJob={id:'old-job',questionId:'q',projectId:f.project.id,status:'completed',result:{sourceSync:a}};let state={jobs:[baseJob],cardMessages:{'question:q':{revision:1,deliveredRevision:1,terminalMention:{},mentionDelivered:false}}};
 let result=await pruneSourceSnapshots(f.project,{getState:async()=>state});assert.equal(result.removed.length,0);
 state.cardMessages={};state.reportDeliveries={one:{sourceJobId:'old-job',questionId:'q',messageId:'part-one',parts:[{messageId:'part-one'},{}]}};
 result=await pruneSourceSnapshots(f.project,{getState:async()=>state});assert.equal(result.removed.length,0);
 state.reportDeliveries={};result=await pruneSourceSnapshots(f.project,{getState:async()=>state,apply:true,withState:fn=>{state.jobs.push({...baseJob,id:'late-job',status:'running',analysisSourceSnapshot:a});return fn(state);}});assert.equal(result.removed.length,0);assert.ok(result.kept.some(x=>x.reason==='became-active-before-delete'));await access(a.workspace);
});
test('source pin survives store reopen and refuses cross-question continuation or replacement',async t=>{
 const f=await fixture(t),store=new JsonStore(path.join(f.base,'state.json'));const {job}=await store.createJob({projectId:'p',taskIntent:'analysis',stage:'developer',instruction:'read',questionId:'q'});const leased=await store.leaseNext('runner'),identity={runnerId:'runner',leaseId:leased.lease.id};const proof={policy:'isolated-environment-source-v1',workspace:'/fixed',environment:'sit',repositories:[]};
 await store.appendEvent(job.id,{type:'progress',...identity,sourceSnapshot:proof});const reopened=new JsonStore(path.join(f.base,'state.json'));assert.deepEqual((await reopened.getJob(job.id)).analysisSourceSnapshot,proof);
 await assert.rejects(reopened.appendEvent(job.id,{type:'progress',...identity,sourceSnapshot:{...proof,workspace:'/new'}}),/不能替换/);
 await assert.rejects(reopened.appendEvent(job.id,{type:'progress',...identity,sourceContinuation:{questionId:'other',workspace:'/fixed',threadId:'thread'}}),/身份不匹配/);
});
test('history requests resume the same thread once ready, never replay business work, and stop identical no-progress requests',async()=>{
 const sourceSync={policy:'isolated-environment-source-v1',repositories:[{path:'service'}]},events=[],calls=[];let turns=0,historyCalls=0;
 const options={job:{taskIntent:'analysis',questionId:'q',stage:'developer'},sourceSync,project:{},workspace:'/fixed',emit:async x=>events.push(x)};
 const result=await runWithSourceHistory(options,{history:async()=>{historyCalls++;return {repositories:[{path:'service',status:'complete'}]};},run:async o=>{calls.push(o);return ++turns===1?{threadId:'same-thread',sourceHistoryQuery:{repositories:['service'],reason:'rule introduced'},finalMessage:'current evidence'}:{outcome:'ready',sourceHistoryQuery:null,finalMessage:'history verified'};}});
 assert.equal(result.outcome,'ready');assert.equal(historyCalls,1);assert.equal(calls[1].resumeThreadIdOverride,'same-thread');assert.ok(events.some(x=>x.sourceContinuation?.threadId==='same-thread'));
 const repeat=await runWithSourceHistory(options,{history:async()=>({repositories:[{status:'unavailable'}]}),run:async()=>({sourceHistoryQuery:{repositories:['service'],reason:'unchanged'},finalMessage:'source remains',threadId:'same'})});assert.equal(repeat.outcome,'blocked');assert.match(repeat.finalMessage,/source remains/);
});

test('different production revision targets never trigger irrelevant pinned-ancestor downloads',async()=>{let calls=0;const pin='a'.repeat(40),target='b'.repeat(40),options={job:{taskIntent:'analysis',questionId:'q',stage:'developer'},project:{},sourceSync:{policy:'isolated-environment-source-v1',environment:'prd',repositories:[{path:'service',commit:pin}]},emit:async()=>{}};const result=await runWithSourceHistory(options,{history:async()=>assert.fail('must not download unrelated ancestry'),run:async o=>{calls++;if(calls===1)return{threadId:'same',sourceHistoryQuery:{repositories:['service'],targets:[{repository:'service',commit:target}],reason:'compare deployed version'},finalMessage:'current source retained'};assert.match(o.prompt,/SOURCE_HISTORY_TARGET_MISMATCH/);return{outcome:'partial',sourceHistoryQuery:null,finalMessage:'precise version scope remains missing'};}});assert.equal(result.outcome,'partial');assert.equal(result.sourceHistory.repositories[0].requestedCommit,target);assert.equal(calls,2);});
test('legacy free-text deployed SHA is preflighted instead of triggering unrelated ancestry fetch',async()=>{let n=0;const options={job:{taskIntent:'analysis',questionId:'q',stage:'developer'},project:{},sourceSync:{policy:'isolated-environment-source-v1',environment:'prd',repositories:[{path:'service',commit:'a'.repeat(40)}]},emit:async()=>{}};const result=await runWithSourceHistory(options,{history:async()=>assert.fail('legacy target is ambiguous'),run:async o=>++n===1?{threadId:'same',sourceHistoryQuery:{repositories:['service'],reason:'production prd-other@'+'b'.repeat(40)},finalMessage:'keep evidence'}:{outcome:'partial',sourceHistoryQuery:null,finalMessage:'explicit missing version'}});assert.equal(result.sourceHistory.repositories[0].code,'SOURCE_HISTORY_TARGET_UNSPECIFIED');assert.equal(n,2);});

test('slow history fetch permits final snapshot reads while protecting lifecycle and same-repository writes',async t=>{
 const {withSnapshotLock}=await import('../src/shared/snapshot-lock.js');
 const f=await fixture(t),report=await syncSnapshot(f.project,f.environment);let release,entered,fetches=0;
 const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 const history=prepareSnapshotHistory(f.project,report,{fetchHistory:async(dir,args)=>{fetches++;entered();await gate;await git(dir,...args);}});
 await started;let lifecycle=false;const writer=withSnapshotLock(f.project.analysisSnapshotRoot,async()=>{lifecycle=true;});
 let readDone=false;
 try{await Promise.race([verifySnapshot(f.project,report).then(()=>readDone=true),new Promise((_,reject)=>setTimeout(()=>reject(Error('Final read blocked behind remote history')),3000))]);assert.equal(readDone,true);assert.equal(lifecycle,false);}
 finally{release();await history;await writer;}
 assert.equal(fetches,1);assert.equal(lifecycle,true);await verifySnapshot(f.project,report);
});

test('snapshot verification still rejects tracked changes even with valid Finder metadata', async t => {
 const f = await fixture(t);
 const report = await syncSnapshot(f.project, f.environment);
 const cwd = path.join(report.workspace, 'service');
 await writeFile(path.join(cwd, '.DS_Store'), Buffer.from('0000000142756431', 'hex'));
 await writeFile(path.join(cwd, 'rule.txt'), 'different rule');
 await assert.rejects(verifySnapshot(f.project, report), /源码快照存在本地修改/);
});
