import {initializationFailure,initializationSummary} from './website-initialization.js';
import {alternativeRead} from './website-exclusions.js';
import {requiresTabularFile} from './count-answer.js';
import {enforceDocumentOutput} from './document-artifacts.js';
import {encodeState,decodeState,writeEncoding,sameEncoding} from './state-encoding.js';
import {stateDraft} from './state-draft.js';
import {canAcknowledgeProgress} from './progress-events.js';
import {captureRecoveryEvent} from './reception-policy.js';
import{availableEnvironmentEvidence,canReviewAlternativeSources,preserveAvailableEvidence}from './available-evidence.js';
import{loadIntegrationProjects,assertTaskReadScope}from './integration-peers.js';
import {comparisonTarget,requestedSourceEnvironments} from './source-comparison.js';
import { connectionEndpoints } from './connection-endpoints.js';
import {recordReportFiles,recordReportReview} from './report-acceptance.js';
import {interruptedInvestigation} from './investigation-budget.js';
import { continuousReviewDecision, reviewDecision } from './investigation-review.js';
import { loadEnvironments, canRetireExcludedPlan, verifyApprovedPlan, verifyCompletedPlan, planQuery, fingerprint } from './environment-access.js';
import {renewReadPlan} from './read-plan-renewal.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import { mkdir, readFile, rename, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createId, nextStage } from './protocol.js';

const emptyState = () => ({ version: 1, jobs: [], runners: {}, processedMessages: {} });
const MAX_CONTEXT_ENTRIES = 8;

function compactContext(entries) {
  const unique = [], seen = new Set();
  for (const entry of entries ?? []) {
    if (!entry?.result) continue;
    const key = JSON.stringify([entry.stage, entry.result]);
    if (seen.has(key)) continue;
    seen.add(key); unique.push(entry);
  }
  if (unique.length <= MAX_CONTEXT_ENTRIES) return structuredClone(unique);
  const root = unique.find(entry => entry.result?.investigation?.goals?.length);
  const tail = unique.slice(-(MAX_CONTEXT_ENTRIES - (root ? 1 : 0)));
  return structuredClone(root && !tail.includes(root) ? [root, ...tail] : unique.slice(-MAX_CONTEXT_ENTRIES));
}

function questionEvidence(prior, supplied = []) {
  return compactContext([
    ...prior.filter(job => job.result).map(job => ({ stage: job.stage, result: job.result })),
    ...supplied,
  ]);
}

export function queueMemoryCheckpoint(state,job,at,{maintenance=false}={}){
  const q=state.questions?.[job.questionId], checkpoint=job.analysisContinuation;
  if(job.status!==(maintenance?'blocked':'running')||job.taskIntent!=='analysis'
    ||!job.continuousInvestigation||job.stage!=='developer'||!q||q.closedAt||q.withdrawnAt
    ||q.senderId!==job.senderId||q.profile!==(job.originProfile??job.agentProfile)
    ||q.projectId!==job.projectId||q.chatId!==job.chatId
    ||state.jobs.findLast(item=>item.questionId===q.id)?.id!==job.id
    ||state.cardMessages?.['question:'+q.id]?.error==='原消息已撤回，停止更新'
    ||(state.conversations??[]).some(turn=>turn.questionId===q.id&&['queued','thinking','decided','ready'].includes(turn.status))
    ||checkpoint?.questionId!==q.id||checkpoint.executionEngine!=='native-tools-v1'
    ||!checkpoint.workspace||checkpoint.workspace!==job.analysisSourceSnapshot?.workspace||!checkpoint.threadId
    ||job.events.some(event=>event.type==='cancel_requested'||event.type==='worker_memory_checkpoint_queued'))return false;
  if(maintenance&&job.result?.executionFailure?.code!=='TASK_WORKER_MEMORY')return false;
  const interruptedEnvironment=job.environmentAccess?{environmentId:job.environmentAccess.environmentId,scopeHash:job.environmentAccess.scopeHash}:undefined;
  job.executorRecovery={version:1,reviewPending:true,at,reason:'task_worker_memory',
    fixedSourcePreserved:true,replayBusinessStep:false,interruptedEnvironment};
  delete job.environmentAccess;
  delete job.browserResumeClaim;
  delete job.browserCheckpoint;
  job.result=null;
  job.lease=null;
  job.status='queued';
  job.updatedAt=at;
  job.events.push({id:createId('EVT'),type:'worker_memory_checkpoint_queued',at,processesExited:true,businessReplay:false});
  return true;
}

export class JsonStore {
  constructor(file) {
    this.file = path.resolve(file);
    this.queue = Promise.resolve();this.readMetrics={full:0,selected:0,loads:0,diskParses:0,jsonCopies:0,draftTransactions:0,unchangedTransactions:0,materializedBranches:0};
    this.transactionContext=new AsyncLocalStorage();this.runnerHeartbeats=new Map();
  }

  // Read-only, writer-serialized maintenance fence: no graph copy or disk write.
  // Callback must not mutate state and must finish filesystem mutations synchronously.
  inspectExclusive(operation) {
    const run = this.queue.then(async () => operation(await this.snapshot()));
    this.queue = run.catch(() => undefined);
    return run;
  }

