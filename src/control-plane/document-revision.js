import {createHash} from 'node:crypto';
import {prdRevisionBackground,prdRevisionColorNotice} from '../shared/prd-revision.js';

const id=/^[A-Za-z0-9_-]{6,150}$/;
const error=code=>Object.assign(Error(code),{code});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textOf=block=>Object.values(block).find(value=>value?.elements)?.elements
 .map(item=>item.text_run?.content??'').join('').trim()??'';
const treeText=tree=>[textOf(tree.data),...tree.children.map(treeText)].join('\n');
const comparable=value=>{
 if(Array.isArray(value))return value.map(comparable);
 if(!value||typeof value!=='object')return value;
 return Object.fromEntries(Object.keys(value).sort().filter(key=>!['block_id','parent_id','children','token','url'].includes(key))
  .map(key=>[key,comparable(value[key])]));
};
export function revisionSections(markdown){
 const sections=[];
 for(const match of markdown.matchAll(/^【原文位置：([^\r\n】]+)】[ \t]*\r?\n([\s\S]*?)(?=^【原文位置：|(?![\s\S]))/gm)){
  const anchor=match[1].trim(),body=match[2].trim();
  if(anchor&&body)sections.push({anchor,body});
 }
 if(!sections.length||new Set(sections.map(s=>s.anchor)).size!==sections.length)throw error('REVISION_ANCHORS');
 return sections;
}
export function sourceRevisionLink(text,origin){
 const candidates=[...String(text).matchAll(/https:\/\/[^\s<>()\]）】]+/g)].map(m=>{
  try{
   const u=new URL(m[0]);
   const match=/^\/(docx|wiki)\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
   return u.origin===origin&&!u.username&&!u.password&&match&&id.test(match[2])?{kind:match[1],token:match[2]}:null;
  }catch{return null;}
 }).filter(Boolean);
 const distinct=new Map(candidates.map(item=>[item.kind+':'+item.token,item]));
 if(distinct.size!==1)throw error('REVISION_SOURCE_LINK');
 return distinct.values().next().value;
}
async function sourceToken(call,source){
 if(source.kind==='docx')return source.token;
 const r=await call(['api','GET','/open-apis/wiki/v2/spaces/get_node','--params',JSON.stringify({token:source.token})]);
 const node=r.data?.node;
 if(node?.obj_type!=='docx'||!id.test(node.obj_token))throw error('REVISION_SOURCE_LINK');
 return node.obj_token;
}
export async function readRevisionBlocks(call,token,{includeText=false}={}){
 let cursor='',revision;
 const items=[],seen=new Set();
 do{
  if(seen.has(cursor))throw error('REVISION_BLOCKS');
  seen.add(cursor);
  const args={page_size:500,...(cursor?{page_token:cursor}:{})};
  const r=(await call(['api','GET','/open-apis/docx/v1/documents/'+token+'/blocks','--params',JSON.stringify(args)])).data;
  if(!Array.isArray(r?.items)||r.has_more&&!r.page_token||revision!==undefined&&r.document_revision_id!==undefined&&r.document_revision_id!==revision)throw error('REVISION_BLOCKS');
  revision=r.document_revision_id??revision;
  items.push(...r.items);
  cursor=r.has_more?r.page_token:'';
 }while(cursor);
 const byId=new Map(items.map(block=>[block.block_id,block]));
 const root=byId.get(token), visited=new Set();
 function node(blockId,textBlocks){
  const block=byId.get(blockId);
  if(!block||visited.has(blockId))throw error('REVISION_BLOCKS');
  visited.add(blockId);
  if(textBlocks){
   const elements=Object.values(block).find(value=>Array.isArray(value?.elements))?.elements;
   if(elements?.some(element=>element.text_run?.content?.trim()))textBlocks.push({blockId,elements});
  }
  return {data:comparable(block),children:(block.children??[]).map(child=>node(child,textBlocks))};
 }
 if(!Array.isArray(root?.children))throw error('REVISION_BLOCKS');
 const tops=root.children.map(blockId=>{
  const textBlocks=includeText?[]:null;
  return {blockId,text:textOf(byId.get(blockId)),image:Boolean(byId.get(blockId)?.image?.token),
   tree:node(blockId,textBlocks),...(textBlocks?{textBlocks}:{})};
 });
 if(visited.size!==items.length-1)throw error('REVISION_BLOCKS');
 return tops;
}

