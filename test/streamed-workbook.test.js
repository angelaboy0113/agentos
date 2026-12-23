import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdtemp,rm,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {SaxesParser} from 'saxes';
import ExcelJS from 'exceljs';
import {hashFile} from '../src/shared/file-digest.js';
import {prepareReportAttachment,records,reportDisplayStem} from '../src/shared/report-parts.js';
import {encodeReportCsv} from '../src/shared/report-revision.js';
import {planCsvSheets,writeCsvWorkbook,encodeSheetText,decodeSheetText} from '../src/shared/csv-workbook-stream.js';

const labels=['编号','说明','金额','原样文本'];
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'workbook-'));t.after(()=>rm(root,{recursive:true,force:true}));
 async function csv(rows,name='明细',count=rows.length,headers=labels){
  const bytes=encodeReportCsv(headers,rows),file=path.join(root,randomUUID()+'.csv');
  await writeFile(file,bytes);
  return {file,name,bytes:bytes.length,rowCount:count,sha256:await hashFile(file)};
 }
 return {root,csv};
}
async function readXml(file,n){
 const zip=await JSZip.loadAsync(await readFile(file),{checkCRC32:true});
 const xml=await zip.file('xl/worksheets/sheet'+n+'.xml').async('string'),parser=new SaxesParser();
 const values={};let id='';
 parser.on('opentag',node=>{assert.notEqual(node.name,'f');if(node.name==='c'){assert.equal(node.attributes.t,'str');id=node.attributes.r;}});
 parser.on('text',s=>{if(id)values[id]=(values[id]??'')+s;});
 parser.on('closetag',node=>{if(node.name==='c')id='';});parser.write(xml).close();
 assert.match(xml,/state="frozen"/);assert.match(xml,/<autoFilter ref="A1:/);
 return values;
}
test('independent XML reader preserves CRLF, literal entities, quotes, padded codes and formula-like text on retry',async t=>{
 const {csv}=await fixture(t);
 const rows=[['000245','前\r\n后\r"含引号",换行\n &amp; &#13; &lt;A&gt; <a/b>','0000.2000','=SUM(A2:A3)'],
  ['\uFEFF010','  空格 👀 &amp;amp;  ','','_x000D_'],['','','',''],['0199','\u000b','-0','+008']];
 const files=[await csv(rows),await csv([])];
 let previous;
 for(let k=0;k<2;k++){
  const bundle=await prepareReportAttachment(files,'每周对比');
  try{
   assert.equal(bundle.parts.length,1);
   const f=bundle.parts[0];assert.equal(f.name,'每周对比.xlsx');if(previous)assert.equal(f.sha256,previous);previous=f.sha256;
   const raw=await readXml(f.file,1);
   assert.equal(raw.B2,rows[0][1]);assert.equal(raw.A2,rows[0][0]);assert.equal(raw.D2,rows[0][3]);assert.equal(raw.A3,rows[1][0]);
   assert.equal(raw.B3,rows[1][1]);assert.equal(raw.D3,'_x005F_x000D_');assert.equal(raw.B5,'_x000B_');assert.equal(raw.C2,'0000.2000');
   assert.equal(raw.A4,undefined);assert.equal(raw.A5,'0199');assert.equal(raw.D5,'+008');
   assert.deepEqual(Object.values(await readXml(f.file,2)),labels);
  }finally{await bundle.close();}
 }
});
test('sheet rollover uses original header and counts records not physical lines, including legacy missing counts',async t=>{
 const {root,csv}=await fixture(t),f=await csv(Array.from({length:5},(_,i)=>[String(i),'a\r\nb','1','']));
 delete f.rowCount;
 const plan=await planCsvSheets(f,file=>records(file,65536),x=>x,'商品',2);
 assert.deepEqual(plan.sheets.map(s=>s.count),[2,2,1]);
 const target=path.join(root,'draft.xlsx'),book=new ExcelJS.Workbook();
 for(const s of plan.sheets){const tab=book.addWorksheet(s.name);s.id=tab.id;tab.getCell('A1').value='Header';}
 await writeCsvWorkbook({target,shell:await book.xlsx.writeBuffer(),plans:[plan]});
 for(const [i,size] of [2,2,1].entries()){
  const raw=await readXml(target,i+1);assert.equal(raw.A1,labels[0]);assert.equal(raw.A2,String(i*2));assert.equal(raw.B2,'a\r\nb');assert.equal(raw['A'+(size+2)],undefined);
 }
});
test('count mismatches, width errors, oversized headers and changed source hashes never publish a workbook',async t=>{
 const {root,csv}=await fixture(t),row=['001','a','2',''],good=await csv([row]);
 for(const input of [await csv([row],'bad',0),await csv([row],'bad',2),await csv([['only one']]),
    await csv([row],'bad',1,['X'.repeat(32768),...labels.slice(1)]),await csv([row],'bad',-1)]){
  await assert.rejects(prepareReportAttachment([input,good],'不应发出'),e=>e.code==='DELIVERY_WORKBOOK_LAYOUT');
  assert.equal((await readdir(root)).some(x=>x.startsWith('.delivery-')),false);
 }
 await assert.rejects(prepareReportAttachment([good,{...good,sha256:'0'.repeat(64)}],'不应发出'),/摘要/);
 await assert.rejects(prepareReportAttachment([good,good],'超限',{maxBytes:32}),e=>e.code==='DELIVERY_ATTACHMENT_TOO_LARGE');
 const link=await prepareReportAttachment([good,good],'超限',{maxBytes:32,allowDownload:true});
 try{assert.equal(link.parts.length,1);assert(link.parts[0].bytes>32);}finally{await link.close();}
});
test('oversized arrays and text keep distinct source coordinates, exact bytes and stable retries',async t=>{
 const {csv,root}=await fixture(t);
 const items=Array.from({length:800},(_,i)=>({code:'000'+i,name:'香料 & <A> 规格 '+i,tags:[i,null],note:'=1+1'}));
 const a=JSON.stringify(items),b='线'.repeat(32766)+'💡\r\n'+'尾'.repeat(35000);
 const files=[await csv([['001',a,'0001.20',b],['001','好','0','']],'门店',2,['记录ID（id）','商品','金额','备注']),
  await csv([['001',b,'0','']],'长字段明细')];
 let prior;
 for(let i=0;i<2;i++){
  const built=await prepareReportAttachment(files,'业务明细');
  try{
   const [part]=built.parts;assert.match(part.name,/\.xlsx$/);
   const meta=part.longFields;assert.equal(meta.cells,3);assert.equal(meta.sheet,'长字段明细 2');
   if(prior)assert.equal(part.sha256,prior);prior=part.sha256;
   const primary=await readXml(part.file,1),other=await readXml(part.file,2),details=await readXml(part.file,3);
   assert.equal(primary.A2,'001');assert.equal(primary.B3,'好');assert.equal(primary.C2,'0001.20');
   const columns=Object.fromEntries(Object.entries(details).filter(([key])=>/^[A-Z]+1$/.test(key)).map(([k,v])=>[v,k.slice(0,-1)]));
   const rows=new Map();
   for(let n=2;n<=meta.rows+1;n++){
    const get=h=>details[columns[h]+n],k=get('关联标识');
    if(!rows.has(k))rows.set(k,[]);
    const values=rows.get(k);assert.equal(+get('序号'),values.length+1);values.push(get('原始内容'));
    if(get('原字段')==='商品'){
     assert.equal(get('记录ID（id）'),'001');assert.equal(get('编码（code）'),items[values.length-1].code);
     assert.equal(get('名称（name）'),items[values.length-1].name);
    }
   }
   assert.equal(rows.size,3);
   for(const [v,original] of [[primary.B2,a],[primary.D2,b],[other.B2,b]]){
    assert.match(v,/长字段明细 2/);
    const values=rows.get(v.split('｜')[1]);assert.ok(values);
    assert.equal(original===a?'['+values.join(',')+']':values.join(''),original);
   }
  }finally{await built.close();}
 }
 assert.equal((await readdir(root)).some(f=>f.startsWith('.delivery-')),false);
});
test('unrepresentable array numbers, long items and line breaks use lossless chunks; a single CSV stays unchanged',async t=>{
 const {csv}=await fixture(t);
 const strict='甲'.repeat(32767),unsafe='[9007199254740999,'+'1,'.repeat(18000)+'0]';
 const wrapped='前\r\n'.repeat(254)+'后',bigItem=JSON.stringify(['a'.repeat(32769)]);
 const input=await csv([[strict,unsafe,wrapped,bigItem]]);
 const one=await prepareReportAttachment([input],'单表');
 try{assert.equal(one.parts[0].sha256,input.sha256);assert.equal(one.parts[0].longFields,undefined);}finally{await one.close();}
 const many=await prepareReportAttachment([input,await csv([])],'三类');
 try{
  const [part]=many.parts;assert.equal(part.longFields.cells,3);
  const main=await readXml(part.file,1),detail=await readXml(part.file,3);
  assert.equal(main.A2,strict);
  const data=Object.keys(detail).find(r=>detail[r]==='原始内容').slice(0,-1);
  for(const [id,value] of [['B2',unsafe],['C2',wrapped],['D2',bigItem]]){
   const key=main[id].split('｜')[1],chunks=[];
   for(let n=2;n<=part.longFields.rows+1;n++)if(detail['A'+n]===key)chunks.push(detail[data+n]);
   assert.equal(chunks.join(''),value);
  }
 }finally{await many.close();}
});
test('escape codes are literal and invalid entities are never silently rewritten',()=>{
 for(const v of ['_x000d_', '_x000A_x003C_', '_X0012__x000D_','_x005F_\n\r','<>&\r\n\0\u000b',' &foo; &amp;lt; &#13;','\uFFFFx'])assert.equal(decodeSheetText(encodeSheetText(v)),v);
 assert.throws(()=>decodeSheetText('&bad;'),/内容/);
});
test('fresh comparison beats unrelated previous export title but preserves authoritative explicit names',()=>{
 assert.equal(reportDisplayStem('核对下商品主数据信息，列出差异','帮我导出订单列表'),'商品主数据差异核对');
 assert.equal(reportDisplayStem('比对合同状态是否一致','导出补贴清单'),'合同状态差异核对');
 assert.equal(reportDisplayStem('比对商品，列出差异','导出补贴清单','已核准标题.xlsx'),'已核准标题');
 assert.equal(reportDisplayStem('比对商品，列出差异，文件名为月度核对.xlsx','导出合同'),'月度核对');
 assert.equal(reportDisplayStem('核对下这个是否一致','导出商品清单'),'商品清单');
});

test('a single linked value spanning detail pages reassembles in order and tampering fails closed',async t=>{
 const {planLongFields}=await import('../src/shared/workbook-long-fields.js');
 const {root,csv}=await fixture(t);
 const original=JSON.stringify(Array.from({length:5},(_,i)=>({code:i,name:'🍐'.repeat(4000)})));
 const source=await csv([['1','a','1',''],['1','b','2',''],['3',original,'3','']]);
 for(const tamper of [false,true]){
  const plan=await planCsvSheets(source,f=>records(f,1000000),s=>s,'清单',2);
  const book=new ExcelJS.Workbook();
  function add(s){const tab=book.addWorksheet(s.name);tab.getCell('A1').value='Header';s.id=tab.id;}
  plan.sheets.forEach(add);
  const detail=await planLongFields([plan],s=>s,2);
  assert.deepEqual(detail.sheets.map(s=>s.count),[2,2,1]);
  detail.sheets.forEach(add);
  if(tamper){
   const stream=detail.rows;
   detail.rows=async function*(){
    let n=0;
    for await(const row of stream()){
     if(++n===4)row[row.length-1]='omitted';
     yield row;
    }
   };
  }
  const target=path.join(root,'test-'+String(tamper)+'.xlsx');
  const run=writeCsvWorkbook({target,shell:await book.xlsx.writeBuffer(),plans:[plan,detail]});
  if(tamper)await assert.rejects(run,{code:'DELIVERY_WORKBOOK_LAYOUT',layoutReason:'detail'});
  else{
   assert.deepEqual(await run,{sheet:'长字段明细',pages:3,cells:1,rows:5});
   const header=await readXml(target,2);
   assert.match(header.B2,/长字段明细 至 长字段明细 3｜S2-B2/);
   assert.equal((await readXml(target,5)).B2,'5');
  }
 }
});

test('parallel audited descriptions give short labels without exposing raw prompts or overriding titles',async()=>{
 const {labelReportTables}=await import('../src/shared/report-parts.js');
 const files=['基本信息','标签清单','分组明细'].map(key=>({file:'source.csv',requirement:'核对资料'+key+'明细'}));
 assert.deepEqual(labelReportTables(files).map(f=>f.name),['基本信息','标签清单','分组明细']);
 assert.equal(files[0].name,undefined);
 for(const extra of [{name:'固定表名'},{requirement:'账号私钥/不要写入'},{requirement:'核对资料密码明细'},{requirement:undefined}]){
  const input=[{...files[0],...extra},files[1]];
  assert.equal(labelReportTables(input),input);
 }
});
