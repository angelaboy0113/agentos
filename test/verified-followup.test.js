import test from 'node:test';
import assert from 'node:assert/strict';
import {alignReportHandoff} from '../src/shared/report-acceptance.js';
import {summaryReportStem} from '../src/shared/report-parts.js';
import {assessInvestigation} from '../src/shared/investigation-review.js';

function fixture(){
 const file={id:'r',sourceJobId:'job',questionGeneration:3,sha256:'a'.repeat(64),verificationHash:'b'.repeat(64),filename:'r.csv',rowCount:14,complete:true};
 const binding={...file,fileId:file.id};
 const job={id:'job',questionGeneration:3,stage:'developer',taskIntent:'analysis',currentQuestion:'导出销售报表',reportFiles:[file],reportReviews:{r:{status:'awaiting_review',verificationHash:file.verificationHash}},
  reportEvidence:{binding,status:'verified',calculationAudit:{status:'passed',checkedRows:14}}};
 const goal={id:'original-question',required:true,status:'verified',evidence:'按申请单核对全部14笔，覆盖口径和金额一致'};
 const result={outcome:'ready',reportAssessment:{decision:'deliver',fileId:'r',coverage:'complete',issues:[]},
 investigation:{status:'complete',goals:[goal],attempts:['逐笔复算']},handoff:{checks:[{id:'scope',status:'passed',required:true,evidence:'14笔'}],artifacts:[{kind:'report',path:'r.csv'}],risks:[],returnTo:'none'}};
 return {job,result};
}
test('verified followup copies the attested original goal only once and retains all original checks',()=>{
 const {job,result}=fixture(),aligned=alignReportHandoff(job,result);
 assert.equal(result.handoff.checks.length,1);
 assert.deepEqual(aligned.handoff.checks[1],{id:'original-question',required:true,status:'passed',evidence:result.investigation.goals[0].evidence});
 assert.equal(alignReportHandoff(job,aligned),aligned);
 assert.equal(assessInvestigation(job,aligned).outcome,'ready');
});
test('verified followup never invents evidence, overwrites failed checks or accepts stale bindings',()=>{
 for(const edit of [
  (j,r)=>r.investigation.goals[0].status='open',(j,r)=>r.investigation.goals[0].evidence=' ',
  (j,r)=>r.investigation.goals.push(r.investigation.goals[0]),(j,r)=>r.investigation.blocker={kind:'login'},
  (j,r)=>r.handoff.checks[0].status='failed',(j,r)=>r.handoff.checks.push({id:'original-question',required:true,status:'not_run'}),
  (j,r)=>r.reportAssessment.coverage='incomplete',(j,r)=>r.reportAssessment.decision='needs_review',
  (j,r)=>r.reportAssessment.issues.push({kind:'current_scope',evidence:'缺少一个区域'}),
  (j,r)=>r.reportAssessment.deliverables=[{fileId:'r',evidence:'主表'},{fileId:'missing',evidence:'另一表'}],
  (j,r)=>r.outcome='partial',(j,r)=>r.handoff.artifacts[0].path='different.csv',
  j=>j.reportEvidence.binding.sha256='c'.repeat(64),j=>j.reportEvidence.binding.verificationHash='d'.repeat(64),
  j=>j.reportEvidence.binding.rowCount=0,j=>j.reportEvidence.binding.sourceJobId='wrong',
  j=>j.reportEvidence.calculationAudit.status='failed',j=>j.reportEvidence.calculationAudit.checkedRows=1,
  j=>j.questionGeneration++,j=>j.reportFiles[0].complete=false,
  (j,r)=>{r.reportInspections=[j.reportEvidence];delete j.reportEvidence;}
 ]){
  const {job,result}=fixture();edit(job,result);assert.equal(alignReportHandoff(job,result),result,String(edit));
 }
});
function summary(){
 return {deliveredSummary:{version:1,dimensions:[2,0]},sources:[{derivation:{kind:'dataset_summary',args:{groupColumns:['m','s']}}}],
 formulas:[{label:'门店合计',value:{column:'total'}},{label:'状态',value:{column:'s'}},{label:'月份',value:{column:'m'}}]};
}
test('verified followup names use actual group columns, not aliases, totals or stale detail names',()=>{
 assert.equal(summaryReportStem(summary(),'渠道订单明细.csv'),'渠道订单_按月份和状态汇总');
 assert.equal(summaryReportStem(summary(),'业务导出清单'),'按月份和状态汇总');
 const a=summary();a.formulas[2].label='产品线';a.formulas[1].label='渠道';
 assert.equal(summaryReportStem(a,'交易明细_按年度汇总'),'交易_按产品线和渠道汇总');
 a.sources[0].derivation.args.groupColumns=['s'];a.deliveredSummary.dimensions=[0];
 assert.equal(summaryReportStem(a,'客户清单'),'客户_按渠道汇总');
 assert.equal(summaryReportStem({},'客户清单'),'');
});
test('verified followup names keep safe dimensions and bound filename length',()=>{
 const a=summary();a.formulas[2].label='token';assert.doesNotMatch(summaryReportStem(a,'report-00000000-0000-4000-8000-000000000000.csv'),/report-|token/i);
 const title=summaryReportStem(summary(),'商品'.repeat(80));
 assert(title.endsWith('按月份和状态汇总')&&Buffer.byteLength(title)<=220);
});
test('verified followup supports runner snapshots with generation only on the registered file',()=>{
 const {job,result}=fixture();
 delete job.questionGeneration;
 const aligned=alignReportHandoff(job,result);
 assert.equal(aligned.handoff.checks.at(-1).id,'original-question');
 assert.equal(job.reportFiles[0].questionGeneration,3);
 job.reportReviews.r.status='revision_required';
 assert.equal(alignReportHandoff(job,result),result);
});
