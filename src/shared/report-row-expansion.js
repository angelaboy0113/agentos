// Fixed, replayable row expansion for already verified source columns.
const fields=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
const names=value=>Array.isArray(value)&&value.length>0&&value.every(name=>typeof name==='string'&&name.trim())&&new Set(value).size===value.length;
const fail=message=>{throw Object.assign(new Error(message),{code:'DOCUMENT_INPUT'});};

function decimal(value){
 if(!/^-?\d{1,40}(?:\.\d{1,12})?$/.test(value))fail('金额核验列必须为空或使用精确十进制文本，最多12位小数');
 const [whole,fraction='']=value.replace(/^-/,'').split('.');
 return BigInt(whole+fraction.padEnd(12,'0'))*(value.startsWith('-')?-1n:1n);
}

function decimalText(value){
 const digits=(value<0n?-value:value).toString().padStart(13,'0');
 const fraction=digits.slice(-12).replace(/0+$/,'');
 return (value<0n?'-':'')+digits.slice(0,-12)+(fraction?'.'+fraction:'');
}

function uniqueKey(values,seen,error){
 if(values.some(v=>!v.trim()))fail(error);
 const key=JSON.stringify(values);
 if(seen.has(key))fail(error);
 seen.add(key);
}

export function reportRowExpansion(spec,sourceHeaders,headers,columns){
 const source=name=>sourceHeaders.indexOf(name);
 if(!fields(spec,['lists','parentKey','rowKey','checkTotals'])||!Array.isArray(spec.lists)||!spec.lists.length
  ||!names(spec.lists.map(list=>list?.column))||!names(spec.parentKey)||!names(spec.rowKey)
  ||spec.parentKey.some(name=>source(name)<0)||spec.rowKey.some(name=>!headers.includes(name)))
  fail('展开须声明唯一的列表列、原主记录键和输出组合键');
 const lists=spec.lists.map(list=>{
  if(!fields(list,['column','separator','trim'])||source(list.column)<0||typeof list.separator!=='string'
   ||!list.separator||list.separator.length>32||list.trim!==undefined&&typeof list.trim!=='boolean')
   fail('展开列表须绑定原列并明确分隔符，可选trim');
  if(!columns.some(column=>column?.item===list.column))fail('每个声明展开的列表均须映射到输出列');
  return {...list,index:source(list.column)};
 });
 const parentIndexes=spec.parentKey.map(source),rowIndexes=spec.rowKey.map(name=>headers.indexOf(name));
 const parentKeys=new Set(),rowKeys=new Set();
 const totals=spec.checkTotals??[];
 if(!Array.isArray(totals)||totals.length&&!names(totals))fail('checkTotals须声明唯一的首行金额输出列');
 const checks=totals.map(name=>{
  const output=headers.indexOf(name),input=source(columns[output]?.first);
  if(output<0||input<0)fail('合计核验只能绑定明确的首行保留金额列');
  return {name,input,output,before:0n,after:0n};
 });
 return {
  item:name=>lists.some(list=>list.column===name),
  expand(row,index,project){
   uniqueKey(parentIndexes.map(i=>row[i]),parentKeys,'展开来源主键为空或重复');
   const cells=lists.map(list=>row[list.index].split(list.separator).map(value=>list.trim?value.trim():value));
   const count=cells[0].length;
   if(cells.some(values=>values.length!==count||values.some(v=>!v.trim())))fail('展开遇到空明细或并行列表行数不一致，须核对来源');
   for(const check of checks)if(row[check.input]!=='')check.before+=decimal(row[check.input]);
   return Array.from({length:count},(_,position)=>{
    const items=new Map(lists.map((list,i)=>[list.column,cells[i][position]]));
    const result=project.map(fn=>fn(row,index,{items,position}));
    uniqueKey(rowIndexes.map(i=>result[i]),rowKeys,'展开结果组合键为空或重复');
    for(const check of checks)if(result[check.output]!=='')check.after+=decimal(result[check.output]);
    return result;
   });
  },
  audit(){
   if(checks.some(check=>check.before!==check.after))fail('展开前后的金额合计不一致');
   return {parentCount:parentKeys.size,detailCount:rowKeys.size,rowKey:spec.rowKey,
    totals:checks.map(check=>({column:check.name,total:decimalText(check.before)}))};
  }
 };
}
