import {reportFile} from './report-files.js';

export const enumColumnHelp='CSV 编码转名称可在原列用 format:{kind:"enum",shape:"scalar"或"json_array",entries:[{code:"精确编码字符串",label:"显示名称"}],evidence:"原环境字典、源码版本及位置或用户明确给出的对照"}。先核实全部编码和实际形态，逐项保留多值顺序、重复、空值和 null。未覆盖的编码要查证后补齐，不能猜测、改金额或用无变更副本代替。程序核验转换一致性，审阅时另核字典依据。';

const fields=(object,keys)=>object&&typeof object==='object'&&!Array.isArray(object)
 &&Object.keys(object).length===keys.length&&keys.every(k=>Object.hasOwn(object,k));
const clean=text=>typeof text==='string'&&text.length>0&&text===text.trim()&&!/[\p{Cc}\p{Cf}]/u.test(text);
const codeToken=code=>clean(code)&&(/^-?\d+$/.test(code)||/^[\p{L}\p{N}_][\p{L}\p{N}_:/.-]*$/u.test(code)&&!Number.isFinite(Number(code)));
const displayText=label=>clean(label)&&/\p{L}/u.test(label)&&!/^['=+@-]/.test(label)&&!Number.isFinite(Number(label));

// Every occurrence is looked up by its exact spelling. The dictionary is a
// reviewable business assertion, never JavaScript, an expression or a fallback.
export function csvEnumFormatter(format,from,label,fail){
 if(!fields(format,['kind','shape','entries','evidence'])||format.kind!=='enum'||!['scalar','json_array'].includes(format.shape)
  ||!clean(format.evidence)||!Array.isArray(format.entries)||!format.entries.length)
  fail('CSV 枚举列需声明 kind=enum、shape=scalar 或 json_array、非空 entries 和可复核的 evidence');
 const labels=new Map();
 for(const entry of format.entries){
  if(!fields(entry,['code','label'])||!codeToken(entry.code)||!displayText(entry.label)||entry.code===entry.label||labels.has(entry.code))
   fail('CSV「'+from+'」枚举须使用不重复的精确编码字符串和可读名称，不能是公式、原编码或数值');
  labels.set(entry.code,entry.label);
 }
 const audit={from,label,shape:format.shape,evidence:format.evidence,mappedValues:0,changedCells:0,emptyCells:0,nullItems:0};
 function lookup(code){
  if(code===null){audit.nullItems++;return null;}
  if(code==='')return '';
  if(typeof code!=='string')fail('CSV「'+from+'」数组仅允许编码字符串、整数或 null');
  if(!labels.has(code))fail('CSV「'+from+'」存在未覆盖的枚举编码，请根据原环境字典补齐映射后重试，不猜测名称');
  audit.mappedValues++;
  return labels.get(code);
 }
 function apply(value){
  if(value===''){audit.emptyCells++;return value;}
  if(format.shape==='scalar'){
   const result=lookup(value);
   audit.changedCells++;
   return result;
  }
  // Use the original number token, not a rounded JS number, even above 2^53.
  let array;
  try{
   array=JSON.parse(value,(_key,item,context)=>{
    if(typeof item!=='number')return item;
    if(!/^-?\d+$/.test(context?.source))throw new Error();
    return context.source;
   });
  }catch{fail('CSV「'+from+'」需提供有效 JSON 数组，数值编码须为十进制整数');}
  if(!Array.isArray(array))fail('CSV「'+from+'」不是 JSON 数组，不能猜测多值格式');
  const count=audit.mappedValues,result=array.map(lookup);
  if(audit.mappedValues===count){audit.emptyCells++;return value;}
  audit.changedCells++;
  return JSON.stringify(result);
 }
 return {apply,audit};
}

// Follow header aliases back through existing projections. A verified total or
// calculated quantity must not be reinterpreted as a code, even after a rename.
export async function checkEnumSources(dataDir,receipt,names,fail,seen=new Set()){
 if(!names.length)return;
 const checkedFields=new Set((receipt.totals??[]).map(t=>t.name));
 const protectedNames=new Set((receipt.formulas??[]).filter(({value,total})=>
  total||!['field','key'].includes(value?.op)||value.op==='field'&&checkedFields.has(value.source+':'+value.column)
 ).map(f=>f.label));
 if(names.some(name=>protectedNames.has(name)))fail('CSV 合计或计算列不能按枚举改值，请沿用原金额与计算核验');
 async function follow(sourceJobId,file,originals){
  if(!originals.length)return;
  const key=sourceJobId+':'+file.id;
  if(seen.has(key))fail('CSV 枚举来源循环');
  const parent=await reportFile(dataDir,sourceJobId,file,{includeContent:false,includeReceipt:true});
  await checkEnumSources(dataDir,parent.receipt,originals,fail,new Set([...seen,key]));
 }
 const r=receipt.revision;
 if(r){
  const originals=r.version===2?names.filter(n=>!r.recipe.columns.some(c=>c.label===n)):
   r.recipe.columns.filter(c=>names.includes(c.label)&&c.from).map(c=>c.from);
  await follow(r.sourceJobId,r.sourceFile,originals);
 }
 const proof=receipt.csvArtifact;
 if(proof){
  const {group,headers,sources}=proof.recipe;
  if(group&&names.includes(group.label))fail('CSV 汇集结果不是原始枚举列');
  for(const [i,rule] of sources.entries()){
   const originals=rule.columns.filter((_,index)=>names.includes(headers[index])).map(c=>c.from??c.first??c.item).filter(Boolean);
   await follow(proof.sourceFiles[i].sourceJobId,proof.sourceFiles[i],originals);
  }
 }
}
