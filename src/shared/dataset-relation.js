import {rowGroups,rowMap,bulkIndex,tick} from './report-workspace.js';
import {compareExact} from './dataset-summary.js';
import {createHash} from 'node:crypto';
import {datasetHash} from './dataset-json.js';
const bad=message=>{throw Object.assign(new Error(message),{code:'REPORT_INPUT'});};
const field=x=>typeof x==='string'&&x.trim()&&!['__proto__','prototype','constructor'].includes(x);
const columns=(data,names)=>{if(!Array.isArray(names)||!names.length||new Set(names).size!==names.length||names.some(c=>!field(c)||!data.columns.includes(c)))bad('关联键必须是来源实际存在且不重复的字段数组');};
const values=(row,names,nullable=false)=>{const values=names.map(c=>row[c]);if(values.some(v=>v===undefined))bad('关联字段缺失，不能当作真实空值');if(values.some(v=>v===null||v==='')){if(nullable)return null;bad('稳定行键不能为空');}if(values.some(v=>typeof v!=='string'))bad('关联编码须为原始字符串，先明确类型规范化，不猜测数值编码');return values;};
const key=(row,names,nullable=false)=>{const parts=values(row,names,nullable);return parts&&JSON.stringify(parts);};
const duplicateIdentity=()=>bad('稳定行键重复；声明实际复合粒度，不能静默取第一条');
async function unique(data,names){
 columns(data,names);
 const seen=bulkIndex(duplicateIdentity);
 for(const row of data.rows){if(seen.map.size%4096===0)await tick();seen.append(key(row,names));}
 seen.seal().clear();
}
function split(value,options){
 if(value===null||value==='')return [];
 if(typeof value!=='string')bad('拆分字段须为文本或null，不猜测数组/数值语义');
 let values=[options.trim?value.trim():value];
 for(const delimiter of options.delimiters)values=values.flatMap(v=>v.split(delimiter));
 if(options.whitespace)values=values.flatMap(v=>v.split(/\s+/));
 if(options.trim)values=values.map(v=>v.trim());
 values=values.filter(v=>v!=='');return options.duplicates==='set'?[...new Set(values)]:values;
}
function firstBy(rows, order) {
 if (!order) return rows;
 const compare = (a, b) => {
  for (const {column, type, direction} of order) {
   const x = a[column], y = b[column];
   const n = type === 'decimal' ? compareExact(x, y) : x < y ? -1 : x > y ? 1 : 0;
   if (n) return direction === 'desc' ? -n : n;
  }
  return 0;
 };
 let best, tied = false;
 for (const row of rows) {
  if (!best){best=row;continue;}
  const comparison = compare(row, best);
  if (comparison < 0) { best = row; tied = false; }
  else if (comparison === 0) tied = true;
 }
 if (tied) bad('选取规则首位并列；须声明有业务依据的排序字段，不能按读取顺序选取');
 return best;
}
// A unique catalog key determines the only possible right row for every
// refinement that also contains that same key pairing. A look-up by key+color
// need only compare color on that row. No conclusion is inferred from a preview.
function canShare(joins){
 const first=joins[0],pair=(j,i)=>j.rightKeys[j.leftKeys.indexOf(first.leftKeys[i])]===first.rightKeys[i];
 return joins.length>0&&typeof first?.datasetRef==='string'&&first.datasetRef.length>0&&
  Array.isArray(first.rightRowKey)&&joins.every(j=>j?.relationship==='lookup'&&!j.split&&j.selectFirstBy===undefined&&
   j.datasetRef===first.datasetRef&&Array.isArray(j.leftKeys)&&Array.isArray(j.rightKeys)&&
   j.leftKeys.length===j.rightKeys.length&&Array.isArray(j.rightRowKey)&&
   j.rightRowKey.length===first.rightRowKey.length&&first.rightRowKey.every((c,i)=>j.rightRowKey[i]===c)&&
   first.leftKeys.every((_,i)=>pair(j,i)));
}
const duplicateLookup=()=>bad('lookup右键重复；一对多须明确expand及实际右侧行键');
const joinAudit=(right,scopeEvidence)=>({inputRows:0,rightRows:right.rows.length,matchedInputRows:0,emptyInputRows:0,unmatchedInputRows:0,outputRows:0,duplicateTokens:0,unmatchedKeys:[],scopeEvidence});
const overflow=()=>bad('关联展开超过当前已配置的报表行数范围，已有来源保留');
const missing=empty=>bad(empty?'关联左键为空：请核对真实空配置处理':'关联左键未匹配：请核对范围和编码，不能补零');

