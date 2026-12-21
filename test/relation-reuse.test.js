import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ReportDatasets} from '../src/runner/report-datasets.js';

async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'report-reuse-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const events=[];let ok=true;
 const make=(scope='demo')=>{
  const tool=new ReportDatasets({directory:root,scope,maxRows:20000,forceExternal:true,onProgress:e=>events.push(e),authorize:async()=>{if(!ok)throw Error('withdrawn');}});
  tool.storage.chunkThresholdBytes=1;tool.storage.chunkBytes=12000;return tool;
 };
 const tool=make(),refs=['dataset-'+randomUUID(),'dataset-'+randomUUID()],rows=Array.from({length:1100},(_,n)=>({id:String(n),value:'item-'+n}));
 const src=(rows)=>({columns:['id','value'],rows,complete:true,numericColumns:[]});
 for(const ref of refs)await tool.storage.save(ref,src(rows),'rev-A');
 const args={datasetRef:refs[0],keyColumns:['id'],scopeEvidence:'approved key',joins:[{relationship:'lookup',datasetRef:refs[1],leftKeys:['id'],rightKeys:['id'],rightRowKey:['id'],fields:[{column:'value',as:'expected'}],empty:'error',unmatched:'error'}]};
 const {datasetRef:ref}=await tool.relate(args);
 const verify=async (instance=tool,change=x=>x)=>instance.work('compose',{datasetRef:ref},async()=>{
  const d=await instance.restore(ref);await instance.verifyDerived(change(d),{ref});
 });
 return {tool,ref,refs,events,verify,make,root,src,rows,revoke:()=>{ok=false;}};
}
test('reuse requires prior independent replay and current verified task-local files, not just matching refs',async t=>{
 const f=await fixture(t);await f.verify();assert.equal(f.events.at(-1).relationReplays,1);
 await f.verify();assert.equal(f.events.at(-1).relationReuses,1);assert.equal(f.events.at(-1).relationReplays,0);
 await f.verify(f.make());assert.equal(f.events.at(-1).relationReplays,1);
 await assert.rejects(f.verify(f.make('wrong-scope')),/校验/);
 await assert.rejects(f.verify(f.tool,d=>({...d,rows:[]})),/重算/);
 await assert.rejects(f.verify(f.tool,d=>{d.derivation.audit.outputRows--;return d;}),/重算/);
 f.tool.newSnapshot();await f.verify();assert.equal(f.events.at(-1).relationReplays,1);
 f.revoke();await assert.rejects(f.verify(),/withdrawn/);
});
test('a changed dependency, even a newly valid manifest for the same id, invalidates proof',async t=>{
 const f=await fixture(t);await f.verify();await f.verify();
 const ref=f.refs[1],dir=path.join(f.root,'datasets'),part=path.join(dir,ref+'.rows-000000.json');
 const content=await readFile(part);await writeFile(part,Buffer.from(content.toString().replace('item-0','ITEM-0')));
 await assert.rejects(f.verify(),/校验/);await writeFile(part,content);
 const m=JSON.parse(await readFile(path.join(dir,ref+'.json')));
 for(const p of m.storage.parts)await rm(path.join(dir,p.name));
 await rm(path.join(dir,ref+'.json'));
 await f.tool.storage.save(ref,f.src(f.rows.map(r=>({...r,value:'changed'}))),'rev-A',m.readAt);
 await assert.rejects(f.verify(),/重算/);await assert.rejects(f.verify(),/重算/);
});
test('column tracing reuses validated metadata only inside this operation and this owner',async t=>{
 const {tool,make,refs}=await fixture(t);
 const read=tool.storage.get.bind(tool.storage);let calls=0;tool.storage.get=async(...args)=>{calls++;return read(...args);};
 await tool.work('compose',{},async()=>{
  const original=await tool.restore(refs[0]);
  for(let n=0;n<16;n++){
   const meta=await tool.describeEvidence(refs[0]);assert.equal(meta.rowCount,original.rows.length);assert.deepEqual(meta.rows,[]);
  }
  await assert.rejects(make('wrong-scope').restore(refs[0]),/校验/);
 });
 assert.equal(calls,1);
 await tool.work('compose',{},async()=>{await tool.describeEvidence(refs[0]);await tool.describeEvidence(refs[0]);});
 assert.equal(calls,2);
});

test('summary and lookup validation survive downstream stream transforms only on revalidated complete sources',async t=>{
 const f=await fixture(t);
 const summary=await f.tool.summarize({datasetRef:f.ref,groupColumns:['id'],aggregates:[{op:'count',as:'n'}]});
 const options={datasetRef:summary.datasetRef,keyColumn:'id',scopeEvidence:'one confirmed record per group',filters:[{column:'id',op:'eq',value:'3'}]};
 const x=await f.tool.transform(options);
 assert.equal(x.rowCount,1);
 assert.equal(f.events.at(-1).summaryReplays,1);
 assert.equal(f.events.at(-1).relationReuses,1);
 await f.tool.transform(options);
 assert.equal(f.events.at(-1).summaryReuses,1);
 assert.equal(f.events.at(-1).relationReuses,1);
 await f.tool.work('compose',{},async()=>{
  const data=await f.tool.restore(x.datasetRef);
  await f.tool.verifyDerived(data);
 });
 assert.equal(f.events.at(-1).summaryReuses,1);
 f.tool.clear();
 await f.tool.transform(options);
 assert.equal(f.events.at(-1).summaryReplays,1);
 assert.equal(f.events.at(-1).relationReplays,1);
 const file=path.join(f.root,'datasets',summary.datasetRef+'.rows-000000.json');
 await writeFile(file,'[]');
 await assert.rejects(f.tool.transform(options),/校验/);
});
