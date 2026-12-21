import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {withResults} from './verified-workbook-fixture.js';
import {reportFile} from '../src/shared/report-files.js';
import {inspectReport} from '../src/shared/report-inspection.js';
import {verifiedFileStepComplete} from '../src/runner/environment-investigator.js';

test('join independently checked local results to the exact expanded population, preserving unmatched keys and repeated relations',async t=>{
 const {tools,root,job,args}=await withResults(t);
 assert(tools.spec.some(d=>d.tool==='compose_lookup_workbook'));
 const out=await tools.run('compose_lookup_workbook',args);
 assert(verifiedFileStepComplete('compose_lookup_workbook',out));
 const {exportFile,lookup}=out;
 assert.equal(exportFile.format,'xlsx');
 assert.deepEqual([lookup.keys,lookup.matched,lookup.missing,lookup.links],[3,2,1,4]);
 const view=await tools.run('inspect_report',{fileId:exportFile.id});
 assert.equal(view.status,'verified');assert.equal(view.calculationAudit.checkedRows,7);
 const b=new ExcelJS.Workbook();await b.xlsx.load((await reportFile(root,job.id,exportFile)).content);
 const [main,links]=b.worksheets;
 assert.deepEqual(main.getRow(2).values.slice(1),['0009',2,'已匹配','流转中']);
 assert.deepEqual(main.getRow(3).values.slice(1),['90071992547409931234',1,'已匹配','完成']);
 assert.equal(main.getRow(4).getCell(3).value,'未匹配');
 assert.equal(main.getRow(4).getCell(4).value,null);
 assert.equal(links.rowCount,5);
 assert.deepEqual(links.getRow(4).values.slice(1,7),['4','1','0007','03','["0007"]','未匹配']);
 assert.deepEqual(links.getRow(5).values.slice(1),['6','1','0009','05','0009','已匹配','流转中']);
});
test('lookup refuses outside or repeated lookup keys, unregistered files, names from another project, and unexplained gaps',async t=>{
 const {tools,args}=await withResults(t);
 for(const delta of [{missing:'error'},{missingEvidence:''},{rightKey:'不存在'},{fileId:'other'},{title:''},{inputKey:'nope'},{projectId:'other'},{valueColumn:'fake'}]){
  await assert.rejects(tools.run('compose_lookup_workbook',{...args,...delta}),e=>e.code==='REPORT_INPUT');
 }
 const outside=await withResults(t,{records:[{key:'0009',state:'完成'},{key:'外部',state:'不属于输入'}]});
 await assert.rejects(outside.tools.run('compose_lookup_workbook',outside.args),/范围外/);
 const repeated=await withResults(t,{records:[{key:'0009',state:'0009'},{key:'0007',state:'0009'}]});
 await assert.rejects(repeated.tools.run('compose_lookup_workbook',{...repeated.args,rightKey:'环节',valueColumn:'编号'}),/重复/);
});
test('inspection replays source blocks, CSV verification and input membership instead of trusting a successful worksheet flag',async t=>{
 const {tools,args,job,root,directory}=await withResults(t);
 const {exportFile}=await tools.run('compose_lookup_workbook',args);
 const saved={...job,reportFiles:[...job.reportFiles,exportFile]};
 const check=()=>inspectReport(root,saved,{fileId:exportFile.id});
 assert.equal((await check()).status,'verified');
 const manifest=JSON.parse(await readFile(path.join(directory,'datasets',args.datasetRef+'.json')));
 const names=[path.join(directory,'datasets',manifest.storage.parts[0].name),path.join(directory,job.reportFiles[0].filename)];
 for(const name of names){
  const copy=await readFile(name);await writeFile(name,Buffer.concat([copy,Buffer.from(' ')]));
  await assert.rejects(check());await writeFile(name,copy);
 }
});


test('a verified report-only handoff survives disposal of an ephemeral analysis checkout, never bypasses a missing source or invalid receipt',async t=>{
 const {validateHandoff}=await import('../src/runner/harness.js');
 const {tools,root,job,args}=await withResults(t);
 const {exportFile:f}=await tools.run('compose_lookup_workbook',args);
 job.reportFiles.push({...f,sourceJobId:job.id,questionGeneration:1});
 const result={outcome:'ready',summary:'已核对',finalMessage:'明细核验通过',handoff:{
  artifacts:[{path:f.filename,kind:'report'}],checks:[{id:'original-question',required:true,status:'passed',evidence:'文件回读通过'}],risks:[],returnTo:'none'}};
 const review=()=>validateHandoff(job,result,root+'/expired-source-checkout',{dataDir:root});
 const gate=await review();
 assert.deepEqual(gate.issues,[]);
 assert.equal(gate.verifiedArtifacts[0].sha256,f.sha256);
 assert.equal(gate.verifiedArtifacts[0].namespace,'task-report');
 job.reportFiles.at(-1).verificationHash='0'.repeat(64);
 assert((await review()).issues.length);
 job.reportFiles.at(-1).verificationHash=f.verificationHash;
 result.handoff.artifacts.push({path:'no-code.js',kind:'code'});
 await assert.rejects(review,{code:'ENOENT'});
});
