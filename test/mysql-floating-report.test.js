import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {groupedDatasetStatement, aggregateStatement, linkedAggregateStatement, createEnvironmentTools} from '../src/runner/environment-tools.js';
import {ReportDatasets} from '../src/runner/report-datasets.js';

const types = new Map([
  ['samples',new Map([['id','bigint'],['parent','int'],['reading','double'],['ratio','float'],['other','real'],['amount','decimal'],['name','varchar']])],
  ['devices',new Map([['device','int'],['scale','double']])]
]);
const tables = new Map([...types].map(([table,fields])=>[table,[...fields.keys()]]));
const keys = new Map([['samples',['id']],['devices',['device']]]);
const q = {tables:['samples','devices'],maxRows:5,timeoutMs:1000,exportMaxRows:2000};
const count = {op:'count',as:'records'};
const detail = {table:'samples',groupColumns:['id','reading','ratio','other','amount','name'],aggregates:[count]};
const grouped = (args,pk=keys)=>groupedDatasetStatement(args,tables,types,q,new Map(),pk);
const link = {leftTable:'devices',rightTable:'samples',join:{leftColumn:'device',rightColumn:'parent'}};
const field = (table,column)=>({table,column});

test('MySQL floating fields are projected as database text in fast detail scans, without changing key or filter types',()=>{
  const s=grouped({...detail,filters:[{column:'reading',op:'>',value:-0.25}]});
  assert.match(s.sql,/CAST\(`reading` AS CHAR\) AS `reading`, CAST\(`ratio` AS CHAR\) AS `ratio`, CAST\(`other` AS CHAR\) AS `other`/);
  assert.match(s.sql,/`amount`, `name`, 1 AS `records`/);
  assert.match(s.sql,/WHERE `reading` > \? ORDER BY `id`$/);
  assert.deepEqual(s.params,[-0.25]);
  assert.deepEqual(s.cursor,{columns:['id'],expressions:['`id`'],exactIntegers:[true]});
  assert.deepEqual(s.columns,[...detail.groupColumns,'records']);
  assert.throws(()=>grouped({...detail,groupColumns:['id','CAST(reading AS CHAR)']}));
  assert.throws(()=>grouped({...detail,table:'outside'}));
});

test('group and sort keep numeric source semantics when the typed output has the same alias',()=>{
  const s=grouped({table:'samples',groupColumns:['reading','name'],aggregates:[count],rowKey:'key'});
  assert.match(s.sql,/CAST\(`reading` AS CHAR\) AS `reading`/);
  assert.match(s.sql,/GROUP BY `samples`\.`reading`, `name` ORDER BY `samples`\.`reading`, `name`$/);
  assert.deepEqual(s.rowKey.fields,['reading','name']);
  assert.equal(s.cursor,undefined);
  assert.equal(grouped({...detail,groupColumns:['reading']},new Map([['samples',['reading']]])).cursor,undefined);
});

test('cast approximate aggregates only after aggregation and never cast counts, exact DECIMAL or non-numeric extrema',()=>{
  const metrics=['sum','avg','max','min','count','count_distinct'].map(op=>({op,column:'ratio',as:'v_'+op}));
  const args={table:'samples',aggregates:[...metrics,{op:'sum',column:'amount',as:'cost'},{op:'max',column:'name',as:'label'}]};
  for(const s of [aggregateStatement(args,tables,types,q),grouped({...args,groupColumns:['parent']})]){
    for (const op of ['sum','avg','max','min']) assert.ok(s.sql.includes('CAST('+op.toUpperCase()+'(`ratio`) AS CHAR) AS `v_'+op+'`'));
    assert.match(s.sql,/COUNT\(`ratio`\) AS `v_count`, COUNT\(DISTINCT `ratio`\) AS `v_count_distinct`, SUM\(`amount`\) AS `cost`, MAX\(`name`\) AS `label`/);
  }
});

test('joined fast paths and null-preserving LEFT JOINs use qualified fields and numeric ON clauses',()=>{
  const args={...link,groupColumns:[field('samples','id'),field('devices','scale'),field('samples','reading')],aggregates:[{...count,table:'samples'}]};
  const fast=grouped(args);
  assert.match(fast.sql,/CAST\(`l`\.`scale` AS CHAR\) AS `scale`, CAST\(`r`\.`reading` AS CHAR\) AS `reading`/);
  assert.match(fast.sql,/STRAIGHT_JOIN .* ORDER BY `r`\.`id`$/);
  const single=grouped({...args,groupColumns:args.groupColumns.filter(g=>g.table==='samples')});
  assert.match(single.sql,/CAST\(`r`\.`reading` AS CHAR\) AS `reading`, 1 AS/);
  const left={...link,join:{...link.join,type:'left'},groupColumns:[field('devices','scale')],aggregates:[{op:'sum',table:'samples',column:'reading',as:'s'}],filters:[{table:'samples',column:'ratio',op:'>',value:0}]};
  for (const s of [linkedAggregateStatement(left,tables,types,q),grouped(left)]){
    assert.match(s.sql,/CAST\(SUM\(`r`\.`reading`\) AS CHAR\) AS `s`/);
    assert.match(s.sql,/LEFT JOIN .* ON .* AND `r`\.`ratio` > \? WHERE 1=1/);
    assert.deepEqual(s.params,[0]);
  }
  assert.match(grouped(left).sql,/GROUP BY `l`\.`scale` ORDER BY `l`\.`scale`$/);
});

