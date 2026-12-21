import{requiresTabularFile}from './count-answer.js';
import{currentUserQuestion}from './user-request-scope.js';
// Keep the procedure on the source and environment sides consistent. A
// workbook already visible to this question is still not a database grant.
export function workbookGuidance(attachments){
 if(!attachments?.some(a=>a.source?.kind==='delivered-report'&&a.source.report?.format==='xlsx'))return '';
 return '若追问基于已交付 Excel，选 source.kind=delivered-report 对应的 XLSX 附件 ID。先用 import_task_input({attachmentId,describe:true}) 核对原数据页与表头。按指定 sheetName、原表头 filters 和原列索引 columns 导入。多值列用 expand 明确分隔符、原行与项次，保留原文和前导零。同消息分工时各系统均选相同最小原列集合（对象键和关系键），核对原行数、展开行数及去重键数。仅在需要逐键补查时，复用当前系统已核验 CSV 或用 collect_dataset_values 统一补查并 finalize_report，核实枚举含义。再用 compose_lookup_workbook 逐项关联，未匹配须说明核实依据并明确保留，不能视作停用或删去。用 inspect_report 核对新 XLSX 的对象与原表关系，将最终工作簿作为唯一交付物审阅。只提交命中子集不算完成。仅本系统验收通过后由程序判断能否合并，未取得回执不可宣称已发。原要求仅修订或不需要文件时不增加额外交付。';
}
// Acceptance grain comes from the request, not from the investigator's discoveries.
export function inquiryExecutionContract(job){const text=String(currentUserQuestion(job));const noFile=/(?:无需|不要|不用|不需要).{0,8}(?:excel|csv|文件|表格)|(?:仅|只|用).{0,4}文字|\b(?:no|without)\s+(?:files?|csv|excel)\b/i.test(text);const detail=/(?:逐(?:条|单|笔|店|户|人)|完整明细|全量明细|所有明细|明细清单|raw\s+(?:rows|records)|all\s+records)/i.test(text);const coordination=job.inquiryCoordination??null,own=coordination?.members?.find(m=>m.profile===(job.agentProfile??job.originProfile)||m.projectId===job.projectId)??null;const workbook=workbookGuidance(job.attachments);return{version:1,...(workbook?{workbook}:{}),fileRequired:!noFile&&(requiresTabularFile(job)||/(?:导出|输出|生成|提供|整理成).{0,12}(?:excel|csv|xlsx|文件|表格)|\bexport\b/i.test(text)),detailExplicit:detail,coordination:coordination?{...coordination,currentMember:own,acceptance:{scope:'own-system-contribution',rule:'本任务只验收当前机器人所绑定系统的真实贡献；同消息中其它助手负责的系统指标不是本任务缺口。当前系统贡献完整且真实核验后可以完成，并明确提示结合其它助手结果；不得把同伴尚未完成、另一系统无权限或另一系统字段缺失误判为本系统失败。单助手任务仍按原问题完整验收。'}}:null,listDelivery:{version:1,discovery:{policy:'scope-before-materialization-v1',order:['reuse_confirmed_definition','inspect_entry_and_source','minimal_schema_or_grouped_probe','resolve_material_ambiguity','fetch_complete_population_and_relations'],guidance:'先复用同系统同环境已确认口径；范围未定时，元数据、源码、少量分组汇总足够判别就不要先拉所有候选类别及完整关系。若真实范围歧义会改变主对象全集，在大批明细前定向询问；已有明确页面或上下文能消歧就继续，不机械追问。用户回答后沿原任务复用已保存有效来源，只补所选范围和缺项；不能把账号启用、未锁定等替代业务状态。不是取数行数/时间限制，也不缩减明确要求的全量。'},policy:'完整清单先确定本系统主对象及用户明确的范围；以原问题、实际入口、源码及数据判定，不把所有同名账号类别自动变成新增必需范围。确有多个同等候选且影响结果时只针对范围核实，不能猜在职/启用等状态等价。用户要求一份清单包含多项字段时，优先一份主表直接包含所有字段；一对多属性明确归并或按真实关系展开，保留无匹配主对象并说明原因，不能以两份各缺字段的表让用户自行拼接。补充明细可另附，不能替代主表。'},policy:'先覆盖原问题的对象、指标和期间，不把新发现的表/字段/日志变成额外交付条件。经营概览按请求粒度集中汇总；未要求逐店逐月明细时，不把完整门店×月份明细作为概览前置条件。需要表格时优先一份覆盖原指标的主表，必要补充才另附；金额/范围/独立核验仍保留。一次安排可确定的取数、关联、计算和核验计划；已有来源只补差异。单个文件成功不等于整题完成，也不要求为每份文件返回源码。双助手同一消息各负责自己的系统贡献，不各自重复调查全部系统；协查仍需原授权，不能互借身份或混加金额。'};}
// This is a scheduling hint, not an authorization, identity link or shared data.
export function jointInquiry(event,agents,projects){if(event.chat_type!=='group'||!event.message_id)return null;const ids=(event.mentions??[]).flatMap(m=>[m.id?.open_id??m.id?.app_id??m.id,m.open_id,m.user_id]).filter(x=>typeof x==='string'),bindings=projects.chatProfileProjectMap?.[event.chat_id]??{};const members=Object.values(agents?.agents??{}).filter(a=>a.systemAssistant&&a.profile&&bindings[a.profile]===a.projectId&&(!a.allowedChatIds||a.allowedChatIds.includes(event.chat_id))&&[a.openId,a.appId].some(id=>id&&ids.includes(id))).map(a=>({profile:a.profile,projectId:a.projectId,name:a.displayName??a.projectId}));if(new Set(members.map(m=>m.profile)).size<2||!members.some(m=>m.profile===event.agent_profile))return null;return{version:1,messageId:event.message_id,chatId:event.chat_id,members,policy:'same-message-split-by-system',grantsShared:false};}
// Feishu open_id values are application-scoped. A single human therefore has
// different sender IDs when the same group message is projected to two bots.
// Only the trusted local humanIdentities map may link those projections; names
// and message content are never identity evidence.
export function sameTrustedHuman(projects,left,right){
 if(!left?.senderId||!right?.senderId||!left?.profile||!right?.profile)return false;
 if(left.profile===right.profile)return left.senderId===right.senderId;
 const identities=projects?.humanIdentities;
 if(!identities||typeof identities!=='object'||Array.isArray(identities))return false;
 return Object.values(identities).some(mapping=>mapping&&typeof mapping==='object'&&!Array.isArray(mapping)&&mapping[left.profile]===left.senderId&&mapping[right.profile]===right.senderId);
}
// Feishu may project one multi-mention message separately to every bot and keep
// only that bot in `mentions`. The already accepted per-profile events are then
// stronger evidence than display names, while still carrying no shared grant.
export function jointInquiryFromAcceptedTurns(turns,current,agents,projects){
 if(current.chatType!=='group'||current.visibility==='requester'||!current.messageId||!current.chatId||!current.senderId)return null;
 const bindings=projects.chatProfileProjectMap?.[current.chatId]??{},catalog=agents?.agents??{};
 // These are already authenticated, accepted projections of one immutable
 // platform message, not a display-name identity match. This only establishes
 // public duty hints: it must never link credentials, private context or grants.
 const candidates=(turns??[]).filter(t=>t.chatType==='group'&&t.messageId===current.messageId&&t.chatId===current.chatId&&t.senderId&&t.visibility!=='requester');
 // Production agent catalogs are keyed by project (for example `ltx`) while
 // accepted Feishu events carry the bot profile (`knowledge-ltx`). Never rely
 // on the catalog object key: profile is the stable cross-layer identity.
 const byProfile=new Map(Object.values(catalog).filter(a=>a?.profile).map(a=>[a.profile,a]));
 const members=[...new Map(candidates.map(t=>{const a=byProfile.get(t.profile);if(!a?.systemAssistant||bindings[a.profile]!==a.projectId||t.projectId!==a.projectId||a.allowedChatIds&&!a.allowedChatIds.includes(current.chatId))return null;return[a.profile,{profile:a.profile,projectId:a.projectId,name:a.displayName??a.projectId}];}).filter(Boolean)).values()];
 if(members.length<2||!members.some(m=>m.profile===current.profile))return null;
 return{version:3,messageId:current.messageId,chatId:current.chatId,members,policy:'same-message-split-by-system',detectedBy:'accepted-assistant-events',identityLinked:false,grantsShared:false};
}
export function normalizeSelfContinuation(job,result){
 if(job.taskIntent!=='analysis'||job.stage!=='developer'||!job.continuousInvestigation||result.outcome!=='partial'||result.handoff?.returnTo!=='developer')return result;
 const investigation=result.investigation,blocker=investigation?.blocker;
 const continuing=investigation?.status==='continue'&&!blocker;
 const evidenceWait=investigation?.status==='wait'&&blocker?.kind==='unavailable'
  &&blocker.needed?.trim()&&blocker.evidence?.trim()&&investigation.attempts?.some(attempt=>attempt.trim());
 if(!continuing&&!evidenceWait)return result;
 return {...result,handoff:{...result.handoff,returnTo:'none'},
  protocolRepair:{kind:continuing?'analysis-self-continuation':'analysis-evidence-wait',originalReturnTo:'developer',businessCompletionClaimed:false}};
}