async function sharedLookups(input,right,joins,audits,check,maxRows){
 const head=joins[0],index=bulkIndex(duplicateLookup),ids=bulkIndex(duplicateIdentity);
 const outputs=[...new Set(joins.flatMap(j=>j.fields.map(f=>f.column)))];
 const keep=[...new Set([...head.rightRowKey,...joins.flatMap(j=>j.rightKeys),...outputs])];
 for(const [n,row] of right.rows.entries()){
  if(n%1000===0){await tick();await check();}
  if(outputs.some(c=>row[c]===undefined))bad('右来源行缺少已声明输出字段，不可当作null');
  let primary;
  for(let i=0;i<joins.length;i++){
   const parts=values(row,joins[i].rightKeys,true);
   if(!parts)audits[i].emptyRightRows=(audits[i].emptyRightRows??0)+1;
   if(i===0)primary=parts;
  }
  if(primary){
   ids.append(key(row,head.rightRowKey));
   const projected={};for(const c of keep)projected[c]=row[c];
   index.append(JSON.stringify(primary),projected);
  }
 }
 ids.seal().clear();
 const byKey=index.seal();
 return (async function*(){
  nextItem: for(const item of input){
   if(audits[0].inputRows%1000===0){await tick();await check();}
   const output={...item.row},identity=item.identity;
   let candidate,stable;
   for(let i=0;i<joins.length;i++){
    const j=joins[i],audit=audits[i];audit.inputRows++;
    const parts=values(output,j.leftKeys,true);
    if(i===0){
     candidate=parts?byKey.get(JSON.stringify(parts)):undefined;
     stable=candidate?key(candidate,head.rightRowKey):null;
    }
    const hit=parts&&candidate&&(i===0||parts.every((v,n)=>candidate[j.rightKeys[n]]===v));
    if(hit)audit.matchedInputRows++;
    else{
     if(!parts)audit.emptyInputRows++;
     else{
      audit.unmatchedInputRows++;
      if(audit.unmatchedKeys.length<3)audit.unmatchedKeys.push([JSON.stringify(parts)]);
     }
     const policy=parts?j.unmatched:j.empty;
     if(policy==='error')missing(!parts);
     if(policy==='drop')continue nextItem;
    }
    for(const f of j.fields)output[f.as]=hit?candidate[f.column]:null;
    if(++audit.outputRows>maxRows)overflow();
    identity.push(hit?stable:null,0);
   }
   yield {row:output,identity};
  }
 })();
}

