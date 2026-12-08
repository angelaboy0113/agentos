import test from 'node:test';
import assert from 'node:assert/strict';
import { diagramCardText, publishSequenceDocument, sequenceDocumentBody, sequenceDocumentRequested } from '../src/control-plane/sequence-document.js';

const markdown = '# 开户\n\n\x60\x60\x60mermaid\nsequenceDiagram\n  actor A as 经办人\n  participant B as 服务\n  A->>B: 申请 & 回执\n\x60\x60\x60';
test('diagram creation selects online delivery by default and respects explicit alternative formats', () => {
  assert(sequenceDocumentRequested('把开户时序图做成飞书在线文档给我'));
  assert(sequenceDocumentRequested('在生产环境中，给我输出一份进销存管理的功能PC端和APP端的时序图'));
  assert(sequenceDocumentRequested('把跨系统审批与回滚做成泳道图'));
  assert(sequenceDocumentRequested('画一下采购审批的端到端流程'));
  assert(sequenceDocumentRequested('订单退款状态图'));
  assert(!sequenceDocumentRequested('输出开户时序图，发 Markdown 文档给我'));
  assert(!sequenceDocumentRequested('给我时序图，不需要生成飞书文档'));
  assert(!sequenceDocumentRequested('生成退款流程图，导出 PNG'));
  assert(!sequenceDocumentRequested('给我解释一下这个泳道图'));
  assert(!sequenceDocumentRequested('给我画一张生日海报'));
  assert(!sequenceDocumentRequested('查下流程里的审批人'));
  const {body,sources}=sequenceDocumentBody(markdown);
  assert.equal(sources.length,1);
  assert.match(body,/<whiteboard type="mermaid">/);
  assert.match(body,/A-&gt;&gt;B: 申请 &amp; 回执/);
  assert.throws(()=>sequenceDocumentBody(markdown.replace('A->>B','click A\n  A->>B')),/SEQUENCE_DIAGRAM_CONTENT/);
  const flow='### 跨系统审批\n\n\x60\x60\x60mermaid\nflowchart TD\n  subgraph 业务\n  A[发起审批] --> B{审核通过}\n  end\n  B --> C[更新状态]\n\x60\x60\x60';
  assert.equal(sequenceDocumentBody([markdown,flow].join('\n\n')).sources.length,2);
  assert.throws(()=>sequenceDocumentBody(flow.replace('B --> C','A --> C; click A "doSomething"; B --> C')),/SEQUENCE_DIAGRAM_CONTENT/);
  assert.equal(diagramCardText([markdown,flow].join('\n\n')),'# 开户\n\n### 跨系统审批');
});

test('online delivery verifies closed access and exact diagram before granting the requester', async () => {
  const {body}=sequenceDocumentBody(markdown);
  for (const unsafe of ['none','audience','content']){
    let granted=false, written=false, created=0;
    const phases=[];
    const checkpoint={};
    const run=()=>publishSequenceDocument({profile:'knowledge-demo',appId:'cli_demo',requester:'ou_demo',
      title:'开户',markdown,checkpoint,documentOrigin:'https://tenant.feishu.cn',
      save:async value=>phases.push(structuredClone(value)),
      cli:async args=>{
        const action=args[1];
        if(action==='POST'){created++;return {data:{document:{document_id:'testDoc123'}}};}
        if(action==='+permission-get-setting')return {data:{permission_public:{link_share_entity:'closed',external_access_entity:'closed'}}};
        if(action==='+member-list')return {data:{items:[{member_type:'appid',member_id:'cli_demo'},
          ...(unsafe==='audience'?[{member_type:'openid',member_id:'ou_other'}]:[]),
          ...(granted?[{member_type:'openid',member_id:'ou_demo',perm:'view'}]:[])]}};
        if(action==='+fetch')return {data:{document:{content:written&&unsafe!=='content'?body.replace('type="mermaid"','token="board123"'):''}}};
        if(action==='+update'){written=true;return {};}
        if(action==='+member-add'){assert(written);granted=true;return {};}
        throw Error(action);
      }});
    if(unsafe==='none'){
      assert.equal((await run()).boards,1);
      assert.equal((await run()).url,'https://tenant.feishu.cn/docx/testDoc123');
      assert(granted);
    } else {
      await assert.rejects(run(),unsafe==='audience'?/SEQUENCE_DOCUMENT_ACL/:/SEQUENCE_DOCUMENT_BOARD_READBACK/);
      assert(!granted);
      if(unsafe==='audience')assert(!written);
    }
    assert.equal(created,1);
    assert(phases[0].creating && !phases[0].token);
  }
});

