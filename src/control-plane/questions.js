import {deliveryHeld} from '../shared/delivery-retry.js';
import {applicationActor} from '../shared/app-inquiry-scope.js';
import { feishuLocationFields } from './card-message-location.js';
import {currentDesignReview} from '../shared/prd-design-review.js';
import { needsPrdAnswer, prdDelivered, prdFormVersion } from '../shared/prd-workspace.js';
import { prdDeliveryLink, previousPrdDelivery, prdRevisionColorNotice } from '../shared/prd-revision.js';
import {isPendingEnrollment} from '../shared/enrollment-lifecycle.js';
import {addressCard} from './reply-addressing.js';
import { addQuestionProgress, enrollmentNotice } from './enrollment-cards.js';
import {stateView} from '../shared/state-view.js';
import {cardDestination} from './private-cards.js';
import { resultPages, withResultPage } from './result-presentation.js';
import { createHash } from 'node:crypto';
import { createId } from '../shared/protocol.js';
import { conversationCard, jobCard, publicText,jobActionVersion } from './message-cards.js';
import { conversationTerminalMention, jobTerminalMention, failureNotice, requesterMentionText, prdClarificationMention } from './requester-mention.js';
import { isAdministrator, isTaskCreator } from './authorization.js';
import { diagramCardText } from './sequence-document.js';
import { currentUserQuestion, diagramDocumentRequested } from '../shared/user-request-scope.js';
export const questionTitle = text => publicText(text).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|~~|`/g, '').replace(/\s+/g, ' ').trim().slice(0,60) || '附件问题';
const pending = (turn) => ['queued', 'thinking', 'decided'].includes(turn.status);
export const activeQuestionJob = (job) => ['queued', 'running', 'cancelling', 'awaiting_approval', 'awaiting_clarification', 'awaiting_environment_approval'].includes(job?.status);

// A reply is an explicit association. Never infer a question from model prose or the latest user in the group.
export function attachQuestion(state, turn, event, projects) {
  state.questions ??= {};
  const candidates = Object.values(state.questions).reverse().filter(item => item.chatId === turn.chatId && item.profile === turn.profile
    && item.projectId === turn.projectId && (item.directoryChannel?.ownerId??null)===(turn.directoryChannel?.ownerId??null) && (item.visibility??'public')===(turn.visibility??'public') && (item.visibility!=='requester'||item.senderId===turn.senderId));
  const direct = (item, id) => Boolean(id && (item.messageId === id || state.cardMessages?.[`question:${item.id}`]?.messageId === id
    || state.conversations.some(other => other.questionId === item.id && other.messageId === id)));
  const explicit = candidates.find(item => direct(item, event.reply_to));
  const threadLatest = candidates.find(item => event.root_id && (item.threadRootId === event.root_id || direct(item, event.root_id)));
  // Feishu replies inside one topic commonly keep reply_to pinned to the first
  // message. Treat that value as a thread anchor and attach the reply to the
  // newest descendant. A reply to a later card/message remains explicit.
  const broadTopicRoot = Boolean(explicit && event.root_id && event.reply_to === event.root_id
    && (explicit.messageId === event.root_id || explicit.threadRootId === event.root_id));
  const related = broadTopicRoot ? (threadLatest ?? explicit) : (explicit ?? threadLatest);
  // Select execution continuation from the original authorized set. A newer
  // public follow-up must not displace its creator's still-active task.
  const owned=candidates.filter(item=>isTaskCreator(projects,item,turn)||isAdministrator(projects,turn));
  const ownedExplicit=owned.find(item=>direct(item,event.reply_to));
  const ownedLatest=owned.find(item=>event.root_id&&(item.threadRootId===event.root_id||direct(item,event.root_id)));
  const ownedBroad=Boolean(ownedExplicit&&event.root_id&&event.reply_to===event.root_id
    &&(ownedExplicit.messageId===event.root_id||ownedExplicit.threadRootId===event.root_id));
  const ownedRelated=ownedBroad?(ownedLatest??ownedExplicit):(ownedExplicit??ownedLatest);
  const continuation=(!explicit||broadTopicRoot)?ownedRelated:related;
  const mayContinue=continuation&&(isTaskCreator(projects,continuation,turn)||isAdministrator(projects,turn));
  const pendingSetup=mayContinue&&Object.values(state.environmentEnrollments??{}).some(e=>e.questionId===continuation.id&&isPendingEnrollment(e));
  const relatedTurn=mayContinue&&state.conversations.find(t=>t.id===continuation.latestTurnId);
  const q=mayContinue&&(activeQuestionJob(questionJob(state,continuation.id))||pendingSetup||(relatedTurn&&(pending(relatedTurn)||relatedTurn.setupPending||relatedTurn.outcome?.contactCandidates?.length)))?continuation:null;
  const question = q ?? { id: turn.reservedQuestionId ?? createId('QST'), rootTurnId: turn.id, messageId: turn.messageId, chatId: turn.chatId,
    ...(!turn.sourceChatId ? feishuLocationFields({thread_id:turn.feishuThreadId ?? event.thread_id,root_id:turn.feishuRootId ?? event.root_id}) : {}),
    ...(turn.directoryChannel?{directoryChannel:structuredClone(turn.directoryChannel)}:{}), ...(turn.visibility?{visibility:turn.visibility}:{}), threadRootId: event.root_id ?? (related?.archivedAt ? related.threadRootId : null) ?? turn.messageId, projectId: turn.projectId, profile: turn.profile, senderId: turn.senderId, createdAt: turn.createdAt,
    ...(turn.replyInThread ? { replyInThread: true } : {}),
    ...(related ? { parentQuestionId: related.id } : {}),
    title: questionTitle(turn.content), generation: 1 };
  if (q) question.generation = Math.max(question.generation, question.cardGeneration ?? 1) + 1;
  question.latestTurnId = turn.id;
  state.questions[question.id] = question;
  turn.questionId = question.id;
}
// Structured environment context follows only this explicit, visibility-checked
// question chain. It carries no environment grant, lease, credentials or task control.
export function questionSourceContext(state, turn, project) {
 const allowed = new Set(Object.keys(project?.analysisEnvironments ?? {})), seen = new Set();
 let q = state.questions?.[turn.questionId];
 while(q && !seen.has(q.id) && q.chatId===turn.chatId && q.profile===turn.profile && q.projectId===turn.projectId
   && (q.visibility??'public')===(turn.visibility??'public') && (q.visibility!=='requester'||q.senderId===turn.senderId)) {
  seen.add(q.id);
  const jobs=(state.jobs??[]).filter(j=>j.questionId===q.id && j.chatId===turn.chatId && j.projectId===turn.projectId
   && (j.originProfile??j.agentProfile??q.profile)===turn.profile);
  for(const job of jobs.reverse()) {
   const id=job.sourceEnvironment??job.result?.sourceSync?.environment;
   if(allowed.has(id))return {id,questionId:q.id,jobId:job.id,policy:'topic_environment_context_not_authorization'};
  }
  const root=state.conversations?.find(t=>t.id===q.rootTurnId),id=root?.decision?.sourceEnvironment;
  if(allowed.has(id))return {id,questionId:q.id,jobId:null,policy:'topic_environment_context_not_authorization'};
  q=state.questions?.[q.parentQuestionId];
 }
 return null;
}
export function questionJob(state, questionId) {
  // Stages are appended in transition order. A completed predecessor never replaces its successor.
  return (state.jobs ?? []).filter((job) => job.questionId === questionId).at(-1) ?? null;
}
export function questionView(state, questionId, projects = {}) {
  const q = state.questions?.[questionId];
  if (!q) throw new Error('Question identity missing');
  const turn = state.conversations.find((item) => item.id === q.latestTurnId);
  const enrollment = Object.values(state.environmentEnrollments ?? {}).find(e => e.questionId === q.id && isPendingEnrollment(e));
  const job = questionJob(state, q.id);
  const outstanding = state.conversations.some((item) => item.questionId === q.id && pending(item));
  const missingSetup = Boolean(turn.setupPending && (turn.decision?.action==='request_environment_setup'||turn.decision?.environmentSetup) && !enrollment && !activeQuestionJob(job));
  const useJob = !missingSetup && job && (activeQuestionJob(job) || turn.outcome?.jobId || turn.outcome?.nextJobId || Date.parse(job.updatedAt)>=Date.parse(turn.createdAt));
  const sequence = useJob && q.sequenceDocument?.jobId===job.id
    && q.sequenceDocument.generation===q.generation ? q.sequenceDocument : null;
  const diagramDisplay = useJob && !q.prd && job.taskIntent==='analysis'
    && (sequence && !sequence.kind || diagramDocumentRequested(currentUserQuestion(job)));
  const notice=enrollmentNotice(enrollment);
  const displayTurn={...turn,setupStatus:enrollment?.status,setupLoginIssue:enrollment?.loginIssue,setupHasCredentials:Boolean(enrollment?.credentialReceivedAt),setupPending:Boolean(enrollment)||turn.setupPending,...(notice?{response:notice}: {})};
  const design=q.prd?.designDelivery;
  const designReview=useJob&&currentDesignReview(q,job);
  const designLink=designReview&&design?.revision===designReview.revision
    &&design.artifacts?.generation===q.generation&&prdDeliveryLink(design);
  const designNotice=designLink
    ? '已将 '+designReview.figures.length+' 张图放到对应页面说明中。请确认下方剩余问题，标为“评审待定”的方案尚未定稿。'
    : designReview ? '已保留此前确认的内容和图文稿。请确认下方剩余问题，文档链接核验后会更新在本卡。' : '';
  const shown = designNotice ? {...job,result:{...job.result,summary:designNotice,finalMessage:designNotice}}
    : useJob ? diagramDisplay && job.result
    ? {...job,result:{...job.result,finalMessage:diagramCardText(job.result.finalMessage)}} : job : displayTurn;
  let card = useJob ? jobCard(shown, Date.now(), { startAt: q.createdAt }) : conversationCard(displayTurn, Date.now(), { prd: !!q.prd });
  if (!useJob) card = addQuestionProgress(card, state, q, enrollment);
  const recovery=!q.prd&&Object.values(state.recoveryEvents??{}).filter(e=>e.questionId===q.id&&e.jobId===job?.id&&e.profile===q.profile&&e.projectId===q.projectId&&e.chatId===q.chatId&&['blocked','failed','awaiting_clarification'].includes(job?.status)&&e.failureAt===job.updatedAt&&['maintenance_required','delegated','diagnosing'].includes(e.status)).at(-1);
  if(recovery&&card.body?.elements)card.body.elements.push({tag:'markdown',content:'**接续核查**\n'+recovery.diagnosis.message+(recovery.status==='maintenance_required'?'\n已登记维护复核；尚未自动确认修复。':'')});
  const stoppedJob = useJob && ['completed','blocked','failed','cancelled'].includes(job.status) && !job.nextJobId;
  const terminal = !enrollment && (!turn.setupPending || stoppedJob) && !outstanding && (useJob ? !['queued', 'running', 'cancelling'].includes(job.status) : ['ready', 'sent'].includes(turn.status));
  const label = card.header.title.content;
  card.header.title.content = questionTitle(q.title);
  card.header.subtitle.content = `${q.id} · ${label}`;
  const comparison=useJob&&!q.prd&&job.status==='completed'&&comparisonDisplay(state,q,job.id);
  if(comparison){
    if(comparison!=='sent'){
      card.header.template=comparison==='attention'?'orange':'blue';
      card.header.subtitle.content=q.id+' · '+(comparison==='attention'?'文件待复核':'文件待发送');
    }
    const text={
      pending:'本系统明细已核对，等待同一话题的其他助手完成后核对合并范围。',
      retry:'文件发送未完成，正在等待重试。已核对的数据会保留。',
      attention:'文件未发出，已保留核对结果，需要维护者检查投递记录。',
      sent:'各系统对照结果已合并，同一份 Excel 已发至本话题。'
    };
    card.body.elements.unshift({tag:'markdown',content:text[comparison]});
  }
  const fileDeliveryBlock=!q.prd&&reportDeliveryBlock(state,q);
  if (fileDeliveryBlock) {
    const [template,label,content]={
      preparing:['blue','文件交付中','数据已核对，正在生成、核验或发送文件。收到发送回执后会更新本卡。'],
      retry:['blue','文件等待重试','文件尚未全部发出，系统将自动重试。已核对的数据会保留。'],
      attention:['orange','文件待复核','文件尚未全部发出。已保留核对结果和发送记录，等待维护者复核。'],
      layout:['orange','文件待交付',layoutNotice(state,q)],
      capacity:['orange','文件待交付','完整文件已核验并保留。成品超过飞书单附件容量，维护者需确认其他受控交付方式。']
    }[fileDeliveryBlock];
    card.header.template=template;
    card.header.subtitle.content=q.id+' · '+label;
    card.body.elements.unshift({tag:'markdown',content});
  } else if(!q.prd){
    const notice=longFieldsNotice(state,q,job?.id);
    if(notice)card.body.elements.unshift({tag:'markdown',content:notice});
  }
  const prdAnswerVersion = prdFormVersion(q, job);
  const prdClarification = Boolean(prdAnswerVersion && (q.prd.intake || needsPrdAnswer(job)));
  const prdDeliveryComplete = prdDelivered(q, job);
  const preview = q.prd?.previewDelivery;
  const previewLink = preview && preview.revision <= job?.prd?.revision && prdDeliveryLink(preview);
  const currentVisualIssue = job?.result?.handoff?.checks?.some(c=>c.id==='prd-prototype-pending'&&c.status==='failed')
    || job?.result?.documentFailure?.code?.startsWith('IMAGE_');
  const onlineRevision=['prd_revision','source_revision'].includes(sequence?.kind);
  const narrative=onlineRevision||sequence?.kind==='narrative';
  const documentName=onlineRevision?'飞书完整修订稿':narrative?'飞书文档':'飞书图解文档';
  if (sequence?.phase==='delivered') card.body.elements.unshift({tag:'markdown',content:`[打开${documentName}（提问者${narrative?'可编辑':'可读'}）](${sequence.url})`+
    (sequence.revisionHighlighted?'\n独立修订稿。'+prdRevisionColorNotice:'')});
  if (sequence?.phase==='pending') {
    if(card.header.template==='green')card.header.template='blue';
    card.body.elements.unshift({tag:'markdown',content:'正在生成'+documentName+'。'});
  }
  if (sequence?.phase==='failed') {
    if(card.header.template==='green')card.header.template='orange';
    const status=sequence.diagnostic==='REVISION_COPY_PERMISSION'
      ?'飞书未授予原稿复制权限。已保存修订内容，授权后可合并正文、表格和原有素材。'
      :sequence.diagnostic==='REVISION_ANCHORS'?'修订内容尚未匹配原稿的唯一位置，已保留原稿和修订内容。'
      :documentName+'尚未通过发布或回读核验，已保留成果。';
    card.body.elements.unshift({tag:'markdown',content:status});
  }
  if (q.prd) {
    const d = q.prd.delivery;
    card.header.subtitle.content = `${q.id} · PRD 需求工作台${prdDeliveryComplete ? ' · 飞书评审稿已送达' : ''}`;
    const elements = card.body?.elements;
    const currentDelivery = d?.revision === job?.prd?.revision ? d : null;
    if (!prdDeliveryComplete && card.header.template === 'green') card.header.template = currentDelivery?.notice ? 'orange' : 'blue';
    if (elements && currentDelivery?.notice) elements.push({tag:'markdown',content:currentDelivery.notice});
    const currentLink = prdDeliveryComplete && prdDeliveryLink(d);
    const previous = previousPrdDelivery(q, job?.prd?.revision ?? 0);
    if (elements && designLink && !currentLink) {
      card.header.subtitle.content=q.id+' · PRD 图文评审稿 · 等待确认';
      elements.unshift({tag:'markdown',content:'[打开飞书 PRD · 图文评审稿]('+designLink+')'
        +(design.inlineHighlights?'\n'+prdRevisionColorNotice:'')
        +(previewLink?'\n[对照 V1 正文]('+previewLink+')':'')});
    } else if (elements && previewLink && !currentLink && !(previous?.designReview&&previous.revision>=preview.revision)) {
      const label = preview.revision === job.prd.revision ? 'V1 正文评审稿' : '上一轮 V1 正文评审稿';
      elements.unshift({tag:'markdown',content:`[打开飞书 PRD · ${label}](${previewLink})\n原型仍在核验，完成后会在本卡补交。`});
      if (card.header.template==='red' && (currentVisualIssue || preview.revision===job.prd.revision)) card.header.template='orange';
    }
    if (elements && currentLink) elements.push({tag:'markdown',content:`[打开飞书 PRD 评审稿 · v0.${d.revision}](${currentLink})`+
      (d.inlineHighlights?'\n'+prdRevisionColorNotice:'')});
    if (elements && previous) elements.push({tag:'markdown',content:previous.designReview
      ? `[对照上一轮图文评审稿](${prdDeliveryLink(previous)})`
      : `[对照上一版 · v0.${previous.revision}](${prdDeliveryLink(previous)})`});
    if (elements && prdAnswerVersion) {
      const prompt = prdClarification && !q.prd.intake ? job?.result?.investigation?.blocker?.needed : null;
      if (prompt) elements.push({tag:'markdown',content:'**请确认**\n'+publicText(prompt)});
      const hasPending = q.prd.messages.some(m => !m.applied && !m.draftLinks && (m.text || m.attachments?.length));
      const hint = prdDeliveryComplete ? '如需改版，填写这轮要改的内容。新稿会列出与上一版的差异。'
        : !prdClarification && hasPending && activeQuestionJob(job)
        ? '已收到补充，当前轮结束后会沿用本需求继续。'
        : '需要补充时直接填写此卡。信息齐备后自动交付飞书评审稿。';
      elements.push({tag:'markdown',text_size:'notation',content:hint});
      elements.push({tag:'form',name:'prd_answers',elements:[
        {tag:'input',name:'clarification',input_type:'multiline_text',width:'fill',required:true,rows:4,max_length:1000,
          placeholder:{tag:'plain_text',content:prdClarification ? '按上面的要点填写，多个问题可分行回答。' : '填写需求补充或粘贴飞书文档链接。'}},
        {tag:'button',name:'prd_'+prdAnswerVersion,form_action_type:'submit',type:'primary_filled',width:'fill',
          text:{tag:'plain_text',content:prdDeliveryComplete ? '提交改版' : '提交补充，继续整理'}},
      ]});
      if (prdClarification) card.header.template = 'orange';
    }
  }
  card.config.summary.content = `${questionTitle(q.title)} · ${designLink?'图文评审稿待确认':label}`;
  if (useJob) {
    const roles = { developer: '开发', owner_report: '负责人汇总', owner_intake: '负责人', pm: 'PM', qa: '测试', owner_audit: '审计' };
    const stages = state.jobs.filter((item) => item.questionId === q.id).map((item) => item.stage);
    const flow = stages.filter((stage, index) => stage !== stages[index - 1]).slice(-6)
      .map((stage, index, compact) => `${roles[stage] ?? '处理'}${index < compact.length - 1 ? ' ✓' : ''}`).join(' → ');
    const annotations=card.body.elements.find(e=>e.tag==='column_set'&&e.columns?.[0]?.elements)?.columns[0].elements;
    annotations?.push({ tag: 'markdown', text_size: 'notation', content: `流程：${flow}` });
    if (outstanding) annotations?.push({ tag: 'markdown', text_size: 'notation', content: '已收到补充，负责人正在处理；任务进度仍显示在本卡。' });
  }
  const root = state.conversations.find((item) => item.id === q.rootTurnId);

  const adminIds = (projects.ownerOpenIdsByProfile?.[q.profile] ?? []).filter(id => /^ou_[A-Za-z0-9]+$/.test(id));
  let mention = enrollment ? (!enrollment.databaseSource && ['requested','awaiting_tls_confirmation'].includes(enrollment.status) && adminIds.length ? { kind:'environment_approval',profile:q.profile,replyTo:q.messageId,text:adminIds.map(id => `<at user_id="${id}"></at>`).join(' ')+(enrollment.status === 'awaiting_tls_confirmation' ? ' 请核对本卡的单目标非TLS例外；明确同意后才继续连接。' : ' 请确认本话题的新环境接入；可在本话题提供凭据，由本机独立窗口自动登录。') } : null) : terminal ? (useJob
    ? jobTerminalMention({ ...job, senderId: q.senderId, originMessageId: q.messageId, originProfile: q.profile }, projects)
    : turn.directoryChannel ? (state.cardMessages?.['question:'+q.id]?.publicCompletionMention && state.cardMessages['question:'+q.id].deliveryToken===turn.id+':directory-result' ? state.cardMessages['question:'+q.id].terminalMention : null) : conversationTerminalMention({ ...turn, senderId: q.senderId, messageId: q.messageId, profile: q.profile, chatType: root.chatType })) : null;
  if (missingSetup && !outstanding) {
    const ids=[...new Set([q.senderId,...adminIds])].filter(id=>/^ou_[A-Za-z0-9]+$/.test(id));
    if(ids.length) mention={kind:'environment_setup_missing',profile:q.profile,replyTo:q.messageId,
      text:ids.map(id=>`<at user_id="${id}"></at>`).join(' ')+' 排查尚未完成：需要补充本话题对应环境的接入信息或选择数据源。请查看卡片中的具体缺口；原需求和已有证据已保留。'};
  }
  if (q.prd) {
    mention = null;
    if (prdClarification && !enrollment && !job?.result?.browserLoginRequired) {
      mention = prdClarificationMention(q,job,prdAnswerVersion);
    } else if (prdDeliveryComplete) {
      const url = prdDeliveryLink(q.prd.delivery);
      const text = requesterMentionText(q.senderId, '飞书 PRD 评审稿已就绪，本群成员可编辑。'
        + (url ? '\n' + url : '请在需求卡片查看。'));
      mention = text ? {kind:'prd_delivery',profile:q.profile,replyTo:q.messageId,text} : null;
    } else if (!designLink && previewLink && preview.revision===job?.prd?.revision && adminIds.length) {
      mention = {kind:'prd_preview',profile:q.profile,replyTo:q.messageId,requestKey:'preview:'+preview.revision,
        text:adminIds.map(id=>`<at user_id="${id}"></at>`).join(' ')+' 原型待补，已在本卡交付 V1 正文评审稿。'};

    }
  }
  if (!q.prd) mention=failureNotice(mention,{card,terminal,profile:q.profile,chatType:root.chatType,visibility:q.visibility,occurredAt:useJob?job.updatedAt:turn.completedAt??turn.aiCompletedAt??turn.createdAt},projects);
  if (sequence?.phase==='pending'||applicationActor(q)||fileDeliveryBlock||comparison&&comparison!=='sent') mention=null;
  if (mention && q.replyInThread) mention.replyInThread = true;
  const currentResult=useJob ? shown.result?.finalMessage ?? '' : shown.response ?? '';
  const priorJobs=state.jobs.filter(j=>j.questionId===q.id && j.id!== (useJob?job.id:null) && j.result?.finalMessage);
  const priorTurns=state.conversations.filter(t=>t.questionId===q.id && t.id!==turn.id && t.status==='sent' && t.response && !t.outcome?.jobId && !t.outcome?.nextJobId);
  const allHistory=[...priorJobs.map(j=>`已完成阶段 · ${j.id}\n${j.result.finalMessage}`),...priorTurns.map(t=>`此前回复 · ${t.createdAt ?? ''}\n${t.response}`)];
  const seenHistory=new Set();
  const history=allHistory.filter(item=>{const body=item.split('\n').slice(1).join('\n');if(seenHistory.has(body))return false;seenHistory.add(body);return true;}).slice(-6);
  const omitted=Math.max(0,allHistory.length-history.length);
  const resultText=[currentResult,...history.length?['—— 最近结果与回复 ——',...history]:[],...(omitted?[`另有 ${omitted} 项历史执行记录保存在本机审计数据中。`]:[])].join('\n\n');
  if(allHistory.length) {
    card=withResultPage(card,resultPages(resultText));
    card.body.elements.push({tag:'markdown',text_size:'notation',content:`此前 ${allHistory.length} 项历史执行记录均已保留在本机；卡片展示最近 ${history.length} 项有效结果。`});
  }
  return { question: q, job: useJob ? job : null, card, terminal, mention,
    resultText,
    destination: cardDestination(q) };
}
// Fence a snapshot against incoming replies, transitions and result changes between read and publish.
function comparisonDisplay(state,q,jobId){
  const e=Object.values(state.reportDeliveries??{}).find(e=>(e.lookupOffer||e.lookupSolo)&&!e.superseded&&
    e.questionId===q.id&&e.questionGeneration===q.generation&&e.sourceJobId===jobId);
  if(!e)return null;
  if(e.messageId)return e.jointKeys&&e.publishedWorkbook?'sent':null;
  return e.lookupIssue??(e.lookupOffer?'pending':null);
}
function layoutNotice(state,q){
  const entry=Object.values(state.reportDeliveries??{}).find(e=>e.questionId===q.id&&e.questionGeneration===q.generation&&!e.superseded&&!e.messageId&&e.workbookLayoutIssue);
  const reasons={
    record:'单条源记录超过合并读取容量，需要复核该记录的读取方式。',
    references:'存在重名工作表，自动改名可能改变跨表公式引用。',
    tabs:'合并后的工作表名称或顺序与源表不一致。',
    header:'列标题超过 Excel 单元格容量，需要缩短标题并重新核验。',
    columns:'列数超出 Excel 工作表容量，需要调整分表方式。',
    shape:'工作表行数、列数或回读内容与源表不一致。',
    detail:'长字段明细未能完整还原，需核对原表与分段内容。'
  };
  const cause=Object.hasOwn(reasons,entry?.workbookLayoutReason)?reasons[entry.workbookLayoutReason]:'工作簿合并未通过校验。';
  return cause+'完整源表已保留，文件尚未发出。';
}
function longFieldsNotice(state,q,jobId){
  const entry=Object.values(state.reportDeliveries??{}).find(e=>e.questionId===q.id&&e.questionGeneration===q.generation&&
    (e.dispatchJobId??e.sourceJobId)===jobId&&!e.superseded&&e.messageId&&e.parts?.some(p=>p.messageId===e.messageId&&p.longFields));
  const d=entry?.parts.find(p=>p.messageId===entry.messageId)?.longFields;
  if(!d||!/^长字段明细(?: \d+)?$/.test(d.sheet)||![d.cells,d.rows,d.pages].every(n=>Number.isSafeInteger(n)&&n>0))return '';
  return 'Excel 已发出。'+d.cells+' 个超长单元格已无损展开为 '+d.rows.toLocaleString('zh-CN')+' 行，原表行数不变。按原单元格中的「关联标识」在「'+d.sheet+'」'+(d.pages>1?'及其续页':'')+'筛选，按序号查看完整内容。';
}
function reportDeliveryBlock(state,q) {
  const pending=Object.values(state.reportDeliveries??{}).filter(e=>e.questionId===q.id&&e.questionGeneration===q.generation&&!e.superseded&&!e.messageId);
  if(pending.some(e=>e.workbookLayoutIssue))return 'layout';
  if(pending.some(e=>e.attachmentTooLarge))return 'capacity';
  if(!pending.length)return null;
  const job=questionJob(state,q.id);
  if(job?.status!=='completed'||job.nextJobId)return null;
  const files=pending.filter(e=>!e.lookupSolo&&!e.lookupOffer&&!e.jointKeys&&(e.dispatchJobId??e.sourceJobId)===job.id);
  if(files.some(e=>deliveryHeld('reportDeliveries',e)))return 'attention';
  if(files.some(e=>e.failures||e.deliveryRetry))return 'retry';
  return files.some(e=>e.deliveryProgress)?'preparing':null;
}
function sourceVersion(state, id) {
  const q = state.questions[id];
  const block=reportDeliveryBlock(state,q),jobId=questionJob(state,id)?.id;
  return createHash('sha256').update(JSON.stringify([q.generation, q.latestTurnId, block, block==='layout'?layoutNotice(state,q):longFieldsNotice(state,q,jobId),comparisonDisplay(state,q,jobId), q.prd?.delivery?.updatedAt, q.prd?.previewDelivery?.updatedAt, q.prd?.designDelivery?.updatedAt, q.prd?.intake, q.sequenceDocument?.phase,q.sequenceDocument?.url,
    // Heartbeats/progress may arrive during name lookup. They must not starve
    // publication; question rounds, status and accepted results still fence it.
    state.jobs.filter((j) => j.questionId === id).map((j) => [j.id, j.status, j.stage, j.nextJobId, jobActionVersion(j), j.result]),
    state.conversations.filter((t) => t.questionId === id).map((t) => [t.id, t.status, t.response, t.outcome]),
    Object.values(state.recoveryEvents??{}).filter(e=>e.questionId===id).map(e=>[e.key,e.status,e.diagnosis]),
    Object.values(state.environmentEnrollments??{}).filter(e=>e.questionId===id).map(e=>[e.id,e.status,e.credentialReceivedAt,e.loginIssue])])).digest('hex');
}
const locks = new WeakMap();
export function publishQuestion(context, id, {forceRevision=false, progressOnly=false} = {}) {
  let queue = locks.get(context.store); if (!queue) { queue = new Map(); locks.set(context.store, queue); }
  // A pending refresh reads the newest persisted data when it actually runs.
  // Once it starts, allow exactly one trailing refresh. All other requests
  // (notably manual, lifecycle and evidence changes) remain ordered barriers.
  const prior = queue.get(id);
  const mergeable = progressOnly && !forceRevision;
  if (mergeable && prior?.pendingDisplay) return prior.work;
  const entry = {pendingDisplay:mergeable};
  const work = (prior?.work ?? Promise.resolve()).catch(() => {}).then(async () => {
    entry.pendingDisplay = false;
    const snapshot = await stateView(context.store,s=>({questions:{[id]:s.questions[id]},recoveryEvents:Object.fromEntries(Object.entries(s.recoveryEvents??{}).filter(([,e])=>e.questionId===id)),jobs:(s.jobs??[]).filter(j=>j.questionId===id),conversations:(s.conversations??[]).filter(t=>t.questionId===id||t.id===s.questions[id]?.rootTurnId||t.id===s.questions[id]?.latestTurnId),environmentEnrollments:Object.fromEntries(Object.entries(s.environmentEnrollments??{}).filter(([,e])=>e.questionId===id)),reportDeliveries:Object.fromEntries(Object.entries(s.reportDeliveries??{}).filter(([,e])=>e.questionId===id&&!e.superseded)),cardMessages:{['question:'+id]:s.cardMessages?.['question:'+id]}}));
    if(snapshot.questions[id]?.withdrawnAt||snapshot.questions[id]?.archivedAt)return null;
    const version = sourceVersion(snapshot, id);
    const view = questionView(snapshot, id, context.projects);
    if(view.terminal&&context.replyAddressing){
      // The question owns its addressee. Credential/approval helpers may advance
      // latestTurnId without becoming the requester or changing task authority.
      const requester=snapshot.questions[id];
      view.card=addressCard(view.card,await context.replyAddressing.forTurn(requester));
    }
    const key = `question:${id}`;
    // Reopening a round/attempt retains the message, but resets terminal notification delivery.
    let generation;
    await context.store.transact((state) => {
      const q = state.questions[id]; const old = state.cardMessages?.[key];
      q.cardGeneration = Math.max(q.generation, q.cardGeneration ?? 1);
      if (old?.terminal && !view.terminal && q.cardGeneration <= (old.generation ?? 1)) q.cardGeneration = old.generation + 1;
      generation = q.cardGeneration;
    });
    return context.cards.upsert(key, view.card, view.destination, { terminal: view.terminal, immediate: true, forceRevision,
      questionRound:{generation:view.question.generation,turnId:view.question.latestTurnId}, resultText: view.resultText, terminalMention: view.mention, publicCompletionMention: view.mention?.kind==='directory_completion', generation,
      guard: (state) => { if(state.questions[id]?.withdrawnAt||state.questions[id]?.archivedAt)throw Error('原提问已撤回或归档');if (sourceVersion(state, id) !== version) throw new Error('Question changed during presentation; retry'); } });
  });
  entry.work = work;
  queue.set(id, entry);
  work.finally(() => { if (queue.get(id) === entry) queue.delete(id); }).catch(() => {});
  return work;
}
