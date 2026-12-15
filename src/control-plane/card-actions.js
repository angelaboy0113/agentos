import {confirmedSourceEnvironment,sourceEnvironmentConflict} from '../shared/source-environments.js';
import {createHash} from 'node:crypto';
import {stateView} from '../shared/state-view.js';
import { handleEnrollmentCard } from './enrollment-cards.js';
import { routeAgent } from '../shared/project-scope.js';
import {cardActionChat} from './private-cards.js';
import { loadEnvironments, verifyPlan, isEnvironmentOwner } from '../shared/environment-access.js';
import { publishQuestion, questionJob } from './questions.js';
import { jobActionVersion, jobCard } from './message-cards.js';
import { nextStage } from '../shared/protocol.js';
import { canContinueTask, isAdministrator, isTaskCreator } from './authorization.js';
import { handleCheckinAction, isCheckinAction } from './checkin.js';
import { handleResultPage } from './result-page-actions.js';

const parse = (value) => typeof value === 'string' ? JSON.parse(value || '{}') : value ?? {};

async function refreshActionCard(context, { questionId, key, job, savedCard, shown, event }) {
  try {
    if (questionId) await publishQuestion(context, questionId, {forceRevision:true});
    else await context.cards.upsert(key, jobCard(shown ?? await context.store.getJob(job.id)), savedCard.destination, {
      terminal: shown ? !['queued', 'running', 'cancelling'].includes(shown.status) : true,
      immediate: true, forceRevision:true,
      resultText: shown?.result?.finalMessage,
    });
    return true;
  } catch {
    // The business action is already effect-idempotent. A stale card identity or
    // transient Feishu delivery failure must not keep replaying the callback.
    await context.store.transact((state) => {
      state.cardActionPresentationFailures ??= [];
      state.cardActionPresentationFailures.push({ at: new Date().toISOString(), profile: event.agent_profile ?? null,
        eventId: event.event_id ?? null, messageId: event.message_id ?? null, reason: 'card_refresh_failed' });
      state.cardActionPresentationFailures = state.cardActionPresentationFailures.slice(-100);
    });
    return false;
  }
}

// A transport timeout can trigger another HTTP request while the first one is
// still doing durable work. Share only an exact retry on the same store. Changed
// operators, forms, profiles and versions must all undergo their own checks.
const pendingActions = new WeakMap();
export async function handleCardAction(context, event) {
  if (!event?.event_id) return auditedCardAction(context, event);
  // Refresh, paging and check-in already acknowledge a durable receipt even
  // while their original presentation is in flight. Do not make them wait.
  let action;
  try { action = parse(event.action_value).action; }
  catch { return auditedCardAction(context, event); }
  if (action === 'refresh' || action === 'result_page' || isCheckinAction(action)) {
    return auditedCardAction(context, event);
  }
  let pending = pendingActions.get(context.store);
  if (!pending) pendingActions.set(context.store, pending = new Map());
  const key = createHash('sha256').update(JSON.stringify(event)).digest('hex');
  if (pending.has(key)) return pending.get(key);
  const run = auditedCardAction(context, event);
  pending.set(key, run);
  try { return await run; }
  finally { pending.delete(key); }
}