export async function createRevisionCopy({call,source,title,markdown,checkpoint,authorize,save}){
 const token=await sourceToken(call,source);
 const auth=(await call(['drive','permission.members','auth','--token',token,'--type','docx','--action','copy'])).data;
 if(auth?.auth_result!==true)throw error('REVISION_COPY_PERMISSION');
 const original=await readRevisionBlocks(call,token);
 const sections=revisionSections(markdown);
 const targets=sections.map(section=>{
  const indexes=original.flatMap((item,index)=>item.text===section.anchor?[index]:[]);
  if(indexes.length!==1)throw error('REVISION_ANCHORS');
  return {...section,index:indexes[0]};
 });
 const originalHash=hash(original.map(item=>item.tree));
 if(checkpoint.originalHash&&checkpoint.originalHash!==originalHash)throw error('REVISION_SOURCE_CHANGED');
 if(checkpoint.token){
  if(checkpoint.sourceToken!==token||checkpoint.token===token||checkpoint.originalHash!==originalHash)throw error('REVISION_SOURCE_CHANGED');
  return {token:checkpoint.token,original,originalHash,targets};
 }
 if(checkpoint.creating)throw error('SEQUENCE_DOCUMENT_CREATE_UNVERIFIED');
 const root=(await call(['api','GET','/open-apis/drive/explorer/v2/root_folder/meta'])).data?.token;
 if(!id.test(root??''))throw error('REVISION_COPY_DESTINATION');
 await authorize();
 Object.assign(checkpoint,{creating:true,sourceToken:token,originalHash});
 await save(checkpoint);
 const result=await call(['drive','files','copy','--file-token',token,'--data',JSON.stringify({name:title,type:'docx',folder_token:root})]);
 const copy=result.data?.file;
 if(copy?.type!=='docx'||!id.test(copy.token)||copy.token===token)throw error('REVISION_COPY_RECEIPT');
 return {token:copy.token,original,originalHash,targets};
}

export function verifyRevisionBlocks(original,candidate){
 let cursor=0;
 const originalPositions=[];
 for(const expected of original){
  const signature=hash(expected.tree);
  while(cursor<candidate.length&&hash(candidate[cursor].tree)!==signature)cursor++;
  if(cursor===candidate.length)throw error('REVISION_ORIGINAL_MISSING');
  originalPositions.push(cursor++);
 }
 return originalPositions;
}

