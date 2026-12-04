import test from'node:test';import assert from'node:assert/strict';import{mkdtemp,rm,mkdir,writeFile}from'node:fs/promises';import os from'node:os';import path from'node:path';
import{prepareDocumentHandoff}from'../src/runner/document-handoff.js';import{pendingDocumentReview}from'../src/shared/report-acceptance.js';
const job={id:'one',questionId:'q1',projectId:'one',originProfile:'one',taskIntent:'analysis',stage:'developer',sourceEnvironment:'prd'},result=()=>({outcome:'partial',summary:'file needs review',finalMessage:'render before delivery',investigation:{status:'continue',goals:[{id:'original-question',required:true,status:'open'}]},handoff:{artifacts:[],checks:[{id:'data',required:false,status:'passed',evidence:'independent original data checked'}],risks:['visual review and delivery pending'],returnTo:'none'},documentRequests:[{format:'txt',title:'Draft',purpose:'pending actual review',content:'verified source content'}]});
async function fixture(t){const dir=await mkdtemp(path.join(os.tmpdir(),'doc-handoff-'));t.after(()=>rm(dir,{recursive:true,force:true}));const workspace=path.join(dir,'source');await mkdir(workspace);return {dir,workspace};}
test('partial generation materializes a scoped first artifact then passes the same gate without claiming final delivery',async t=>{const {dir,workspace}=await fixture(t),out=await prepareDocumentHandoff(job,result(),workspace,{dataDir:dir});assert.equal(out.result.outcome,'partial');assert.equal(out.result.handoffGate.passed,true);assert.equal(out.result.exportFiles.length,1);assert.equal(out.result.verifiedArtifacts[0].namespace,'task-report');assert.equal(pendingDocumentReview(out.job,out.result).reportReviewRequired,true);});
test('failed required checks and invalid handoffs cannot be bypassed by requesting a document',async t=>{const {dir,workspace}=await fixture(t);for(const mutate of [r=>r.handoff.checks[0]={id:'required',required:true,status:'failed',evidence:'real failure'},r=>r.handoff.artifacts=[{kind:'code',path:'../forbidden'}],r=>r.handoff.returnTo='developer',r=>r.handoff.risks=[]]){const r=result();mutate(r);const out=await prepareDocumentHandoff(job,r,workspace,{dataDir:dir});assert.equal(out.result.handoffGate.passed,false);assert.equal(out.result.outcome,'blocked');}});
test('two systems and environments get separate artifacts, preserving final business checks',async t=>{const {dir,workspace}=await fixture(t),jobs=[job,{...job,id:'two',questionId:'q2',originProfile:'two',projectId:'two',sourceEnvironment:'sit'}];const out=await Promise.all(jobs.map(j=>prepareDocumentHandoff(j,result(),workspace,{dataDir:dir})));assert.notEqual(out[0].result.exportFiles[0].id,out[1].result.exportFiles[0].id);for(const o of out)assert.equal(o.result.outcome,'partial');const r=result();r.outcome='ready';r.handoff.checks=[{id:'original-question',required:true,status:'not_run',evidence:'not yet checked'}];assert.equal((await prepareDocumentHandoff(job,r,workspace,{dataDir:dir})).result.handoffGate.passed,false);});

