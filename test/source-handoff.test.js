import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reconcileSourceHandoff } from '../src/runner/source-handoff.js';
import { validateHandoff } from '../src/runner/harness.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(),'source-gate-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo = path.join(root,'sample');
  const git = (...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
  await mkdir(repo);
  git('init','-q');
  for (const file of ['a/b/c/F.java','a/b/c/G.java','d/G.java','a/b/c/token.key','a/node_modules/c/H.js']) {
    await mkdir(path.dirname(path.join(repo,file)),{recursive:true});
    await writeFile(path.join(repo,file),file);
  }
  git('add','-f','.');
  git('-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgsign=false','commit','-qm','snapshot');
  const commit = git('rev-parse','HEAD');
  const snapshot = {policy:'isolated-environment-source-v1',workspace:root,environment:'sit',projectId:'one',repositories:[{path:'sample',commit}]};
  const job = {taskIntent:'analysis',projectId:'one',sourceEnvironment:'sit'};
  const result = {outcome:'ready',handoff:{artifacts:[{kind:'code',path:'sample/a/c/F.java'}],checks:[],risks:[],returnTo:'none'}};
  const check = (r=result,s=snapshot,j=job)=>reconcileSourceHandoff(j,r,root,s);
  return {root,repo,commit,result,snapshot,job,check};
}

test('source handoff fills a single gap before ordinary file validation and records provenance',async t=>{
  const {root,commit,result,job,check}=await fixture(t);
  const fixed=await check();
  assert.deepEqual(fixed.corrections,[{requested:'sample/a/c/F.java',resolved:'sample/a/b/c/F.java',commit}]);
  assert.equal(result.handoff.artifacts[0].path,'sample/a/c/F.java');
  const gate=await validateHandoff(job,fixed.result,root);
  assert.equal(gate.verifiedArtifacts[0].path,'sample/a/b/c/F.java');
  assert.deepEqual((await check(fixed.result)).corrections,[]);
});
test('source handoff refuses ambiguous, unrelated, unsafe and cross-repository names',async t=>{
  const {result,check}=await fixture(t);
  result.handoff.artifacts=['sample/a/c/G.java','sample/x/c/F.java','sample/c/F.java','sample/a/../c/F.java',
    'sample/a/c/token.key','sample/a/c/H.js','other/a/c/F.java','/sample/a/c/F.java'].map(path=>({kind:'code',path}));
  assert.equal((await check()).result,result);
});
test('source handoff never repairs report or document claims and retains all other failures',async t=>{
  const {root,job,result,check}=await fixture(t);
  result.outcome='partial';
  for(const kind of ['report','prd']) result.handoff.artifacts.push({kind,path:'sample/a/c/F.java'});
  const fixed=await check();
  assert.equal(fixed.corrections.length,1);
  assert.deepEqual(fixed.result.handoff.artifacts.slice(1),result.handoff.artifacts.slice(1));
  assert.ok((await validateHandoff(job,fixed.result,root)).issues.length>=2);
});
test('source handoff rejects edited bytes, link aliases and stale pins',async t=>{
  const {repo,result,snapshot,check}=await fixture(t);
  assert.equal((await check(result,{...snapshot,repositories:[{path:'sample',commit:'0'.repeat(40)}]})).result,result);
  await writeFile(path.join(repo,'a/b/c/F.java'),'changed');
  assert.equal((await check()).result,result);
  await writeFile(path.join(repo,'a/b/c/F.java'),'a/b/c/F.java');
  await symlink('missing',path.join(repo,'a/c'),'dir');
  assert.equal((await check()).result,result);
});
test('source handoff excludes unrelated snapshots, task modes and blocked output',async t=>{
  const {job,result,snapshot,check}=await fixture(t);
  for(const patch of [{policy:null},{workspace:'elsewhere'},{environment:'prd'},{projectId:'two'}])
    assert.equal((await check(result,{...snapshot,...patch})).result,result);
  assert.equal((await check(result,snapshot,{...job,taskIntent:'development'})).result,result);
  assert.deepEqual((await check({...result,outcome:'blocked'})).corrections,[]);
});