test('online PRD revision selects a verified companion draft and respects explicit alternatives',async()=>{
 const {onlinePrdRevisionRequested}=await import('../src/shared/user-request-scope.js');
 const {narrativeDocumentArtifact}=await import('../src/control-plane/sequence-document.js');
 const link='https://tenant.feishu.cn/wiki/abc123';
 const ask='读取我的prd在线文档，按生产逻辑补充修订并单独标注意见 '+link;
 for(const text of [ask,'补充产品需求文档并给核验意见 '+link,'直接修改原文再完善 PRD '+link])assert(onlinePrdRevisionRequested(text));
 for(const text of ['帮我解读 PRD '+link,'补充 PRD 后导出 Markdown '+link,'补充 PRD，不要生成飞书文档 '+link,'补充线上 PRD https://example.org/wiki/abc123'])assert(!onlinePrdRevisionRequested(text),text);
 const file={id:'report-test',kind:'document',format:'md',filename:'report-test.md',complete:true,sha256:'a'.repeat(64),verificationHash:'b'.repeat(64)};
 const job={status:'completed',taskIntent:'analysis',currentQuestion:ask,result:{outcome:'partial',handoffGate:{passed:true}},reportFiles:[file],reportReviews:{[file.id]:{status:'accepted_partial',verificationHash:file.verificationHash}}};
 assert.equal(narrativeDocumentArtifact(job),file);
 assert.equal(narrativeDocumentArtifact({...job,reportReviews:{}}),null);
 assert.equal(narrativeDocumentArtifact({...job,result:{outcome:'partial',handoffGate:{passed:false}}}),null);
});