// Deterministic fixed data operations only. No code, regex, SQL, filesystem paths or global data access.
export async function buildRelationalDataset(args,load,{check=async()=>{},maxRows=Number.MAX_SAFE_INTEGER,writeRows}={}){
 if(!args||typeof args!=='object'||typeof args.scopeEvidence!=='string'||args.scopeEvidence.trim().length<3||!Array.isArray(args.joins)||!args.joins.length)bad('须声明关联/展开范围依据及joins数组');
 const base=await load(args.datasetRef);if(!base?.complete||base.reportDraft)bad('关联来源必须是当前任务完整数据集');await unique(base,args.keyColumns);
 const rowKey=args.rowKey??'relation_key';if(!field(rowKey)||base.columns.includes(rowKey))bad('关联输出行键与来源字段冲突');
 let names=[...base.columns],numericColumns=[...(base.numericColumns??[])],provenance=Object.fromEntries(names.map(c=>[c,{datasetRef:args.datasetRef,column:c}]));
 const inputs=[base],audits=[],share=canShare(args.joins);
 let work=(function*(){for(const row of base.rows)yield {row,identity:[key(row,args.keyColumns)]};})();
 for(const join of args.joins){
  if(!join||typeof join!=='object'||Array.isArray(join))bad('joins每项必须为显式关联参数对象');
  await check();const right=share&&inputs.length>1?inputs[1]:await load(join.datasetRef);
  if(!right?.complete||right.reportDraft)bad('右来源必须是当前授权完整数据集');
  columns({columns:names},join.leftKeys);columns(right,join.rightKeys);columns(right,join.rightRowKey);
  if(join.leftKeys.length!==join.rightKeys.length||!['lookup','expand'].includes(join.relationship)||!['keep','drop','error'].includes(join.empty)||!['keep','drop','error'].includes(join.unmatched)||!Array.isArray(join.fields))bad('关联须明确同宽键、relationship=lookup/expand、empty及unmatched=keep/drop/error和fields');
  if(join.split){const s=join.split;if(!Array.isArray(s.delimiters)||s.delimiters.some(v=>typeof v!=='string'||!v.length)||!['set','preserve'].includes(s.duplicates)||typeof s.trim!=='boolean'||typeof s.whitespace!=='boolean')bad('文本拆分只作用于第一个左键，明确字面delimiters、trim、whitespace、duplicates=set/preserve；不接收正则');}
  for(const f of join.fields){if(!f||typeof f!=='object'||!right.columns.includes(f.column)||!field(f.as)||names.includes(f.as)||f.as===rowKey)bad('关联输出列不存在、重复或覆盖原字段');names.push(f.as);if(right.numericColumns?.includes(f.column))numericColumns.push(f.as);provenance[f.as]={datasetRef:join.datasetRef,column:f.column};}
  const order = join.selectFirstBy;
  if (order !== undefined) {
   if (join.relationship !== 'lookup' || join.split || !Array.isArray(order) || !order.length ||
       order.some(o => !o || !['text','decimal'].includes(o.type) || !['asc','desc'].includes(o.direction))) {
    bad('selectFirstBy需唯一查找、非拆分键与明示的text/decimal、asc/desc排序');
   }
   columns(right, order.map(o => o.column));
  }
  const audit=joinAudit(right,args.scopeEvidence);
  if(share){audits.push(audit);inputs.push(right);continue;}
  const index=rowGroups({batch:true}),rightIdentities=bulkIndex(duplicateIdentity),first=order?rowMap():null;
  let emptyRightRows=0;
  for(const [position,row] of right.rows.entries()){
   if(position%1000===0){await tick();await check();}

   if(join.fields.some(f=>row[f.column]===undefined))bad('右来源行缺少已声明输出字段，不可当作null');
   const k=key(row,join.rightKeys,true);
   // An empty join key cannot match. Only rows that can match need a stable identity.
   if(k===null){emptyRightRows++;continue;}
   const identity=key(row,join.rightRowKey);
   rightIdentities.append(identity);
   for(const {column,type} of order??[]){
    if(typeof row[column]!=='string'||!row[column])bad('选取规则排序值不能为空，先按已核实业务口径整理');
    if(type==='decimal')compareExact(row[column],row[column]);
   }

   index.append(k,row,position);
  }
  rightIdentities.seal().clear();
  index.seal(join.relationship==='lookup'&&!order?duplicateLookup:null);
  if(order)for(const k of index.keys()){
   first.set(k,firstBy(index.get(k),order));if(first.size%4096===0)await tick();
  }
  if(emptyRightRows)audit.emptyRightRows=emptyRightRows;
  const input=work;
  work=(async function*(){
  for await(const item of input){
   if(audit.inputRows++%1000===0){await tick();await check();}let keys;
   if(join.split){
    const [splitColumn,...otherColumns]=join.leftKeys;
    const tokens=split(item.row[splitColumn],{...join.split,duplicates:'preserve'});
    const distinct=new Set(tokens);
    audit.duplicateTokens+=tokens.length-distinct.size;
    const otherKey=key(item.row,otherColumns,true);
    const otherValues=otherKey===null?null:JSON.parse(otherKey);
    keys=otherValues===null?[]:(join.split.duplicates==='set'?[...distinct]:tokens).map(v=>JSON.stringify([v,...otherValues]));
   }
   else{const k=key(item.row,join.leftKeys,true);keys=k===null?[]:[k];}
   // Set membership follows right-source order and does not repeat rows for duplicate tokens.
   const matches=function*(){
    if(join.split?.duplicates==='set'){yield* index.ordered(new Set(keys));return;}
    const occurrences=join.split?.duplicates==='preserve'?new Map():null;
    for(const k of keys){
     const ordinal=occurrences?.get(k)??0;occurrences?.set(k,ordinal+1);
     if(first){const row=first.get(k);if(row)yield row;}
     else for(const row of index.get(k))yield occurrences?{row,ordinal}:row;
    }
   };
   const empty=!keys.length,policy=empty?join.empty:join.unmatched;
   const iterator=matches();let next=iterator.next();
   if(empty)audit.emptyInputRows++;else if(next.done){audit.unmatchedInputRows++;if(audit.unmatchedKeys.length<3)audit.unmatchedKeys.push(keys.slice(0,3));}else audit.matchedInputRows++;
   if(next.done){
    if(policy==='error')missing(empty);
    if(policy==='drop')continue;
    next={value:null,done:false};
   }
   try{for(;!next.done;next=iterator.next()){
    const hit=next.value,preserve=join.split?.duplicates==='preserve'&&hit;
    const row=preserve?hit.row:hit,ordinal=preserve?hit.ordinal:0,identity=row?key(row,join.rightRowKey):null;
    const output={...item.row};for(const f of join.fields)output[f.as]=row?row[f.column]:null;
    if(++audit.outputRows>maxRows)overflow();
    if(audit.outputRows%1000===0){await tick();await check();}
    yield {row:output,identity:[...item.identity,identity,ordinal]};
   }}finally{iterator.return();}
  }
  })();
  audits.push(audit);inputs.push(right);
 }
 if(share)work=await sharedLookups(work,inputs[1],args.joins,audits,check,maxRows);
 if(args.project!==undefined){
  if(!Array.isArray(args.project)||!args.project.length)bad('project须为非空的实际字段投影数组');
  const outputs=new Set();
  for(const f of args.project){if(!f||typeof f!=='object'||!names.includes(f.column)||!field(f.as)||f.as===rowKey||outputs.has(f.as))bad('project字段不存在、输出重复或覆盖行键');outputs.add(f.as);
   if(f.labels!==undefined&&(!f.labels||Array.isArray(f.labels)||typeof f.labels!=='object'||Object.values(f.labels).some(v=>typeof v!=='string')||!['keep','error'].includes(f.unmapped)||numericColumns.includes(f.column)))bad('枚举映射需要文本labels及unmapped=keep/error；金额数值列不可改标签');
  }
  const input=work;
  work=(async function*(){
   for await(const item of input){
    const row=Object.fromEntries(args.project.map(f=>{
     let value=item.row[f.column];
     if(value===undefined)bad('project行缺少来源字段');
     if(value!==null&&f.labels){
      if(Object.hasOwn(f.labels,value))value=f.labels[value];
      else if(f.unmapped==='error')bad('枚举值未核实：'+f.column+'='+JSON.stringify(value));
     }
     return [f.as,value];
    }));
    yield {...item,row};
   }
  })();
  provenance=Object.fromEntries(args.project.map(f=>[f.as,provenance[f.column]]));numericColumns=args.project.filter(f=>numericColumns.includes(f.column)).map(f=>f.as);names=args.project.map(f=>f.as);
 }
 const output=(async function*(){for await(const item of work)yield {...item.row,[rowKey]:createHash('sha256').update(JSON.stringify(item.identity)).digest('hex')};})();
 const finish=rows=>({rows,columns:[...names,rowKey],numericColumns,complete:true,readAt:inputs.map(d=>d.readAt).sort()[0],readThroughAt:inputs.map(d=>d.readThroughAt??d.readAt).sort().at(-1),snapshotId:inputs.every(d=>d.snapshotId===base.snapshotId)?base.snapshotId:datasetHash(inputs.map(d=>d.snapshotId)),derivation:{kind:'dataset_relation',version:1,args:structuredClone(args),audit:{sourceRows:base.rows.length,outputRows:audits.at(-1).outputRows,joins:audits},provenance}});
 if(writeRows)return writeRows(output,finish);
 const rows=[];for await(const row of output)rows.push(row);
 return finish(rows);
}
