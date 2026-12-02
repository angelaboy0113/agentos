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
