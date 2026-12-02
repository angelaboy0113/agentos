import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {countAnswerOnly,requiresTabularFile} from '../src/shared/count-answer.js';import {JsonStore} from '../src/shared/store.js';import {assessReportDelivery} from '../src/shared/report-acceptance.js';import {inquiryExecutionContract} from '../src/shared/inquiry-execution.js';
test('scalar counts across objects do not invent a file requirement; explicit outputs and unknown tasks retain it',()=>{
 for(const text of ['PRD环境 门店列表中是否热力门店=是的有多少家；从2026年10月1号到2026年11月13号多少家已拜访','SIT客户有多少个，其中多少个已下单','How many active warehouses?']){const j={currentQuestion:text,tabularDelivery:true};assert.equal(countAnswerOnly(j),true);assert.equal(requiresTabularFile(j),false);assert.equal(inquiryExecutionContract(j).fileRequired,false);assert.equal(assessReportDelivery(j,{outcome:'ready'}).outcome,'ready');}
 for(const text of ['多少家，导出完整CSV','逐店列出数量','按月份统计数量','每家客户的数量','多少家和费用金额','生成客户数量PPT','给我文件','未知任务']){const j={currentQuestion:text,tabularDelivery:true};assert.equal(requiresTabularFile(j),true,text);assert.equal(assessReportDelivery(j,{outcome:'ready'}).outcome,'partial',text);}
});
test('persisted intake isolates simultaneous projects and a later explicit export overrides scalar history',async t=>{const d=await mkdtemp(path.join(os.tmpdir(),'count-intake-'));t.after(()=>rm(d,{recursive:true,force:true}));const store=new JsonStore(path.join(d,'state.json'));const results=await Promise.all(['a','b'].map(projectId=>store.createJob({projectId,taskIntent:'analysis',originalQuestion:'客户有多少家',tabularDelivery:true})));for(const r of results)assert.equal(r.job.tabularDelivery,false);const exported=await store.createJob({projectId:'a',taskIntent:'analysis',originalQuestion:'客户有多少家',currentQuestion:'将上述结果导出Excel',tabularDelivery:true});assert.equal(exported.job.tabularDelivery,true);assert.equal((await store.getJob(results[1].job.id)).projectId,'b');});

test('conditional single-record lookup can answer in the card without an implicit export',()=>{
 const flags={tabularDelivery:true};
 for(const currentQuestion of ['PRD环境中，是否找到1220037571这个单据的回传信息，如果有，把全部相关信息都列出来','测试环境，有没有单据SO-420198？若有，请展示明细']) {
  const job={...flags,currentQuestion};
  assert.equal(inquiryExecutionContract(job).fileRequired,false);
  assert.equal(assessReportDelivery(job,{outcome:'ready'}).outcome,'ready');
 }
 for(const currentQuestion of ['有没有单据SO-420198，若有请展示并导出CSV','是否找到本月单据，如果有请列出明细','20261202当天有没有单据，若有请展示全部明细'])assert.equal(requiresTabularFile({...flags,currentQuestion}),true);
});
