import {rowGroups,rowList,rowMap,rowSet,tick,memoryAllowance} from './report-workspace.js';
import {createHash} from 'node:crypto';
const bad=m=>{throw Object.assign(new Error(m),{code:'REPORT_INPUT'});};
const scale=10n**12n;
function amount(v){if(typeof v!=='string'||!/^[-+]?\d+(?:\.\d{1,12})?$/.test(v))bad('数值必须为精确十进制文本，空值不可当零');const [a,b='']=v.replace(/^[-+]/,'').split('.');return (v.startsWith('-')?-1n:1n)*(BigInt(a)*scale+BigInt(b.padEnd(12,'0')));}
function format(n){const negative=n<0n;if(negative)n=-n;const f=String(n%scale).padStart(12,'0').replace(/0+$/,'');return (negative?'-':'')+String(n/scale)+(f?'.'+f:'');}
function ratio(a,b,{precision=2,zeroDenominator}={},factor,suffix){
 if(!Number.isInteger(precision)||precision<0||precision>12||!['empty','zero','error'].includes(zeroDenominator))bad('percentage须明确precision=0至12及zeroDenominator=empty/zero/error');
 const x=amount(String(a)),y=amount(String(b));if(!y){if(zeroDenominator==='error')bad('百分比分母为0');return zeroDenominator==='empty'?'':(0).toFixed(precision)+suffix;}
 const unit=10n**BigInt(precision),negative=(x<0n)!==(y<0n),num=(x<0n?-x:x)*BigInt(factor)*unit,den=y<0n?-y:y,n=(num+den/2n)/den;
 return (negative&&n?'-':'')+String(n/unit)+(precision?'.'+String(n%unit).padStart(precision,'0'):'')+suffix;
}
// Only scalar counters and exact decimal totals survive between input rows.
// In the disk path, distinct tokens and collected labels live in local indexes.
function* reduceDataset(args,base){
 if(!base?.complete||!Array.isArray(args.groupColumns)||args.groupColumns.some(c=>!base.columns.includes(c))||new Set(args.groupColumns).size!==args.groupColumns.length||!Array.isArray(args.aggregates)||!args.aggregates.length)bad('summarize_dataset需要完整来源、实际分组列和明确聚合');
 const rowKey=args.rowKey??'group_key',names=args.aggregates.map(a=>a.as),columns=[...args.groupColumns,...names,rowKey];
 if(columns.some(c=>typeof c!=='string'||!c||['__proto__','prototype','constructor'].includes(c))||new Set(columns).size!==columns.length)bad('汇总输出列重复或无效');
 for(const a of args.aggregates)if(!['count','count_distinct','sum','weighted_sum','collect_text'].includes(a.op)||(a.op!=='count'&&!base.columns.includes(a.column))||a.op==='weighted_sum'&&!base.columns.includes(a.weightColumn)||['sum','weighted_sum'].includes(a.op)&&!['error','empty','zero'].includes(a.nulls))bad('支持count/count_distinct/sum/weighted_sum/collect_text；金额须明确nulls，weighted_sum须指定实际weightColumn');
 for(const a of args.aggregates)if(a.op==='collect_text'&&(!['error','exclude','preserve'].includes(a.nulls)||typeof a.distinct!=='boolean'||!['source','asc'].includes(a.order)||!['json','join'].includes(a.format)||a.format==='join'&&(typeof a.separator!=='string'||!a.separator.length||a.nulls==='preserve')||base.numericColumns?.includes(a.column)))bad('collect_text须明确nulls=error/exclude/preserve、distinct布尔、order=source/asc、format=json/join；join须非空separator，保留null须json；不接受数值金额列');
 const groups=rowMap(),rows=rowList(),textAudit=new Map();
 const aggregate=args.aggregates.map(a=>({
  labels:a.op==='collect_text'?rowGroups({rankText:a.order==='asc'}):null,
  seen:a.distinct||a.op==='count_distinct'?rowSet():null
 }));
 const initial=()=>args.aggregates.map(()=>({value:'0',missing:false}));
 const global=!args.groupColumns.length,all=global?initial():null;
 let pos=0;
 for(const r of base.rows){
  if(++pos%2048===0)yield;
  const k=global?'[]':JSON.stringify(args.groupColumns.map(c=>r[c]));
  const group=global?all:groups.get(k)??initial();
  for(const [i,a] of args.aggregates.entries()){
   const state=group[i],v=r[a.column],{seen,labels}=aggregate[i];
   if(a.op==='count'){state.value=String(Number(state.value)+1);continue;}
   if(a.op==='collect_text'){
    if(v===undefined)bad('文本归并字段缺失，不能当作真实空值');
    if(v!==null&&typeof v!=='string')bad('collect_text仅支持文本；数值/日期类型须先明确转换，不得用作金额聚合');
    if(v===null&&a.nulls==='error')bad('文本归并存在真实空值，须明确保留或排除规则');
    const audit=textAudit.get(a.as)??{column:a.as,groups:0,inputRows:0,nulls:0,emptyStrings:0,emittedValues:0,duplicatesRemoved:0,emptyGroups:0};
    textAudit.set(a.as,audit);audit.inputRows++;
    if(v===null){audit.nulls++;if(a.nulls==='exclude')continue;}
    if(v==='')audit.emptyStrings++;
    if(seen){
     const token=JSON.stringify([k,v]);
     if(seen.has(token)){audit.duplicatesRemoved++;continue;}
     seen.add(token);
    }
    labels.append(k,v,pos);audit.emittedValues++;continue;
   }
   if(a.op==='count_distinct'){
    if(v!=null){
     const token=JSON.stringify([k,v]);
     if(!seen.has(token)){seen.add(token);state.value=String(Number(state.value)+1);}
    }
    continue;
   }
   if(v==null||a.op==='weighted_sum'&&r[a.weightColumn]==null){
    if(a.nulls==='error')bad('汇总金额或权重存在真实空值，不能补零');
    if(a.nulls==='empty')state.missing=true;
    continue;
   }
   if(state.missing||state.invalid)continue;
   try{
    let part=amount(v);
    if(a.op==='weighted_sum'){
     const product=part*amount(r[a.weightColumn]);
     if(product%scale)bad('加权乘积超过已有12位精确小数范围，不能静默舍入');
     part=product/scale;
    }
    state.value=String(BigInt(state.value)+part);
   }catch(e){if(e.code!=='REPORT_INPUT'||a.nulls!=='empty')throw e;state.invalid=e.message;}
  }
  if(!global)groups.set(k,group);
 }
 if(global)groups.set('[]',all);
 const cellBudget=memoryAllowance();
 for(const [key,group] of groups){
  if(rows.length%2048===0)yield;
  const values=JSON.parse(key),row=Object.fromEntries(args.groupColumns.map((c,i)=>[c,values[i]]));
  for(const [i,a] of args.aggregates.entries()){
   const state=group[i];
   if(a.op==='collect_text'){
    const audit=textAudit.get(a.as)??{column:a.as,groups:0,inputRows:0,nulls:0,emptyStrings:0,emittedValues:0,duplicatesRemoved:0,emptyGroups:0};
    textAudit.set(a.as,audit);audit.groups++;
    const json=a.format==='json';
    let out='',n=0;
    for(const v of aggregate[i].labels.get(key)){
     if(n)out+=json?',':a.separator;
     out+=json?JSON.stringify(v):v;
     if(out.length*2>cellBudget)bad('单个文本归并字段超出可安全处理的内存，未截断；请保留逐行明细');
     if(++n%2048===0)yield;
    }
    if(!n)audit.emptyGroups++;
    row[a.as]=!n?null:json?'['+out+']':out;
   }else if(state.missing)row[a.as]=null;
   else if(state.invalid)bad(state.invalid);
   else row[a.as]=a.op==='count'||a.op==='count_distinct'?state.value:format(BigInt(state.value));
  }
  row[rowKey]=createHash('sha256').update(key).digest('hex');rows.push(row);
 }
 return {rows,columns,numericColumns:args.aggregates.filter(a=>a.op!=='collect_text').map(a=>a.as),complete:true,readAt:base.readAt,readThroughAt:base.readThroughAt??base.readAt,snapshotId:base.snapshotId,derivation:{kind:'dataset_summary',version:args.aggregates.some(a=>a.op==='collect_text')?2:1,args:structuredClone(args),...(textAudit.size?{audit:{textColumns:[...textAudit.values()]}}:{})}};
}

export function summarizeDataset(args,base){
 const work=reduceDataset(args,base);
 for(;;){const step=work.next();if(step.done)return step.value;}
}
export async function summarizeInWorkspace(args,base){
 const work=reduceDataset(args,base);
 for(;;){const step=work.next();if(step.done)return step.value;await tick();}
}
export const percentage=(a,b,options={})=>ratio(a,b,options,100,'%');
export const divide=(a,b,options={})=>ratio(a,b,{precision:12,...options},1,'');

export const addExact=(a,b)=>format(amount(String(a))+amount(String(b)));
export const compareExact=(a,b)=>amount(String(a))<amount(String(b))?-1:amount(String(a))>amount(String(b))?1:0;

// The independent CSV verifier uses the same strict fixed-scale scalar codec.
export {amount,format};
