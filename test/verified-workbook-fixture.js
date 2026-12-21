import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {writeVerifiedDocument,documentDirectory,inspectDocumentBytes} from '../src/shared/document-artifacts.js';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {createEnvironmentTools} from '../src/runner/environment-tools.js';

export const sha=x=>createHash('sha256').update(x).digest('hex');
export const recipe={
 attachmentId:'book',sheetName:'清单',
 columns:[{index:0,as:'record'},{index:3,as:'raw'}],
 filters:[{column:'有效',op:'eq',value:'是'},{column:'类别',op:'eq',value:'多对象',normalization:'ignore_spaces'}],
 expand:{column:'raw',separator:'、',as:'entity',ordinal:'position',unwrapSingleton:true}
};

export async function fixture(t,{legacy=true,prefix=true,mutate,alter,projectId='alpha',root,content,kind='mysql',access,exportMaxRows='all',onProgress}={}){
 if(!root){
  root=await mkdtemp(path.join(os.tmpdir(),'verified-sheet-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
 }
 const profile='bot-'+projectId;
 const job={id:'job-'+projectId,questionId:'new-'+projectId,chatId:'chat',originMessageId:'message',replyToMessageId:'message',projectId,
  senderId:'sender-'+projectId,sourceEnvironment:'prd',originChatType:'group',originProfile:profile,taskIntent:'analysis',stage:'developer',
  tabularDelivery:true,currentQuestion:'按清单核实对应状态',reportFiles:[],attachments:[]};
 const parent={...job,id:'prior-'+projectId,questionId:'ancestor-'+projectId};
 const headers=['记录','有效','类别','相关编号','说明'];
 const rows=content??[['01','是','多 对象','0009、90071992547409931234',null],['02','否','多对象','other',null],
  ['03','是','多对象','["0007"]','备注'],['04','是','其他','0008',null],['05','是','多对象','0009','核对']];
 const wb=new ExcelJS.Workbook();
 wb.created=wb.modified=new Date('2000-01-01T00:00:00Z');
 wb.addWorksheet('说明').addRow([{formula:'1+1',result:2}]);
 const sheet=wb.addWorksheet('清单');sheet.addRows([headers,...rows]);mutate?.(sheet);
 const alt=wb.addWorksheet('其他');alt.addRows([['名称'],['A']]);
 const archive=await JSZip.loadAsync(await wb.xlsx.writeBuffer());
 if(prefix)for(const n of ['workbook','sharedStrings','worksheets/sheet2','styles']){
  const p='xl/'+n+'.xml';
  const xml=(await archive.file(p).async('string')).replace(/<(\/?)([a-zA-Z0-9]+)(?=[\s/>])/g,'<$1x:$2').replace(' xmlns="',' xmlns:x="');
  archive.file(p,xml);
 }
 for(const f of Object.values(archive.files))f.date=new Date('2000-01-01T00:00:00Z');
 const bytes=await archive.generateAsync({type:'nodebuffer'});
 const hash=sha(bytes),auditHash=sha('independent audit');
 const proof=(name,cols,body)=>{
  const digest=sha(body.map(r=>JSON.stringify(r)+'\n').join(''));
  return {id:'table-'+name,role:'data',name,rowCount:body.length,sha256:digest,checkedCells:cols.length*body.length,
   verificationHash:sha(JSON.stringify([hash,digest,name,body.length,auditHash,cols])),...(!legacy?{columnCount:cols.length}:{})};
 };
 const audit={...await inspectDocumentBytes('xlsx',bytes),worksheets:[proof('清单',headers,rows),proof('其他',['名称'],[['A']]),{name:'说明',role:'notes',evidence:'说明'}],
  ...(!legacy?{actualCellsVerified:true}:{})};
 alter?.(audit);
 const report=await writeVerifiedDocument(await documentDirectory(root,parent.id),parent,{format:'xlsx',title:'原清单',purpose:'范围验证'},bytes,audit,legacy?{maintenance:{auditHash}}:{});
 const attachment={id:'book',source:{kind:'delivered-report',sha256:hash,sourceJobId:parent.id,questionId:parent.questionId,report,
  originProfile:profile,projectId,chatId:job.chatId,sourceEnvironment:job.sourceEnvironment,deliveredAt:'2026-01-01T00:00:00Z'}};
 job.attachments.push({id:'untrusted',type:'file'},attachment);
 const directory=await documentDirectory(root,job.id);
 const environment={kind,projectId,tier:'prd',database:'test'};
 const open=async()=>{
  const tools=await createEnvironmentTools(environment,{mode:'investigate',tables:[],collections:['events'],exportMaxRows,maxRows:20,timeoutMs:60000},{},{
   dataDir:root,exportDirectory:directory,reportJob:job,onProgress,readTaskInput:async id=>{if(id!=='book'&&id!=='untrusted')throw Error('not bound');return access?access(bytes):bytes;},
   connect(){throw Error('unexpected DB connection');}
  });
  t.after(()=>tools.close());
  return tools;
 };
 return {job,root,directory,attachment,bytes,headers,rows,environment,open,tools:await open()};
}


export async function withResults(t,opts={}){
 const f=await fixture(t,opts);
 const {job,directory,environment,open}=f;
 const dataset=new ReportDatasets({maxRows:'all',scope:sha(JSON.stringify(environment)),directory});
 const records=opts.records??[{key:'0009',state:'流转中'},{key:'90071992547409931234',state:'完成'}];
 const source=await dataset.collect({sql:'SELECT fixture',params:[],columns:['key','state']},async()=>[records]);
 const draft=await dataset.compose({sources:[{name:'s1',datasetRef:source.datasetRef,keyColumn:'key'}],columns:[
  {label:'编号',value:{op:'key'}},{label:'环节',value:{op:'field',source:'s1',column:'state'}}
 ]});
 const {exportFile}=await dataset.finalize({datasetRef:draft.datasetRef,requirement:'保留环节',scopeEvidence:'全部模拟对象',
  expectedColumns:draft.columns,populationRef:source.datasetRef,populationKey:'key',
  columnRules:draft.columns.map(label=>({label,definition:'保留原文',evidence:'全量合成数据'})),checks:[]});
 job.reportFiles.push({...exportFile,sourceJobId:job.id,questionGeneration:1});
 const tools=await open();
 const input=await tools.run('import_task_input',opts.recipe??recipe);
 const args={datasetRef:input.datasetRef,fileId:exportFile.id,inputKey:'entity',rightKey:'编号',valueColumn:'环节',
  missing:'keep',missingEvidence:'按已选完整范围核对过缺失编号，保留无匹配行。',title:'环节核对'};
 return {...f,tools,input,args};
}