// Called ONLY by the authenticated, profile-scoped CLI event ingress, never by the public webhook.
async function auditedCardAction(context, event) {
  let result;
  try { result=await applyCardAction(context,event);return result; }
  finally {
    if(!result?.duplicate&&!result?.checkinQueued)await context.store.transact(state=>{
      state.cardCallbackAudit??=[];
      state.cardCallbackAudit.push({at:new Date().toISOString(),profile:event.agent_profile??null,eventId:event.event_id??null,
        messageId:event.message_id??null,operatorId:typeof event.operator_id==='string'?event.operator_id:null,
        action:(()=>{try{const a=parse(event.action_value).action;return ['cancel','approve','approve_environment','renew_environment','clarify','refresh','result_page','enrollment_refresh','enrollment_cancel'].includes(a)||isCheckinAction(a)?a:/^(?:clarify|prd)_/.test(event.action_name??'')?'clarify':'unknown';}catch{return 'invalid';}})(),cardContentPresent:!!event.card_content,
        outcome:result?.ok?'accepted':result?.ignored?'ignored':result?'rejected':'delivery_failed',
        reason:result?.reason??result?.message??'处理未完成，可按同一事件重试'});
      state.cardCallbackAudit=state.cardCallbackAudit.slice(-200);
    });
  }
}
async function applyCardAction(context, event) {
  const { store, cards, projects, agents } = context;
  if (event.type !== 'card.action.trigger' || !event.event_id || !event.operator_id) return { ignored: true };
  const profile = event.agent_profile ?? null;
  if (!Object.values(agents.agents ?? {}).some((agent) => (agent.profile || null) === profile)) return { ignored: true, reason:'unknown_profile' };
  let parsedValue;
  try { parsedValue = parse(event.action_value); } catch { return { ignored: true, reason:'invalid_action_payload' }; }
  if (projects.retiredChatIds?.includes(event.chat_id) && !['result_page', 'refresh'].includes(parsedValue.action)) return { ignored: true, reason: 'retired_group' };
  if (isCheckinAction(parsedValue.action)) return handleCheckinAction(context, event, parsedValue.action);
  if (parsedValue.action === 'result_page') return handleResultPage(context, event);
  const refreshHash=parsedValue.action==='refresh'?createHash('sha256').update(JSON.stringify([profile,event.event_id,event.operator_id,event.chat_id,event.message_id,parsedValue.action,parsedValue.version??null])).digest('hex'):null;
  const refreshKey=`card-action:${profile}:${event.event_id}`;
  if(refreshHash){const prior=await stateView(store,s=>s.effects?.[refreshKey]);if(prior)return prior.kind==='card-refresh-accepted'&&prior.requestHash===refreshHash?{ok:true,duplicate:true,message:'该刷新已接收，卡片投递沿原队列继续。'}:{ignored:true,reason:'event_identity_conflict'};}
  // Detach only this card and its current stage before waiting on a mutation
  // or the messaging API. The guard below still checks live state at commit.
  const state = await stateView(store, s => {
    const key = Object.keys(s.cardMessages ?? {}).find(k => (k.startsWith('job:') || k.startsWith('question:'))
      && s.cardMessages[k].messageId === event.message_id && s.cardMessages[k].destination?.profile === profile);
    if (!key) return null;
    const questionId = key.startsWith('question:') ? key.slice('question:'.length) : null;
    const q = s.questions?.[questionId];
    const job = questionId ? questionJob(s, questionId) : s.jobs?.find(j => j.id === key.split(':')[1]);
    return { key, cardMessages: { [key]: s.cardMessages[key] }, jobs: job ? [job] : [],
      questions: q ? { [questionId]: { senderId:q.senderId, chatId:q.chatId, profile:q.profile,
        threadRootId:q.threadRootId, prd:!!q.prd } } : {} };
  });
  if (!state) return { ignored: true, reason: '没有可验证的原始任务卡片' };
  const key = state.key, savedCard = state.cardMessages[key];
  if(savedCard.destination.visibility==='requester'&&savedCard.destination.openId!==event.operator_id)return {ignored:true,reason:'private_recipient_mismatch'};
  let effectiveChatId;try{effectiveChatId=cardActionChat(savedCard,event);}catch{return {ignored:true,reason:'private_scope_mismatch'};}
  if(projects.retiredChatIds?.includes(effectiveChatId)&&!['refresh','result_page'].includes(parsedValue.action))return {ignored:true,reason:'retired_group'};
  const questionId = key.startsWith('question:') ? key.slice('question:'.length) : null;
  if (questionId && ['enrollment_refresh','enrollment_cancel'].includes(parsedValue.action)) {
    try { return await handleEnrollmentCard(context,event,key,savedCard,parsedValue,effectiveChatId); }
    catch { return {ok:false,message:'接入操作未完成，请核对身份并刷新最新卡片后重试。'}; }
  }
  if (questionId && state.questions[questionId]?.prd && event.action_name?.startsWith('prd_')) {
    try {
      const q = state.questions[questionId];
      const content = String(parse(event.form_value).clarification ?? '').trim();
      if (q.senderId !== event.operator_id || q.chatId !== effectiveChatId || q.profile !== profile) return { ignored:true, reason:'not_prd_requester' };
      if (!content || content.length > 1000) return { ok:false, message:'请填写 1–1000 字的补充信息。', notification:'callback_only' };
      const result = await context.prd?.handle({ chat_type:'group',sender_type:'user',agent_profile:profile,chat_id:q.chatId,
        message_id:'prd-form:'+event.event_id,sender_id:event.operator_id,root_id:q.threadRootId },
      { agent:{systemAssistant:true},addressed:true,content,form:{questionId,cardId:event.message_id,version:event.action_name.slice(4)} });
      if (result?.questionId || result?.duplicate) return {ok:true,duplicate:result.duplicate,message:'已收到补充，将沿用本需求继续。'};
      return {ok:false,message:'补充未接收。请使用最新卡片，并勿填写密码或令牌。',notification:'callback_only'};
    } catch { return {ok:false,message:'补充未接收，请刷新卡片后重试。',notification:'callback_only'}; }
  }
  const jobId = questionId ? questionJob(state, questionId)?.id : key.split(':')[1];
  const job = state.jobs.find((item) => item.id === jobId);
  if (!job || job.chatId !== effectiveChatId || (questionId ? state.questions?.[questionId]?.profile : job.agentProfile) !== profile) return { ignored: true, reason:'card_job_scope_mismatch' };
  const effectKey = `card-action:${profile}:${event.event_id}`;
  const admin = isAdministrator(projects, { profile, senderId: event.operator_id });
  const creator = isTaskCreator(projects, job, { profile, senderId: event.operator_id });
  let result;
  try {
    if (!admin && !creator) throw new Error('只有本任务发起人或真人管理员可以操作；转交后身份未识别时，请核对跨应用真人身份映射。');
    const value = parse(event.action_value);
    const action = event.action_name?.startsWith('clarify_') ? 'clarify' : value.action;
    const version = action === 'clarify' ? event.action_name.slice('clarify_'.length) : value.version;
    if (!['cancel', 'approve', 'approve_environment', 'renew_environment', 'clarify', 'refresh'].includes(action)) throw new Error('不支持的卡片操作。');
    if (action === 'approve' && !admin) throw new Error('只有真人管理员可以确认进入下一阶段。');
    // Recheck inside the same state transaction as mutation; old cards cannot control a new attempt.
    const guard = (freshState, current) => {
      const freshCard = freshState.cardMessages?.[key];
      if(current.archivedAt)throw new Error('这张卡的任务明细已归档。如需重新排查，请在原话题追问。');
      if (freshCard?.messageId !== event.message_id || freshCard.destination.profile !== profile
        || current.chatId !== cardActionChat(freshCard,event) || (questionId ? freshState.questions?.[questionId]?.profile : current.agentProfile) !== profile
        || (questionId && questionJob(freshState, questionId)?.id !== current.id)
        || (action !== 'refresh' && (jobActionVersion(current) !== version || !hasAction(freshCard.card, action, version)))) {
        throw new Error('这张卡片已过期，请操作最新任务卡片。');
      }
    };
    if (action === 'refresh') {
      guard(state, job);
      const accepted=await store.transact(fresh=>{const current=fresh.jobs.find(j=>j.id===job.id);if(!current)throw Error('当前任务不存在');guard(fresh,current);fresh.effects??={};const prior=fresh.effects[refreshKey];if(prior){if(prior.kind!=='card-refresh-accepted'||prior.requestHash!==refreshHash)throw Error('不支持复用不同操作的事件标识');return false;}fresh.effects[refreshKey]={kind:'card-refresh-accepted',jobId:job.id,questionId,requestHash:refreshHash,at:new Date().toISOString()};return true;});
      if(!accepted)return {ok:true,duplicate:true,message:'该刷新已接收，卡片投递沿原队列继续。'};
      result = { job, message: '已刷新任务状态。' };
    } else if (action === 'cancel') {
      const updated = await store.cancel(job.id, event.operator_id, effectKey, guard);
      result = { job: updated, message: updated.status === 'cancelling' ? '已请求停止，等待执行器确认退出。' : '任务已取消。' };
    } else if(action==='renew_environment') {
      const updated=await store.renewEnvironment(job.id,effectKey,guard);
      result={job:updated,message:'已重新申请原查询范围，请核对新有效期后点击批准；尚未访问环境。'};
    } else if (action === 'approve_environment') {
      const e = verifyPlan(await loadEnvironments(), job.environmentAccess ?? {});
      if (!isEnvironmentOwner(e, { profile, senderId: event.operator_id })) throw new Error('只有本环境指定负责人可以批准查询');
      const updated = await store.approveEnvironment(job.id, event.operator_id, job.environmentAccess.scopeHash, effectKey, guard);
      result = { job: updated, message: '本次只读查询已批准并排队，不授予其他查询或修改权限。' };
    } else if (action === 'approve') {
      const role = nextStage(job.workflow, job.stage);
      const routing = routeAgent(agents.agents, role, job.originProfile ?? job.agentProfile);
      const approved = await store.approve(job.id, event.operator_id, routing, effectKey, guard);
      result = { ...approved, message: '已确认，下一阶段已排队。' };
    } else {
      if (!canContinueTask(projects, job, { profile, senderId: event.operator_id })) {
        throw new Error('只有真人管理员可以补充并继续非只读任务；普通成员只能继续自己的只读源码排查。');
      }
      const instruction = String(parse(event.form_value).clarification ?? '').trim();
      if (!instruction || instruction.length > 1000) throw new Error('请填写 1–1000 字的补充信息。');
      let sourceEnvironment;
      if(job.result?.environmentConflict){
        const project=projects.projects?.[job.projectId];
        sourceEnvironment=confirmedSourceEnvironment(project,instruction);
        if(!sourceEnvironment||sourceEnvironmentConflict(project,sourceEnvironment,instruction))throw Error('请填写本次确认的 PRD生产或 SIT/UAT测试环境；已有资料保留，暂不继续取数。');
      }
      const updated = await store.resumeClarification(job.id, { instruction, senderId:event.operator_id, definitionStatement:instruction,
        ...(sourceEnvironment?{sourceEnvironment,environmentConfirmation:instruction}:{}) }, effectKey, guard);
      result = { job: updated, resubmitted: true, message: '补充已提交，当前阶段重新排队。' };
    }
    // Re-delivery retries only presentation. The business mutation above is effect-idempotent.
    const latest = await store.getJob(job.id);
    const shown = result.resubmitted || (action !== 'renew_environment' && jobActionVersion(latest) !== version) ? { ...latest, status: 'resubmitted' } : latest;
    await refreshActionCard(context, { questionId, key, job, savedCard, shown, event });
    await store.transact((fresh) => {
      fresh.cardCallbackChecks ??= {};
      fresh.cardCallbackChecks[profile ?? 'default'] = { at: new Date().toISOString(), action, messageId: event.message_id };
    });
    return { ok: true, message: result.message };
  } catch (error) {
    // Do not echo arbitrary callback input, tokens or raw errors into the group.
    const known = /^(只有|这张卡片|请填写|不支持|当前任务|查询授权|查询申请)/.test(error.message) ? error.message : '操作未完成：任务状态可能已变化，请刷新后重试。';
    // Rejected callbacks are not business results: never broadcast them into the task thread.
    // Only an authorised actor may request presentation repair. Mutation guards stay strict.
    if(admin||creator)await refreshActionCard(context, { questionId, key, job, savedCard, event });
    return { ok: false, message: known, notification: 'callback_only' };
  }
}

function hasAction(node, action, version) {
  if (!node || typeof node !== 'object') return false;
  if (action === 'clarify' && node.tag === 'button' && node.name === `clarify_${version}`) return true;
  if (node.type === 'callback' && node.value?.action === action && node.value?.version === version) return true;
  return Object.values(node).some((child) => hasAction(child, action, version));
}