test('an explicitly reviewed existing report survives omitted artifact entry; incomplete business remains partial',async t=>{
 const{createDocuments}=await import('../src/shared/document-artifacts.js');const{dir,workspace}=await fixture(t);const[file]=await createDocuments(dir,job,[{format:'txt',title:'Known components',purpose:'partial data',content:'Actual saved evidence'}]);
 const j={...job,reportFiles:[file],reportEvidence:{status:'verified',binding:{fileId:file.id,sourceJobId:job.id,sha256:file.sha256,verificationHash:file.verificationHash}}};const r=result();delete r.documentRequests;r.reportAssessment={fileId:file.id,decision:'deliver_partial',coverage:'incomplete'};
 const out=await prepareDocumentHandoff(j,r,workspace,{dataDir:dir});assert.equal(out.result.outcome,'partial');assert.equal(out.result.handoffGate.passed,true);assert.equal(out.result.verifiedArtifacts[0].fileId,file.id);assert.equal(out.result.handoff.checks[0].status,'passed');assert.deepEqual(out.result.handoff.risks,r.handoff.risks);assert.equal(out.result.investigation.goals[0].status,'open');
 for(const patch of [{reportEvidence:null},{reportEvidence:{...j.reportEvidence,binding:{...j.reportEvidence.binding,sourceJobId:'other'}}},{reportEvidence:{...j.reportEvidence,binding:{...j.reportEvidence.binding,sha256:'0'.repeat(64)}}},{questionGeneration:2,reportFiles:[{...file,questionGeneration:1}]}])assert.equal((await prepareDocumentHandoff({...j,...patch},r,workspace,{dataDir:dir})).result.handoffGate.passed,false);
 const invalid={...r,handoff:{...r.handoff,checks:[{id:'actual-failed',required:true,status:'failed',evidence:'Business mismatch'}]}};assert.equal((await prepareDocumentHandoff(j,invalid,workspace,{dataDir:dir})).result.outcome,'blocked');
 await writeFile(path.join(dir,'exports',job.id,file.filename),'corrupt');assert.equal((await prepareDocumentHandoff(j,r,workspace,{dataDir:dir})).result.handoffGate.passed,false);
});

test('incomplete PRD constructs draft screenshots and keeps the original goal open for review',async t=>{
 const {createHash}=await import('node:crypto');
 const {savePrdDesignReference}=await import('../src/control-plane/website-evidence.js');
 const {realpath}=await import('node:fs/promises');
 const {dir,workspace}=await fixture(t);
 const dataDir=await realpath(dir);
 const prdJob={...job,prd:{auto:true,revision:1,inlinePrototypes:true}};
 const referenceId='a124ffed-9ee0-4b5e-a76b-46abde7123b0';
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=','base64');
 const evidenceDir=path.join(dataDir,'website-evidence',job.id);
 await mkdir(evidenceDir,{recursive:true});
 const name=referenceId+'.png';
 await writeFile(path.join(evidenceDir,name),png);
 await savePrdDesignReference(dataDir,prdJob,{name,bytes:png.length,sha256:createHash('sha256').update(png).digest('hex'),pageUrl:'https://test.example/detail'});
 const draft=result();
 draft.handoff.checks=[{id:'original-question',required:true,status:'failed',evidence:'Remaining prototype is still open'}];
 draft.documentRequests=[
  {format:'md',title:'Draft',purpose:'Working copy',content:'# Draft\n\nPrototype review pending.'},
  {format:'png',title:'Detail screen',purpose:'Prototype review',content:JSON.stringify({mode:'reference-only',prototypeKey:'detail',referenceId})},
 ];
 const {result:prepared}=await prepareDocumentHandoff(prdJob,draft,workspace,{dataDir});
 assert.equal(prepared.outcome,'partial');
 assert.equal(prepared.handoffGate.passed,true);
 assert.equal(prepared.reportReviewRequired,true);
 assert.deepEqual(prepared.exportFiles.map(file=>file.format),['md','png']);
 assert.equal(prepared.investigation.goals[0].status,'open');
 assert.equal(prepared.handoff.checks[0].status,'not_run');
 assert.equal(prepared.handoff.checks[1].status,'passed');
 const withOtherFailure={...draft,handoff:{...draft.handoff,checks:[...draft.handoff.checks,{id:'business-rule',required:true,status:'failed',evidence:'Financial rule mismatch'}]}};
 const invalid=await prepareDocumentHandoff(prdJob,withOtherFailure,workspace,{dataDir});
 assert.equal(invalid.result.outcome,'blocked');
 assert.equal(invalid.result.exportFiles,undefined);
});