// Use the same acceptance boundary in initial and continuation instructions.
// This changes neither evidence validation nor the result's outcome.
export function inquiryAcceptanceGuidance(job){
 const workbook=workbookGuidance(job.attachments);
 const c=job.inquiryCoordination,profile=job.originProfile??job.agentProfile;
 const own=c?.members?.find(m=>m.profile===profile&&m.projectId===job.projectId);
 if(!own||c.grantsShared!==false||!c.messageId||c.messageId!==(job.replyToMessageId??job.originMessageId)||c.chatId!==job.chatId||new Set(c.members.map(m=>m.profile)).size<2)return '本任务original-question覆盖用户原始问题的全部问句；必须逐项核实，不能删除尚未解决的核心要求。'+workbook;
 return '控制面已核对同一公开消息的多助手分工：本任务original-question只覆盖当前系统'+own.projectId+'的真实贡献，逐项核对当前系统相关记录、出口/入口条件和可证明的结论。不可把同伴系统的内部根因再次列作本任务required目标；在finalMessage明确本系统结论、交界证据及同伴仍需回答的部分，不宣称整个跨系统问题已解决。原因证据仍须核验本系统结论，不得把本系统尚未执行、受阻或无证据标为verified。已有旧original-question包含同伴范围时，按当前可信分工重述同id的本系统验收内容，旧总目标及证据保留在上下文；不能仅因收到分工就自动变绿，也不取消金额/文件/授权核验。'+workbook;
}
