import {productionReadStatus} from '../shared/production-read-slots.js';
import {reportScreenshotMode,saveReportFigure} from '../shared/report-figures.js';
import {readFile} from 'node:fs/promises';
import { createBotInquiries } from './bot-inquiries.js';
import { applicationActor, appId } from '../shared/app-inquiry-scope.js';
import { BotReadPilot, validateBotReadPilot } from './bot-read-pilot.js';
import { MeetingPilot, loadMeetingPilot, meetingSettingsForAssistants } from './meeting-pilot.js';
import { screenshotAvailable } from '../shared/browser-tool-input.js';
import { PrdWorkspace, loadPrdWorkspace } from './prd-workspace.js';
import {RemoteLoginQr} from './remote-login-qr.js';
import{DeliveryMaintenance}from'./delivery-maintenance.js';
import{deliveryAttention,resumeDelivery}from'../shared/delivery-retry.js';
import {WithdrawalWatcher} from './withdrawals.js';
import {MemoryAdmission} from '../shared/memory-admission.js';
import {getHeapStatistics} from 'node:v8';
import {stateView,questionStateView} from '../shared/state-view.js';
import {ReceptionService} from './reception.js';
import {createRelayService} from './relay-service.js';
import {loadReceptionPolicy,receptionSensitive} from '../shared/reception-policy.js';
import {cloudSheetTarget,readCloudSheet,CloudSheetError,registerCloudSheetInput,registerCloudDocumentInput,restoreCloudSheetInput,taskCloudSheet} from '../shared/feishu-cloud-sheet.js';
import {LongInvestigationNotices} from './long-investigation-notices.js';
import {SuccessStickers} from './success-stickers.js';
import{assertTaskReadScope,loadIntegrationProjects,planTaskRead}from '../shared/integration-peers.js';
import {pollModelCapacity}from './model-capacity-recovery.js';
import {requestedSourceEnvironments} from '../shared/source-comparison.js';
import {authorizeWebsiteRequest} from './website-authorization.js';
import {websiteTimeoutRecoveryPlan} from '../shared/website-timeout-recovery.js';
import {assertSourceRuntimeTier,sourceEnvironmentForTier,sourceRuntimeTier} from '../shared/source-environments.js';
import {HistoryRetention} from './retention.js';
import {BackupMaintenance} from './maintenance-backups.js';
import { resolveProjectId, routeAgent } from '../shared/project-scope.js';
import {ControlReceipts,CONTROL_PROTOCOL,criticalControl,controlDigest,validRequestId} from '../shared/control-receipts.js';
import {canAcknowledgeProgress,compactProgressVersion,isStoredDisplay} from '../shared/progress-events.js';
import {ContactChannels} from './contact-channels.js';
import {isPrivate,cardDestination} from './private-cards.js';
import {ContactDirectory} from './contact-directory.js';
import {WebsiteEvidenceDelivery,savePrdDesignReference} from './website-evidence.js';
import {BrowserInputError} from '../shared/browser-tool-input.js';
import {recoverWebsiteToolLogin} from './website-credentials.js';
import {ReportDelivery} from './report-delivery.js';
import {SequenceDocumentDelivery,narrativeDocumentArtifact} from './sequence-document.js';
import {validateReportFiles} from '../shared/report-files.js';
import { TeamKnowledgeService } from './team-knowledge.js';
import { queryRejection } from '../shared/query-repair.js';
import { enrollmentTarget } from './environment-enrollment.js';
import { SharedChromeBrowser } from './shared-chrome-browser.js';
import { WebsiteBrowser, routePrdWebsiteBrowser } from './website-browser.js';
import { prepareWebsiteQuery } from './website-query.js';
import { EnrollmentCredentialService } from './enrollment-credentials.js';
import { WebsiteCredentialService } from './website-credentials.js';
import { loadEnvironments, planQuery, verifyApprovedPlan, verifyCompletedPlan } from '../shared/environment-access.js';
import { publishQuestion, questionJob, questionView } from './questions.js';
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { controlConfig, loadAgents, loadProjects, saveProjects } from './config.js';
import { FeishuClient, parseFeishuMessage } from './feishu.js';
import { LarkCliFeishuClient } from './lark-cli.js';
import { JsonStore } from '../shared/store.js';
import { environmentContinuation } from '../shared/investigation-review.js';
import { nextStage, routeInstruction, routeInstructionForStage, stageLabel } from '../shared/protocol.js';

import { loadConversationSettings } from './conversation-settings.js';
import { loadMemorySettings } from './memory.js';
import { ConversationService, splitReply, responseMessageId } from './conversations.js';
import { LiveCards } from './live-cards.js';
import { ReplyAddressing, addressCard } from './reply-addressing.js';
import { jobCard, resultSummary } from './message-cards.js';
import { CheckinQueue, publishCheckinCard } from './checkin.js';
import { handleCardAction } from './card-actions.js';
import { jobTerminalMention, failureNotice } from './requester-mention.js';
import {usageWorkbook} from './admin-usage-export.js';
import { adminCheckins, adminUsage, AdminUsageDirectory } from './admin-usage.js';
import { adminOverview, adminRecordDetail, adminRecords } from './admin-view.js';
import { runtimeModelChoices, CODEX_REASONING_EFFORTS, loadCodexRuntimeSettings, saveCodexRuntimeSettings } from '../shared/codex-runtime.js';

const adminDirectory = fileURLToPath(new URL('./admin/', import.meta.url));

