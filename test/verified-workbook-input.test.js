import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import {fixture,recipe,sha} from './verified-workbook-fixture.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {reportFile} from '../src/shared/report-files.js';

for(const legacy of [true,false]){
 test('verified workbook input selects only a named data sheet, replays filters and preserves every split item, legacy='+legacy,async t=>{
  const {tools,bytes,directory,open}=await fixture(t,{legacy,prefix:legacy});
  assert.match(tools.spec.find(d=>d.tool==='import_task_input').description,/XLSX/);
  const info=await tools.run('import_task_input',{attachmentId:'book',describe:true});
  assert.deepEqual(info.worksheets.map(s=>s.name),['清单','其他']);
  const result=await tools.run('import_task_input',recipe);
  assert.equal(result.rowCount,4);
  assert.deepEqual(result.preview.map(r=>[r.input_row,r.record,r.raw,r.position,r.entity]),[
   ['2','01','0009、90071992547409931234','1','0009'],['2','01','0009、90071992547409931234','2','90071992547409931234'],
   ['4','03','["0007"]','1','0007'],['6','05','0009','1','0009']]);
  assert.equal(result.inputEvidence.sha256,sha(bytes));
  assert.equal(result.inputEvidence.originalRows,5);assert.equal(result.inputEvidence.filteredRows,3);
  assert.equal(result.inputEvidence.rowCount,4);
  const d=JSON.parse(await readFile(path.join(directory,'datasets',result.datasetRef+'.json')));
  assert.equal(d.storage.rowCount,4);assert.deepEqual(d.data.inputEvidence.recipe,recipe);
  const resumed=await open();
  const again=await resumed.run('read_dataset',{datasetRef:result.datasetRef,offset:1,column:'entity'});
  assert.equal(again.value,result.preview[1].entity);assert.equal(again.rowCount,4);
 });
}
test('prefixed OOXML with signed historical cells is revisable and independently replayed',async t=>{
 const {job,root,tools}=await fixture(t);
 const v=await tools.run('revise_report_file',{attachmentId:'book',sheetNames:['清单'],filters:[{column:'有效',op:'eq',value:'是'}],requirement:'只保留有效行'});
 assert.equal(v.worksheets[0].rowCount,4);assert.equal(v.worksheets[0].columnCount,5);
 assert.equal((await inspectReport(root,{...job,reportFiles:[v.exportFile]},{fileId:v.exportFile.id})).calculationAudit.checkedRows,4);
 const f=await reportFile(root,job.id,v.exportFile,{includeReceipt:true});assert(f.receipt.contentAudit.actualCellsVerified);
});
test('invalid proof, altered cell, hidden data, merges, date and formula never leave a partial checkpoint',async t=>{
 for(const option of [
  {alter:a=>delete a.worksheets[0].verificationHash},{alter:a=>a.worksheets[0].checkedCells++},
  {alter:a=>a.worksheets[0].rowCount--},{alter:a=>a.worksheets[0].sha256=sha('different')},
  {mutate:s=>s.getCell('A2').value='changed'},{mutate:s=>s.getCell('E1').value='different'},
  {mutate:s=>s.getRow(4).hidden=true,legacy:false},{mutate:s=>s.getColumn(2).hidden=true,legacy:false},
  {mutate:s=>s.state='veryHidden',legacy:false},{mutate:s=>s.mergeCells('C4:D4'),legacy:false},
  {mutate:s=>s.getCell('B3').value={formula:'1+1',result:2},legacy:false},
  {mutate:s=>s.getCell('B3').value=new Date(),legacy:false},{access:()=>Buffer.from('different')}
 ]){
  const {tools,directory}=await fixture(t,option);
  await assert.rejects(tools.run('import_task_input',recipe),e=>e.code==='REPORT_INPUT');
  assert.deepEqual(await readdir(path.join(directory,'datasets')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);
 }
});
test('scope, ambiguity, hidden parameters, type mistakes and blank items fail closed',async t=>{
 const {tools,attachment}=await fixture(t);
 for(const delta of [
  {attachmentId:'untrusted'},{sheetName:'说明'},{sheetName:undefined},{sheetName:'missing'},{file:'/other'},
  {columns:[{index:10,as:'missing'}]},{filters:[{column:'未登记',op:'eq',value:'是'}]},
  {filters:[{column:'有效',op:'eq',value:'是',sql:'anything'}]},
  {expand:{...recipe.expand,separator:''}},{expand:{...recipe.expand,as:'raw'}},{columns:[{index:0,as:'__proto__'}]}
 ])await assert.rejects(tools.run('import_task_input',{...recipe,...delta}),e=>e.code==='REPORT_INPUT');
 for(const key of ['originProfile','chatId','projectId','sourceEnvironment','sha256','sourceJobId']){
  const previous=attachment.source[key];attachment.source[key]='other';
  await assert.rejects(tools.run('import_task_input',recipe),e=>e.code==='REPORT_INPUT');
  attachment.source[key]=previous;
 }
 for(const raw of ['001、、002','["01","02"]','',null]){
  const {tools:other}=await fixture(t,{content:[['r','是','多对象',raw,null]]});
  await assert.rejects(other.run('import_task_input',recipe),e=>e.code==='REPORT_INPUT');
 }
});


test('file and source reviewers get the scoped lookup procedure only on an actual delivered workbook',async t=>{
 const {inquiryAcceptanceGuidance,inquiryExecutionContract}=await import('../src/shared/inquiry-execution.js');
 const {taskInputNotice}=await import('../src/runner/codex-executor.js');
 const {job}=await fixture(t);
 const items=job.attachments.filter(x=>x.source);
 for(const hint of [inquiryAcceptanceGuidance(job),JSON.stringify(inquiryExecutionContract(job)),taskInputNotice(items)]){
  assert.match(hint,/compose_lookup_workbook/);assert.match(hint,/describe/);assert.match(hint,/未匹配/);
 }
 assert.doesNotMatch(taskInputNotice([{id:'image'}]),/compose_lookup_workbook/);
 assert.doesNotMatch(inquiryAcceptanceGuidance({...job,attachments:[]}),/compose_lookup_workbook/);
});

test('expanded rows respect the existing export authorization and never produce an incomplete key set',async t=>{
 const {tools,directory}=await fixture(t,{exportMaxRows:3});
 await assert.rejects(tools.run('import_task_input',recipe),e=>e.code==='REPORT_INPUT'&&/授权/.test(e.message));
 assert.deepEqual(await readdir(path.join(directory,'datasets')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);
});
test('an unbound copy and a redirected question cannot be used as a prior delivery',async t=>{
 for(const delta of [{uploadedCopy:true},{questionId:'unrelated'},{deliveredAt:null}]){
  const {tools,attachment}=await fixture(t);
  Object.assign(attachment.source,delta);
  await assert.rejects(tools.run('import_task_input',recipe),e=>e.code==='REPORT_INPUT');
 }
});
test('both profile types can rebuild a complete typed key set after import with no connection',async t=>{
 for(const kind of ['mysql','mongodb']){
  const {tools,open}=await fixture(t,{kind});
  const x=await tools.run('import_task_input',recipe);
  const next=await open();
  const keys=await next.run('collect_dataset_values',{datasetRef:x.datasetRef,columns:['entity'],nulls:'error'});
  assert.equal(keys.count,3);assert.equal(keys.truncated,false);
  assert.deepEqual(keys.sample,['0009','90071992547409931234','0007']);
 }
});
