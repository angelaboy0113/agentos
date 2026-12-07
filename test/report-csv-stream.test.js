import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {streamReportCsv} from '../src/shared/report-csv-stream.js';

test('CSV stream preserves exact BOM, CRLF, multiline records and formula escaping across chunks',async t=>{
 const folder=await mkdtemp(path.join(tmpdir(),'report-csv-stream-'));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 const file=path.join(folder,'out.csv');
 const row=['中文\r\n"引号"','=ABC','-1.25',null,'长'.repeat(800)];
 const rows=Array.from({length:400},()=>row);
 const header=['备注','文本','金额','空值','长内容'];
 const bytes=Buffer.from('\uFEFF"备注","文本","金额","空值","长内容"\r\n'+
  ('"中文\r\n""引号""","\'=ABC","-1.25","","'+row[4]+'"\r\n').repeat(rows.length));
 const expected={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 let checks=0;
 assert.deepEqual(await streamReportCsv(header,rows,{file,check:async()=>{checks++;}}),expected);
 assert(checks>1);
 assert.deepEqual(await readFile(file),bytes);
 assert.deepEqual(await streamReportCsv(header,rows),expected);
});