export async function insertRevisionSections({call,copy,markdownBody,authorize,alreadyGranted}){
 for(const target of copy.targets){
  const blocks=await readRevisionBlocks(call,copy.token);
  const positions=verifyRevisionBlocks(copy.original,blocks);
  const end=positions[target.index+1]??blocks.length;
  const after=blocks.slice(positions[target.index]+1,end).map(block=>treeText(block.tree)).join('\n');
  const revision=markdownBody('# 修订\n'+target.body);
  // Use the converted content without the synthetic validation heading.
  const patch=revision.body.replace(/^# 修订\n/,'');
  if(revision.matches(after))continue;
  if(alreadyGranted||after.trim())throw error('REVISION_INSERT_READBACK');
  await authorize();
  await call(['docs','+update','--doc',copy.token,'--command','block_insert_after','--block-id',blocks[positions[target.index]].blockId,
   '--doc-format','markdown','--content','-'],{input:patch});
  const checked=await readRevisionBlocks(call,copy.token);
  const found=verifyRevisionBlocks(copy.original,checked);
  if(!revision.matches(checked.slice(found[target.index]+1,found[target.index+1]??checked.length).map(item=>treeText(item.tree)).join('\n')))
   throw error('REVISION_INSERT_READBACK');
 }
}

const revisionLegend='修订标注｜'+prdRevisionColorNotice;
export async function colorRevisionAdditions({call,copy,sourceToken,authorize,alreadyGranted}){
 if(!sourceToken||copy.token===sourceToken)throw error('REVISION_COPY_RECEIPT');
 const read=async()=>{
  const blocks=await readRevisionBlocks(call,copy.token,{includeText:true});
  const positions=verifyRevisionBlocks(copy.original,blocks);
  const additions=copy.targets.flatMap(({index})=>blocks.slice(positions[index]+1,positions[index+1]??blocks.length));
  const text=additions.flatMap(block=>block.textBlocks);
  if(!text.length)throw error('REVISION_HIGHLIGHT_READBACK');
  const pending=text.flatMap(({blockId,elements})=>{
   const needsColor=element=>element.text_run?.content?.trim()&&element.text_run.text_element_style?.background_color!==prdRevisionBackground;
   if(!elements.some(needsColor))return [];
   return [{block_id:blockId,update_text_elements:{elements:elements.map(element=>needsColor(element)?{
    ...element,text_run:{...element.text_run,text_element_style:{...element.text_run.text_element_style,background_color:prdRevisionBackground}}
   }:element)}}];
  });
  return {pending,hasLegend:blocks.slice(0,positions[0]).some(block=>block.text===revisionLegend)};
 };
 const path='/open-apis/docx/v1/documents/'+copy.token+'/blocks';
 const initial=await read();
 if(alreadyGranted&&(initial.pending.length||!initial.hasLegend))throw error('REVISION_HIGHLIGHT_READBACK');
 for(let offset=0;offset<initial.pending.length;offset+=50){
  await authorize();
  await call(['api','PATCH',path+'/batch_update','--data','-'],{
   input:JSON.stringify({requests:initial.pending.slice(offset,offset+50)})
  });
 }
 if(!initial.hasLegend){
  await authorize();
  await call(['api','POST',path+'/'+copy.token+'/children','--data','-'],{
   input:JSON.stringify({index:0,children:[{block_type:2,text:{elements:[{text_run:{content:revisionLegend}}]}}]})
  });
 }
 const verified=await read();
 if(verified.pending.length||!verified.hasLegend)throw error('REVISION_HIGHLIGHT_READBACK');
}

export async function insertNarrativeFigures({call,token,figures,checkpoint,save,authorize,readFigure,alreadyGranted}){
 if(!figures.length)return;
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 checkpoint.figures??={};
 for(const {ref,caption,marker} of figures){
  let blocks=await readRevisionBlocks(call,token);
  const anchors=blocks.filter(block=>block.text===marker);
  if(anchors.length!==1)throw error('NARRATIVE_IMAGE_ANCHOR');
  const anchor=anchors[0].blockId;
  let placed=checkpoint.figures[ref];
  if(!placed){
   if(alreadyGranted)throw error('NARRATIVE_IMAGE_READBACK');
   const image=await readFigure(ref);
   const cwd=await mkdtemp(join(tmpdir(),'agentos-narrative-image-'));
   const local='figure.png';
   try{
    await writeFile(join(cwd,local),image,{mode:0o600});
    await authorize();
    checkpoint.figures[ref]={before:blocks.map(block=>block.blockId)};
    await save(checkpoint);
    await call(['docs','+media-insert','--doc',token,'--file',local,'--type','image','--caption',caption],{cwd});
   }finally{await rm(cwd,{force:true,recursive:true});}
   placed=checkpoint.figures[ref];
   blocks=await readRevisionBlocks(call,token);
  }
  if(!placed.id){
   const added=blocks.filter(block=>block.image&&!placed.before.includes(block.blockId));
   if(added.length!==1)throw error('NARRATIVE_IMAGE_READBACK');
   checkpoint.figures[ref]=placed={id:added[0].blockId};
   await save(checkpoint);
  }
  const index=blocks.findIndex(block=>block.blockId===anchor);
  if(blocks[index+1]?.blockId!==placed.id){
   if(alreadyGranted||!blocks.some(block=>block.blockId===placed.id&&block.image))throw error('NARRATIVE_IMAGE_READBACK');
   await authorize();
   await call(['docs','+update','--doc',token,'--command','block_move_after','--block-id',anchor,'--src-block-ids',placed.id]);
   blocks=await readRevisionBlocks(call,token);
   if(blocks[blocks.findIndex(block=>block.blockId===anchor)+1]?.blockId!==placed.id)throw error('NARRATIVE_IMAGE_READBACK');
  }
 }
}