export async function createControlPlane(overrides = {}) {
  const config = controlConfig(overrides);
  await loadEnvironments();
  const projects = overrides.projects ?? await loadProjects(config.projectsFile);
  const agents = overrides.agents ?? await loadAgents(config.agentsFile);
  const store = new JsonStore(config.storeFile);
  store.integrationProjectsFile=config.projectsFile;
  await store.reconcileLegacyResults();
  await store.reconcileInvestigationState(agents.agents?.owner_intake?.profile ?? null);
  await store.reconcileReadOnlyApprovals();
  const feishu = overrides.feishuClient ?? (config.feishu.transport === 'lark-cli'
    ? new LarkCliFeishuClient({ ...config.feishu, dataDir: config.dataDir })
    : new FeishuClient({ ...config.feishu, dataDir: config.dataDir }));

  const authorizeBrowser = (initial,waiting,request)=>authorizeWebsiteRequest({store,projects,projectsFile:config.projectsFile},initial,waiting,request);
  const browserMode = process.env.AGENTOS_BROWSER_MODE ?? (process.platform === 'darwin' ? 'shared-chrome' : 'isolated');
  if (!['shared-chrome','isolated'].includes(browserMode)) throw new Error('Invalid AGENTOS_BROWSER_MODE');
  const isolated = new WebsiteBrowser(config.dataDir,undefined,authorizeBrowser);
  const context = { config, projects, agents, store, feishu, adminSessionToken: randomBytes(32).toString('base64url'),
    websiteBrowser: overrides.websiteBrowser ?? (browserMode === 'shared-chrome' ? routePrdWebsiteBrowser(new SharedChromeBrowser(authorizeBrowser),isolated) : isolated) };
  if(process.env.AGENTOS_BOT_READ_PILOT_FILE){
    if(config.feishu.transport!=='lark-cli')throw new Error('机器人只读试点需要飞书CLI');
    const pilot=validateBotReadPilot(JSON.parse(await readFile(process.env.AGENTOS_BOT_READ_PILOT_FILE,'utf8')),{agents,projects});
    context.botReadPilot=new BotReadPilot(pilot,{dataDir:config.dataDir,feishu,
      claim:id=>context.botInquiries?.claimPilot(pilot.chatId,id)??true});
  }
  context.runnerConcurrency=overrides.runnerConcurrency??Number(process.env.AGENTOS_RUNNER_CONCURRENCY??3);
  if(!Number.isInteger(context.runnerConcurrency)||context.runnerConcurrency<1||context.runnerConcurrency>8)throw Error('Invalid global Runner concurrency');
  context.memoryAdmission=overrides.memoryAdmission??new MemoryAdmission(process.env.AGENTOS_MEMORY_ADMISSION_MIB?{treeBudgetMiB:Number(process.env.AGENTOS_MEMORY_ADMISSION_MIB)}:{});
  context.controlReceipts=new ControlReceipts(store);
  context.contacts = overrides.contactService ?? new ContactDirectory(context, { file: config.contactsFile });
  context.knowledge = overrides.knowledgeService ?? new TeamKnowledgeService(context, { file: config.knowledgeFile });
  context.enrollmentCredentials = overrides.enrollmentCredentials ?? new EnrollmentCredentialService(context);
  context.remoteLoginQr = overrides.remoteLoginQr ?? new RemoteLoginQr(context);
  context.websiteCredentials = overrides.websiteCredentials ?? new WebsiteCredentialService(context);
  context.contactChannels=overrides.contactChannels??new ContactChannels(context,{file:config.contactChannelsFile});
  const cards = new LiveCards(store, feishu, {authorizeDestination:(d,e)=>context.contactChannels.verifyDestination(d,e)});
  context.cards = cards;
  context.replyAddressing = new ReplyAddressing(context);
  context.adminUsageDirectory = new AdminUsageDirectory(context);
  context.checkinQueue = new CheckinQueue(context);
  context.deliveryMaintenance=new DeliveryMaintenance(context);context.longNotices=new LongInvestigationNotices(context);context.successStickers=new SuccessStickers(context);context.reports=new ReportDelivery(context);context.websiteEvidence=new WebsiteEvidenceDelivery(context);cards.afterRetry=async state=>{await context.reports.retry(state);await context.websiteEvidence.retry();await context.successStickers.retry();};
  context.notifyJobEvent = (result) => notifyJobEvent(context, result);
  if (cards.enabled) await upgradeLegacyJobCards(store);
  const conversationSettings={...await loadConversationSettings(config.conversationFile),...overrides.conversationOptions};
  const conversations = new ConversationService(context, {memorySettings:await loadMemorySettings(config.memoryFile),...conversationSettings,decide:overrides.conversationResponder});
  context.conversations = conversations;
  try {context.botInquiries=await createBotInquiries(context,conversationSettings,overrides.botInquiriesFile);}
  catch {context.botInquiryConfigError=true;console.error('[bot-inquiries] 应用提问已停用，请核对本机范围、群扫描和问题卡片配置');}
  context.prd = new PrdWorkspace(context, overrides.prdSettings ?? await loadPrdWorkspace(config), overrides.prdDependencies);
  const meetingSettings = await loadMeetingPilot(config);
  const sequenceOrigin=process.env.AGENTOS_SEQUENCE_DOCUMENT_ORIGIN??meetingSettings?.documentOrigin;
  if(config.feishu.transport==='lark-cli'&&sequenceOrigin)
    context.sequenceDocuments=new SequenceDocumentDelivery(context,sequenceOrigin,publishQuestion);
  if (meetingSettings) {
    if (!context.prd.chatIds.has(meetingSettings.chatId)) throw Error('Meeting pilot requires an existing PRD group');
    const pilots = new Map(meetingSettingsForAssistants(context, meetingSettings)
      .map(settings => [settings.profile, new MeetingPilot(context, settings)]));
    if (!pilots.size) throw Error('Meeting pilot requires at least one group-bound system assistant');
    await Promise.all([...pilots.values()].map(pilot => pilot.ready));
    context.meetings = {
      profiles: [...pilots.keys()],
      handle: (event, options) => pilots.get(event.agent_profile)?.handle(event, options),
      start: () => { for (const pilot of pilots.values()) pilot.start(); },
      close: () => Promise.allSettled([...pilots.values()].map(pilot => pilot.close())),
    };
  }
  context.withdrawals=new WithdrawalWatcher(context);
  const receptionPolicy=await loadReceptionPolicy(config.receptionFile);store.receptionPolicy=receptionPolicy;context.reception=new ReceptionService(context,receptionPolicy,overrides.receptionOptions);
  context.retention = new HistoryRetention(context);
  context.backupMaintenance = new BackupMaintenance(context);
  // A disabled or misconfigured relay must never take down normal bots.
  try{context.groupRelay=await createRelayService(context,overrides.relayAdapters);}
  catch{context.relayConfigError=true;console.error('[group-relay] 已隔离，检查本机群答疑配置、身份和存储');}
  const server = http.createServer(async (request, response) => {
    try {
      if(!await durableControl(context,request,response))await route({ ...context, request, response });
    } catch (error) {
      console.error('[control-plane]', error);
      if (!response.headersSent) json(response, error.statusCode ?? 500, { ok: false, error: error.message,...((error instanceof BrowserInputError||error instanceof CloudSheetError)?{code:error.code}:{}) });
      else response.destroy();
    }
  });

  server.once('listening', () => {
    context.memoryAdmission.start?.();
    context.groupRelay?.start();
    context.withdrawals.start();context.deliveryMaintenance.start();context.checkinQueue.start();
    context.capacityRecoveryStopped=false;
    context.capacityRecoveryTimer=setInterval(()=>pollModelCapacity(context).catch(()=>console.error('[capacity-recovery] recovery deferred')),1000);context.capacityRecoveryTimer.unref();
    context.retention.start();context.backupMaintenance.start();
    cards.start();context.longNotices.start();context.reception.start();
    context.websiteEvidence.retry().catch(()=>console.error('[website-evidence] recovery unavailable'));
    context.prd.publisher.start();
    context.meetings?.start();
    context.prd.resumeDraftImports().catch(() => console.error('[prd] Draft intake recovery failed'));
    context.prd.refreshOpenForms().catch(() => console.error('[prd] Card form refresh failed'));
    context.reports.recover().catch(()=>console.error('[report] recovery unavailable'));
    context.sequenceDocuments?.recover().catch(()=>console.error('[sequence-document] recovery unavailable'));
    repairStaleTerminalQuestionCards(context).catch((error) => console.error('[card-repair]', error.message));
    context.knowledge.recover().catch(() => console.error('[knowledge] recovery unavailable'));
    conversations.start().catch((error) => console.error('[conversation-start]', error.message));
  });
  server.once('close', () => {
    void context.groupRelay?.close().catch(()=>console.error('[group-relay] 退出未完成'));
    context.botReadPilot?.stop();
    context.botInquiries?.stop();
    context.memoryAdmission.stop?.();
    context.capacityRecoveryStopped=true;clearInterval(context.capacityRecoveryTimer);
    void Promise.allSettled([context.withdrawals.close(),context.deliveryMaintenance.close(),context.checkinQueue.close(),context.reception.close(),context.longNotices.close(),context.retention.stop(),context.backupMaintenance.stop(), conversations.stop(), cards.stop(), context.reports.close(),context.prd.publisher.close(),context.meetings?.close(),context.successStickers.close(),context.websiteEvidence.close(), context.remoteLoginQr.close(), context.websiteBrowser.close()]).then(()=>context.knowledge.close());
  });
  return { server, config, projects, agents, store, conversations, cards, reception:context.reception, successStickers:context.successStickers,botReadPilot:context.botReadPilot,botInquiries:context.botInquiries,groupRelay:context.groupRelay };
}

// Historical event arrays can span many hours of progress. A read-only scan
// finds owned legacy cards without constructing a writable draft per event.
// Recheck the current attempt and owner inside the serialized transaction.
async function upgradeLegacyJobCards(store) {
  const eligible = card => card?.messageId && card.actionsVersion !== 2;
  const legacyCard = (state,job) => {
    const attempt = job.events.findLast(e=>e.type==='started')?.id ?? 'first';
    const card = state.cardMessages?.[`job:${job.id}:${attempt}`];
    if (eligible(card) && card.destination && card.destination.profile === job.agentProfile) return card;
  };
  const candidates = await store.select(state=>{
    if (!Object.entries(state.cardMessages??{}).some(([key,card])=>key.startsWith('job:') && eligible(card))) return [];
    return state.jobs.filter(job=>legacyCard(state,job)).map(job=>job.id);
  });
  if (!candidates.length) return;
  const selected=new Set(candidates);
  await store.transact(state=>{
    for (const job of state.jobs) {
      if (!selected.has(job.id)) continue;
      const saved=legacyCard(state,job);
      if (!saved) continue;
      saved.card=jobCard(job);
      saved.terminal=!['queued','running','cancelling'].includes(job.status);
      saved.revision++;
      saved.actionsVersion=2;
      saved.updatedAt=new Date().toISOString();
    }
  });
}

export async function repairStaleTerminalQuestionCards(context) {
  const entries=await stateView(context.store,s=>Object.entries(s.cardMessages??{}).map(([key,saved])=>{
    const q=s.questions?.[key.slice(9)],job=q&&!q.archivedAt?questionJob(s,q.id):null;
    const document=q?.sequenceDocument;
    const diagramUrl=document?.phase==='delivered'&&document.jobId===job?.id&&document.generation===q.generation?document.url:null;
    return {key,saved,status:job?.status,diagramUrl};
  })), repairs = [];
  const terminalLabels = { cancelled: '已取消', failed: '执行失败', blocked: '任务受阻', completed: '当前阶段已完成' };
  for (const {key,saved,status,diagramUrl} of entries) {
    if (!key.startsWith('question:') || !saved.messageId) continue;
    const questionId = key.slice('question:'.length);
    if (!['completed', 'blocked', 'failed', 'cancelled'].includes(status)) continue;
    const serialized = JSON.stringify(saved.card ?? {});
    const header = saved.card?.header?.subtitle?.content ?? saved.card?.header?.title?.content ?? '';
    if ((!diagramUrl || serialized.includes(diagramUrl)) && !/"action":"(?:cancel|refresh)"/.test(serialized) && header.includes(terminalLabels[status])) continue;
    if (saved.terminalMention && !saved.terminalMention.kind) {
      const view = await stateView(context.store,s=>questionView(s, questionId, context.projects));
      repairs.push(context.cards.upsert(key, view.card, view.destination, { terminal: true, immediate: true,
        resultText: view.resultText, terminalMention: saved.terminalMention, generation: saved.generation ?? 1 }));
    } else repairs.push(publishQuestion(context, questionId));
  }
  const results = await Promise.allSettled(repairs);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return repairs.length;
}

