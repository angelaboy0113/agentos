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
test('count mismatches, width errors, oversized cells and changed source hashes never publish a workbook',async t=>{
 const {root,csv}=await fixture(t),row=['001','a','2',''],good=await csv([row]);
 for(const input of [await csv([row],'bad',0),await csv([row],'bad',2),await csv([['only one']]),
    await csv([['1','X'.repeat(32768),'0','']]),await csv([row],'bad',-1)]){
  await assert.rejects(prepareReportAttachment([input,good],'不应发出'),e=>e.code==='DELIVERY_WORKBOOK_LAYOUT');
  assert.equal((await readdir(root)).some(x=>x.startsWith('.delivery-')),false);
 }
 await assert.rejects(prepareReportAttachment([good,{...good,sha256:'0'.repeat(64)}],'不应发出'),/摘要/);
 await assert.rejects(prepareReportAttachment([good,good],'超限',{maxBytes:32}),e=>e.code==='DELIVERY_ATTACHMENT_TOO_LARGE');
 const link=await prepareReportAttachment([good,good],'超限',{maxBytes:32,allowDownload:true});
 try{assert.equal(link.parts.length,1);assert(link.parts[0].bytes>32);}finally{await link.close();}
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
