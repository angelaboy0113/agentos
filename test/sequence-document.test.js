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
 const {onlinePrdRevisionArtifact}=await import('../src/control-plane/sequence-document.js');
 const link='https://tenant.feishu.cn/wiki/abc123';
 const ask='读取我的prd在线文档，按生产逻辑补充修订并单独标注意见 '+link;
 for(const text of [ask,'补充产品需求文档并给核验意见 '+link])assert(onlinePrdRevisionRequested(text));
 for(const text of ['帮我解读 PRD '+link,'补充 PRD 后导出 Markdown '+link,'补充 PRD，不要生成飞书文档 '+link,'直接修改原文再完善 PRD '+link,'补充线上 PRD https://example.org/wiki/abc123'])assert(!onlinePrdRevisionRequested(text),text);
 const file={id:'report-test',kind:'document',format:'md',filename:'report-test.md',complete:true,sha256:'a'.repeat(64),verificationHash:'b'.repeat(64)};
 const job={status:'completed',taskIntent:'analysis',currentQuestion:ask,result:{outcome:'partial',handoffGate:{passed:true}},reportFiles:[file],reportReviews:{[file.id]:{status:'accepted_partial',verificationHash:file.verificationHash}}};
 assert.equal(onlinePrdRevisionArtifact(job),file);
 assert.equal(onlinePrdRevisionArtifact({...job,reportReviews:{}}),null);
 assert.equal(onlinePrdRevisionArtifact({...job,result:{outcome:'partial',handoffGate:{passed:false}}}),null);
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
  else{assert.equal((await publish()).kind,'prd_revision');assert(granted);assert.equal((await publish()).kind,'prd_revision');}
  assert.equal(created,1);
 }
});