async function route(context) {
  const { request, response, config, store } = context;
  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);

  if (request.method === 'GET' && ['/admin', '/admin/'].includes(url.pathname)) {
    return serveAdmin(context, response, 'index.html', true);
  }
  const assetMatch = url.pathname.match(/^\/admin\/(app\.js|styles\.css)$/);
  if (request.method === 'GET' && assetMatch) return serveAdmin(context, response, assetMatch[1]);

  if (request.method === 'POST' && url.pathname === '/api/v1/admin/checkin-card') {
    requireAdminSession(context, request, true);
    const receipt = await publishCheckinCard(context, await readJson(request));
    return json(response, 200, { ok: true, ...receipt });
  }

  if (request.method === 'GET' && url.pathname === '/api/v1/admin/checkins') {
    requireAdminSession(context, request, false);
    const state = await stateView(store, s => ({checkins:s.checkins,checkinReceipts:s.checkinReceipts}));
    const names = await context.adminUsageDirectory.names({
      checkins:state.checkins, conversations:Object.values(state.checkinReceipts ?? {}).filter(row => !row.preview),
    });
    try {
      const statistics = adminCheckins(state,Object.fromEntries(url.searchParams),{projects:context.projects,names});
      const assistantNames = Object.fromEntries(Object.values(context.agents.agents ?? {})
        .filter(agent => agent.profile && agent.displayName)
        .map(agent => [agent.profile,agent.displayName]));
      return json(response,200,{ok:true,statistics,assistantNames},{'cache-control':'no-store'});
    } catch {
      return json(response,400,{ok:false,error:'请选择今天或之前的有效日期'});
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/v1/admin/usage/export.xlsx') {
    requireAdminSession(context, request, false);
    context.adminUsageExports=(context.adminUsageExports??0)+1;
    try {
      const names=await context.adminUsageDirectory.names(await stateView(store,s=>({conversations:s.conversations,checkins:s.checkins})));
      let usage;try { usage=await stateView(store,s=>adminUsage(s,Object.fromEntries(url.searchParams),{projects:context.projects,names,allRecords:true})); }
      catch { return json(response,400,{ok:false,error:'统计日期或时区无效'}); }
      const workbook=usageWorkbook(usage,{person:url.searchParams.get('person')});
      response.writeHead(200,{'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','content-disposition':'attachment; filename="AgentOS-usage.xlsx"','cache-control':'no-store','x-content-type-options':'nosniff'});
      await workbook.xlsx.write(response);response.end();return;
    } finally { context.adminUsageExports--; }
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/admin/usage') {
    requireAdminSession(context, request, false);
    const names = await context.adminUsageDirectory.names(await stateView(store,s=>({conversations:s.conversations,checkins:s.checkins})));
    try { return json(response, 200, {ok:true, usage:await stateView(store,s=>adminUsage(s,Object.fromEntries(url.searchParams),{projects:context.projects,names}))}); }
    catch { return json(response,400,{ok:false,error:'统计日期或时区无效'}); }
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/admin/overview') {
    requireAdminSession(context, request, false);
    const runtime = await loadCodexRuntimeSettings({ file: config.codexRuntimeFile });
    return json(response, 200, { ok: true, overview: await stateView(store,s=>adminOverview(s,
      { ...runtime, runnerConcurrency: context.runnerConcurrency }, Date.now(),
      {includeMaintenance:url.searchParams.get('includeMaintenance') === 'true'})) }, { 'cache-control': 'no-store' });
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/admin/records') {
    requireAdminSession(context, request, false);
    return json(response, 200, { ok: true, records: await stateView(store,s=>adminRecords(s, {
      kind: url.searchParams.get('kind'), status: url.searchParams.get('status'),
      search: url.searchParams.get('q'), limit: url.searchParams.get('limit'),
    })) }, { 'cache-control': 'no-store' });
  }
  const adminRecordMatch = url.pathname.match(/^\/api\/v1\/admin\/records\/([^/]+)$/);
  if (request.method === 'GET' && adminRecordMatch) {
    requireAdminSession(context, request, false);
    const record = await stateView(store,s=>adminRecordDetail(s, decodeURIComponent(adminRecordMatch[1])));
    return record ? json(response, 200, { ok: true, record }, { 'cache-control': 'no-store' })
      : json(response, 404, { ok: false, error: 'Record not found' });
  }
  if(request.method==='GET'&&url.pathname==='/api/v1/admin/deliveries'){
    requireAdminSession(context,request,false);return json(response,200,{ok:true,deliveries:await stateView(store,deliveryAttention)},{'cache-control':'no-store'});
  }
  if(request.method==='POST'&&url.pathname==='/api/v1/admin/deliveries/resume'){
    requireAdminSession(context,request,true);const body=await readJson(request,16384);
    try{return json(response,200,{ok:true,result:await store.transact(s=>resumeDelivery(s,body))});}
    catch{return json(response,409,{ok:false,error:'投递状态已变化，请刷新后核对；原结果未改动'});}
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/admin/settings/runtime') {
    requireAdminSession(context, request, false);
    const runtime = await loadCodexRuntimeSettings({ file: config.codexRuntimeFile });
    return json(response, 200, { ok: true, runtime, models: runtimeModelChoices(runtime.model), efforts: CODEX_REASONING_EFFORTS }, { 'cache-control': 'no-store' });
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/admin/browser-health') {
    requireAdminSession(context, request, false);
    if (typeof context.websiteBrowser.health !== 'function') return json(response, 200, { ok: true, mode: 'isolated' }, { 'cache-control': 'no-store' });
    try {
      const status = await context.websiteBrowser.health();
      return json(response, 200, { ok: true, mode: 'shared-chrome', running: status.running, windows: status.windows }, { 'cache-control': 'no-store' });
    } catch {
      return json(response, 200, { ok: false, mode: 'shared-chrome', code: 'BROWSER_BRIDGE' }, { 'cache-control': 'no-store' });
    }
  }
  if (request.method === 'PUT' && url.pathname === '/api/v1/admin/settings/runtime') {
    requireAdminSession(context, request, true);
    const before = await loadCodexRuntimeSettings({ file: config.codexRuntimeFile });
    const after = await saveCodexRuntimeSettings(await readJson(request, 16 * 1024), { file: config.codexRuntimeFile });
    await store.recordAdminAudit({ actor: 'local-console', action: 'runtime_settings_changed', before, after });
    return json(response, 200, { ok: true, runtime: after,
      message: '已保存。新任务和新会话使用新设置，正在执行的任务不受影响。' }, { 'cache-control': 'no-store' });
  }

  if(request.method==='POST'&&url.pathname==='/api/v1/admin/source-snapshots/prune'){
    requireAdminSession(context,request,true);const body=await readJson(request);
    const results=await context.retention.collectSnapshots({apply:body.apply===true});
    return json(response,200,{ok:true,results},{'cache-control':'no-store'});
  }

  if(request.method==='POST'&&url.pathname==='/api/v1/admin/maintenance-backups/run'){
    requireAdminSession(context,request,true);const body=await readJson(request);
    const result=await context.backupMaintenance.tick({force:true,apply:body.apply===true});
    return json(response,200,{ok:true,result},{'cache-control':'no-store'});
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    return json(response, 200, { ok: true, adminUsageExports:context.adminUsageExports??0, service: 'agentos-control-plane', conversationEngine: 'codex', conversationProtocol: 3,
      meetingAssistants:context.meetings?.profiles ?? [],
      botInquiries:context.botInquiries?.health()??{mode:context.botInquiryConfigError?'blocked':'disabled'},
      groupRelay:context.groupRelay?.health()??{mode:context.relayConfigError?'blocked':'disabled'},
      conversationScope: 'question-profile-project-v2',receptionProtocol:context.reception?.enabled?'durable-topic-reception-v1':'disabled',receptionBusy:Boolean(context.reception?.running||context.botReadPilot?.active.size||context.botInquiries?.active.size||context.groupRelay?.active.size||context.groupRelay?.scanning),
      questionCards: context.conversations.questionCards, environmentAccessPolicy: 'scoped-read-auto-v2',
      investigationConvergence: 'evidence-progress-v1', stateStorage: 'bounded-context-json-v1', historyRetention: { ...context.retention.policy, lastRun: context.retention.lastRun }, backupMaintenance: {enabled:context.backupMaintenance.enabled??false,lastRun:context.backupMaintenance.lastRun,localRetention:context.backupMaintenance.localRetention.lastRun??null},
      controlRequestProtocol: CONTROL_PROTOCOL, stateReadPolicy:'lazy-json-transaction-v2', stateProjectionPolicy:'detached-select-singleflight-v1',stateReads:store.readMetrics,memoryAdmission:context.memoryAdmission.check(),processMemory:{rssBytes:process.memoryUsage().rss,heapUsedBytes:process.memoryUsage().heapUsed,heapTotalBytes:process.memoryUsage().heapTotal,heapLimitBytes:getHeapStatistics().heap_size_limit,externalBytes:process.memoryUsage().external,arrayBuffersBytes:process.memoryUsage().arrayBuffers}, pendingControlRequests:context.controlReceipts.pending.size+(context.remoteLoginQr?.workers?.size??0), stateTransaction:store.lastTransaction??null,
      memoryPolicy: 'question-native-or-sender-extractive-v2', memoryStatus: context.conversations.memory.status,
      conversationTransport: 'app-server-stdio', conversationConcurrency: context.conversations.concurrency,
      productionReads:await productionReadStatus(config.dataDir),
      messagePresentation: context.cards?.enabled ? 'live-cards-v1' : 'text', cardActions: 'v1-lease-fenced',
      cardMessageLocation: context.cards?.enabled ? 'feishu-collapsed-ids-v1' : 'disabled',
      analysisWorkflow: 'continuous-developer-tools-v2', analysisEngineForNewTasks:process.env.AGENTOS_ANALYSIS_ENGINE??'legacy', runnerConcurrency: context.runnerConcurrency, sourcePolicy: 'folder-evidence-v1', analysisSourcePolicy: 'origin-ff-before-analysis-v1', analysisSnapshotPolicy: 'isolated-environment-source-v1',
      resultPresentation: 'analysis-adaptive-tables-v4', identityPolicy: 'profile-linked-human-v1',
      executionPolicy: 'admin-write-members-analysis-v1', harnessPolicy: 'standard-handoff-v1', now: new Date().toISOString() });
  }

  if (request.method === 'POST' && url.pathname === '/webhooks/feishu') {
    const body = await readJson(request);
    if (!verifyFeishu(body, config.feishu.verificationToken)) return json(response, 403, { ok: false });
    if (body.challenge) return json(response, 200, { challenge: body.challenge });
    json(response, 200, { code: 0 });
    setImmediate(() => handleFeishuEvent(context, body).catch((error) => console.error('[feishu-event]', error)));
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/dev/messages') {
    requireBearer(request, config.adminToken, 'admin');
    const body = await readJson(request);
    const created = await createJobFromMessage(context, {
      messageId: body.messageId,
      chatId: body.chatId,
      senderId: body.senderId ?? 'local-user',
      projectId: body.projectId,
      text: body.text,
      resources: [],
    });
    return json(response, created.duplicate ? 200 : 201, { ok: true, ...created });
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/events/lark-cli') {
    requireBearer(request, config.adminToken, 'admin');
    const body = await readJson(request);
    const created = await handleLarkCliEvent(context, body);
    return json(response, created?.duplicate ? 200 : 201, { ok: true, ...(created ?? {}) });
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/events/card-action') {
    requireBearer(request, config.adminToken, 'admin');
    const result = await handleCardAction(context, await readJson(request));
    return json(response, 200, result);
  }

  const environmentMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/environment-claim$/);
  if (request.method === 'POST' && environmentMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const body=await readJson(request);const result=await commitControl(context,async()=>({ok:true,plan:await store.claimEnvironment(decodeURIComponent(environmentMatch[1]),body)}));
    return json(response,200,result);
  }

  const renewEnvironmentMatch=url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/environment-renew$/);
  if(request.method==='POST'&&renewEnvironmentMatch){
    requireBearer(request,config.runnerToken,'runner');
    const body=await readJson(request),result=await commitControl(context,async()=>({ok:true,plan:await store.renewActiveEnvironment(decodeURIComponent(renewEnvironmentMatch[1]),body)}));
    return json(response,200,result);
  }
  const controlMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/control$/);
  if (request.method === 'POST' && controlMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const body = await readJson(request);
    const job = await leaseView(store,decodeURIComponent(controlMatch[1]));
    if (!job?.lease || job.lease.id !== body.leaseId || job.lease.runnerId !== body.runnerId) {
      return json(response, 409, { ok: false, error: 'Stale or foreign Runner lease' });
    }
    return json(response, 200, { ok: true, cancelRequested: job.status === 'cancelling' });
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/runners/heartbeat') {
    requireBearer(request, config.runnerToken, 'runner');
    const body = await readJson(request);
    const runner = await store.heartbeat(body);
    return json(response, 200, { ok: true, runner });
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/jobs/lease') {
    requireBearer(request, config.runnerToken, 'runner');
    const body = await readJson(request);
    if(!context.memoryAdmission.check().allowed)return json(response,200,{ok:true,job:null,waiting:'memory_pressure'});
    if(!await store.leaseWork(body.capabilities??[]))return json(response,200,{ok:true,job:null});
    const result=await commitControl(context,async()=>({ok:true,job:await store.leaseNext(body.runnerId,body.capabilities??[],120,{maxRunning:context.runnerConcurrency})}));
    return json(response,200,result);
  }

  const continuousSourceMatch=url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/continuous-source$/);
  if(request.method==='POST'&&continuousSourceMatch){
    requireBearer(request,config.runnerToken,'runner');const body=await readJson(request),id=decodeURIComponent(continuousSourceMatch[1]),job=await store.getJob(id),result=body.result??{};
    if(!job||result.outcome!=='needs_clarification'||result.environmentQuery||result.websiteQuery||result.environmentSetup)throw Error('无有效的独立源码接续请求');
    if(result.exportFiles!==undefined)result.exportFiles=await validateSourceDocumentFiles(config.dataDir,job,result);
    return json(response,200,await commitControl(context,async()=>({ok:true,job:await store.switchContinuousSourceEnvironment(id,{runnerId:body.runnerId,leaseId:body.leaseId},result,result.sourceEnvironmentQuery,context.projects.projects[job.projectId])})));
  }

  const continuousPlanMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/continuous-environment$/);
  if (request.method === 'POST' && continuousPlanMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const id = decodeURIComponent(continuousPlanMatch[1]);
    const body = await readJson(request);
    const job = await store.getJob(id);
    if (!job) return json(response, 404, { error: 'Unknown job' });
    if (job.status !== 'running' || !job.continuousInvestigation || !job.lease?.id
      || body.leaseId !== job.lease.id || body.runnerId !== job.lease.runnerId) {
      return json(response, 409, { ok: false, error: 'Stale, foreign or non-continuous Runner lease' });
    }
    const identity = { leaseId: body.leaseId, runnerId: body.runnerId };
    const sourceResult = body.result ?? {};
    if(sourceResult.exportFiles!==undefined)sourceResult.exportFiles=await validateSourceDocumentFiles(config.dataDir,job,sourceResult);
    try {
      let query = sourceResult.environmentQuery;
      const documentOnly = job.documentOnly === true && !job.sourceEnvironment && !job.prd;
      if (documentOnly && !cloudSheetTarget(sourceResult.websiteQuery?.url)) {
        throw new Error('本次只处理文档和模板。查询业务环境前需要明确目标环境。');
      }
      if(sourceResult.websiteQuery){
        const project=context.projects.projects[job.projectId],other=requestedSourceEnvironments(job,project).find(env=>env!==job.sourceEnvironment&&sourceRuntimeTier(project,env)===sourceResult.websiteQuery.tier);
        if(other)return json(response,200,await commitControl(context,async()=>({ok:true,planned:false,sourcePreparedNext:true,job:await store.switchContinuousSourceEnvironment(id,identity,sourceResult,{environmentId:other,reason:'先核对目标环境源码和真实入口，再申请网页读取'},project)})));
        query=await prepareWebsiteQuery(context,job,sourceResult.websiteQuery);
      }
      if (!query || sourceResult.outcome !== 'needs_clarification') throw new Error('当前结果没有可执行的环境查询');
      const plan = planTaskRead(await loadEnvironments(),context.projects,job,query);
      const project=context.projects.projects[job.projectId],scope=requestedSourceEnvironments(job,project);
      const other=scope.find(env=>env!==job.sourceEnvironment&&sourceRuntimeTier(project,env)===plan.tier);
      if(other){
        return json(response,200,await commitControl(context,async()=>({ok:true,planned:false,sourcePreparedNext:true,job:await store.switchContinuousSourceEnvironment(id,identity,sourceResult,{environmentId:other,reason:'先核对目标环境独立源码，再重新规划原问题所需只读证据'},project)})));
      }
      assertSourceRuntimeTier(context.projects.projects[job.projectId],job.sourceEnvironment,plan.tier);
      const convergence = await stateView(store,s=>environmentContinuation(s, job, query, sourceResult));
      if (!convergence.continue) throw Object.assign(new Error(convergence.reason), { queryDiagnostic: { code: convergence.terminal?'CONVERGENCE_STALLED':'REPEATED_TARGET', reason: convergence.reason } });
      if(convergence.metadata)Object.assign(plan,convergence.metadata);
      const result=await commitControl(context,async()=>({ok:true,planned:true,plan,job:await store.beginContinuousEnvironment(id,identity,plan,sourceResult)}));
      return json(response,200,result);
    } catch (error) {
      if(error.controlReceiptFailure)throw error;
      const diagnostic = queryRejection(error, job);
      const result=await commitControl(context,async()=>({ok:true,planned:false,diagnostic,...await store.rejectContinuousEnvironment(id,identity,sourceResult,diagnostic)}));
      return json(response,200,result);
    }
  }

  if (['/api/v1/knowledge','/api/v1/admin/knowledge'].includes(url.pathname) && request.method === 'GET') {
    if(url.pathname.includes('/admin/')) requireAdminSession(context, request, false);
    else requireBearer(request, config.adminToken, 'admin');
    return json(response, 200, await context.knowledge.overview(), { 'cache-control': 'no-store' });
  }
  const knowledgeMatch = url.pathname.match(/^\/api\/v1\/(?:admin\/)?knowledge\/(KN-[A-Za-z0-9-]+)(?:\/(suspend|resolve))?$/);
  if (knowledgeMatch) {
    if(url.pathname.includes('/admin/')) requireAdminSession(context, request, request.method === 'POST');
    else requireBearer(request, config.adminToken, 'admin');
    await context.knowledge.store.open();
    const entry = context.knowledge.store.get(knowledgeMatch[1]);
    if (!entry) return json(response, 404, { ok: false });
    if (request.method === 'GET' && !knowledgeMatch[2]) return json(response, 200, { ok: true, entry }, { 'cache-control': 'no-store' });
    if (request.method === 'POST' && knowledgeMatch[2]) {
      if (knowledgeMatch[2] === 'suspend') context.knowledge.store.suspend(entry.id);
      else context.knowledge.store.resolve(entry.id);
      await store.recordAdminAudit({actor:'local-knowledge-admin',action:'knowledge_'+knowledgeMatch[2],knowledgeId:entry.id});
      return json(response, 200, { ok: true });
    }
  }

  const continuousResultMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/continuous-environment-result$/);
  if (request.method === 'POST' && continuousResultMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const id = decodeURIComponent(continuousResultMatch[1]);
    const body = await readJson(request);
    const before = await store.getJob(id);
    if(body.result&&body.result.exportFiles!==undefined)body.result.exportFiles=await validateReportFiles(config.dataDir,id,body.result.exportFiles);
    const failures=before?.environmentAccess?.kind==='website'?context.websiteBrowser.transientReadFailures?.(before)??[]:[];
    const result=await commitControl(context,async()=>({ok:true,job:await store.completeContinuousEnvironment(id,
      { leaseId: body.leaseId, runnerId: body.runnerId }, body.result,failures)}));
    if (before?.environmentAccess?.kind === 'website') await context.websiteBrowser.release(id);
    return json(response,200,result);
  }

  const continuousAnalysisMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/continuous-analysis-continue$/);
  if (request.method === 'POST' && continuousAnalysisMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const id = decodeURIComponent(continuousAnalysisMatch[1]);
    const body = await readJson(request);
    if(body.result?.exportFiles!==undefined)body.result.exportFiles=await validateSourceDocumentFiles(config.dataDir,await store.getJob(id),body.result);
    const result=await commitControl(context,async()=>({ok:true,...await store.continueContinuousAnalysis(id,
      { leaseId: body.leaseId, runnerId: body.runnerId }, body.result)}));
    return json(response,200,result);
  }

  const taskSheetMatch=url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/task-sheet$/);
  if(request.method==='POST'&&taskSheetMatch){
    requireBearer(request,config.runnerToken,'runner');
    const body=await readJson(request),id=decodeURIComponent(taskSheetMatch[1]);
    const original=await store.getJob(id);
    const recheck=async()=>{
      const current=await stateView(store,s=>{
        const j=s.jobs.find(x=>x.id===id),q=s.questions?.[j?.questionId];
        return j&&q&&!q.withdrawnAt&&!q.closedAt&&!q.archivedAt&&!q.prd
          &&j.projectId===q.projectId&&j.originProfile===q.profile&&j.chatId===q.chatId?j:null;
      });
      if(!current||current.status!=='running'||current.taskIntent!=='analysis'||!current.continuousInvestigation
        ||!current.lease?.id||current.lease.id!==body.leaseId||current.lease.runnerId!==body.runnerId
        ||current.currentQuestion!==original?.currentQuestion||current.originalQuestion!==original?.originalQuestion
        ||current.environmentAccess?.scopeHash!==original?.environmentAccess?.scopeHash
        ||resolveProjectId(context.projects,current.chatId,current.originProfile)!==current.projectId
        ||context.projects.retiredChatIds?.includes(current.chatId)){
        throw new CloudSheetError('CLOUD_DOCUMENT_SCOPE','任务身份或授权已经变化，未继续读取原生表格。');
      }
    };
    await recheck();
    const project=context.projects.projects[original.projectId];
    const tier=original.environmentAccess?.tier??(original.sourceEnvironment?sourceRuntimeTier(project,original.sourceEnvironment):'unclassified');
    const result=await taskCloudSheet(context,original,body,recheck,tier);
    return json(response,200,{result});
  }
  const websiteMatch=url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/website-tool$/);
  if(request.method==='POST'&&websiteMatch){
    requireBearer(request,config.runnerToken,'runner');const body=await readJson(request);const job=await store.getJob(decodeURIComponent(websiteMatch[1]));
    if(job?.status!=='running'||!job.lease?.id||body.leaseId!==job.lease.id||body.runnerId!==job.lease.runnerId)return json(response,409,{error:'Stale or foreign Runner lease'});
    const environments=await loadEnvironments(),plan=job.environmentAccess;
    const e=verifyApprovedPlan(environments,plan??{});if(e.kind!=='website')throw new Error('Not a website grant');
    if(e.projectId!==job.projectId)
      assertTaskReadScope(await loadIntegrationProjects(config.projectsFile),job,environments,plan);
    if(body.tool==='browser_screenshot'&&!screenshotAvailable(job))throw new Error('当前原问题未要求截图交付');
    if(body.tool==='browser_screenshot'&&job.prd?.auto){
      if(!job.sourceEnvironment)throw new Error('原型截图前须确认对应环境');
      assertSourceRuntimeTier(context.projects.projects[job.projectId],job.sourceEnvironment,e.tier);
    }
    let result=body.tool==='restore_cloud_sheet_input'?await restoreCloudSheetInput(store,config.dataDir,job,e,body.args):cloudSheetTarget(job.environmentAccess.websiteTarget??e.baseUrl)&&['connection','read_cloud_sheet','read_cloud_document'].includes(body.tool)?await readCloudSheet(context.feishu,job,e,body.tool,body.args):await context.websiteBrowser.run(job,e,body.tool,body.args);
    if(body.tool==='browser_screenshot'&&job.prd?.auto&&result.designReference){
      const current=await store.getJob(job.id);
      if(current?.status!=='running'||current.lease?.id!==job.lease.id||current.prd?.revision!==job.prd.revision)throw new Error('PRD design reference lease changed');
      if(e.projectId!==job.projectId)
        assertTaskReadScope(await loadIntegrationProjects(config.projectsFile),current,await loadEnvironments(),plan);
      result.referenceId=await savePrdDesignReference(config.dataDir,job,result.designReference);
      result.subjectProjectId=e.projectId;
      delete result.designReference;
    }
    result=await recoverWebsiteToolLogin(context,job,e,result);
    if(body.tool==='read_cloud_sheet')result=await registerCloudSheetInput(store,config.dataDir,job,e,result);if(body.tool==='read_cloud_document')result=await registerCloudDocumentInput(store,config.dataDir,job,e,result);if(body.tool==='browser_screenshot'&&result.screenshot){
      if(reportScreenshotMode(job)){
        const current=await store.getJob(job.id);
        if(current?.status!=='running'||current.lease?.id!==job.lease.id)throw new Error('Report screenshot lease changed');
        Object.assign(result.screenshot,await saveReportFigure(config.dataDir,job,result.screenshot));
        result.note='真实截图已保存为本任务的报告图，使用 screenshot.referenceId 在对应正文位置嵌入。';
      }else Object.assign(result.screenshot,await context.websiteEvidence.capture(job,result.screenshot));
    }
    result.screenshotDeliveries=await context.websiteEvidence.status(job);return json(response,200,{result});
  }
  const eventMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/events$/);
  if (request.method === 'POST' && eventMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const body = await readJson(request);
    const compact = request.headers['x-agentos-progress-ack'] === compactProgressVersion && canAcknowledgeProgress(body);
    const id = decodeURIComponent(eventMatch[1]);
    const job = compact ? await leaseView(store,id) : await store.getJob(id);
    if (!job?.lease?.id || body.leaseId !== job.lease.id || body.runnerId !== job.lease.runnerId) {
      return json(response, 409, { ok: false, error: 'Stale or foreign Runner lease' });
    }
    if (compact) {
      // No handoff, source grants or checkpoints on this allowlisted path.
      // appendEvent re-checks the lease and commits before the acknowledgement.
      const committed = await store.appendEvent(id,body,{}, {compactProgress:true});
      if (body.type==='progress' && (committed.job.chatId || committed.job.replyToMessageId)) {
        dispatchNotification(context.notifyJobEvent,committed);
      }
      return json(response,200,{ok:true,job:{id,status:committed.job.status}});
    }
    if(body.type==='progress'&&body.phase==='prd_body_checkpoint'){
      if(!job.prd?.auto||!job.prd.businessFinal||job.prd.exportRevision!==job.prd.revision||body.prdBody?.format!=='md')
        throw Error('Invalid PRD body checkpoint');
      [body.prdBody]=await validateReportFiles(config.dataDir,job.id,[body.prdBody]);
    }else if(body.prdBody)throw Error('Unexpected PRD body checkpoint');
    let routing = agentRouting(context, nextStage(job.workflow, job.stage), job.originProfile ?? job.agentProfile);
    if(body.type==='completed'&&applicationActor(job)&&body.result?.environmentSetup){
      const message='机器人只读提问不能申请新的环境接入，未修改配置。请由同事本人确认所需数据源。';
      body.result={...body.result,environmentSetup:null,environmentQuery:null,websiteQuery:null,outcome:'blocked',summary:message,finalMessage:message};
    }
    if(body.type==='completed'&&body.result?.environmentSetup){
      if(job.taskIntent!=='analysis'||!job.questionId||job.environmentAccess||!['developer','owner_report'].includes(job.stage)
        ||body.result.outcome!=='needs_clarification'||body.result.environmentQuery||body.result.websiteQuery)throw new Error('当前阶段不能申请环境接入');
      if(job.convergenceFinal)throw new Error('最终汇总阶段不能再申请环境接入');
      const setup=body.result.environmentSetup;
      if(!['nacos','mysql'].includes(setup.kind)||!['uat','prd'].includes(setup.tier)||typeof setup.url!=='string')throw new Error('接入参数无效');
      if(setup.url)enrollmentTarget(setup);
      if(setup.kind==='mysql'||setup.url)routing={...routing,setupInvestigation:true};
    }
    if (body.type === 'completed' && (body.result?.environmentQuery||body.result?.websiteQuery)) {
      try {
        if(body.result?.websiteQuery){
          if(job.taskIntent!=='analysis'||!['developer','owner_report'].includes(job.stage)||!job.questionId||job.environmentAccess||body.result.outcome!=='needs_clarification'||body.result.environmentQuery)throw new Error('当前阶段不能申请网页排查');
          if(job.convergenceFinal)throw new Error('最终汇总阶段不能再申请网页排查');
          body.result.environmentQuery=await prepareWebsiteQuery(context,job,body.result.websiteQuery);
        }
        if (job.taskIntent !== 'analysis' || !['developer', 'owner_report'].includes(job.stage) || !job.questionId || job.environmentAccess)throw new Error('当前阶段不允许申请环境查询');
        if(body.result.outcome!=='needs_clarification'){
          const error=new Error('当前结果尚不能进入后续受控读取');error.queryDiagnostic={code:body.result.handoffGate?.passed===false?'HANDOFF_NOT_READY':'RESULT_NOT_CONTINUABLE',reason:body.result.handoffGate?.passed===false?'当前交接工件或验收证据未通过；这不是任务阶段或数据库权限不足。':'后续读取申请需要needs_clarification结果，不能将ready/blocked结果直接作为新查询授权。',correction:'保留具体handoffGate问题，区分已交付输入与本轮新输出，修正结构化交接后按原范围继续；不重新取数或扩大权限。',retry:true};throw error;
        }
        if(job.convergenceFinal)throw new Error('最终汇总阶段不能再申请环境查询');
        const snapshot = await questionStateView(store,job);
        const earlier = snapshot.jobs.filter(j => j.id!==job.id && j.questionId === job.questionId && j.environmentAccess && ['running','queued','awaiting_environment_approval'].includes(j.status));
        const request = body.result.environmentQuery;
        const continuation=environmentContinuation(snapshot,job,request,body.result);
        if(!continuation.continue){const error=new Error('自动调查未产生新增证据');error.queryDiagnostic={code:'CONVERGENCE_STALLED',reason:continuation.reason};throw error;}
        if (earlier.some(j => j.environmentAccess.environmentId === request.environmentId
          && j.environmentAccess.queryId === request.queryId
          && JSON.stringify(j.environmentAccess.parameters) === JSON.stringify(request.parameters))) {
          throw new Error('重复环境查询，需要调整范围或补充新证据');
        }
        const plan = planTaskRead(await loadEnvironments(),context.projects,job,body.result.environmentQuery);
        assertSourceRuntimeTier(context.projects.projects[job.projectId],job.sourceEnvironment,plan.tier);
        if(continuation.metadata)Object.assign(plan,continuation.metadata);
        routing = { ...agentRouting(context, 'developer', job.originProfile ?? job.agentProfile), environmentPlan: plan };
        if (!routing.agentProfile) throw new Error('开发角色未配置');
      } catch (error) {
        const diagnostic=queryRejection(error,job);
        if(diagnostic.code==='CONVERGENCE_STALLED'){
          const message=`${diagnostic.reason} 已停止重复启动子任务，现交由项目负责人根据已有证据完成最终汇总。`;
          body.result={...body.result,outcome:'ready',environmentQuery:null,websiteQuery:null,queryRejection:diagnostic,summary:message,finalMessage:`${message}\n\n${diagnostic.correction}`};
          routing={...agentRouting(context,'owner_report', job.originProfile ?? job.agentProfile),convergenceFinal:true};
        } else {
        const repairable=diagnostic.retry && job.taskIntent==='analysis' && job.questionId && !job.environmentAccess
          && ['developer','owner_report'].includes(job.stage) && agentRouting(context,'developer', job.originProfile ?? job.agentProfile).agentProfile;
        diagnostic.retry=Boolean(repairable);
        const message=`${diagnostic.code==='REPEATED_TARGET'?'本次追加查询由 AgentOS 自动暂停':'本次追加查询尚未执行'}：${diagnostic.reason} ${diagnostic.pause??(repairable?'正在自动修正申请并继续原问题，不需要用户重新授权。':diagnostic.correction)} 已有排查证据保留。`;
        body.result = {...body.result,outcome:repairable?'needs_clarification':'blocked',environmentQuery:null,websiteQuery:null,
          queryRejection:diagnostic,summary:message,finalMessage:`${message}\n\n${diagnostic.correction}`};
        routing=repairable?{...agentRouting(context,'developer', job.originProfile ?? job.agentProfile),repairQuery:true}:{};
        }
      }
    }
    if (body.type === 'completed' && job.taskIntent === 'analysis' && job.questionId
      && job.environmentAccess && !job.connectionEnrollmentPending && ['partial', 'ready'].includes(body.result?.outcome)
      && context.projects.projects[job.projectId]?.analysisRepositories?.length) {
      const prior = await stateView(store,s=>s.jobs.filter(j => j.questionId === job.questionId && j.environmentAccess && j.id !== job.id && j.result?.environmentEvidence));
      const hash = body.result.environmentEvidence?.resultHash;
      const stalled = hash && prior.length >= 2 && prior.slice(-2).every(j => j.result.environmentEvidence.resultHash === hash);
      if (!stalled) routing = { ...agentRouting(context, 'developer', job.originProfile ?? job.agentProfile), resumeInvestigation: true, sourceEnvironment:sourceEnvironmentForTier(context.projects.projects[job.projectId],job.environmentAccess.tier,job.sourceEnvironment) };
      else body.result.summary = '连续三轮环境调查没有新增证据，已暂停。需要调整调查路径或补充缺失工具。' + (body.result.summary ?? '');
    }
    if (body.type === 'completed' && job.taskIntent === 'analysis' && job.questionId
      && !job.environmentAccess && job.stage === 'owner_report' && body.result?.outcome === 'partial' && !job.convergenceFinal
      && context.projects.projects[job.projectId]?.analysisRepositories?.length) {
      routing = { ...agentRouting(context, 'developer', job.originProfile ?? job.agentProfile), reviewInvestigation: true };
    }
    if(body.type==='completed'&&body.result?.exportFiles!==undefined){
      if(job.environmentAccess){
        verifyCompletedPlan(await loadEnvironments(),job.environmentAccess,body.result.environmentEvidence);
        body.result.exportFiles=await validateReportFiles(config.dataDir,job.id,body.result.exportFiles);
      }else body.result.exportFiles=await validateSourceDocumentFiles(config.dataDir,job,body.result);
    }
    if(body.type==='completed'&&(job.websiteTransientRead||job.environmentAccess?.kind==='website')&&['blocked','partial'].includes(body.result?.outcome)){
      const environments=await loadEnvironments().catch(()=>null);
      const failures=context.websiteBrowser.transientReadFailures?.(job)??[];
      const retry=environments&&websiteTimeoutRecoveryPlan(environments,job,body.result,Date.now(),failures);
      if(retry)routing={...routing,websiteTimeoutRetry:retry};
    }
    let committedEvent;
    const result=await commitControl(context,async()=>{committedEvent=await store.appendEvent(job.id,body,routing);return {ok:true,job:committedEvent.job};});
    if(['completed','failed','cancelled'].includes(body.type)&&!body.result?.browserLoginRequired)await context.websiteBrowser.release(job.id);
    context.knowledge.capture(result.job);
    if(committedEvent)dispatchNotification(context.notifyJobEvent,committedEvent);
    return json(response, 200, { ok: true, job: result.job });
  }

  const approveMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/approve$/);
  if (request.method === 'POST' && approveMatch) {
    requireBearer(request, config.adminToken, 'admin');
    const body = await readJson(request);
    const job = await store.getJob(decodeURIComponent(approveMatch[1]));
    const nextRole = job ? nextAgentRole(job, context) : null;
    const approved = await store.approve(
      decodeURIComponent(approveMatch[1]),
      body.approverId,
      agentRouting(context, nextRole, job.originProfile ?? job.agentProfile),
    );
    return json(response, 201, { ok: true, ...approved });
  }

  const attachmentMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/attachments\/([^/]+)$/);
  if (request.method === 'GET' && attachmentMatch) {
    requireBearer(request, config.runnerToken, 'runner');
    const job = await store.getJob(decodeURIComponent(attachmentMatch[1]));
    const attachment = job?.attachments.find((item) => item.id === decodeURIComponent(attachmentMatch[2]));
    if (!attachment) return json(response, 404, { ok: false, error: 'Attachment not found' });
    if(url.searchParams.get('view')==='report-lineage'){
      if(attachment.source?.kind!=='delivered-report')return json(response,404,{ok:false,error:'报表来源未绑定当前附件'});
      const offset=Number(url.searchParams.get('offset')??0),limit=Number(url.searchParams.get('limit')??4);
      const {boundReportLineage}=await import('../shared/report-followup.js');
      const lineage=await boundReportLineage(store,job,attachment,config.dataDir,{offset,limit});
      return json(response,200,lineage);
    }
    const inputPath=attachment.source?.kind==='delivered-report'
      ? (await (await import('../shared/report-followup.js')).boundReportInput(store,job,attachment,config.dataDir)).file : attachment.path;
    const info = await stat(inputPath);
    response.writeHead(200, {
      'content-type': attachment.contentType ?? 'application/octet-stream',
      'content-length': info.size,
      'content-disposition': `attachment; filename="${attachment.id}"`,
    });
    return createReadStream(inputPath).pipe(response);
  }

  const jobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
  if (request.method === 'GET' && jobMatch) {
    requireBearer(request, config.adminToken, 'admin');
    const job = await store.getJob(decodeURIComponent(jobMatch[1]));
    return job ? json(response, 200, { ok: true, job }) : json(response, 404, { ok: false });
  }

  json(response, 404, { ok: false, error: 'Not found' });
}