test('PRD content and private edit access are verified before delivery, including on retry',async()=>{
 const yamlFreeDraft='# 经销商责任田修订稿\n\n## 补充逻辑\n【补充逻辑】此段的流程及权限规则已经核实。\n\n## 核验意见\n【核验意见】第三方附件的剩余证据需要后续核验。';
 for(const invalid of [false,true]){
  let written=false, granted=false, created=0;
  const checkpoint={};
  const publish=()=>publishSequenceDocument({profile:'knowledge-demo',appId:'cli_demo',requester:'ou_demo',
   title:'PRD修订稿',markdown:yamlFreeDraft,revision:true,checkpoint,documentOrigin:'https://tenant.feishu.cn',save:async()=>{},
   cli:async args=>{
    const action=args[1];
    if(action==='POST'){created++;return {data:{document:{document_id:'testDoc123'}}};}
    if(action==='GET')return {data:{content:written?(invalid?'补充逻辑':yamlFreeDraft.replace(/#/g,'')):''}};
    if(action==='+permission-get-setting')return {data:{permission_public:{link_share_entity:'closed',external_access_entity:'closed'}}};
    if(action==='+member-list')return {data:{items:[{member_type:'appid',member_id:'cli_demo'},
     ...(granted?[{member_type:'openid',member_id:'ou_demo',perm:'edit'}]:[])]}};
    if(action==='+update'){assert(args.includes('markdown'));written=true;return {};}
    if(action==='+member-add'){assert(written&&args.includes('edit'));granted=true;return {};}
    throw Error(action);
   }});
  if(invalid){await assert.rejects(publish(),/READBACK/);assert(!granted);}
  else{assert.match((await publish()).url,/testDoc123/);assert(granted);assert.match((await publish()).url,/testDoc123/);}
  assert.equal(created,1);
 }
});

test('narrative deliverables default to Feishu while explicit formats and simple reading requests keep their route',async()=>{
 const {narrativeDocumentRoute}=await import('../src/shared/user-request-scope.js');
 const url='https://tenant.feishu.cn/docx/doc123';
 assert.equal(narrativeDocumentRoute('请写一份有页面截图的操作手册'),'narrative');
 assert.equal(narrativeDocumentRoute('请输出一份故障复盘报告'),'narrative');
 assert.equal(narrativeDocumentRoute('帮我在原文基础上完善这份在线文档 '+url),'source_revision');
 assert.equal(narrativeDocumentRoute('读取在线 PRD 文档并补充逻辑 '+url),'source_revision');
 assert.equal(narrativeDocumentRoute('我要输出一份 PRD，请直接在原文档中修改 '+url),'source_revision');
 assert.equal(narrativeDocumentRoute('我要在这份 PRD 文档上继续开发 '+url),'source_revision');
 assert.equal(narrativeDocumentRoute('我要输出一份 PRD，参考这个飞书初稿 '+url),null);
 const {prdProcessSkillGuidance}=await import('../src/shared/prd-workspace.js');
 assert.match(prdProcessSkillGuidance({currentQuestion:'在我的PRD文档里补充规则 '+url}),/PRD 流程设计 Skill/);
 assert.match(prdProcessSkillGuidance({prd:{},currentQuestion:'补上刚才确认的默认值'}),/PRD 流程设计 Skill/);
 assert.match(prdProcessSkillGuidance({currentQuestion:'评审一下这份 PRD'}),/PRD 流程设计 Skill/);
 assert.equal(prdProcessSkillGuidance({currentQuestion:'请查这批商品的库存'}),'');
 assert.equal(narrativeDocumentRoute('请做一份操作手册并导出Word'),null);
 assert.equal(narrativeDocumentRoute('先读这份在线文档 '+url),null);
 assert.equal(narrativeDocumentRoute('先查这个客户并给我一个CSV'),null);
});

test('a source revision preserves original native blocks and adds annotations at exact anchors',async()=>{
 const {colorRevisionAdditions,createRevisionCopy,insertRevisionSections,sourceRevisionLink}=await import('../src/control-plane/document-revision.js');
 const {revisedPrdBody}=await import('../src/control-plane/sequence-document.js');
 const body='【原文位置：校验改造】\n【补充逻辑】提交前检查授权范围和有效日期是否重叠。';
 const original='original01',copyId='revision01';
 const text=(type,value)=>({[type]:{elements:[{text_run:{content:value}}]},block_type:type==='heading1'?3:2});
 const base=[text('heading1','校验改造'),text('text','原稿中保留的详细说明'),{block_type:27,image:{token:'image-source',width:120}},
  {block_type:23,file:{token:'attachment1',name:'原附件.xlsx'}}];
 for(const allowed of [false,true]){
  let current=base.map(x=>structuredClone(x)),copies=0,writes=0,colors=0,legends=0;
  const checkpoint={},save=async()=>{},authorize=async()=>{};
  const call=async(args,o)=>{
   if(args[1]==='permission.members')return {data:{auth_result:allowed}};
   if(args[1]==='files'){copies++;assert.equal(args[args.indexOf('--file-token')+1],original);return {data:{file:{type:'docx',token:copyId}}};}
   if(args[2]?.endsWith('/root_folder/meta'))return {data:{token:'folder01'}};
   if(args[1]==='+update'){
    writes++;assert.equal(args[args.indexOf('--doc')+1],copyId);
    assert.match(o.input,/提交前检查/);
    current.splice(1,0,text('text',o.input));return {data:{}};
   }
   if(args[1]==='PATCH'){
    assert.match(args[2],new RegExp('/'+copyId+'/'));
    for(const req of JSON.parse(o.input).requests){
     const idx=Number(req.block_id.split('_').at(-1));
     assert.equal(idx,1);
     current[idx].text.elements=req.update_text_elements.elements;
     colors++;
    }
    return {data:{}};
   }
   if(args[1]==='POST'){
    assert.match(args[2],new RegExp('/'+copyId+'/'));
    const {index,children}=JSON.parse(o.input);
    assert.equal(index,0);
    current.unshift(...children);
    legends++;
    return {data:{}};
   }
   const token=args[2].split('/').at(-2),list=token===original?base:current;
   const items=list.map((b,i)=>({...b,block_id:token+'_'+i,parent_id:token}));
   return {data:{items:[{block_id:token,children:items.map(x=>x.block_id)},...items]}};
  };
  const request={call,source:sourceRevisionLink('完善原稿 https://tenant.feishu.cn/docx/'+original,'https://tenant.feishu.cn'),title:'完整修订版',markdown:body,checkpoint,authorize,save};
  if(!allowed){await assert.rejects(createRevisionCopy(request),/REVISION_COPY_PERMISSION/);assert.equal(copies,0);continue;}
  const copy=await createRevisionCopy(request);
  await insertRevisionSections({call,copy,markdownBody:revisedPrdBody,authorize,alreadyGranted:false});
  await insertRevisionSections({call,copy,markdownBody:revisedPrdBody,authorize,alreadyGranted:true});
  assert.equal(writes,1);assert.equal(copies,1);assert.deepEqual(current.filter((_,i)=>i!==1),base);
  const highlight={call,copy,sourceToken:original,authorize};
  await colorRevisionAdditions(highlight);
  await colorRevisionAdditions({...highlight,alreadyGranted:true});
  assert.equal(colors,1);assert.equal(legends,1);
  assert.match(current[0].text.elements[0].text_run.content,/浅黄色底纹/);
  assert.equal(current[2].text.elements[0].text_run.text_element_style.background_color,3);
  assert.deepEqual(current.filter((_,i)=>i!==0&&i!==2),base);
  await assert.rejects(colorRevisionAdditions({...highlight,sourceToken:copyId}),/REVISION_COPY_RECEIPT/);
  current.pop();
  await assert.rejects(insertRevisionSections({call,copy,markdownBody:revisedPrdBody,authorize,alreadyGranted:true}),/REVISION_ORIGINAL_MISSING/);
 }
 assert.throws(()=>sourceRevisionLink('https://tenant.feishu.cn/docx/original01 https://tenant.feishu.cn/docx/original02','https://tenant.feishu.cn'),/REVISION_SOURCE_LINK/);
});

test('a revision imports prose without Mermaid source and adds a native board once at its marker',async()=>{
 const {revisionDiagrams,insertRevisionDiagrams,revisedPrdBody}=await import('../src/control-plane/sequence-document.js');
 const source=['# 原文修订','## 校验说明','提交前按已确认规则检查授权范围与日期。','```mermaid','flowchart TD','A[提交] --> B[检查]','```'].join('\n');
 const {markdown,diagrams}=revisionDiagrams(source);
 assert.equal(revisedPrdBody(markdown).matches('提交前按已确认规则检查授权范围与日期。'),true);
 assert.equal(markdown.includes('flowchart'),false);
 const token='native-revision';
 const caption={block_id:'caption',block_type:2,text:{elements:[{text_run:{content:'本次修订 · 流程图 1'}}]}};
 const next={block_id:'next',block_type:2,text:{elements:[{text_run:{content:'校验结果说明'}}]}};
 const current=[caption,next];
 let writes=0;
 const call=async(args,options)=>{
  if(args[1]==='+update'){
   assert.equal(args[args.indexOf('--block-id')+1],'caption');
   assert.match(options.input,/<whiteboard type="mermaid">[\s\S]*A\[提交\] --&gt; B\[检查\]/);
   writes++;
   current.splice(1,0,{block_id:'new-board',block_type:43,board:{token:'board-token'}});
   return {};
  }
  return {data:{items:[{block_id:token,children:current.map(b=>b.block_id)},...current]}};
 };
 const authorize=async()=>{};
 const delivery={call,token,diagrams,authorize};
 await assert.rejects(insertRevisionDiagrams({...delivery,alreadyGranted:true}),/REVISION_DIAGRAM_READBACK/);
 await insertRevisionDiagrams(delivery);
 await insertRevisionDiagrams({...delivery,alreadyGranted:true});
 assert.equal(writes,1);
 assert.deepEqual(current.map(b=>b.block_id),['caption','new-board','next']);
});
