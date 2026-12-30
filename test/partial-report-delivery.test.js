import test from'node:test';import assert from'node:assert/strict';import{recordReportReview,reportEligible,acceptedReportResult}from'../src/shared/report-acceptance.js';import{ReportDelivery}from'../src/control-plane/report-delivery.js';import{ReportDatasets}from'../src/runner/report-datasets.js';import{mkdtemp,rm}from'node:fs/promises';import os from'node:os';import path from'node:path';
const file=id=>({id,verificationHash:(id==='one'?'a':'b').repeat(64),sha256:(id==='one'?'c':'d').repeat(64),rowCount:2,complete:true});
function fixture(){const files=[file('one'),file('two')],e=f=>({status:'verified',binding:{fileId:f.id,verificationHash:f.verificationHash,sha256:f.sha256,rowCount:f.rowCount},calculationAudit:{status:'passed'},populationAudit:{selected:{datasetRef:'population'},comparisons:[]}});const job={taskIntent:'analysis',reportFiles:files,reportReviews:{},reportEvidence:{...e(files[0]),relatedReports:[e(files[1])]}};const result={outcome:'partial',handoffGate:{passed:true},investigation:{status:'blocked',goals:[{id:'original-question',required:true,status:'open'}]},reportAssessment:{fileId:'one',decision:'deliver_partial',coverage:'incomplete',issues:[{kind:'required_output',evidence:'External approval nodes not yet verified'}],deliverables:files.map(f=>({fileId:f.id,evidence:'Independently complete PC/mobile scope, not the missing approval nodes'}))},reportInspections:files.map(e)};return{job,result};}
test('explicit verified component delivery does not complete the original business goal',()=>{const{job,result}=fixture();recordReportReview(job,result);for(const f of job.reportFiles)assert.equal(reportEligible(job,f),true);assert.equal(acceptedReportResult(job),null);assert.equal(result.outcome,'partial');assert.equal(result.investigation.goals[0].status,'open');assert.equal(job.reportPartialDeliverySet.files.length,2);});
test('wrong formula/scope/source/format and missing file proof cannot become partial deliveries',()=>{for(const mutate of [r=>r.reportAssessment.issues.push({kind:'current_formula',evidence:'Amounts wrong'}),r=>r.reportAssessment.issues.push({kind:'current_scope',evidence:'Missing customer population'}),r=>r.reportAssessment.issues.push({kind:'current_source',evidence:'Wrong environment'}),r=>r.reportAssessment.issues.push({kind:'current_format',evidence:'Wrong requested file type'}),r=>r.reportInspections[1].binding.sha256='wrong',r=>r.reportAssessment.deliverables[1].fileId='foreign',r=>r.handoffGate.passed=false]){const{job,result}=fixture();mutate(result);recordReportReview(job,result);assert.equal(job.reportPartialDeliverySet,undefined);assert.equal(acceptedReportResult(job),null);}});
test('partial components require an explicit decision, complete file scope and current verification hash',()=>{const{job,result}=fixture();result.reportAssessment.decision='needs_review';recordReportReview(job,result);assert.equal(job.reportPartialDeliverySet,undefined);const next=fixture();next.job.reportFiles[1].complete=false;recordReportReview(next.job,next.result);assert.equal(next.job.reportPartialDeliverySet,undefined);const accepted=fixture();recordReportReview(accepted.job,accepted.result);accepted.job.reportFiles[0].verificationHash='e'.repeat(64);assert.equal(reportEligible(accepted.job,accepted.job.reportFiles[0]),false);});
test('partial outbox delivers only reviewed components in the same question and retries without rerunning queries',async t=>{const root=await mkdtemp(path.join(os.tmpdir(),'partial-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));const d=new ReportDatasets({maxRows:10,directory:path.join(root,'exports','J')});const src=await d.collect({sql:'synthetic',columns:['id','value'],params:[]},async()=>[[{id:'1',value:'0'}]]);const composed=await d.compose({sources:[{name:'s1',datasetRef:src.datasetRef,keyColumn:'id'}],columns:[{label:'编号',value:{op:'key'}},{label:'数值',value:{op:'field',source:'s1',column:'value'}}]});const final=await d.finalize({datasetRef:composed.datasetRef,requirement:'Synthetic component',expectedColumns:composed.columns,scopeEvidence:'Complete component only',populationRef:src.datasetRef,populationKey:'id',columnRules:composed.columns.map(label=>({label,definition:'Synthetic component',evidence:'Fixture'})),checks:[]});const f={...final.exportFile,questionGeneration:1};const job={id:'J',questionId:'q',status:'completed',result:{outcome:'partial'},reportFiles:[f],reportReviews:{[f.id]:{status:'accepted_partial',verificationHash:f.verificationHash}},reportPartialDeliverySet:{files:[{fileId:f.id,verificationHash:f.verificationHash}]}};const state={jobs:[job],questions:{q:{generation:1,messageId:'original',profile:'system-a',replyInThread:true}}};let calls=0,fail=true;const context={store:{read:async()=>structuredClone(state),transact:async fn=>fn(state)},config:{dataDir:root},feishu:{replyFile:async(id,file,options)=>{assert.equal(id,'original');assert.equal(options.profile,'system-a');calls++;if(fail)throw Error('network');return{data:{message_id:'component'}};}}};const service=new ReportDelivery(context);await service.enqueue(job);const key='J:'+f.id;assert.equal(state.reportDeliveries[key].partialDelivery,true);assert.equal(job.result.outcome,'partial');fail=false;state.reportDeliveries[key].retryAt=0;await service.retry();assert.equal(state.reportDeliveries[key].messageId,'component');await service.retry();assert.equal(calls,2);await service.close();});

test('transported program inspections survive Store lifecycle without depending on ephemeral Runner evidence',()=>{const{job,result}=fixture();delete job.reportEvidence;recordReportReview(job,result);assert.equal(job.reportReviews.one.status,'accepted_partial');assert.equal(job.reportReviews.two.status,'accepted_partial');assert.equal(acceptedReportResult(job),null);});
test('unreviewed population omissions cannot be released as partial components',()=>{const{job,result}=fixture();result.reportInspections[1].populationAudit.comparisons=[{datasetRef:'all-objects',keyColumn:'id',onlyReferenceCount:2}];recordReportReview(job,result);assert.equal(job.reportPartialDeliverySet,undefined);});

test('a foreign source-job inspection cannot release a file under a different task identity',()=>{const{job,result}=fixture();delete job.reportEvidence;job.reportFiles[0].sourceJobId='own-task';result.reportInspections[0].binding.sourceJobId='foreign-task';recordReportReview(job,result);assert.equal(job.reportPartialDeliverySet,undefined);});

test('incomplete partial-delivery selection continues file review instead of silently finishing without an attachment',async()=>{
 const{pendingPartialReportReview}=await import('../src/shared/report-acceptance.js');
 for(const deliverables of [null,undefined,[],[{fileId:'foreign',evidence:'not our file'}]]){const{job,result}=fixture();result.reportAssessment.deliverables=deliverables;const r=pendingPartialReportReview(job,result);assert.equal(r.outcome,'partial');assert.equal(r.investigation.status,'continue');assert.equal(r.investigation.blocker,null);assert.equal(r.reportReviewRequired,true);assert.match(r.investigation.nextStep,/不重复查询业务/);assert.equal(result.investigation.status,'blocked');assert.equal(job.reportPartialDeliverySet,undefined);}
 const{job,result}=fixture();assert.equal(pendingPartialReportReview(job,result),result);
});
test('structure-only document cannot replace independently verified statistical component delivery',async()=>{
 const{pendingPartialReportReview}=await import('../src/shared/report-acceptance.js');const{job,result}=fixture();job.tabularDelivery=true;delete job.reportEvidence;job.reportFiles[1].kind='document';delete result.reportInspections[1].calculationAudit;result.reportInspections[1].contentAudit={structure:'passed'};assert.equal(pendingPartialReportReview(job,result).reportReviewRequired,true);
 const other=fixture();other.result.handoffGate.passed=false;assert.equal(pendingPartialReportReview(other.job,other.result),other.result);
});

test('a PRD revision claimed by the online publisher is not sent as a Markdown attachment',async()=>{
 const item={...file('one'),format:'md',kind:'document',questionGeneration:2};
 const job={id:'job',questionId:'question',status:'completed',taskIntent:'analysis',
  result:{outcome:'partial',handoffGate:{passed:true}},reportFiles:[item],
  reportReviews:{one:{status:'accepted_partial',verificationHash:item.verificationHash}},
  reportPartialDeliverySet:{files:[{fileId:item.id,verificationHash:item.verificationHash}]}};
 const state={jobs:[job],questions:{question:{generation:2,messageId:'original',sequenceDocument:{
  jobId:job.id,generation:2,kind:'prd_revision',artifactId:item.id,phase:'delivered'
 }}},reportDeliveries:{}};
 const service=new ReportDelivery({store:{read:async()=>state,transact:async fn=>fn(state)},feishu:{}});
 await service.enqueue(job);
 assert.deepEqual(state.reportDeliveries,{});
 delete state.questions.question.sequenceDocument;
 await service.enqueue(job);
 assert.equal(Object.values(state.reportDeliveries)[0].item.id,item.id);
});

test('report supplement allows only hash-verified partial delivery with explicit unknowns',async()=>{
 const {markedUnknownDelivery}=await import('../src/shared/report-acceptance.js');
 const {job,result}=fixture();
 result.finalMessage='审批节点待核实';
 assert.equal(markedUnknownDelivery(job,result),false);
 job.currentQuestion='无法核实的数据明确标记';
 assert.equal(markedUnknownDelivery(job,result),true);
 assert.equal(markedUnknownDelivery(job,{...result,finalMessage:'完全正常'}),false);
 result.reportAssessment.issues.push({kind:'current_scope',evidence:'缺少门店'});
 assert.equal(markedUnknownDelivery(job,result),false);
 result.reportAssessment.issues.pop();
 job.reportFiles[0].sha256='f'.repeat(64);
 assert.equal(markedUnknownDelivery(job,result),false);
});

test('report supplement filtered sheet needs matching delivered master, exact target and no extra keys',async()=>{
 const {markedUnknownDelivery}=await import('../src/shared/report-acceptance.js');
 const make=()=>{
  const {job,result}=fixture();
  job.tabularDelivery=true;job.currentQuestion='无法核实的标记待核实';result.finalMessage='部分待核实';
  delete job.reportEvidence;
  const [master,part]=job.reportFiles,[a,b]=result.reportInspections;
  master.rowCount=a.binding.rowCount=5;
  a.binding.datasetRef='master';b.binding.datasetRef='child';
  const cmp=(datasetRef,rowCount)=>({datasetRef,keyColumn:'code',rowCount,onlyReferenceCount:0,onlyFileCount:0});
  const all=cmp('all',5),selected=cmp('selected',2),other={...cmp('master',5),onlyReferenceCount:3};
  a.populationAudit={selected:all,comparisons:[all]};
  b.populationAudit={selected,comparisons:[selected,other]};
  result.reportAssessment.scopeReview={evidence:'完整主表和风险子表',comparisons:[all,selected,other].map(c=>({...c,decision:'covered',evidence:'独立集合一致'}))};
  const book={...file('book'),kind:'document',format:'xlsx',rowCount:7};
  job.reportFiles.push(book);
  const tabs=[{...master,role:'data',populationAudit:a.populationAudit},{...part,role:'data',populationAudit:b.populationAudit}];
  result.reportInspections.push({status:'verified',binding:{...book,fileId:'book'},contentAudit:{structure:'passed',worksheets:tabs}});
  result.reportAssessment.deliverables.push({fileId:'book',evidence:'汇编'});
  return {job,result,other,tabs,a,b};
 };
 const ok=make();assert(markedUnknownDelivery(ok.job,ok.result));
 for(const change of [o=>o.other.onlyFileCount=1,o=>o.other.onlyReferenceCount=2,o=>o.a.binding.datasetRef='foreign',
   o=>o.tabs.pop(),o=>o.b.populationAudit.comparisons.shift(),o=>o.result.reportAssessment.scopeReview.comparisons.pop()]){
  const x=make();change(x);assert.equal(markedUnknownDelivery(x.job,x.result),false);
 }
});
