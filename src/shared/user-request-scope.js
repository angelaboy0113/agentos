// Preserve history for reference resolution without turning every ancestor into
// another acceptance target. A new question has its own root user message.
export const currentUserQuestion=job=>job.currentQuestion??job.originalQuestion??job.instruction??'';

export function diagramDocumentRequested(text = '') {
  const diagram = /时序图|序列图|流程图|泳道图|状态图|状态机图|流程示意图|sequence\s*diagram|flow\s*chart|swimlane diagram|state diagram/i;
  const drawProcess = /(?:画(?:一下|一张|一份)?|绘制)[^。！？；\n]{0,36}(?:流程|链路|交互)|(?:跨系统|多系统|复杂|端到端).{0,12}(?:交互|流程|链路).{0,12}(?:画图|画出来|配图|示意图|图解|图片)/i;
  if (!diagram.test(text) && !drawProcess.test(text)) return false;
  if (/(?:不要|无需|不用|别做|不需要)\s*(?:生成|创建|做成|发)?\s*飞书(?:在线|云)?文档|\b(?:no|without)\s+(?:feishu|lark)\s+(?:doc|document)/i.test(text)) return false;
  if (/(?:飞书(?:在线|云)?文档|在线飞书文档|(?:Feishu|Lark)\s+(?:online\s+)?doc(?:ument)?)/i.test(text)
    && /输出|做成|生成|给我|制作|交付|写入|放进|create|export|deliver|send/i.test(text)) return true;
  if (/(?:发|给|输出|导出|保存为|做成)(?:我)?\s*(?:一[份张个]\s*)?(?:Markdown\s*(?:附件|文档|文件)|Word\s*(?:附件|文档|文件)|PDF\s*(?:附件|文档|文件)|PNG|JPE?G|SVG|代码块|Mermaid\s*(?:源码|代码|文件))|(?:只|仅)(?:要|需|发|给|输出)?\s*(?:一张图|代码|源码|Markdown|PNG|JPE?G|SVG)|\b(?:as|only)\s+(?:a\s+)?(?:png|jpeg|svg|pdf|markdown file)\b/i.test(text)) return false;
  if (/(?:解释|解读|读懂|检查|审阅|核对).{0,28}(?:流程图|时序图|泳道图|状态图)|(?:流程图|时序图|泳道图|状态图).{0,12}(?:怎么看|怎么读|是什么意思)/.test(text)
    && !/(?:画|绘制|生成|制作|重做|输出|补).{0,30}(?:流程图|时序图|泳道图|状态图)/.test(text)) return false;
  if (drawProcess.test(text)) return true;
  return /(?:画|绘制|做|出|制作|给|生成|输出|提供|补|整理|需要|要一[份张])[^。！？；\n]{0,85}(?:时序图|序列图|流程图|泳道图|状态图|状态机图|流程示意图|画图|画出来|配图|示意图|图解|图片)|\b(?:draw|create|generate|make|provide)\b[^.!?\n]{0,85}\b(?:sequence\s*diagram|flow\s*chart|swimlane diagram|state diagram)\b/i.test(text)
    || (!/[问吗？?]|什么|怎么|如何|解释|审阅|检查|核对|校验|解读|看懂/.test(text)
      && /(?:时序图|序列图|流程图|泳道图|状态图|状态机图|流程示意图|sequence\s*diagram|flow\s*chart|swimlane diagram|state diagram)[。！!\s]*$/i.test(text));
}
export function fieldMappingContract(job){
 const text=currentUserQuestion(job);
 if(!/字段(?:名|映射|对应)|(?:数据库|表).{0,12}字段|\b(?:field|column)\s+(?:names?|mapping)\b/i.test(text))return null;
 const runtimeRequested=/(?:已上线|已部署|线上实际|实际(?:页面|表单).{0,12}(?:取值|保存|读取)|核实.{0,10}(?:表单|流程).{0,10}(?:实现|落地))|\b(?:deployed|runtime)\b/i.test(text);
 return {kind:'field_mapping',runtimeBindingExplicitlyRequested:runtimeRequested,
  policy:'按用户字段清单对照已核实的实际库表/列、接口/当前身份、生成值、计算值或真正未知项。先识别附件是运行界面、空白模板还是字段需求稿；空白模板的字段来源对照不以找到已部署的同名审批流程/模板实例为前提。SQL列及注释证明物理结构，不自动证明业务角色等价。建议映射须明确标注建议/条件，不冒充已实现；计算项没有直接物理列时按图中已给公式和已证实来源说明，不擅自补业务口径。只有用户明确要求运行时绑定/实现核验时才以该项为必需；原图真实未映射字段仍如实保留，不能仅改颜色宣称完成。'};
}

export function onlinePrdRevisionRequested(text='') {
 const input=String(text);
 if(!/https:\/\/[^\s/]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki)\/[A-Za-z0-9]+/i.test(input))return false;
 if(!/\bprd\b|产品需求文档|需求(?:方案)?说明书/i.test(input))return false;
 const explicitlyBasedOnSource=/(?:基于[^。！？；\n]{0,32}(?:原文档?|原稿|文档|PRD)|在[^。！？；\n]{0,32}(?:原文档?|原稿|文档|PRD)(?:基础)?上)\s*(?:继续)?\s*(?:开发|设计|编写|做)/i;
 if(!/补充|完善|修订|编辑|修改|更新|写回|改写|改版|批注|核验意见|校验意见|revise|amend/i.test(input)&&!explicitlyBasedOnSource.test(input))return false;
 return !/(?:只|仅)要.{0,6}(?:附件|文字|总结|结论|Markdown)|(?:不要|无需|不需要).{0,7}(?:新建|输出|生成|飞书文档)|(?:输出|导出|发我|给我|做成|保存为).{0,8}(?:\.md\b|Markdown|PDF|Word|DOCX|附件)/i.test(input);
}

export function narrativeDocumentRoute(text=''){
 const input=String(text);
 if(onlinePrdRevisionRequested(input))return 'source_revision';
 const excluded=/(?:只|仅)要.{0,6}(?:附件|文字|总结|结论)|(?:不要|无需|不需要).{0,7}(?:新建|输出|生成|飞书文档)|(?:输出|导出|发我|给我|做成|保存为|制作|写).{0,8}(?:\.md\b|Markdown|PDF|Word|DOCX|Excel|CSV|PPT|附件)/i;
 if(excluded.test(input)||/(?:直接|务必|就在).{0,8}(?:编辑|修改|写回).{0,8}原文|(?:直接|就在).{0,6}原(?:文档|文)中.{0,8}(?:编辑|修改|写回)/i.test(input))return null;
 const source=/https:\/\/[^\s/]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki)\/[A-Za-z0-9]+/i;
 const edit=/(?:补充|完善|修订|改写|改版|批注|核验意见|校验意见|revise|amend)/i;
 if(source.test(input)&&edit.test(input)
   &&/(?:原文|原稿|(?:在线|这份|我的|该|飞书)文档|(?:完善|修订|改写|改版)(?:这份|该|此|原)?文档)/i.test(input))return 'source_revision';
 if(/(?:出|写|制作|生成|给|交付|整理|做|编制|输出).{0,10}(?:报告|操作手册|使用手册|操作指南|操作说明|说明书|复盘文档|飞书文档)/i.test(input)
   &&!/\b(?:xlsx|csv|pptx)\b|幻灯片|电子表格/i.test(input))return 'narrative';
 return null;
}