  transact(operation) {
    const nested=this.transactionContext.getStore();if(nested?.active)return Promise.resolve().then(()=>operation(nested.state));
    const queuedAt=Date.now();
    const run = this.queue.then(async () => {
      const started=Date.now(),base=await this.snapshot(),transaction=stateDraft(base);
      try {
        const result=await operation(transaction.draft);
        // Returned jobs/cards cannot retain a writable reference into the cache.
        const detached=structuredClone(result),next=transaction.finish();
        this.readMetrics.draftTransactions++;
        this.readMetrics.materializedBranches+=transaction.metrics().materializedBranches;
        if(next!==base)await this.write(next,{owned:true});else this.readMetrics.unchangedTransactions++;
        this.lastTransaction={queueMs:started-queuedAt,transactionMs:Date.now()-started};
        return detached;
      } finally { transaction.close(); }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  transactEffect(key, operation) {
    return this.transact((state) => {
      state.effects ??= {};
      if (key && state.effects[key]) return state.effects[key];
      const result = operation(state);
      if (key) state.effects[key] = structuredClone(result);
      return result;
    });
  }

  async snapshot() {
    const nested=this.transactionContext.getStore();if(nested?.active)return nested.state;
    if(this.loading)return this.loading;
    this.loading=this.loadSnapshot();try{return await this.loading;}finally{this.loading=null;}
  }
  async loadSnapshot(){
    this.readMetrics.loads++;
    const signature=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');
    for (;;) {
      // A concurrent stat may see our own renamed file before its cache
      // signature is installed. Wait only for publication, not file streaming.
      if (this.publishing) await this.publishing;
      const observed = this.cache;
      try {
        const before = signature(await stat(this.file));
        if (this.publishing || observed !== this.cache) continue;
        if (this.cache?.signature === before) return this.cache.state;
        const raw = await readFile(this.file,'utf8'), after = signature(await stat(this.file));
        if (before !== after || this.publishing || observed !== this.cache) continue;
        const state = JSON.parse(raw);
        this.readMetrics.diskParses++;
        this.setCache(after,state,encodeState(state));
        return state;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (this.publishing || observed !== this.cache) continue;
        this.cache = null;
        return emptyState();
      }
    }
  }
  async select(select){this.readMetrics.selected++;return structuredClone(select(await this.snapshot()));}
  async read(){
    this.readMetrics.full++;
    const state=await this.snapshot();
    if(this.cache?.state===state){this.readMetrics.jsonCopies++;return decodeState(this.cache.encoding);}
    return structuredClone(state);
  }
  setCache(signature,state,encoding){
    this.cache={signature,state,encoding,get raw(){return encoding.segments.join('');}};
  }
  async write(state,{owned=false}={}) {
    const next=owned?state:JSON.parse(JSON.stringify(state)),encoding=encodeState(next,this.cache?.encoding);
    if(sameEncoding(this.cache?.encoding,encoding)){await this.snapshot();if(sameEncoding(this.cache?.encoding,encoding))return;}
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeEncoding(temporary,encoding);
    const written=await stat(temporary);
    const {promise,resolve}=Promise.withResolvers();
    this.publishing=promise;
    try {
      await rename(temporary,this.file);
      const info=await stat(this.file);
      // An independent atomic replacement must never get our in-memory value.
      if (written.dev===info.dev && written.ino===info.ino && written.size===info.size && written.mtimeMs===info.mtimeMs) {
        this.setCache([info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':'),next,encoding);
      } else this.cache=null;
    } finally {
      this.publishing=null;
      resolve();
    }
    this.readMetrics.encodedRecords=(this.readMetrics.encodedRecords??0)+encoding.encodedRecords;
  }

  async recordAdminAudit(entry) {
    return this.transact((state) => {
      state.adminAudit ??= [];
      const saved = { id: createId('AUDIT'), at: new Date().toISOString(), ...structuredClone(entry) };
      state.adminAudit.push(saved);
      state.adminAudit = state.adminAudit.slice(-200);
      return saved;
    });
  }

  async createJob(input) {
    return this.transact(state => createJobRecord(state, input));
  }

  async renewEnvironment(id,effectKey,guard=()=>{}) {
    const config=await loadEnvironments();
    return this.transactEffect(effectKey,state=>{
      const job=requireJob(state,id);guard(state,job);const old=job.environmentAccess;
      if(job.status!=='awaiting_environment_approval'||!old||Date.parse(old.expiresAt)>Date.now())throw new Error('查询申请尚未过期或状态已改变');
      const e=config.environments[old.environmentId];
      if(!e||fingerprint(e)!==old.configHash)throw new Error('查询申请的配置已改变，请重新发起排查并核对新范围');
      const plan=planQuery(config,{environmentId:old.environmentId,queryId:old.queryId,parameters:old.parameters,...(old.websiteTarget?{websiteTarget:old.websiteTarget}:{})},job.projectId,{profile:old.approvalProfile,senderId:job.senderId});
      job.environmentAccess=plan;
      job.status=plan.approvalRequired?'awaiting_environment_approval':'queued';
      job.updatedAt=new Date().toISOString();job.events.push({id:createId('EVT'),type:plan.approvalRequired?'environment_renewal_requested':'environment_policy_authorized',at:job.updatedAt,previousScopeHash:old.scopeHash,scopeHash:plan.scopeHash});
      const question=state.questions?.[job.questionId];if(question)question.generation++;
      return structuredClone(job);
    });
  }

  async reconcileReadOnlyApprovals() {
    const config = await loadEnvironments();
    return this.transact((state) => {
      let resumed = 0;
      for (const job of state.jobs) {
        const old = job.environmentAccess;
        if (job.status !== 'awaiting_environment_approval' || !old) continue;
        try {
          const plan = planQuery(config, { environmentId: old.environmentId, queryId: old.queryId, parameters: old.parameters, ...(old.websiteTarget?{websiteTarget:old.websiteTarget}:{}) }, job.projectId, { profile: old.approvalProfile ?? job.originProfile, senderId: job.senderId });
          if (plan.approvalRequired) continue;
          job.environmentAccess = plan;
          job.status = 'queued';
          job.updatedAt = new Date().toISOString();
          job.events.push({ id: createId('EVT'), type: 'environment_policy_authorized', at: job.updatedAt, previousScopeHash: old.scopeHash, scopeHash: plan.scopeHash });
          const question = state.questions?.[job.questionId];
          if (question) question.generation++;
          resumed++;
        } catch { /* Keep invalid or removed legacy scopes paused for manual correction. */ }
      }
      return { resumed };
    });
  }

  async reconcileInvestigationState(ownerProfile = null) {
    return this.transact((state) => {
      state.migrations ??= {};
      if (state.migrations.boundedInvestigationContextV1) return { compacted: 0, finalized: 0 };
      let compacted = 0, finalized = 0;
      const groups = new Map();
      for (const job of state.jobs) if (job.questionId) {
        if (!groups.has(job.questionId)) groups.set(job.questionId, []);
        groups.get(job.questionId).push(job);
      }
      for (const jobs of groups.values()) {
        const latest = jobs.at(-1);
        const evidence = questionEvidence(jobs, latest?.context ?? []);
        for (const job of jobs.slice(0, -1)) if (job.context?.length) { job.context = []; compacted++; }
        if (latest) { latest.context = evidence; compacted++; }
        if (jobs.length < 12 || latest?.taskIntent !== 'analysis'
          || !['queued','running','cancelling'].includes(latest.status)) continue;
        const now = new Date().toISOString();
        latest.status = 'completed'; latest.lease = null; latest.updatedAt = now;
        latest.result = { outcome: 'partial', investigationPause: '旧版本产生了重复调查循环，已在升级时停止。',
          summary: '已停止旧版本的重复调查循环，现由项目负责人根据已保留证据做一次最终汇总。',
          finalMessage: '旧版本在源码分析与环境查询之间重复启动任务。循环已停止，既有证据已保留，正在形成最终汇总。' };
        latest.events.push({ id:createId('EVT'), type:'investigation_convergence_reconciled', at:now });
        const next = makeNextJob(latest, 'owner_report', { agentProfile: ownerProfile }, now);
        Object.assign(next, { workflow:'owner_report', convergenceFinal:true,
          instruction:`${latest.originalQuestion ?? latest.instruction}\n\n这是收敛后的最终汇总轮次：只使用现有证据回答原问题，说明确定结论、依据和仍未确认项；不要再申请新的环境或源码子任务。` });
        latest.context = []; latest.nextJobId = next.id; state.jobs.push(next); finalized++;
      }
      state.migrations.boundedInvestigationContextV1 = new Date().toISOString();
      return { compacted, finalized };
    });
  }

  async approveEnvironment(id, approver, scopeHash, effectKey, guard = () => {}) {
    return this.transactEffect(effectKey, (state) => {
      const job = requireJob(state, id); guard(state, job);
      if (job.status !== 'awaiting_environment_approval' || job.environmentAccess?.scopeHash !== scopeHash
        || Date.parse(job.environmentAccess.expiresAt) <= Date.now()) throw new Error('查询申请已过期或状态改变，请重新申请');
      job.environmentAccess.approvedBy = approver; job.environmentAccess.approvedAt = new Date().toISOString();
      job.status = 'queued'; job.updatedAt = new Date().toISOString();
      job.events.push({ id: createId('EVT'), type: 'environment_approved', at: job.updatedAt, scopeHash });
      return structuredClone(job);
    });
  }

  async renewActiveEnvironment(id,identity){
    const config=await loadEnvironments();
    return this.transact(async state=>{
      const job=requireJob(state,id);try{requireActiveLease(job,identity);}catch(error){throw Object.assign(error,{statusCode:409});}
      const old=job.environmentAccess;
      if(old&&old.projectId!==job.projectId)assertTaskReadScope(await loadIntegrationProjects(this.integrationProjectsFile),job,config,old);
      if(job.taskIntent!=='analysis'||!old?.startedAt)throw Object.assign(new Error('当前任务没有可接续的只读环境步骤'),{statusCode:403});
      if(old.scopeHash!==identity.scopeHash){
        if(old.previousScopeHash===identity.scopeHash){try{verifyApprovedPlan(config,old);}catch(error){throw Object.assign(error,{statusCode:403});}return structuredClone(old);}
        throw Object.assign(new Error('只读续期请求不属于当前查询范围'),{statusCode:409});
      }
      let plan;try{plan=renewReadPlan(config,old,{projectId:old.projectId,profile:job.originProfile??job.agentProfile,senderId:job.senderId});}catch(error){throw Object.assign(error,{statusCode:403});}
      job.environmentAccess=plan;job.updatedAt=plan.renewedAt;
      job.events.push({id:createId('EVT'),type:'environment_scope_renewed',at:plan.renewedAt,scopeHash:plan.scopeHash,previousScopeHash:old.scopeHash,leaseId:job.lease.id});
      return structuredClone(plan);
    });
  }

  async claimEnvironment(id, identity) {
    const config = await loadEnvironments();
    return this.transact(async (state) => {
      const job = requireJob(state, id);
      if (job.status !== 'running' || job.lease?.id !== identity.leaseId || job.lease?.runnerId !== identity.runnerId || !(Date.parse(job.lease?.expiresAt) > Date.now())) throw new Error('查询租约已失效');
      if(job.environmentAccess&&job.environmentAccess.projectId!==job.projectId)assertTaskReadScope(await loadIntegrationProjects(this.integrationProjectsFile),job,config,job.environmentAccess);
      if(job.environmentAccess&&!job.environmentAccess.startedAt&&Date.parse(job.environmentAccess.expiresAt)<=Date.now()){
        job.environmentAccess=renewReadPlan(config,job.environmentAccess,{projectId:job.environmentAccess.projectId,profile:job.originProfile??job.agentProfile,senderId:job.senderId,starting:true});
      }
      verifyApprovedPlan(config, job.environmentAccess ?? {});
      const plan = job.environmentAccess, resume = job.browserResumeClaim;
      if (!plan.approvedBy) throw new Error('查询尚未批准');
      const continuing = plan.kind === 'website' && plan.startedAt && resume?.scopeHash === plan.scopeHash && resume?.startedAt === plan.startedAt;
      if (plan.startedAt && !continuing) throw new Error('[QUERY_ALREADY_STARTED] 查询已经执行；没有可用的登录接续凭证');
      delete job.browserResumeClaim;
      if (!continuing) plan.startedAt = new Date().toISOString();
      job.events.push({ id: createId('EVT'), type: continuing ? 'environment_query_resumed' : 'environment_query_started', at: new Date().toISOString(), scopeHash: plan.scopeHash, leaseId: job.lease.id });
      return structuredClone(job.environmentAccess);
    });
  }

  async beginContinuousEnvironment(id, identity, plan, sourceResult) {
    return this.transact((state) => {
      const job = requireJob(state, id);
      requireActiveLease(job, identity);
      if (!job.continuousInvestigation || job.taskIntent !== 'analysis' || job.stage !== 'developer') throw new Error('当前任务不是连续只读调查');
      if (job.environmentAccess) throw new Error('当前调查已有正在执行的环境步骤');
      const queryKey = fingerprint({ ...(plan.websiteTarget?{websiteTarget:plan.websiteTarget}:{}),environmentId: plan.environmentId, queryId: plan.queryId, parameters: plan.parameters, ...(plan.toolCorrectionKeys?.length?{toolCorrectionKeys:[...plan.toolCorrectionKeys].sort()}:{}), ...(plan.sourcePreparationRecovery?{sourcePreparationKeys:[...plan.sourcePreparationKeys].sort()}: {}) });
      job.continuousQueryKeys ??= [];
      if(!job.continuousQueryKeys.includes(queryKey))job.continuousQueryKeys.push(queryKey);
      if(plan.continuationKey){job.continuousContinuationKeys??=[];job.continuousContinuationKeys.push(plan.continuationKey);}
      if(sourceResult.exportFiles?.length)recordReportFiles(job,sourceResult.exportFiles,state.questions?.[job.questionId]?.generation);
      recordReportReview(job,sourceResult);
      if(sourceResult.environmentContinuation){
        const previous=job.context.at(-1)?.result;
        if(!previous?.nextEnvironmentQuery||JSON.stringify(previous.nextEnvironmentQuery)!==JSON.stringify(sourceResult.environmentQuery))throw new Error('直接接续必须引用上一份已保存的环境申请');
        if(!job.context.some(x=>x.kind==='analysis_turn'&&x.result?.handoffGate?.passed===true&&x.result.sourceQuestionId===job.questionId))throw new Error('直接接续缺少本问题已核验源码');
      }else{
        job.context = compactContext([...job.context, { stage: job.stage, kind: 'analysis_turn', result: structuredClone(sourceResult) }]);
        delete job.environmentHandoffResults;
      }
      const progress=job.investigationProgress??{rounds:0,stagnant:0,seen:[]};
      const verified=(sourceResult.investigation?.goals??[]).filter(g=>g.required!==false&&g.status==='verified').map(g=>g.id);
      if(verified.some(id=>!(progress.verified??[]).includes(id)))progress.stagnant=0;
      if(plan.sourcePreparationRecovery&&plan.sourcePreparationKeys?.length){progress.stagnant=0;progress.preparationSeen=[...new Set([...(progress.preparationSeen??[]),...plan.sourcePreparationKeys])].slice(-64);progress.preparationRecoveries=(progress.preparationRecoveries??0)+1;}
      if(plan.toolCorrectionKeys?.length){progress.stagnant=0;progress.toolCorrections=[...new Set([...(progress.toolCorrections??[]),...plan.toolCorrectionKeys])];}
      progress.verified=[...new Set([...(progress.verified??[]),...verified])].slice(0,64);job.investigationProgress=progress;
      if(job.unseenVisualInputIds?.length){job.consumedVisualInputs??=[];job.consumedVisualInputs.push({at:new Date().toISOString(),ids:[...job.unseenVisualInputIds],threadId:sourceResult.threadId??null});delete job.unseenVisualInputIds;}
      delete job.modelCheckpoint;
      delete job.modelRecovery;
      job.environmentAccess = structuredClone(plan);
      job.updatedAt = new Date().toISOString();
      job.events.push({ id: createId('EVT'), type: 'continuous_environment_started', at: job.updatedAt,
        environmentId: plan.environmentId, queryId: plan.queryId, scopeHash: plan.scopeHash });
      return structuredClone(job);
    });
  }

  // An explicit deployment exclusion is independent of the old login state.
  // Return only to source analysis. This never creates or renews an access grant.
  async deferExcludedWebsite(id, scopeHash) {
    const config=await loadEnvironments();
    return this.transact(state=>{
      const job=requireJob(state,id),plan=job.environmentAccess;
      const question=state.questions?.[job.questionId];
      if(!scopeHash||job.status!=='awaiting_clarification'||!job.result?.browserLoginRequired||
        job.taskIntent!=='analysis'||job.stage!=='developer'||!job.continuousInvestigation||
        plan?.scopeHash!==scopeHash||plan.projectId!==job.projectId||
        (job.questionId&&!question)||question?.withdrawnAt||question?.closedAt||question?.archivedAt||
        (question?.projectId&&question.projectId!==job.projectId)||
        (question?.senderId&&question.senderId!==job.senderId)||
        (question?.chatId&&question.chatId!==job.chatId)||
        (question?.profile&&question.profile!==(job.originProfile??job.agentProfile))||
        (question&&state.jobs.findLast(item=>item.questionId===question.id)?.id!==id)||
        (question&&state.cardMessages?.['question:'+question.id]?.error==='原消息已撤回，停止更新')||
        (question&&(state.conversations??[]).some(turn=>turn.questionId===question.id&&
          ['queued','thinking','decided','ready'].includes(turn.status)))||
        job.events.some(event=>event.type==='cancel_requested')||
        !canRetireExcludedPlan(config,plan))return false;
      const at=new Date().toISOString();
      job.context=compactContext([...(job.context??[]),{stage:job.stage,kind:'environment_unavailable',result:{
        outcome:'partial',summary:'已跳过排除的网页来源，继续从其他已授权来源核查。',
        finalMessage:alternativeRead,
        unavailableSource:{environmentId:plan.environmentId,reason:'WEBSITE_SOURCE_EXCLUDED'},
        availableEvidence:availableEnvironmentEvidence(job)}}]);
      delete job.environmentAccess;delete job.browserCheckpoint;delete job.browserResumeClaim;
      delete job.modelCheckpoint;delete job.modelRecovery;
      job.status='queued';job.result=null;job.lease=null;job.updatedAt=at;
      job.events.push({id:createId('EVT'),type:'website_source_excluded',at,environmentId:plan.environmentId});
      if(question)question.generation++;
      return true;
    });
  }

  async deferUnavailableWebsite(id, expected) {
    const config=await loadEnvironments();
    return this.transact(async state=>{
      const job=requireJob(state,id),plan=job.environmentAccess;
      const initialization=expected.reason==='initialization_error';
      if(!expected.scopeHash||plan?.scopeHash!==expected.scopeHash)return false;
      if(!initialization&&!canReviewAlternativeSources(job,expected.reason))return false;
      const e=config.environments[plan.environmentId];
      if(e?.kind!=='website'||e.projectId!==plan.projectId||e.tier!==plan.tier)return false;
      const q=state.questions?.[job.questionId];
      let failure=null;
      if(initialization){
        // Only the browser poller can contribute this event. A card, a model
        // response or an old generic service_error is not login evidence.
        if(!plan.startedAt||plan.startedAt!==expected.startedAt||!plan.approvedBy||job.status!=='awaiting_clarification'
          ||!job.result?.browserLoginRequired||job.nextJobId||job.lease||job.events.some(x=>x.type==='cancel_requested')
          ||(job.questionId&&!q)||q?.withdrawnAt||q?.archivedAt||q?.closedAt
          ||(q?.senderId&&q.senderId!==job.senderId)||(q?.projectId&&q.projectId!==job.projectId)
          ||(q?.chatId&&q.chatId!==job.chatId)||(q?.profile&&q.profile!==(job.originProfile??job.agentProfile))
          ||(q&&state.jobs.findLast(j=>j.questionId===q.id)?.id!==id)
          ||(q&&(state.conversations??[]).some(turn=>turn.questionId===q.id&&['queued','thinking','decided','ready'].includes(turn.status))))return false;
        failure=initializationFailure(expected.initializationFailure,e,plan.queryId);
        if(!failure||Date.parse(failure.observedAt)<Date.parse(plan.startedAt))return false;
        if(e.projectId!==job.projectId)assertTaskReadScope(await loadIntegrationProjects(this.integrationProjectsFile),job,config,plan);
      }else if(e.projectId!==job.projectId)return false;
      verifyApprovedPlan(config,plan);
      const record={at:new Date().toISOString(),environmentId:plan.environmentId,configHash:plan.configHash,
        scopeHash:plan.scopeHash,reason:expected.reason,loginUrl:e.baseUrl,
        plan:structuredClone(plan),result:structuredClone(job.result)};
      const repeated=failure&&job.deferredWebsiteReads?.some(x=>x.environmentId===plan.environmentId
        &&x.configHash===plan.configHash&&x.reason===expected.reason&&x.initializationFailure?.path===failure.path
        &&x.initializationFailure?.method===failure.method&&x.initializationFailure?.status===failure.status);
      if(failure)record.initializationFailure=failure;
      job.deferredWebsiteReads??=[];job.deferredWebsiteReads.push(record);
      const finding=failure?initializationSummary(failure):null;
      job.context=compactContext([...job.context,{stage:job.stage,kind:'environment_unavailable',result:{
        outcome:'partial',summary:finding??'补充网页来源暂不可用；已有业务证据继续保留，返回原问题核查可用来源并先交付能够核实的部分。',
        ...(failure?{websiteInitializationFailure:failure}:{}),
        finalMessage:finding?finding+' 请结合原问题和已有证据继续排查，优先检查已授权的源码或日志。没有获得业务页面数据，不要重复提交登录或要求用户重发密码。':`补充来源 ${e.baseUrl} 当前状态 ${expected.reason}，未获得该网站业务数据。已有取证不是该网站的替代授权。请重新审阅原始业务目标：复用本任务已核实数据，选择已授权的其它来源补足可完成部分并交付，缺少指标单列，不把某个外部平台当成默认必经步骤；用户明确要求该平台原始内容时仍说明缺口，不能冒充已访问或全部完成。`,
        unavailableSource:{environmentId:plan.environmentId,reason:expected.reason,loginUrl:e.baseUrl},
        availableEvidence:availableEnvironmentEvidence(job)}}]);
      delete job.environmentAccess;delete job.browserCheckpoint;delete job.browserResumeClaim;
      delete job.modelCheckpoint;delete job.modelRecovery;
      if(failure&&(repeated||job.taskIntent!=='analysis'||job.stage!=='developer'||!job.continuousInvestigation
        ||job.availableSourceReviewPolicy!=='preserve-and-review-v1')){
        // No permission for automatic source review, or no new observation.
        // Preserve the original task without reopening a login loop.
        job.result=preserveAvailableEvidence(job,{outcome:'needs_clarification',websiteInitializationFailure:failure,
          summary:finding,finalMessage:finding+' 接口恢复后可在原话题继续。'});
      }else{
        job.status='queued';job.result=null;
      }
      job.lease=null;job.updatedAt=record.at;
      job.events.push({id:createId('EVT'),type:'website_source_deferred',at:record.at,environmentId:record.environmentId,reason:record.reason});
      if(q)q.generation++;
      return true;
    });
  }

  async completeContinuousEnvironment(id, identity, result, websiteFailures = []) {
    const config = await loadEnvironments();
    return this.transact((state) => {
      const job = requireJob(state, id);
      requireActiveLease(job, identity);
      const plan = job.environmentAccess;
      const evidence = result?.environmentEvidence;
      verifyCompletedPlan(config, plan ?? {}, evidence);
      if (!plan.startedAt || !evidence || evidence.environmentId !== plan.environmentId || evidence.queryId !== plan.queryId
        || evidence.scopeHash !== plan.scopeHash || !Number.isFinite(Date.parse(evidence.readAt))
        || Date.parse(evidence.readAt) < Date.parse(plan.startedAt) || !Number.isInteger(evidence.rowCount) || evidence.rowCount < 0
        || !/^[a-f0-9]{64}$/.test(evidence.resultHash ?? '') || !result.finalMessage) throw new Error('Invalid continuous environment evidence');
      if(plan.kind==='website'){
        if(websiteFailures.length)job.websiteTransientRead={plan:structuredClone(plan),failures:structuredClone(websiteFailures),
          sourceEnvironment:job.sourceEnvironment,revision:job.prd?.revision};
        else if(job.websiteTransientRead?.plan.environmentId===plan.environmentId)delete job.websiteTransientRead;
      }
      job.context = compactContext([...job.context, { stage: 'developer', kind: 'environment_result', result: structuredClone(result) }]);
      // Retain every unread handoff for the final source review, even if the
      // ordinary recent-context window compacts early database steps away.
      if(result.nextEnvironmentQuery||job.environmentHandoffResults?.length){
        job.environmentHandoffResults??=[];
        job.environmentHandoffResults.push(structuredClone({summary:result.summary,finalMessage:result.finalMessage,
          environmentEvidence:result.environmentEvidence,schemaEvidence:result.schemaEvidence,toolResultCatalog:result.toolResultCatalog,
          toolInputErrors:result.toolInputErrors,environmentFailure:result.environmentFailure}));
      }
      const ledger=job.investigationProgress??{rounds:0,stagnant:0,seen:[]};
      const useful=evidence.businessProgressHash;
      const newData=typeof useful==='string'&&/^[a-f0-9]{64}$/.test(useful)&&!ledger.seen.includes(useful);
      job.continuousRejectedCount=0;
      ledger.rounds++;ledger.stagnant=newData?0:ledger.stagnant+1;
      if(newData)ledger.seen=[...ledger.seen,useful].slice(-64);
      job.investigationProgress=ledger;
      if(result.exportFiles?.length)recordReportFiles(job,result.exportFiles,state.questions?.[job.questionId]?.generation);
      // Persist only validated connection provenance outside compacted model context.
      // The active grant is intentionally removed before the next analysis step.
      const endpoints = connectionEndpoints(result.connectionEndpoints);
      if (endpoints.length) job.completedEnvironmentReads = [...(job.completedEnvironmentReads ?? []), {
        plan: { projectId:plan.projectId,tier: plan.tier, environmentId: plan.environmentId, queryId: plan.queryId,
          configHash: plan.configHash, scopeHash: plan.scopeHash, startedAt: plan.startedAt },
        result: { outcome: result.outcome, environmentEvidence: { scopeHash:evidence.scopeHash, readAt:evidence.readAt, environmentId:evidence.environmentId, queryId:evidence.queryId, resultHash:evidence.resultHash, rowCount:evidence.rowCount }, connectionEndpoints: endpoints },
      }].slice(-20);
      delete job.environmentAccess;
      delete job.modelCheckpoint;
      delete job.modelRecovery;
      delete job.browserCheckpoint;
      delete job.browserResumeClaim;
      job.updatedAt = new Date().toISOString();
      const timing=Object.fromEntries(['plannerSetupMs','plannerMs','toolMs','plannerCalls','toolCalls'].flatMap(key=>Number.isFinite(evidence.timing?.[key])&&evidence.timing[key]>=0?[[key,evidence.timing[key]]]:[]));
      job.events.push({ id: createId('EVT'), type: 'continuous_environment_completed', at: job.updatedAt,
        environmentId: plan.environmentId, queryId: plan.queryId, scopeHash: plan.scopeHash,...(Object.keys(timing).length?{timing}:{}) });
      return structuredClone(job);
    });
  }

  async continueContinuousAnalysis(id, identity, result) {
    return this.transact((state) => {
      const job = requireJob(state, id);
      requireActiveLease(job, identity);
      if (!job.continuousInvestigation || job.taskIntent !== 'analysis' || job.stage !== 'developer' || job.environmentAccess) {
        throw new Error('当前任务不能续接源码自查');
      }
      if(result.exportFiles?.length)recordReportFiles(job,result.exportFiles,state.questions?.[job.questionId]?.generation);
      const decision = continuousReviewDecision(job, result);
      if (!decision.continue) {
        const repairStalled = job.prd?.inlinePrototypes && (result.reportAssessment?.decision==='revise'
          || ['IMAGE_PROMPT','IMAGE_LIVE_SCREEN_REQUIRED'].includes(result.documentFailure?.code));
        const terminalResult = decision.reason ? {...result,...(repairStalled?{outcome:'blocked',summary:'原型自动修订未取得新进展'}:{}),
          investigation:{...result.investigation,status:'wait',
          blocker:{kind:'unavailable',needed:'修正当前文件验收缺口后继续',evidence:decision.reason},nextStep:decision.reason},
          finalMessage:[result.finalMessage,decision.reason].filter(Boolean).join('\n\n')} : result;
        return { job: structuredClone(job), continued: false, terminalResult: structuredClone(terminalResult), reason: decision.reason ?? null };
      }
      recordReportReview(job,result);
      if(job.unseenVisualInputIds?.length){job.consumedVisualInputs??=[];job.consumedVisualInputs.push({at:new Date().toISOString(),ids:[...job.unseenVisualInputIds],threadId:result.threadId??null});delete job.unseenVisualInputIds;}
      job.context = compactContext([...job.context, { stage: job.stage, kind: 'analysis_turn', result: structuredClone(result) }]);
      job.updatedAt = new Date().toISOString();
      job.events.push({ id: createId('EVT'), type: 'continuous_analysis_continued', at: job.updatedAt });
      return { job: structuredClone(job), continued: true, terminalResult: null };
    });
  }

  async switchContinuousSourceEnvironment(id,identity,result,request,project){
    return this.transact(state=>{
      const job=requireJob(state,id);requireActiveLease(job,identity);
      if(!job.continuousInvestigation||job.taskIntent!=='analysis'||job.stage!=='developer'||job.environmentAccess||result.handoffGate?.passed!==true)throw new Error('当前任务不能接续另一源码环境');
      if(result.exportFiles?.length)recordReportFiles(job,result.exportFiles,state.questions?.[job.questionId]?.generation);
      const target=comparisonTarget(job,project,request),current=job.sourceEnvironment,snapshot=job.analysisSourceSnapshot;
      if(!snapshot||result.sourceSync?.cacheKey!==snapshot.cacheKey||result.workspace!==snapshot.workspace||result.sourceQuestionId!==job.questionId)throw new Error('环境交接缺少本问题固定源码证据');
      job.analysisSourceSnapshots??={};job.analysisSourceSnapshots[current]=structuredClone(snapshot);
      job.sourceEnvironmentEvidence??={};job.sourceEnvironmentEvidence[current]=structuredClone({environment:current,workspace:result.workspace,sourceSync:result.sourceSync,summary:result.summary,finalMessage:result.finalMessage,verifiedArtifacts:result.verifiedArtifacts,handoffGate:result.handoffGate});
      job.context=compactContext([...job.context,{stage:job.stage,kind:'analysis_turn',result:structuredClone({...result,environmentQuery:null,websiteQuery:null,sourceEnvironmentQuery:null})}]);
      if(job.unseenVisualInputIds?.length){job.consumedVisualInputs??=[];job.consumedVisualInputs.push({at:new Date().toISOString(),ids:[...job.unseenVisualInputIds],threadId:result.threadId??null});delete job.unseenVisualInputIds;}
      job.sourceEnvironmentThreads??={};if(result.threadId)job.sourceEnvironmentThreads[current]={...(result.artifactPolicy?{artifactPolicy:result.artifactPolicy}:{}),questionId:job.questionId,workspace:result.workspace,threadId:result.threadId};
      job.analysisContinuations??={};if(job.analysisContinuation)job.analysisContinuations[current]=job.analysisContinuation;
      if(job.analysisContinuations[target])job.analysisContinuation=job.analysisContinuations[target];else delete job.analysisContinuation;
      job.sourceEnvironment=target;
      if(job.analysisSourceSnapshots[target])job.analysisSourceSnapshot=job.analysisSourceSnapshots[target];else delete job.analysisSourceSnapshot;
      job.updatedAt=new Date().toISOString();job.events.push({id:createId('EVT'),type:'source_environment_continued',at:job.updatedAt,from:current,to:target,scope:requestedSourceEnvironments(job,project)});
      return structuredClone(job);
    });
  }

  async rejectContinuousEnvironment(id, identity, sourceResult, diagnostic) {
    return this.transact((state) => {
      const job = requireJob(state, id);
      requireActiveLease(job, identity);
      if (!job.continuousInvestigation) throw new Error('当前任务不是连续只读调查');
      const rejectionKey = fingerprint({ code: diagnostic.code ?? 'INVALID_QUERY', environmentQuery: sourceResult?.environmentQuery ?? null,
        websiteQuery: sourceResult?.websiteQuery ?? null });
      job.continuousRejectionKeys ??= [];
      // A policy skip should not consume a correction for the next allowed source.
      const excluded=diagnostic.code==='WEBSITE_SOURCE_EXCLUDED';
      if(!excluded)job.continuousRejectedCount=(job.continuousRejectedCount??0)+1;
      const stalled = diagnostic.retry===false||(!excluded&&job.continuousRejectedCount>=3)||job.continuousRejectionKeys.includes(rejectionKey);
      if (!stalled) job.continuousRejectionKeys.push(rejectionKey);
      const message = `${diagnostic.code === 'REPEATED_TARGET' ? '本次追加查询由 AgentOS 自动暂停' : '本次追加查询尚未执行'}：${diagnostic.reason} ${diagnostic.correction ?? ''}`.trim();
      const result = { ...structuredClone(sourceResult), outcome: stalled ? 'blocked' : 'needs_clarification', environmentQuery: null, websiteQuery: null,
        queryRejection: { ...structuredClone(diagnostic), retry: !stalled }, summary: message,
        finalMessage: stalled ? `${message}\n\n${diagnostic.pause ?? '本次申请未通过，自动调查已停止，已有证据保留。'}` : `${message}\n\n正在同一会话内修正查询范围并继续，不需要用户重新授权。` };
      job.context = compactContext([...job.context, { stage: job.stage, kind: 'query_rejection', result }]);
      job.updatedAt = new Date().toISOString();
      job.events.push({ id: createId('EVT'), type: 'continuous_query_rejected', at: job.updatedAt, code: diagnostic.code ?? 'INVALID_QUERY' });
      return { job: structuredClone(job), stalled, terminalResult: stalled ? interruptedInvestigation({...job,context:[...job.context,{kind:'analysis_turn',result:sourceResult}]},message,diagnostic.code) : null };
    });
  }

  async getJob(id) {
    const state = await this.snapshot();
    return structuredClone(state.jobs.find((job) => job.id === id) ?? null);
  }

  async reconcileLegacyResults() {
    return this.transact((state) => {
      let corrected = 0;
      for (const job of state.jobs) {
        if (job.status === 'awaiting_approval' && needsClarification(job, job.result)) {
          job.status = 'awaiting_clarification';
          job.updatedAt = new Date().toISOString();
          job.events.push({ type: 'status_reconciled', at: job.updatedAt, message: '旧结果明确待澄清，不应放行。' });
          corrected++;
        }
      }
      return corrected;
    });
  }

  async addAttachment(jobId, attachment) {
    return this.transact((state) => {
      const job = requireJob(state, jobId);
      job.attachments.push(attachment);
      job.updatedAt = new Date().toISOString();
      return job;
    });
  }

  async activateDraft(parentMessageId, input) {
    return this.transact((state) => {
      const draftId = state.processedMessages[parentMessageId];
      const job = state.jobs.find((candidate) => candidate.id === draftId);
      if (!job || job.status !== 'awaiting_instruction') return null;
      job.sourceInstructionMessageId = input.sourceMessageId;
      job.replyToMessageId = input.replyToMessageId ?? input.sourceMessageId;
      job.instruction = input.instruction;
      job.workflow = input.workflow;
      job.stage = input.stage;
      job.agentRole = input.agentRole ?? input.stage;
      job.agentProfile = input.agentProfile ?? job.agentProfile ?? null;
      job.requestedAgentRole = input.requestedAgentRole ?? job.requestedAgentRole ?? input.agentRole ?? input.stage;
      job.requestedAgentProfile = input.requestedAgentProfile ?? job.requestedAgentProfile ?? input.agentProfile ?? null;
      job.delegation = input.delegation ?? null;
      job.status = 'queued';
      job.updatedAt = new Date().toISOString();
      if (input.sourceMessageId) state.processedMessages[input.sourceMessageId] = job.id;
      return structuredClone(job);
    });
  }

  async heartbeat(runner) {
    const seen=this.runnerHeartbeats.get(runner.runnerId),signature=JSON.stringify(runner);
    if(seen?.signature===signature&&Date.now()-seen.at<15000)return {...runner,lastSeenAt:new Date().toISOString()};
    const result=await this.transact((state) => {
      state.runners[runner.runnerId] = { ...runner, lastSeenAt: new Date().toISOString() };
      return structuredClone(state.runners[runner.runnerId]);
    });
    this.runnerHeartbeats.set(runner.runnerId,{signature,at:Date.now()});return result;
  }

  async leaseWork(capabilities=[]){const snapshot=await this.snapshot(),now=Date.now();return snapshot.jobs.some(j=>j.status==='queued'&&!(j.websiteRetry?.notBefore>now)&&(capabilities.length===0||capabilities.includes(j.stage)))||snapshot.jobs.some(j=>j.status==='running'&&j.lease&&Date.parse(j.lease.expiresAt)<=now);}
  async leaseNext(runnerId, capabilities = [], leaseSeconds = 120, {maxRunning} = {}) {
    if(maxRunning!==undefined&&(!Number.isInteger(maxRunning)||maxRunning<1||maxRunning>8))throw Error("Invalid global Runner concurrency");
    if(!await this.leaseWork(capabilities))return null;

    return this.transact((state) => {
      const now = Date.now();
      for (const job of state.jobs) {
        if (job.status === 'running' && job.lease && Date.parse(job.lease.expiresAt) <= now) {
          // An expired lease is not evidence that its process has exited.
          job.status = 'cancelling';
          job.cancelReason = '执行器租约过期，等待原执行器确认退出；不自动重复执行。';
        }
      }
      if(maxRunning!==undefined&&state.jobs.filter(j=>['running','cancelling'].includes(j.status)).length>=maxRunning)return null;
      const job = state.jobs.find((candidate) => candidate.status === 'queued' && !(candidate.websiteRetry?.notBefore>now) && !state.questions?.[candidate.questionId]?.withdrawnAt &&
        !state.jobs.some((other) => other.status === 'cancelling' && other.projectId === candidate.projectId) &&
        (capabilities.length === 0 || capabilities.includes(candidate.stage)));
      if (!job) return null;
      if(job.websiteRetry)delete job.websiteRetry.notBefore;
      job.status = 'running';
      job.lease = {
        ...(job.reportSupplements?.length?{reportRevision:job.reportSupplements.length}:{}),
        id: createId('LEASE'),
        runnerId,
        leasedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + leaseSeconds * 1000).toISOString(),
      };
      job.updatedAt = new Date().toISOString();
      // Older jobs may predate questionGeneration. Bind recovery to the live
      // question on the leased view only, never rewrite the historical job.
      const view=structuredClone(job),q=state.questions?.[job.questionId];
      if(q){
        view.reportGeneration=q.generation;
        if(q.withdrawnAt||q.archivedAt||q.closedAt||q.projectId!==job.projectId||q.chatId!==job.chatId||
          q.senderId!==job.senderId||q.profile!==(job.originProfile??job.agentProfile)||
          (job.questionGeneration??q.generation)!==q.generation)view.reportRecoveryDisabled=true;
      }
      return view;
    });
  }

  async appendEvent(jobId, event, completionRouting = {}, {compactProgress=false} = {}) {
    return this.transact((state) => {
      const job = requireJob(state, jobId);
      if(event.type==='completed'&&job.taskIntent==='analysis'&&!job.environmentAccess&&event.result)event={...event,result:enforceDocumentOutput(job,event.result)};
      if (event.leaseId && (job.lease?.id !== event.leaseId || job.lease?.runnerId !== event.runnerId)) {
        throw new Error('Stale or foreign Runner lease');
      }
      if (['cancelled', 'completed', 'failed', 'blocked', 'awaiting_approval', 'awaiting_clarification', 'awaiting_environment_approval'].includes(job.status)) {
        throw new Error('Task is already terminal');
      }
      const entry = { id: createId('EVT'), at: new Date().toISOString(), ...event };
      if(event.type==='completed'&&event.leaseId&&job.status==='running'&&job.taskIntent==='analysis'&&
         !job.environmentAccess&&!event.result?.browserLoginRequired&&!event.result?.executionFailure&&
         (job.reportSupplements?.length??0)>(job.lease?.reportRevision??0)&&
         (['ready','partial'].includes(event.result?.outcome)||event.result?.handoffGate?.passed===false)){
        const q=state.questions?.[job.questionId];
        if(q&&!q.closedAt&&!q.archivedAt&&!q.withdrawnAt&&state.jobs.findLast(j=>j.questionId===q.id)?.id===job.id){
          // Preserve registered drafts but never publish a result generated
          // under an earlier request. One fresh lease consumes all additions.
          if(event.result.exportFiles?.length)recordReportFiles(job,event.result.exportFiles,q.generation);
          const queued={id:entry.id,at:entry.at,type:'queued',phase:'report_supplement_review',
            revision:job.reportSupplements.length,message:'已收到追加要求，沿用原任务数据复核最新文件'};
          job.events.push(queued);
          job.status='queued';job.lease=null;job.result=null;job.updatedAt=entry.at;
          return {job:structuredClone(job),event:queued,nextJob:null};
        }
      }
      job.events.push(entry);
      if(event.type==='completed'&&event.processesExited===true&&event.leaseId
        &&event.result?.outcome==='blocked'&&event.result.executionFailure?.code==='TASK_WORKER_MEMORY'
        &&queueMemoryCheckpoint(state,job,entry.at)){
        return {job:structuredClone(job),event:{...entry,type:'queued'},nextJob:null};
      }
      if(event.type==='progress'&&event.phase==='prd_body_checkpoint'){
        const q=state.questions?.[job.questionId];
        if(q&&!q.withdrawnAt&&!q.archivedAt&&job.prd?.auto&&(job.questionGeneration??q.generation)===q.generation
          &&state.jobs.findLast(item=>item.questionId===q.id)?.id===job.id
          &&job.prd.exportRevision===job.prd.revision&&job.analysisSourceSnapshot?.cacheKey
          &&job.chatId===q.chatId&&job.projectId===q.projectId
          &&(job.prdBodyCheckpoint?.revision!==job.prd.revision||job.prdBodyCheckpoint?.generation!==q.generation)){
          job.prdBodyCheckpoint={revision:job.prd.revision,generation:q.generation,file:structuredClone(event.prdBody)};
        }
      }
      if (event.type === 'heartbeat' && job.lease) {
        job.lease.expiresAt = new Date(Date.now() + 120_000).toISOString();
      }
      if(event.type==='progress'&&event.sourceSnapshot?.policy==='isolated-environment-source-v1'){
        const snapshot=event.sourceSnapshot,env=job.sourceEnvironment??snapshot.environment;
        if(snapshot.environment!==env)throw new Error('源码快照与当前环境不一致');
        const previous=job.analysisSourceSnapshots?.[env]??job.analysisSourceSnapshot;
        if(previous&&JSON.stringify(previous)!==JSON.stringify(snapshot))throw new Error('本问题源码提交已经固定，不能替换');
        job.sourceEnvironment??=env;
        job.analysisSourceSnapshots??={};job.analysisSourceSnapshots[env]=structuredClone(snapshot);
        job.analysisSourceSnapshot=structuredClone(snapshot);job.analysisSourceQuestionId=job.questionId;
      }
      if(event.type==='progress'&&event.sourceContinuation){
        const c=event.sourceContinuation;if(c.questionId!==job.questionId||c.workspace!==job.analysisSourceSnapshot?.workspace||typeof c.threadId!=='string')throw new Error('源码历史接续身份不匹配');
        job.analysisContinuation=structuredClone(c);
      }
      if (event.type === 'cancelled') {
        if (job.status !== 'cancelling' || !event.leaseId || !event.processesExited) throw new Error('Cancellation requires process-exit acknowledgement');
        job.status = 'cancelled';
        job.lease = null;
      }
      if (event.type === 'completed' && job.status !== 'cancelling') {
        if (event.result?.outcome === 'partial' && job.environmentAccess) {
          const p = job.environmentAccess, e = event.result.environmentEvidence;
          if (job.taskIntent !== 'analysis' || !p.approvedBy || !p.startedAt
            || !job.events.some(x => x.type === 'environment_query_started' && x.scopeHash === p.scopeHash)
            || !e || e.environmentId !== p.environmentId || e.queryId !== p.queryId || e.scopeHash !== p.scopeHash
            || !Number.isFinite(Date.parse(e.readAt)) || Date.parse(e.readAt) < Date.parse(p.startedAt)
            || !Number.isInteger(e.rowCount) || e.rowCount < 0 || !/^[a-f0-9]{64}$/.test(e.resultHash ?? '')
            || !event.result.finalMessage) throw new Error('Invalid partial environment evidence');
        }
        if (event.result?.outcome === 'partial' && !job.environmentAccess && (job.taskIntent !== 'analysis'
          || event.result.sourceSyncBlocked || event.result.handoffGate?.passed !== true
          || !event.result.verifiedArtifacts?.length || !event.result.handoff?.risks?.length
          || !event.result.sourceSync?.repositories?.length)) throw new Error('Invalid partial analysis evidence');
        if(event.result?.exportFiles?.length)recordReportFiles(job,event.result.exportFiles,state.questions?.[job.questionId]?.generation);
        if(!job.environmentAccess&&job.unseenVisualInputIds?.length){job.consumedVisualInputs??=[];job.consumedVisualInputs.push({at:new Date().toISOString(),ids:[...job.unseenVisualInputIds],threadId:event.result?.threadId??null});delete job.unseenVisualInputIds;}
        recordReportReview(job,event.result);
        const retry=completionRouting.websiteTimeoutRetry;
        const question=state.questions?.[job.questionId];
        const sameReadScope=retry&&(retry.active?job.environmentAccess?.scopeHash===retry.scopeHash:
          !job.environmentAccess&&job.websiteTransientRead?.plan.scopeHash===retry.scopeHash&&
          job.websiteTransientRead.revision===job.prd?.revision&&job.websiteTransientRead.sourceEnvironment===job.sourceEnvironment);
        if(sameReadScope&&question&&!question.withdrawnAt&&!question.archivedAt&&!question.closedAt&&!question.prd?.closed){
          const key=retry.plan.environmentId+' '+retry.failure.method+' '+retry.failure.path;
          const same=job.websiteRetry?.key===key&&job.websiteRetry?.revision===job.prd?.revision;
          const attempt=(same?job.websiteRetry.attempt:0)+1;
          const notBefore=Date.now()+Math.min(300_000,30_000*2**Math.min(attempt-1,4));
          const note=`已保存当前结果。原只读请求返回 HTTP ${retry.failure.status}，到达重试时间后接续同一任务和网页范围。无需补充已确认的业务口径。`;
          job.context=compactContext([...job.context,{stage:job.stage,kind:'website_timeout_checkpoint',
            result:{...structuredClone(event.result),nextEnvironmentQuery:null}}]);
          job.environmentAccess=structuredClone(retry.plan);
          job.websiteRetry={key,attempt,notBefore,revision:job.prd?.revision};
          delete job.websiteTransientRead;
          delete job.browserCheckpoint;
          delete job.browserResumeClaim;
          delete job.modelCheckpoint;
          delete job.modelRecovery;
          job.status='queued';job.lease=null;job.updatedAt=entry.at;
          job.result={outcome:'partial',summary:note,finalMessage:note,websiteTimeoutWaiting:true};
          job.events.push({id:createId('EVT'),type:'website_timeout_retry_queued',at:entry.at,
            environmentId:retry.plan.environmentId,status:retry.failure.status,notBefore:new Date(notBefore).toISOString()});
          return {job:structuredClone(job),event:{...entry,type:'queued'},nextJob:null};
        }
        delete job.websiteTransientRead;
        delete job.websiteRetry;
        if(!event.result?.modelCapacityWaiting){delete job.modelCheckpoint;delete job.modelRecovery;}
        job.result = event.result ?? null;
        if(job.result?.prdDesignReview){
          const current=state.questions?.[job.questionId];
          if(current?.prd&&job.prd?.revision===job.result.prdDesignReview.revision
              &&(job.questionGeneration??current.generation)===current.generation){
            job.result.prdDesignReview.generation=current.generation;
          }else delete job.result.prdDesignReview;
        }
        job.status = event.result?.outcome === 'blocked' ? 'blocked' : needsClarification(job, event.result)
          ? 'awaiting_clarification'
          : nextStage(job.workflow, job.stage) ? 'awaiting_approval' : 'completed';
        job.lease = null;
      }
      if (event.type === 'failed' && job.status !== 'cancelling') {
        job.result = event.result ?? { error: event.message ?? 'Runner failed' };
        job.status = 'failed';
        job.lease = null;
      }
      if (event.type === 'failed' && job.status === 'cancelling') job.cancellationError = '执行器无法确认停止，已暂停领取新任务，请管理员检查本机进程。';
      job.updatedAt = new Date().toISOString();
      let nextJob = null;
      if (event.type === 'completed' && job.status === 'awaiting_clarification'
        && job.taskIntent === 'analysis' && ['developer', 'owner_report'].includes(job.stage) && job.questionId && !job.environmentAccess
        && event.result?.environmentQuery && completionRouting.environmentPlan && completionRouting.agentProfile) {
        nextJob = makeNextJob(job, 'developer', completionRouting, job.updatedAt);
        Object.assign(nextJob, { workflow: 'single_developer', status: completionRouting.environmentPlan.approvalRequired ? 'awaiting_environment_approval' : 'queued',
          environmentAccess: completionRouting.environmentPlan,
          delegation: { fromStage: 'developer', toStage: 'developer', reason: completionRouting.environmentPlan.approvalRequired ? '源码排查需要环境证据，等待负责人批准具体查询范围' : '源码排查需要环境证据，已按只读策略自动继续' } });
        job.status = 'completed'; job.nextJobId = nextJob.id;
        job.events.push({ id: createId('EVT'), at: job.updatedAt, type: 'environment_approval_requested', nextJobId: nextJob.id });
        state.jobs.push(nextJob); job.context = [];
      }
      // Queue a same-question enrollment conversation atomically with source completion.
      if(event.type==='completed'&&job.status==='awaiting_clarification'&&job.taskIntent==='analysis'
        &&job.questionId&&!job.environmentAccess&&event.result?.environmentSetup&&completionRouting.setupInvestigation){
        const q=state.questions?.[job.questionId];
        const root=(state.conversations??[]).find(t=>t.id===q?.rootTurnId);
        if(q&&root&&q.chatId===job.chatId&&q.projectId===job.projectId){
          const id=createId('CHAT');
          const turn={...structuredClone(root),id,questionId:job.questionId,senderId:job.senderId,profile:job.originProfile,
            content:job.originalQuestion??job.instruction,status:'decided',createdAt:job.updatedAt,
            completedAt:undefined,response:undefined,responseIds:[],sentParts:0,outcome:null,actionError:null,aiFailed:false,retryAt:null,
            setupPending:true,setupSourceJobId:job.id,resumeMissionId:job.missionId,resumeAttachments:structuredClone(job.attachments),
            investigationContext:[...structuredClone(job.context),{stage:job.stage,result:structuredClone(job.result)}],
            decision:{action:'request_environment_setup',intent:'analysis',projectId:job.projectId,jobId:null,
              instruction:job.originalQuestion??job.instruction,reply:'调查证据已保留，正在为原问题补齐环境接入；无需重述需求。',
              attachmentIds:[],requiresSourceInspection:false,environmentQuery:null,
              environmentSetup:structuredClone(event.result.environmentSetup),sourceEnvironment:job.sourceEnvironment??null}};
          state.conversations.push(turn);q.latestTurnId=id;q.generation++;
          job.status='completed';job.setupTurnId=id;
          job.events.push({id:createId('EVT'),at:job.updatedAt,type:'investigation_setup_requested',turnId:id});
        }
      }
      // Repair an invalid plan in source analysis; no environment request is executed here.
      if(event.type==='completed' && completionRouting.repairQuery && event.result?.queryRejection?.retry
        && job.taskIntent==='analysis' && !job.environmentAccess && job.questionId
        && ['awaiting_clarification','awaiting_approval','completed'].includes(job.status) && completionRouting.agentProfile){
        job.status='completed';
        nextJob=makeNextJob(job,'developer',completionRouting,job.updatedAt);
        delete nextJob.environmentAccess;
        Object.assign(nextJob,{workflow:'analysis_review',instruction:job.originalQuestion??job.instruction,
          delegation:{fromStage:job.stage,toStage:'developer',reason:'修正查询申请参数，保留原目标与既有证据'}});
        job.nextJobId=nextJob.id;
        job.events.push({id:createId('EVT'),at:job.updatedAt,type:'query_plan_repair_requested',code:event.result.queryRejection.code,nextJobId:nextJob.id});
        state.jobs.push(nextJob); job.context = [];
      }
      // Runtime evidence returns to source investigation on the same question, without
      // carrying an environment grant into the source worker or dispatching a write job.
      if (event.type === 'completed' && job.status === 'completed' && job.taskIntent === 'analysis'
        && job.environmentAccess && job.questionId && ['partial', 'ready'].includes(event.result?.outcome)
        && completionRouting.resumeInvestigation && completionRouting.agentRole === 'developer'
        && completionRouting.agentProfile) {
        nextJob = makeNextJob(job, 'developer', completionRouting, job.updatedAt);
        delete nextJob.environmentAccess;
        Object.assign(nextJob, { workflow: 'analysis_review', sourceEnvironment: completionRouting.sourceEnvironment ?? job.sourceEnvironment ?? job.environmentAccess.tier,
          instruction: job.originalQuestion ?? job.instruction,
          delegation: { fromStage: job.stage, toStage: 'developer', reason: '结合环境证据继续调查原问题，按缺口选择下一步工具' } });
        job.nextJobId = nextJob.id;
        job.events.push({ id: createId('EVT'), at: job.updatedAt, type: 'investigation_resumed', nextJobId: nextJob.id });
        state.jobs.push(nextJob); job.context = [];
      }
      // Reopen unresolved source findings under the original question, never with an environment grant.
      if (event.type === 'completed' && job.status === 'completed' && job.taskIntent === 'analysis'
        && job.questionId && !job.environmentAccess && job.stage === 'owner_report'
        && event.result?.outcome === 'partial' && completionRouting.reviewInvestigation && !job.convergenceFinal
        && completionRouting.agentRole === 'developer' && completionRouting.agentProfile) {
        const decision = reviewDecision(job, event.result);
        if (decision.continue) {
          nextJob = makeNextJob(job, 'developer', completionRouting, job.updatedAt);
          delete nextJob.environmentAccess;
          Object.assign(nextJob, { workflow: 'analysis_review', instruction: job.originalQuestion ?? job.instruction,
            delegation: { fromStage: 'owner_report', toStage: 'developer', reason: '原问题仍有未核实目标，自动自查并继续调查' } });
          job.nextJobId = nextJob.id;
          job.events.push({ id: createId('EVT'), at: job.updatedAt, type: 'investigation_self_review', nextJobId: nextJob.id });
          state.jobs.push(nextJob); job.context = [];
        } else {
          job.result = { ...job.result, investigationPause: decision.reason,
            summary: `${decision.reason} ${job.result.summary ?? ''}`.slice(0, 1200) };
        }
      }
      // Only this explicitly read-only edge may bypass the human delivery gate.
      // Persist completion and successor together; duplicate/late leases are rejected above.
      if (event.type === 'completed' && job.status === 'awaiting_approval'
        && job.taskIntent === 'analysis' && job.workflow === 'analysis_review' && job.stage === 'developer'
        && ['ready', 'partial'].includes(event.result?.outcome) && completionRouting.agentRole === 'owner_report'
        && completionRouting.agentProfile) {
        nextJob = makeNextJob(job, 'owner_report', completionRouting, job.updatedAt);
        if (completionRouting.convergenceFinal) Object.assign(nextJob, { workflow:'owner_report', convergenceFinal:true,
          instruction:`${job.originalQuestion ?? job.instruction}\n\n这是自动调查的最终汇总轮次：基于已有证据直接回答原问题，清楚区分确定结论与剩余缺口；不要再发起环境、网页或源码子任务。` });
        job.status = 'completed';
        job.nextJobId = nextJob.id;
        job.events.push({ id: createId('EVT'), at: job.updatedAt, type: 'analysis_handoff', nextJobId: nextJob.id });
        state.jobs.push(nextJob); job.context = [];
      }
      captureRecoveryEvent(state,job,this.receptionPolicy,entry);
      if (compactProgress && canAcknowledgeProgress(event)) {
        // Select before structuredClone: reading job.events here materializes
        // every nested draft in a long investigation on every five-second tick.
        const {id,status,questionId,chatId,replyToMessageId,visibility,agentProfile,stage}=job;
        return {job:{id,status,questionId,chatId,replyToMessageId,visibility,agentProfile,stage},event:entry,nextJob:null};
      }
      return { job: structuredClone(job), event: entry, nextJob: nextJob ? structuredClone(nextJob) : null };
    });
  }

  async approve(jobId, approverId, routing = {}, effectKey = null, guard = () => {}) {
    return this.transactEffect(effectKey, (state) => {
      const job = requireJob(state, jobId);
      guard(state, job);
      if (job.status !== 'awaiting_approval') throw new Error(`Job ${jobId} is not awaiting approval`);
      const stage = nextStage(job.workflow, job.stage);
      if (!stage) throw new Error(`Job ${jobId} has no next stage`);
      const now = new Date().toISOString();
      job.status = 'completed';
      job.approvedBy = approverId ?? 'unknown';
      job.approvedAt = now;
      job.updatedAt = now;
      const nextJob = {
        ...structuredClone(job),
        id: createId('JOB'),
        sourceMessageId: null,
        replyToMessageId: job.replyToMessageId,
        stage,
        agentRole: routing.agentRole ?? stage,
        agentProfile: routing.agentProfile ?? null,
        context: compactContext([...job.context, { stage: job.stage, result: job.result }]),
        attachmentRefs: [],
        attachments: job.attachments,
        status: 'queued',
        lease: null,
        events: [],
        result: null,
        approvedBy: undefined,
        approvedAt: undefined,
        createdAt: now,
        updatedAt: now,
      };
      state.jobs.push(nextJob); job.context = [];
      return { job: structuredClone(job), nextJob: structuredClone(nextJob) };
    });
  }

  async resumeClarification(jobId, input, effectKey = null, guard = () => {}) {
    return this.transactEffect(effectKey, (state) => {
      const job = requireJob(state, jobId);
      guard(state, job);
      if (job.status !== 'awaiting_clarification') {
        throw new Error(`Job ${jobId} is not awaiting clarification`);
      }
      if(job.result?.environmentConflict&&!input.sourceEnvironment)throw Error('请先确认本次运行环境，不能绕过环境澄清继续任务');
      if(input.sourceEnvironment&&(!job.result?.environmentConflict||job.taskIntent!=='analysis'))throw Error('环境更正必须关联原任务的环境澄清');
      const now = new Date().toISOString();
      if(input.sourceEnvironment&&input.sourceEnvironment!==job.sourceEnvironment){
        const old=job.sourceEnvironment;
        job.environmentClarificationHistory??=[];
        job.environmentClarificationHistory.push({at:now,sourceEnvironment:old,context:structuredClone(job.context),result:structuredClone(job.result),reportFiles:structuredClone(job.reportFiles??[]),reportReviews:structuredClone(job.reportReviews??[])});
        job.analysisSourceSnapshots??={};if(job.analysisSourceSnapshot)job.analysisSourceSnapshots[old]=job.analysisSourceSnapshot;
        job.analysisContinuations??={};if(job.analysisContinuation)job.analysisContinuations[old]=job.analysisContinuation;
        job.sourceEnvironment=input.sourceEnvironment;
        delete job.analysisSourceSnapshot;delete job.analysisContinuation;delete job.environmentAccess;
        job.context=[];job.reportFiles=[];job.reportReviews=[];delete job.reportPartialDeliverySet;
        delete job.investigationProgress;delete job.continuousQueryKeys;delete job.continuousRejectedCount;
      }
      if(input.sourceEnvironment)job.currentQuestion=`${job.currentQuestion??job.originalQuestion??''}\n\n后续补充：${input.environmentConfirmation??input.instruction}`;
      job.context = compactContext([...job.context, { stage: job.stage, result: job.result, kind: 'clarification_requested' }]);
      if(input.definitionStatement&&input.senderId){
        job.definitionStatements??=[];
        job.definitionStatements.push({id:createId('DS'),at:now,senderId:input.senderId,content:String(input.definitionStatement)});
      }
      job.instruction = `${job.instruction}\n\n用户补充信息：${input.instruction}`.trim();
      job.attachments.push(...(input.attachments ?? []).filter((item) => !job.attachments.some((old) => old.id === item.id)));
      job.sourceInstructionMessageId = input.sourceMessageId ?? job.sourceInstructionMessageId ?? null;
      job.replyToMessageId = input.replyToMessageId ?? input.sourceMessageId ?? job.replyToMessageId;
      job.lastActorId = input.senderId ?? job.lastActorId ?? null;
      job.status = 'queued';
      job.result = null;
      job.lease = null;
      job.events.push({ id: createId('EVT'), at: now, type: 'clarification_received', message: input.instruction });
      job.updatedAt = now;
      if (input.sourceMessageId) state.processedMessages[input.sourceMessageId] = job.id;
      return structuredClone(job);
    });
  }

  async cancel(jobId, senderId, effectKey, guard = () => {}) {
    return this.transactEffect(effectKey, (state) => {
      const job = requireJob(state, jobId);
      guard(state, job);
      if (!['running', 'queued', 'awaiting_instruction', 'awaiting_clarification', 'awaiting_approval', 'awaiting_environment_approval'].includes(job.status)) {
        throw new Error('当前任务已结束或正在停止，不能重复取消。');
      }
      job.status = job.status === 'running' ? 'cancelling' : 'cancelled';
      job.updatedAt = new Date().toISOString();
      job.events.push({ type: job.status === 'cancelling' ? 'cancel_requested' : 'cancelled', by: senderId, at: job.updatedAt });
      return structuredClone(job);
    });
  }
}

function makeNextJob(job, stage, routing, now) {
  return { ...structuredClone(job), id: createId('JOB'), sourceMessageId: null,
    stage, agentRole: stage, agentProfile: routing.agentProfile,
    delegation: { fromStage: job.stage, toStage: stage, reason: '只读分析完成，交给项目负责人汇总' },
    context: compactContext([...job.context, { stage: job.stage, result: job.result }]),
    status: 'queued', lease: null, events: [], result: null, notificationIds: [],
    nextJobId: undefined, approvedBy: undefined, approvedAt: undefined,
    createdAt: now, updatedAt: now };
}

function needsClarification(job, result) {
  if (result?.outcome) return result.outcome === 'needs_clarification';
  if (job.stage !== 'owner_intake') return false;
  const finalMessage = String(result?.finalMessage ?? result?.message ?? '');
  return /\[NEEDS_CLARIFICATION\]|待需求澄清|暂不可进入(?:需求设计|开发)|(?:事实|信息|需求).{0,16}(?:不足|不完整).{0,24}(?:补充|停止|无法)/i.test(finalMessage);
}

function requireJob(state, id) {
  const job = state.jobs.find((candidate) => candidate.id === id);
  if (!job) throw new Error(`Unknown job: ${id}`);
  return job;
}

function requireActiveLease(job, identity) {
  if (job.status !== 'running' || job.lease?.id !== identity.leaseId || job.lease?.runnerId !== identity.runnerId
    || !(Date.parse(job.lease?.expiresAt) > Date.now())) throw new Error('任务执行租约已失效');
}

export function createJobRecord(state, input) {
  if (input.sourceMessageId && state.processedMessages[input.sourceMessageId]) {
    const existing = state.jobs.find((job) => job.id === state.processedMessages[input.sourceMessageId]);
    return { job: existing, duplicate: true };
  }
  // A same-question supplement adds execution context; it cannot replace the root request.
  const question = input.questionId && state.questions?.[input.questionId];
  if(question?.withdrawnAt)throw Error('原提问已撤回，不再创建任务');
  if (input.taskIntent === 'analysis' && question && question.projectId === input.projectId && question.chatId === input.chatId) {
    const root = (state.conversations ?? []).find(t => t.id === question.rootTurnId);
    const prior = state.jobs.filter(j => j.questionId === question.id && j.projectId === input.projectId && j.chatId === input.chatId && j.taskIntent === 'analysis');
    const original = prior[0]?.originalQuestion ?? input.originalQuestion ?? root?.content;
    const context = questionEvidence(prior, input.context ?? []);
    const attachments = [...new Map([...prior.flatMap(j=>j.attachments??[]), ...(input.attachments??[])].map(a=>[a.id,a])).values()];
    input = {...input,...((prior[0]?.currentQuestion??input.currentQuestion)?{currentQuestion:prior[0]?.currentQuestion??input.currentQuestion}:{}), ...(original ? {originalQuestion:original} : {}), context, attachments,
      ...(prior[0] ? {missionId:prior[0].missionId} : {})};
  }
  const now = new Date().toISOString();
  const job = {
    id: createId('JOB'),
    ...(input.visibility==='requester'?{visibility:'requester'}:{}),
    ...(input.questionId ? { questionId: input.questionId } : {}),
    ...(input.prd ? { prd: structuredClone(input.prd) } : {}),
    ...(input.connectionSourceDiscovery ? {connectionSourceDiscovery:structuredClone(input.connectionSourceDiscovery)} : {}),
    ...(input.connectionEnrollmentPending ? {connectionEnrollmentPending:true} : {}),
    ...(input.environmentAccess ? { environmentAccess: structuredClone(input.environmentAccess) } : {}),
    ...(input.continuousInvestigation ? { continuousInvestigation: true, ...(input.taskIntent==='analysis'?{availableSourceReviewPolicy:'preserve-and-review-v1'}:{}) } : {}),
    missionId: input.missionId ?? createId('MISSION'),
    tabularDelivery:requiresTabularFile(input),...(input.inquiryCoordination?{inquiryCoordination:structuredClone(input.inquiryCoordination)}:{}),
    projectId: input.projectId,
    projectName: input.projectName ?? input.projectId,
    chatId: input.chatId ?? null,
    sourceMessageId: input.sourceMessageId ?? null,
    replyToMessageId: input.replyToMessageId ?? input.sourceMessageId ?? null,
    originMessageId: input.originMessageId ?? input.replyToMessageId ?? input.sourceMessageId ?? null,
    senderId: input.senderId ?? null,
    ...(input.botInquiry?{botInquiry:structuredClone(input.botInquiry)}:{}),
    agentRole: input.agentRole ?? input.stage ?? null,
    agentProfile: input.agentProfile ?? null,
    requestedAgentRole: input.requestedAgentRole ?? input.agentRole ?? input.stage ?? null,
    requestedAgentProfile: input.requestedAgentProfile ?? input.agentProfile ?? null,
    delegation: input.delegation ?? null,
    workflow: input.workflow,
    stage: input.stage,
    instruction: input.instruction,
    originalQuestion: input.originalQuestion ?? input.instruction,
    ...(input.currentQuestion?{currentQuestion:input.currentQuestion}:{}),
    taskIntent: input.taskIntent ?? 'implementation',
    ...(input.taskIntent === 'analysis' ? { questionScopePolicy: 'original-question-v1' } : {}),
    ...(input.sourceEnvironment ? { sourceEnvironment: input.sourceEnvironment } : {}),
    ...(input.documentOnly === true ? { documentOnly: true } : {}),
    originProfile: input.originProfile ?? input.requestedAgentProfile ?? input.agentProfile ?? null,
    originChatType: input.originChatType ?? null,
    context: input.context ?? [],
    attachmentRefs: input.attachmentRefs ?? [],
    attachments: input.attachments ?? [],
    status: input.status ?? 'queued',
    lease: null,
    events: [],
    result: null,
    createdAt: now,
    updatedAt: now,
  };
  state.jobs.push(job);
  if (input.sourceMessageId) state.processedMessages[input.sourceMessageId] = job.id;
  return { job, duplicate: false };
}