async function handleFeishuEvent(context, envelope) {
  if (envelope.header?.event_type !== 'im.message.receive_v1') return;
  const event = envelope.event ?? {};
  const message = event.message ?? {};
  if (['app', 'bot'].includes(event.sender?.sender_type)) return;
  const parsed = parseFeishuMessage(message);
  const attachments = [];
  for (const resource of parsed.resources) {
    const item = await context.feishu.downloadMessageResource(message.message_id, message.message_id, resource.key, resource.type);
    if (item) attachments.push(item);
  }
  return handleLarkCliEvent(context, {
    type: 'im.message.receive_v1', message_id: message.message_id,
    chat_id: message.chat_id, chat_type: message.chat_type,
    sender_id: event.sender?.sender_id?.open_id, sender_type: 'user',
    message_type:message.message_type, content: parsed.text, mentions: message.mentions, attachments,
    reply_to: message.parent_id, root_id: message.root_id, thread_id: message.thread_id,
    agent_role: context.config.feishu.role ?? 'owner_intake',
    agent_profile: context.config.feishu.profile ?? null,
  });
}

function findCasualTopic(conversations, event) {
  if (event.chat_type !== 'group') return null;
  return conversations?.casualTopics?.find(topic => topic.chatId === event.chat_id
    && ([event.root_id, event.reply_to].includes(topic.rootId)
      || (topic.threadId && topic.threadId === event.thread_id)));
}

