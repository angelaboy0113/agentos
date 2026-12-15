import test from 'node:test';import assert from 'node:assert/strict';import{mkdtemp,rm,writeFile,rename}from'node:fs/promises';import os from'node:os';import path from'node:path';import{JsonStore}from'../src/shared/store.js';
test('JSON snapshot copies stay detached across concurrent reads, external replacement and failed transactions',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'state-copy-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=path.join(dir,'state.json'),store=new JsonStore(file);
 await store.transact(s=>{s.jobs=[{id:'j',status:'completed',result:{rows:[{id:'001',amount:'9007199254740993.01',empty:null}]},events:[]}];});
 const reads=await Promise.all(Array.from({length:5},()=>store.read()));for(const r of reads)assert.deepEqual(r,reads[0]);reads[0].jobs[0].result.rows[0].amount='corrupt';assert.equal(reads[1].jobs[0].result.rows[0].amount,'9007199254740993.01');assert.equal((await store.read()).jobs[0].result.rows[0].empty,null);assert.ok(store.readMetrics.jsonCopies>=5);
 await assert.rejects(store.transact(s=>{s.jobs[0].status='queued';throw Error('deliberate failure');}));assert.equal((await store.read()).jobs[0].status,'completed');
 const replacement=await store.read();replacement.jobs[0].status='blocked';await writeFile(file+'.new',JSON.stringify(replacement));await rename(file+'.new',file);assert.equal((await store.read()).jobs[0].status,'blocked');const selected=await store.select(s=>s.jobs[0].result);selected.rows[0].id='changed';assert.equal((await store.read()).jobs[0].result.rows[0].id,'001');
});
test('large histories copy through saved JSON without losing records or leaking returned references',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'state-history-copy-'));t.after(()=>rm(dir,{recursive:true,force:true}));const store=new JsonStore(path.join(dir,'state.json'));
 const history=Array.from({length:30000},(_,i)=>({id:'event-'+i,type:'progress',text:'Synthetic event '+i}));await store.transact(s=>{s.jobs=[{id:'a',events:history}];s.conversations=[{id:'chat',status:'completed'}];});
 const a=await store.read(),b=await store.read();assert.equal(a.jobs[0].events.length,30000);assert.deepEqual(a,b);a.jobs[0].events.pop();assert.equal((await store.read()).jobs[0].events.length,30000);assert.equal(store.readMetrics.jsonCopies,3);
});
test('detached reads decode one cached record at a time and never join the history', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'state-json-records-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new JsonStore(path.join(dir,'state.json'));
  const large='大区账单🗂️\n'.repeat(35000);
  const input=JSON.parse('{"__proto__":{"literal":true},"constructor":null,"empty":{},"no":[],"n":0,"b":false,"s":"内容","nil":null}');
  input.jobs=[{id:'a',events:[],large},{id:'b',rows:[null,'0001','9907199254740993.80']}];
  input.values={large,small:1};
  await store.write(input);
  Object.defineProperty(store.cache,'raw',{get(){throw Error('read attempted to concatenate entire history');}});
  const copy=await store.read();
  assert.deepEqual(copy,input);
  assert.equal(Object.getPrototypeOf(copy),Object.prototype);
  copy.jobs[0].large='edited';copy.values.large='changed';
  assert.deepEqual(await store.read(),input);
  assert.ok(store.cache.encoding.segments.some(Buffer.isBuffer));
  const {readFile,stat}=await import('node:fs/promises');
  assert.equal(await readFile(store.file,'utf8'),JSON.stringify(input)+'\n');
  const ino=(await stat(store.file)).ino;
  await store.write(structuredClone(input));
  assert.equal((await stat(store.file)).ino,ino);
  await store.transact(s=>{s.jobs[1].rows.push(large);});
  input.jobs[1].rows.push(large);
  assert.equal(await readFile(store.file,'utf8'),JSON.stringify(input)+'\n');
  assert.deepEqual(await new JsonStore(store.file).read(),input);
});

test('readers crossing a local rename share the published version without re-parsing the file', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'state-publication-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new JsonStore(path.join(dir,'state.json'));
  await store.transact(s=>{s.seq=0;s.jobs=[{id:'initial',large:'单'.repeat(50000)}];});
  const reads=[];
  const timer=setInterval(()=>{reads.push(store.select(s=>[s.seq,s.jobs[0].id]));},1);
  try {
    for(let i=1;i<=12;i++)await store.transact(s=>{s.seq=i;s.jobs[0].id=String(i);});
  } finally {clearInterval(timer);}
  assert.ok(reads.length);
  for(const [seq,id] of await Promise.all(reads))assert.equal(id,seq===0?'initial':String(seq));
  assert.equal(store.readMetrics.diskParses,0);
  await writeFile(store.file+'.replace',JSON.stringify({jobs:[{id:'external'}]}));
  await rename(store.file+'.replace',store.file);
  assert.equal((await store.read()).jobs[0].id,'external');
  assert.equal(store.readMetrics.diskParses,1);
});

test('transaction selectors see pending changes and detach their results, including nested maps and sets',async()=>{
 const {stateDraft,selectDraft}=await import('../src/shared/state-draft.js');
 const original={jobs:[{id:'a',events:[{v:1}]},{id:'b',events:[{v:2}]}]};
 const a=stateDraft(original),b=stateDraft(original);
 a.draft.jobs[0].events[0].v=9;
 const pick=st=>new Map([['first',new Set([st.jobs[0]])],['last',st.jobs[1]]]);
 const result=selectDraft(a.draft,pick);
 assert.equal([...result.get('first')][0].events[0].v,9);
 result.get('last').events[0].v=0;[...result.get('first')][0].events[0].v=0;
 assert.deepEqual(b.finish(),original);
 assert.equal(a.finish().jobs[0].events[0].v,9);
 assert.strictEqual(a.finish().jobs[1],original.jobs[1]);assert.equal(original.jobs[1].events[0].v,2);
 assert.equal(selectDraft(b.draft,s=>s.jobs[0].events[0].v),1);
 assert.equal(b.metrics().materializedBranches,0);
 a.close();b.close();
 assert.throws(()=>selectDraft(a.draft,pick),/closed/);
});
