import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir,readFile,writeFile,rm,realpath,symlink,unlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {preparePrdDesignInputs,readPrdDraftReference,prdDraftNotice} from '../src/shared/prd-design-inputs.js';
import {producePrdPrototype} from '../src/shared/prd-prototype.js';
import {nativeImageReferences,readPrdDesignReference} from '../src/shared/image-generation.js';
import {requestedDocumentFormats} from '../src/shared/document-artifacts.js';
import {prdFigureSource} from '../src/control-plane/prd-cloud-delivery.js';

const sha=v=>createHash('sha256').update(v).digest('hex');
const html='<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;max-width:390px}h1{color:navy}</style></head><body><h1>新增门店</h1><button>申请审批</button><script>document.body.innerText="SHOULD NOT EXECUTE"</script></body></html>';
async function fixture(t){
 const data=await realpath(await mkdtemp(path.join(os.tmpdir(),'draft-test-')));t.after(()=>rm(data,{force:true,recursive:true}));
 const job={id:'JOB-draft1',questionId:'QST-first',originProfile:'test-app',senderId:'member',projectId:'example',sourceEnvironment:'uat',questionGeneration:3,taskIntent:'analysis',originalQuestion:'沿用我的 H5 原型细化 PRD',attachments:[],prd:{auto:true,revision:2,inlinePrototypes:true,nativePrototypeEdits:true}};
 const folder=path.join(data,'lark-cli-events','test-app','messages','om_root');await mkdir(folder,{recursive:true});
 const add=async(name,content,type='file')=>{const file=path.join(folder,name);await writeFile(file,content);const a={id:'source-'+job.attachments.length,type,path:file,contentType:type==='image'?'image/png':'application/octet-stream'};job.attachments.push(a);return a;};
 return {data,job,add};
}
test('H5 is an isolated static user design, not a website or a requested export',async t=>{
 const {data,job,add}=await fixture(t);
 const file=await add('example.html',html);
 const entries=await preparePrdDesignInputs(data,job);
 assert.equal(entries.length,1);const [d]=entries;
 assert.equal(d.kind,'user-prototype-html');assert.equal(d.width,390);assert.match(d.referenceId,/^draft-/);
 assert.equal(await readFile(file.path,'utf8'),html);
 const ref=await readPrdDesignReference(data,job,d.referenceId,{includeBytes:true});
 assert.equal(ref.sourceSha256,sha(html));assert.equal(ref.sha256,sha(ref.bytes));assert.equal(ref.kind,d.kind);
 assert.match(prdDraftNotice(entries),/draft-reference/);assert(!prdDraftNotice(entries).includes('SHOULD NOT EXECUTE'));
 const same=await preparePrdDesignInputs(data,job);assert.equal(same[0].sha256,d.sha256);
 const spec={mode:'draft-reference',prototypeKey:'apply-form',referenceId:d.referenceId};
 const {bytes,provenance}=await producePrdPrototype(data,job,JSON.stringify(spec));
 assert.deepEqual(bytes,ref.bytes);assert.equal(provenance.provider,'prd-user-prototype');assert.equal(provenance.referenceKinds[0],d.kind);
 assert.match(prdFigureSource(ref,provenance).caption,/H5/);
 assert(!prdFigureSource(ref,{...provenance,mode:'reference-only',provider:'prd-live-screenshot'}));
 for(const mode of ['reference-only','existing-page','new-page'])await assert.rejects(()=>producePrdPrototype(data,job,JSON.stringify({...spec,mode})),e=>e.code==='IMAGE_PROMPT');
 await assert.rejects(()=>producePrdPrototype(data,job,JSON.stringify({...spec,prompt:'change'})),e=>e.code==='IMAGE_PROMPT');
 assert.deepEqual(requestedDocumentFormats('参照附件H5文件继续制作PRD'),[]);
 assert.deepEqual(requestedDocumentFormats('参考H5原型，生成PRD并另行导出HTML文件'),['html']);
 assert.deepEqual(requestedDocumentFormats('请用附件PNG原型图生成一份PRD'),[]);
});
test('no script, remote, linked, empty, spoofed or stale H5 can become a verified draft',async t=>{
 const {data,job,add}=await fixture(t);
 await add('empty.html','<html><body><script>document.write("claim success")</script></body></html>');
 await add('external.htm','<body>不能缺失的内容<img src="https://example.invalid/site.png"></body>');
 await add('local.html','<body>本地依赖<link rel="stylesheet" href="file:///tmp/other.css"></body>');
 await add('unsafe.html','<meta http-equiv="refresh" content="0;url=https://example.invalid"><p>other</p>');
 await add('fake.jpg','hello','image');await add('data.csv','h5,1');
 const good=await add('good.h5',html);
 const alias=await add('alias.htm',html);await unlink(alias.path);await symlink(good.path,alias.path);
 const entries=await preparePrdDesignInputs(data,job);
 assert.equal(entries.filter(x=>x.referenceId).length,1);assert(entries.filter(x=>x.unavailable).length>=5);
 const d=entries.find(x=>x.referenceId);
 for(const change of [{id:'JOB-wrong'},{questionId:'QST-other'},{projectId:'other'},{originProfile:'other'},{sourceEnvironment:'prd'},{senderId:'other'},{attachments:[]},{prd:{...job.prd,revision:1}}]){
  assert(!await readPrdDraftReference(data,{...job,...change},d.referenceId).catch(()=>null));
 }
 await writeFile(good.path,html+' ');
 await assert.rejects(()=>readPrdDraftReference(data,job,d.referenceId),e=>e.code==='IMAGE_INPUT');
});
test('design inputs retain exact PNG pixels and reject attachments as unverifiable live evidence',async t=>{
 const {data,job,add}=await fixture(t);
 await add('first.html',html);
 const [d]=await preparePrdDesignInputs(data,job);
 const original=await readFile(d.path);
 await add('second.png',original,'image');
 const inputs=await preparePrdDesignInputs(data,job);const shot=inputs[1];
 assert.equal(shot.kind,'user-prototype-image');assert.equal(shot.sha256,sha(original));
 const refs=await nativeImageReferences(data,job,shot.referenceId);assert.equal(refs[0].kind,shot.kind);
 const draft=await producePrdPrototype(data,job,JSON.stringify({prototypeKey:'second',mode:'draft-reference',referenceId:shot.referenceId}));
 assert.deepEqual(draft.bytes,original);
 const ref=await readPrdDraftReference(data,job,shot.referenceId);
 assert.match(prdFigureSource(ref,draft.provenance).caption,/用户/);
 assert(!prdFigureSource(ref,{...draft.provenance,sourceSha256:'1'.repeat(64)}));
 await writeFile(shot.path,'different');
 await assert.rejects(()=>readPrdDraftReference(data,job,shot.referenceId),e=>e.code==='IMAGE_INPUT');
});