function casualTopicReply(text, addressed) {
  if (/排查|帮(?:我|忙)?(?:查|看)|(?:查|看)一下|查询|日志|报错|数据库|写.*PRD/i.test(text)) {
    return addressed ? '这里聊使用感受，业务问题可以在群里单独问我呀。' : null;
  }
  if (/厉害|(?:很|真|非常|特别|太|挺|蛮|超)棒|真快|好快|确实快|(?:变|更|明显|确实|真的|速度)快|快了|给力|点赞|牛[啊呀哇皮]|优秀|不错|夸|赞|谢谢|辛苦|👍|👏/.test(text)) {
    return '谢谢夸奖，收到啦 😊';
  }
  if (addressed || /哈哈|好耶|有感觉|加油|有变快|多快|快不快|你.*[吗呢？?]|[😄😂😊]/.test(text)) {
    return '哈哈，收到！谢谢愿意来跟我聊 😊';
  }
  return null;
}

export async function handleLarkCliEvent(context, event) {
  if (event.type !== 'im.message.receive_v1') return null;
  if (['bot','app'].includes(event.sender_type)) return context.botInquiries?.signal(event)??null;
  if (appId(event.sender_id)) return null;
  if (context.projects.retiredChatIds?.includes(event.chat_id)) return { ignored: true, reason: 'retired_group' };
  const messageId = event.message_id ?? event.id;
  const role = event.agent_role ?? 'owner_intake';
  const sourceProfile = event.agent_profile ?? null;
  const agent = Object.values(context.agents.agents ?? {}).find((item) => (item.profile || null) === sourceProfile);
  if (agent?.systemAssistant && (agent.role ?? 'developer') !== role) throw new Error('System assistant role/profile mismatch');
  const stickerResult=await context.successStickers?.handle(event);
  if(stickerResult)return stickerResult;
  // This exact administrator command must precede ordinary private chat intake.
  if(event.chat_type==='p2p'){
    const qrResult=await context.remoteLoginQr?.handle(event);if(qrResult)return qrResult;
  }
  const directReception=await context.reception?.direct(event);if(directReception)return directReception;
  if (agent?.systemAssistant && event.chat_type === 'p2p') return { ignored: true, reason: 'assistant_group_only' };
  if (agent?.allowedChatIds && event.chat_type !== 'p2p' && !agent.allowedChatIds.includes(event.chat_id)) return { ignored: true, reason: 'outside_assistant_group' };
  const prdMentionIds = (event.mentions ?? []).flatMap(item => [item.id?.open_id ?? item.id?.app_id ?? item.id, item.open_id, item.user_id]).filter(Boolean);
  const prdAddressed=[agent?.openId,agent?.appId].filter(Boolean).some(id => prdMentionIds.includes(id));
  const casualTopic = findCasualTopic(context.conversations, event);
  if (casualTopic) {
    if (sourceProfile !== casualTopic.profile || event.sender_type !== 'user'
      || !['text', 'post', undefined].includes(event.message_type)
      || (prdMentionIds.length && !prdAddressed)) return { ignored: true, reason: 'casual_topic_only' };
    const content = stripMentions(event.content, event.mentions);
    const response = content && !receptionSensitive(content) ? casualTopicReply(content, prdAddressed) : null;
    if (!response) return { ignored: true, reason: 'casual_topic_no_reply' };
    return context.conversations.enqueueCasualReply({...event, message_id:messageId, agent_role:role}, response);
  }
  const addressedContent = prdAddressed ? stripMentions(event.content, event.mentions) : '';
  const meeting = prdAddressed ? await context.meetings?.handle({...event,message_id:messageId}, {agent, content:addressedContent}) : null;
  if (meeting) return meeting;
  const prd = prdAddressed ? await context.prd?.handle({...event,message_id:messageId}, {agent, addressed:true,
    content:addressedContent}) : null;
  if (prd) return prd;
  const reception=await context.reception?.observe(event,agent);if(reception)return reception;
  // Group-only system assistants must route the addressee before credential
  // intake; a shared topic/root is not permission for every bot to respond.
  if(agent?.systemAssistant && event.chat_type==='group'){
    const ids=(event.mentions??[]).flatMap(m=>[m.id?.open_id??m.id?.app_id??m.id,m.open_id,m.user_id]).filter(Boolean);
    if(![agent.openId,agent.appId].filter(Boolean).some(id=>ids.includes(id)))return {ignored:true,reason:'mention_required'};
  }
  const enrollmentCredentialResult = await context.enrollmentCredentials?.handle(event);
  if (enrollmentCredentialResult) return enrollmentCredentialResult;
  const credentialResult = await context.websiteCredentials?.handle(event);
  if (credentialResult) return credentialResult;
  if (event.agent_role && context.agents.agents?.[role]?.profile
    && context.agents.agents[role].profile !== sourceProfile) throw new Error('Agent role/profile mismatch');
  const mentions = event.mentions ?? [];
  const mentionIds = mentions.flatMap((item) => [item.id?.open_id ?? item.id?.app_id ?? item.id, item.open_id, item.user_id]).filter(Boolean);
  const botIds=[agent?.openId,agent?.appId].filter(Boolean);
  const addressed = event.chat_type === 'p2p' || botIds.some(id=>mentionIds.includes(id));
  if (event.chat_type === 'group' && !addressed) return { ignored: true, reason: 'mention_required' };
  if (mentionIds.length && botIds.length && !botIds.some(id=>mentionIds.includes(id))) return { ignored: true };
  return context.conversations.enqueue({
    ...event, message_id: messageId, agent_role: role,
    content: stripMentions(event.content, mentions),
  });
}

