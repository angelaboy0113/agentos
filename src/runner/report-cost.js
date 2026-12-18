import {lstat} from 'node:fs/promises';
import path from 'node:path';
import {datasetDependencies} from './task-dataset-store.js';
import {memoryAllowance} from '../shared/report-workspace.js';

const valid=ref=>typeof ref==='string'&&/^dataset-[a-f0-9-]{36}$/.test(ref);
function references(args){
 const refs=[];
 for(const x of [args,...(Array.isArray(args?.sources)?args.sources:[]),args?.population,
   ...(Array.isArray(args?.joins)?args.joins:[]),...(Array.isArray(args?.checks)?args.checks:[]),
   ...(Array.isArray(args?.lookups)?args.lookups:[])]){
  for(const k of ['leftRef','rightRef','datasetRef','populationRef','referenceRef'])
   if(valid(x?.[k]))refs.push(x[k]);
 }
 return refs;
}

// This conservative estimate chooses the implementation, not the permitted
// population. Never use an estimate to truncate a report or authorize a read.
export async function reportPlan(store,operation,args,forceExternal){
 if(!store)return {external:false};
 // Input sizes do not bound a split or a many-to-many join, even when
 // both sources individually fit under the normal in-memory threshold.
 const fanout=operation==='relate'&&Array.isArray(args?.joins)&&
  (args.joins.length>1||args.joins.some(j=>j?.relationship==='expand'||j?.split));
 if(forceExternal||operation==='period'||fanout||args?.hierarchy)
  return {external:true};
 const todo=references(args),seen=new Set(),allowance=memoryAllowance();
 let estimatedBytes=0;
 try{
  while(todo.length){
   const ref=todo.pop();if(seen.has(ref))continue;
   if(!valid(ref))return {external:true};
   seen.add(ref);
   const stat=await lstat(path.join(store.root,ref+'.json'));
   if(!stat.isFile()||stat.size>2_000_000)return {external:true,estimatedBytes:stat.size*6};
   const {d}=await store.manifest(ref,false);
   const n=d.storage?.rowCount??d.data.rows.length;
   const size=stat.size+(d.storage?.parts??[]).reduce((b,c)=>b+c.bytes,0);
   estimatedBytes+=size*6+n*(160+24*d.data.columns.length);
   if(n>=10000||!Number.isSafeInteger(estimatedBytes)||estimatedBytes>allowance||d.data.reportDraft?.keyIndex)
    return {external:true,estimatedBytes};
   todo.push(...datasetDependencies(d.data));
  }
 }catch{return {external:true};}
 return {external:seen.size===0,estimatedBytes};
}