test('responsive desktop H5 keeps its desktop width, static source and canonical reference across a resume',async t=>{
 const {data,job,add}=await fixture(t);
 await add('proposal.htm','<meta http-equiv="content-type" content="text/html; charset=utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0;min-width:1680px}</style><main>经销商管理</main>');
 await add('empty.h5','<body><div>Loading...</div><script>console.log(1)</script>');
 const [first,empty]=await preparePrdDesignInputs(data,job);
 assert.equal(first.width,1680);assert.equal(empty.unavailable,true);
 const second=await preparePrdDesignInputs(data,job);
 assert.equal(first.referenceId,second[0].referenceId);
 assert(!prdDraftNotice(second).includes(data));
 const fresh=await preparePrdDesignInputs(data,{...job,prd:{...job.prd,revision:3}});
 assert.notEqual(first.referenceId,fresh[0].referenceId);
 await assert.rejects(()=>producePrdPrototype(data,job,JSON.stringify({mode:'draft-reference',prototypeKey:'retro',referenceId:fresh[0].referenceId})),{code:'IMAGE_PROMPT'});
});

test('explicit H5 exports stay explicit, references alone never request an HTML file',()=>{
 for(const text of ['这个H5是原来做的帮我制作PRD','基于我上传的H5原型继续设计PRD','参考附件 H5 文件制作 PRD','接着我给的h5做一个prd','用现有PNG生成PRD'])assert.deepEqual(requestedDocumentFormats(text),[],text);
 for(const text of ['输出PRD和H5原型','参照H5页面整理PRD并生成H5','生成PRD和H5文件','按附件做PRD，另外输出HTML原型'])assert.deepEqual(requestedDocumentFormats(text),['html'],text);
});

test('local edit and new page preserve every original pixel outside the requested region',async t=>{
 const {data,job,add}=await fixture(t);
 await add('mobile.html',html);const [draft]=await preparePrdDesignInputs(data,job);
 const {chromium}=await import('playwright');const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:390,height:844}});
 const original=await readFile(draft.path);
 const generate=async({references,editReference})=>{
  assert.equal(editReference,true);assert.equal(references.length,1);assert.equal(references[0].sha256,sha(original));
  const file=path.join(data,'test-output.png');
  await page.setContent('<body style="background:#103e77"></body>');await page.screenshot({path:file});
  return {file,root:data,threadId:'test-draft',model:'gpt-image-2'};
 };
 for(const mode of ['draft-edit','draft-new-page']){
  const img=await producePrdPrototype(data,job,JSON.stringify({mode,prototypeKey:'detail',referenceId:draft.referenceId,
   prompt:mode+' 添加审核状态',areas:[{x:.1,y:.5,width:.8,height:.2}]}),{generate});
  assert.equal(img.provenance.proposedImage.referenceKinds[0],draft.kind);
  assert.match(prdFigureSource(draft,img.provenance).caption,/设计稿/);
  const result=await page.evaluate(async encoded=>{
   const pixels=await Promise.all(encoded.map(async base64=>{
    const img=new Image();img.src='data:image/png;base64,'+base64;await img.decode();
    const canvas=document.createElement('canvas');canvas.width=img.width;canvas.height=img.height;
    const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);return ctx.getImageData(0,0,img.width,img.height).data;
   }));
   let changed=0,outside=0;
   for(let i=0;i<pixels[0].length;i+=4)if(pixels[0][i]!==pixels[1][i]){
    const x=i/4%390,y=Math.floor(i/4/390);
    if(x<39||x>=351||y<422||y>=591)outside++;
    else changed++;
   }
   return {changed,outside};
  },[original,img.bytes].map(b=>b.toString('base64')));
  assert(result.changed>0);assert.equal(result.outside,0);
 }
});