function stripMentions(text, mentions = []) {
  let result = String(text ?? '');
  for (const mention of mentions ?? []) {
    if (mention.key) result = result.replaceAll(mention.key, ' ');
    if (mention.name) result = result.replaceAll(`@${mention.name}`, ' ');
  }
  return result.replace(/\s+/g, ' ').trim();
}

async function createJobFromMessage(context, input) {
  const { projects, store, feishu } = context;
  const projectId = input.projectId ?? resolveProjectId(projects, input.chatId, input.agentProfile);
  if (!projectId || !projects.projects[projectId]) {
    throw new Error(`Chat ${input.chatId ?? '<unknown>'} is not bound to a project`);
  }
  const routed = input.agentRole
    ? routeInstructionForStage(input.text, input.agentRole)
    : routeInstruction(input.text);
  const assigned = agentRouting(context, routed.stage, input.agentProfile);
  const requestedAgentRole = input.agentRole ?? routed.stage;
  const requestedAgentProfile = input.agentProfile ?? assigned.agentProfile;
  const delegation = routed.delegated ? {
    fromStage: routed.requestedStage,
    toStage: routed.stage,
    reason: routed.delegationReason,
  } : null;
  if (input.parentMessageId && routed.instruction) {
    const activated = await store.activateDraft(input.parentMessageId, {
      sourceMessageId: input.messageId,
      replyToMessageId: input.replyToMessageId,
      workflow: routed.workflow,
      stage: routed.stage,
      instruction: routed.instruction,
      agentRole: routed.stage,
      agentProfile: assigned.agentProfile,
      requestedAgentRole,
      requestedAgentProfile,
      delegation,
    });
    if (activated) return { job: activated, duplicate: false, activatedDraft: true };
  }
  const status = routed.instruction ? 'queued' : 'awaiting_instruction';
  const created = await store.createJob({
    projectId,
    projectName: projects.projects[projectId].displayName ?? projectId,
    chatId: input.chatId,
    senderId: input.senderId,
    originProfile: input.agentProfile ?? null,
    originChatType: input.chatType ?? null,
    agentRole: routed.stage,
    agentProfile: assigned.agentProfile,
    requestedAgentRole,
    requestedAgentProfile,
    delegation,
    sourceMessageId: input.messageId,
    replyToMessageId: input.replyToMessageId,
    workflow: routed.workflow,
    stage: routed.stage,
    instruction: routed.instruction,
    attachmentRefs: input.resources,
    attachments: input.attachments ?? [],
    status,
  });
  if (created.duplicate) return created;
  for (const resource of input.resources) {
    const attachment = await feishu.downloadMessageResource(
      created.job.id, input.messageId, resource.key, resource.type,
      { profile: input.agentProfile },
    );
    if (attachment) await store.addAttachment(created.job.id, attachment);
  }
  return { ...created, job: await store.getJob(created.job.id) };
}

