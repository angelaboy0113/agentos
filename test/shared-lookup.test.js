import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRelationalDataset} from '../src/shared/dataset-relation.js';
import {runWorkspace} from '../src/shared/report-workspace.js';
import {sequence} from '../src/shared/report-sequence.js';

const source=(rows,ref)=>({complete:true,columns:Object.keys(rows[0]),rows,numericColumns:['amt'],readAt:'2026-01-01T00:00:00.000Z',snapshotId:ref});
const base=source([
 {id:'1',sku:'001',label:'A',loc:'q'},
 {id:'2',sku:'001',label:'B',loc:'q'},
 {id:'3',sku:'7',label:null,loc:'x'},
 {id:'4',sku:'11',label:'B',loc:'c'},
 {id:'5',sku:'',label:'',loc:null},
 {id:'6',sku:'002',label:'A',loc:'p'}
],'left');
const values=[
 {pk:'01',sku:'001',name:'A',area:'q',amt:'1.20'},
 {pk:'02',sku:'002',name:'A',area:null,amt:null},
 {pk:'03',sku:'7',name:'B',area:'x',amt:'0'},
 {pk:'04',sku:null,name:'A',area:'p',amt:null}
];
const args=()=>({
 datasetRef:'left',scopeEvidence:'match by SKU, preserve the order of the line items',keyColumns:['id'],
 joins:[
  [['sku'],['sku'],'name','title'],[['label','sku'],['name','sku'],'amt','price'],
  [['sku','loc'],['sku','area'],'pk','place'],[['sku','title'],['sku','name'],'name','labelFromCatalog']
 ].map(([leftKeys,rightKeys,column,as])=>({datasetRef:'catalog',relationship:'lookup',rightRowKey:['pk'],leftKeys,rightKeys,fields:[{column,as}],empty:'keep',unmatched:'keep'}))
});
async function exercise(options={},rows=values){
 const {external=true,separate=false,change=()=>{},maxRows,check}=options;
 const plan=args();change(plan);
 if(separate)for(const [i,j] of plan.joins.entries())j.datasetRef+='-'+i;
 let scans=0;
 const right={...source(rows,'catalog'),rows:sequence(rows.length,function*(){scans++;yield* rows;})};
 const result=await runWorkspace({external},()=>buildRelationalDataset(plan,async ref=>ref==='left'?base:right,{maxRows,check}));
 if(separate){
  for(const j of result.derivation.args.joins)j.datasetRef='catalog';
  for(const p of Object.values(result.derivation.provenance))if(p.datasetRef.startsWith('catalog-'))p.datasetRef='catalog';
 }
 return {result,scans};
}
for(const external of [true,false])test('unique anchor and nested keys read one catalog with identical audited output, external='+external,async()=>{
 for(const change of [()=>{},p=>{p.joins[1].unmatched='drop';p.joins[2].empty='drop';},
  p=>{p.project=[{column:'price',as:'amount'},{column:'title',as:'name',labels:{B:'other'},unmapped:'keep'}];}]){
  const old=await exercise({external,change,separate:true});
  const fast=await exercise({external,change});
  assert.deepEqual(fast.result,old.result);assert.equal(fast.scans,1);assert.equal(old.scans,4);
 }
});
test('never fuse unrelated keys and never hide invalid rows, missing coverage, ambiguity or cancellation',async()=>{
 for(const [change,pat] of [
  [p=>p.joins[2].empty='error',/左键为空/],
  [p=>p.joins[1].unmatched='error',/未匹配/],
  [p=>p.joins[1].rightKeys=['unknown','sku'],/字段/],
  [p=>p.joins[1].fields[0].as='id',/重复/],
  [p=>p.joins[2].fields[0].column='missing',/不存在/],
  [p=>p.joins[1].rightRowKey=['name'],/行键重复/],
  [p=>{p.joins[2].leftKeys=['loc'];p.joins[2].rightKeys=['name'];},/右键重复/],
  [p=>p.joins[0].relationship='untrusted',/relationship/]
 ])await assert.rejects(exercise({change}),pat);
 for(const [mods,pat] of [[{pk:'01'},/行键重复/],[{sku:'001'},/右键重复/],[{name:7},/字符串/],[{amt:undefined},/缺少/],[{area:undefined},/字段缺失/]]){
  await assert.rejects(exercise({},[values[0],{...values[1],...mods},...values.slice(2)]),pat);
 }
 await assert.rejects(exercise({maxRows:2}),/行数/);
 let count=0;await assert.rejects(exercise({check(){if(++count===3)throw Error('revoked');}}),/revoked/);
 for(const change of [
  p=>p.joins[3].relationship='expand',
  p=>p.joins[1].selectFirstBy=[{column:'pk',type:'text',direction:'asc'}],
  p=>p.joins[1].split={trim:true,delimiters:[','],whitespace:false,duplicates:'preserve'},
  p=>{p.joins[2].leftKeys=['loc'];p.joins[2].rightKeys=['pk'];}
 ]){
  const prior=await exercise({separate:true,change}),res=await exercise({change});
  assert.deepEqual(res.result,prior.result);
 }
});