test('already decoded fractional, non-finite and unsafe numeric inputs still fail closed',async()=>{
  for(const reading of [0.125,Infinity,NaN,9007199254740992]){
    const d=new ReportDatasets({maxRows:10});
    await assert.rejects(d.collect(grouped({...detail,groupColumns:['id','reading']}),async()=>[[{id:'1',reading,records:1}]]),
      e=>e.code==='REPORT_INPUT' && /精确字符串/.test(e.message));
    assert.equal(d.datasets.size,0);
  }
});

test('runtime schema, keyset pages, restored raw cells and a checked CSV retain the server strings',async t=>{
  const exportDirectory=await mkdtemp(path.join(os.tmpdir(),'agentos-float-'));
  t.after(()=>rm(exportDirectory,{recursive:true,force:true}));
  const rows=Array.from({length:55},(_,i)=>({
    id:String(9007199254740993n+BigInt(i)),reading:['0.00','-2.10','0.125',null,'9007199254740993.12'][i%5],records:1
  }));
  let pages=0;
  const mysql={createConnection:async()=>({
    query:async()=>[[{grant:'GRANT SELECT ON demo.* TO fixture'}]],
    execute:async({sql},params)=>{
      if(sql.includes('information_schema.COLUMNS'))return [[...types.get('samples')].map(([column_name,data_type])=>({
        table_name:'samples',column_name,data_type,engine:'InnoDB',column_key:column_name==='id'?'PRI':'',primary_key_count:1
      }))];
      const next=params[0];
      if(next)assert.match(sql,/`id` > CAST\(\? AS DECIMAL\(65,0\)\)/);
      pages++;
      const page=rows.filter(r=>!next||BigInt(r.id)>BigInt(next)).slice(0,Number(/LIMIT (\d+)$/.exec(sql)[1]));
      if(!sql.includes('`reading`'))return [page.map(({id,records})=>({id,records}))];
      // Mimic the binary protocol's lossy representation if a query omits the cast.
      if(!sql.includes('CAST(`reading` AS CHAR) AS `reading`'))
        return [page.map(r=>({...r,reading:r.reading===null?null:Number(r.reading)}))];
      return [page];
    },
    rollback:async()=>{}, destroy:()=>{}
  })};
  const create=()=>createEnvironmentTools({kind:'mysql',database:'demo'},q,{username:'fixture',password:'fixture-secret'},{mysql,exportDirectory});
  const first=await create();
  let source,pop;
  try {
    await first.run('schema',{table:'samples'});
    source=await first.run('group_dataset',{...detail,groupColumns:['id','reading']});
    pop=await first.run('group_dataset',{...detail,groupColumns:['id']});
    assert.equal(source.rowCount,55);
    assert.equal(source.preview[3].reading,null);
    assert.equal(source.preview[4].reading,'9007199254740993.12');
    assert.equal(pages,4);
  } finally {await first.close();}
  const resumed=await create();
  t.after(()=>resumed.close());
  const columns=[{label:'编号',value:{op:'key'}},{label:'原始读数',value:{op:'field',source:'s1',column:'reading',missing:'empty'}}];
  const draft=await resumed.run('compose_report',{sources:[{datasetRef:source.datasetRef,name:'s1',keyColumn:'id'}],columns,rowOrder:'source'});
  const request={datasetRef:draft.datasetRef,requirement:'导出全部读数',expectedColumns:draft.columns,scopeEvidence:'完整独立采样编号范围',populationRef:pop.datasetRef,populationKey:'id',columnRules:columns.map(({label})=>({label,definition:'原表中的'+label,evidence:'采集表原字段'})),checks:[]};
  const final=await resumed.run('finalize_report',request);
  assert.equal(final.coverage.rowCount,55);
  assert.equal(pages,4);
  const records=(await readFile(path.join(exportDirectory,final.exportFile.filename),'utf8')).split('\r\n').slice(1,-1);
  assert.deepEqual(records,rows.map(r=>'"'+r.id+'","'+(r.reading??'')+'"'));
});

test('auto-named approximate extrema keep the independent numeric reconciliation requirement',()=>{
  const s=grouped({table:'samples',groupColumns:['parent'],aggregates:[{op:'min',column:'name'},{op:'max',column:'reading'},{op:'count'}]});
  assert.deepEqual(s.numericColumns,['metric_2','metric_3']);
});