function leaseView(store,id) {
  return stateView(store, s => {
    const job=s.jobs.find(j=>j.id===id);
    return job && {id:job.id,lease:job.lease,status:job.status};
  });
}

// Use the application callback. Do not retain an HTTP request and its response
// buffers behind a slow network update.
function dispatchNotification(notify,committed) {
  setImmediate(() => notify(committed).catch(error=>console.error('[notify]',error)));
}

export async function notifyJobEvent(context, { job, event }) {
  if(['completed','failed','cancelled'].includes(event.type))void context.retention?.collectSnapshots?.().catch(()=>{});
  if (!job.chatId && !job.replyToMessageId) return;
  if(job.prd&&event.phase==='prd_body_checkpoint'){
    context.prd?.publisher.wake(job.questionId);
    return;
  }
  if (job.prd && ['completed','failed'].includes(event.type)) await context.prd?.onCompleted(await context.store.getJob(job.id));
  if(event.type==='completed'&&!job.prd){
    const current=await context.store.getJob(job.id);
    if(narrativeDocumentArtifact(current)) {
      await context.sequenceDocuments?.start(job.id).catch(()=>console.error('[document-publish] draft verification unavailable'));
      await context.reports?.enqueue(await context.store.getJob(job.id));
    } else {
      await context.reports?.enqueue(current);
      await context.sequenceDocuments?.start(job.id);
    }
  }
  if (context.cards?.enabled) {
    if (!['queued', 'started', 'completed', 'failed', 'cancelled', 'cancel_requested', 'progress'].includes(event.type)) return;
    if (event.type === 'progress' && !['codex_waiting', 'codex_working', 'connection_retry', 'model_capacity_retry', 'verification', 'tool_activity', 'prd_prototype_revision', 'prd_independent_review', 'native_image_generation'].includes(event.phase)) return;
    // Question publication re-reads authoritative state after the previous send.
    if (job.questionId && isStoredDisplay(event)) {
      return publishQuestion(context,job.questionId,{progressOnly:true}).then(()=>undefined);
    }
    // Always re-read authoritative state; HTTP event notifications may arrive out of order.
    const current = await context.store.getJob(job.id);
    if (current.questionId) { await publishQuestion(context, current.questionId); return; }
    const terminal = !['queued', 'running', 'cancelling'].includes(current.status);
    const attempt = current.events.filter((e) => e.type === 'started').at(-1)?.id ?? 'first';
    const key = `job:${job.id}:${attempt}`;
    // Once queued, keep the exact recipients across retries/config changes.
    const frozenMention = await stateView(context.store,s=>s.cardMessages?.[key]?.terminalMention);
    const rendered=addressCard(jobCard(current),terminal?await context.replyAddressing?.forTurn(current)??'':'');
    const id = await context.cards.upsert(key, rendered,
      current.visibility==='requester'?cardDestination(current):{ chatId: current.chatId, replyTo: current.chatId ? null : current.replyToMessageId, profile: current.agentProfile },
      { terminal, immediate: terminal, resultText: terminal ? current.result?.finalMessage : '',
        terminalMention: frozenMention ?? failureNotice(jobTerminalMention(current, context.projects),{card:jobCard(current),terminal,profile:current.originProfile,chatType:current.originChatType,visibility:current.visibility,occurredAt:current.updatedAt},context.projects) });
    if (id) await context.store.transact((state) => {
      const saved = state.jobs.find((item) => item.id === job.id);
      saved.notificationIds = [...new Set([...(saved.notificationIds ?? []), id])];
    });
    return;
  }
  if (event.type === 'progress') {
    const labels = { codex_waiting: 'Codex 已启动，正在等待模型响应', codex_working: 'Codex 仍在处理当前任务，尚未完成',
      connection_retry: 'Codex 连接异常，正在重试；尚未完成', model_capacity_retry: '当前模型服务繁忙，正在同一调查会话中自动重试', verification: 'Codex 已返回，正在执行配置的验证命令' };
    if (!Object.hasOwn(labels, event.phase)) return; // Never publish raw commands, logs or credentials.
    const accepted = await context.store.transact((state) => {
      const current = state.jobs.find((item) => item.id === job.id);
      if (!current || current.status !== 'running') return false;
      if (current.progressNoticeAt && Date.now() - Date.parse(current.progressNoticeAt) < 60_000 && event.phase !== 'verification') return false;
      current.progressNoticeAt = new Date().toISOString();
      return true;
    });
    if (accepted) await sendAsJobAgent(context, job, `${job.id} · ${stageLabel(job.stage)}\n${labels[event.phase]}。已运行约 ${Math.max(0, Math.round(Number(event.elapsedSeconds) || 0))} 秒。`);
  }
  if (event.type === 'started') {
    await sendAsJobAgent(context, job, `${job.id} 已开始：${stageLabel(job.stage)}`);
  }
  if (event.type === 'completed') {
    const conclusion = resultSummary(job.result?.summary || job.result?.finalMessage) || '执行器未返回文字结论，请查看任务记录。';
    const status = job.status === 'awaiting_clarification'
      ? '当前阶段等待补充信息，尚未通过。可直接回复具体补充内容。'
      : job.status === 'awaiting_approval'
        ? '当前阶段待真人管理员确认。可 @项目负责人 说明是否同意进入下一阶段。'
        : job.status === 'blocked' ? '当前阶段未通过，不能放行；请根据以下结论安排修复。'
          : '当前阶段已结束。';
    for (const part of splitReply(`${job.id} · ${stageLabel(job.stage)}\n${status}\n\n${conclusion}`)) {
      await sendAsJobAgent(context, job, part);
    }
  }
  if (event.type === 'failed') {
    await sendAsJobAgent(context, job, `${job.id} 执行失败，未通过当前阶段。错误详情已记录在本地任务日志，请管理员查看。`);
  }
}

function agentRouting(context, role, profile) {
  return routeAgent(context.agents?.agents, role, profile);
}

function nextAgentRole(job) {
  return nextStage(job.workflow, job.stage);
}

async function sendAsJobAgent({ feishu, store }, job, text) {
  if(await stateView(store,s=>isPrivate(s,job)))return; // Never fall back to a public message.
  let result;
  if (job.chatId && typeof feishu.send === 'function') {
    result = await feishu.send(job.chatId, text, { profile: job.agentProfile });
  }
  else if (job.replyToMessageId) result = await feishu.reply(job.replyToMessageId, text, { profile: job.agentProfile });
  const id = responseMessageId(result);
  if (id) await store.transact((state) => {
    const saved = state.jobs.find((item) => item.id === job.id);
    if (saved) { saved.notificationIds ??= []; saved.notificationIds.push(id); }
  });
  return result;
}

function verifyFeishu(body, expected) {
  if (!expected) return true;
  return body.token === expected || body.header?.token === expected;
}

function requireBearer(request, expected, kind) {
  if (!expected) throw new Error(`${kind} token is not configured`);
  if (request.headers.authorization !== `Bearer ${expected}`) {
    const error = new Error('Unauthorized');
    error.statusCode = 401;
    throw error;
  }
}

async function readJson(request, limit = 5 * 1024 * 1024) {
  if(request.controlBody!==undefined)return structuredClone(request.controlBody);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body is too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(response, status, body, headers = {}) {
  const encoded = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': encoded.length, ...headers });
  response.end(encoded);
}

async function serveAdmin(context, response, file, establishSession = false) {
  if (!isLoopback(context.config.host)) return json(response, 404, { ok: false, error: 'Admin console is available on loopback only' });
  const target = `${adminDirectory}${file}`;
  const info = await stat(target);
  const headers = {
    'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
    'content-length': info.size,
    'cache-control': file === 'index.html' ? 'no-store' : 'public, max-age=300',
    'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  };
  if (establishSession) headers['set-cookie'] = `agentos_admin=${context.adminSessionToken}; HttpOnly; SameSite=Strict; Path=/`;
  response.writeHead(200, headers);
  return createReadStream(target).pipe(response);
}

function requireAdminSession(context, request, mutation) {
  if (!isLoopback(context.config.host)) unauthorized();
  const value = String(request.headers.cookie ?? '').split(';').map((part) => part.trim())
    .find((part) => part.startsWith('agentos_admin='))?.slice('agentos_admin='.length) ?? '';
  const actual = Buffer.from(value), expected = Buffer.from(context.adminSessionToken);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) unauthorized();
  if (mutation) {
    const origin = request.headers.origin;
    const expectedOrigin = `http://${request.headers.host}`;
    if (origin !== expectedOrigin || request.headers['x-agentos-admin'] !== '1') unauthorized();
  }
}

function unauthorized() {
  const error = new Error('Unauthorized'); error.statusCode = 401; throw error;
}

function isLoopback(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(String(host).replace(/^\[|\]$/g, ''));
}

async function main() {
  const { server, config } = await createControlPlane();
  server.listen(config.port, config.host, () => {
    console.log(`[control-plane] listening on http://${config.host}:${config.port}`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}


async function commitControl(context,operation){return context.controlReceipts.commit(context.request.controlMeta,operation);}
async function receiptAllowed(context,meta,body){
 const saved=(await context.store.snapshot()).controlReceipts?.[meta.id];
 if(!saved?.executable)return;
 const id=saved.jobId??body.job?.id;if(!id)return;const current=await context.store.getJob(id),lease=saved.leaseId??body.job?.lease?.id;
 if(current?.status!=='running'||current.lease?.id!==lease||current.lease?.runnerId!==meta.runnerId||!(Date.parse(current.lease?.expiresAt)>Date.now()))throw Object.assign(new Error('Recovered execution receipt has a stale or cancelled lease'),{statusCode:409});
 if(saved.route.endsWith('/environment-claim')||saved.route.endsWith('/environment-renew')){if(current.environmentAccess?.scopeHash!==body.plan?.scopeHash||current.environmentAccess?.startedAt!==body.plan?.startedAt)throw Object.assign(new Error('Recovered grant is no longer the current environment step'),{statusCode:409});try{verifyApprovedPlan(await loadEnvironments(),body.plan);}catch{throw Object.assign(new Error('Recovered environment authorization is no longer valid'),{statusCode:403});}}
}
async function durableControl(context,request,response){
 const pathname=new URL(request.url,'http://localhost').pathname,receipts=context.controlReceipts;
 const statusMatch=pathname.match(/^\/api\/v1\/control-requests\/([a-f0-9-]{36})$/);
 if(request.method==='GET'&&statusMatch){
  requireBearer(request,context.config.runnerToken,'runner');const meta={id:statusMatch[1],runnerId:request.headers['x-agentos-runner'],digest:request.headers['x-agentos-request-digest']};
  const pending=receipts.pending.get(meta.id);if(pending)receipts.check(pending,meta);
  const saved=await receipts.committed(meta);if(saved){await receiptAllowed(context,meta,saved);json(response,200,{protocol:CONTROL_PROTOCOL,state:'committed',response:saved});}
  else json(response,200,{protocol:CONTROL_PROTOCOL,state:pending?'pending':'unknown'});return true;
 }
 const id=request.headers['x-agentos-request-id'];if(!id)return false;
 requireBearer(request,context.config.runnerToken,'runner');if(request.method!=='POST'||!validRequestId(id))throw Object.assign(new Error('Invalid control request ID'),{statusCode:400});
 const body=await readJson(request);if(!criticalControl(pathname,body)||typeof body.runnerId!=='string')throw Object.assign(new Error('Unsupported durable control operation'),{statusCode:400});
 const meta={id,runnerId:body.runnerId,leaseId:body.leaseId,jobId:pathname.match(/^\/api\/v1\/jobs\/([^/]+)\//)?.[1],route:pathname,digest:controlDigest(pathname,body),executable:pathname.endsWith('/environment-claim')||pathname.endsWith('/environment-renew')||pathname==='/api/v1/jobs/lease'||pathname.endsWith('/events')&&body.type==='started'};
 request.controlBody=body;request.controlMeta=meta;
 let pending=receipts.pending.get(id);
 if(pending)receipts.check(pending,meta);
 else{
  const promise=(async()=>{const saved=await receipts.committed(meta);if(saved){await receiptAllowed(context,meta,saved);return {status:200,body:saved};}
   const capture={headersSent:false,writeHead(status){this.status=status;this.headersSent=true;},end(raw){this.body=JSON.parse(raw.toString());}};
   await route({...context,request,response:capture});return {status:capture.status,body:capture.body};})();
  pending={...meta,promise};receipts.pending.set(id,pending);promise.finally(()=>{if(receipts.pending.get(id)===pending)receipts.pending.delete(id);}).catch(()=>{});
 }
 const result=await pending.promise;if(result.status===200)await receiptAllowed(context,meta,result.body);json(response,result.status,result.body);return true;
}

async function validateSourceDocumentFiles(dataDir,job,result){
 if(job?.taskIntent!=='analysis'||result.handoffGate?.passed!==true||!Array.isArray(result.exportFiles))throw new Error('Source document artifacts require the current analysis handoff');
 const files=[];
 for(const file of result.exportFiles){
  if(file.kind==='document')files.push(...await validateReportFiles(dataDir,job.id,[file]));
  else{
   const prior=job.reportFiles?.find(f=>f.id===file.id&&f.sha256===file.sha256&&f.verificationHash===file.verificationHash);
   if(!prior){
    const {validateNewCsvArtifact}=await import('../shared/verified-csv-artifact.js');
    await validateNewCsvArtifact(dataDir,job,file);
   }
   files.push(...await validateReportFiles(dataDir,prior?.sourceJobId??job.id,[prior??file]));
  }
 }
 return files;
}
