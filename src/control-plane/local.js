import {installDailyLogs} from '../shared/daily-logs.js';
import path from 'node:path';
import {stateView} from '../shared/state-view.js';
import {publishQuestion} from './questions.js';
import {loadHarness} from '../runner/harness.js';
import {verifySnapshot} from '../runner/source-snapshot.js';
import {recoverLocalExecutions} from '../runner/local-executions.js';
import {nativeInvestigationEngine} from '../runner/investigation-entry.js';
import { loadConversationSettings } from './conversation-settings.js';
import { randomBytes } from 'node:crypto';
import { createControlPlane } from './server.js';
import { startLarkEventSources } from './lark-event-source.js';
import { createRunnerPool } from '../runner/index.js';
import { runnerConfig } from '../runner/config.js';

async function main() {
  if(process.env.AGENTOS_LOG_DIR)installDailyLogs(process.env.AGENTOS_LOG_DIR);
  const adminToken = process.env.AGENTOS_ADMIN_TOKEN || randomBytes(32).toString('hex');
  const runnerToken = process.env.AGENTOS_RUNNER_TOKEN || randomBytes(32).toString('hex');
  const app = await createControlPlane({
    adminToken,
    runnerToken,
    feishu: { transport: 'lark-cli' },
  });
  const {server,config,projects,agents,store}=app;
  const localExecutionRegistry=path.join(config.dataDir,'local-executions');
  await recoverLocalExecutions(store,localExecutionRegistry,{reviewCheckpoint:async job=>{
    const profile=job.originProfile??job.agentProfile,agent=Object.values(agents.agents).find(a=>a.profile===profile),project=projects.projects[job.projectId];
    if(!agent?.systemAssistant||!project||projects.retiredChatIds?.includes(job.chatId)||agent.allowedChatIds&&!agent.allowedChatIds.includes(job.chatId)||(projects.chatProfileProjectMap?.[job.chatId]?.[profile]??projects.chatProjectMap?.[job.chatId])!==job.projectId)return false;
    if(job.taskIntent!=='analysis'||!job.continuousInvestigation||job.stage!=='developer'||!job.analysisSourceSnapshot||job.analysisSourceSnapshot.environment!==job.sourceEnvironment)return false;
    const continuation=job.analysisContinuation;
    const nativeCheckpoint=continuation?.executionEngine===nativeInvestigationEngine
      && continuation.questionId===job.questionId&&continuation.workspace===job.analysisSourceSnapshot.workspace
      && typeof continuation.threadId==='string'&&continuation.threadId.length>0
      && /^[a-f0-9]{64}$/.test(continuation.harnessFingerprint??'');
    if(!nativeCheckpoint&&!(job.context??[]).some(e=>e.result?.harness?.fingerprint))return false;
    await loadHarness(nativeCheckpoint?{...job,executorRecovery:{reviewPending:true}}:job);
    await verifySnapshot(project,job.analysisSourceSnapshot);return true;
  }});
  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  console.log(`[control-plane] listening on http://${config.host}:${config.port}`);
  const enrolledQuestions=await stateView(store,s=>[...new Set(Object.values(s.environmentEnrollments??{}).map(e=>e.questionId))].filter(id=>s.cardMessages?.[`question:${id}`]));
  for(const id of enrolledQuestions) {
    {
      try { await publishQuestion(app,id); } catch { console.error("[enrollment-card] 启动刷新未完成，可在卡片重试"); }
    }
  }
  const eventSources = await startLarkEventSources({
    serverUrl: `http://${config.host}:${config.port}`,
    adminToken: config.adminToken,
    dataDir: config.dataDir,
    reception: app.reception.policy,
    receptionOwners: projects.humanIdentities?.[app.reception.policy.humanId]??{},
    editedMentions: (await loadConversationSettings(config.conversationFile)).editedMentions,
    botReadPilot: app.botReadPilot,
    botInquiries: app.botInquiries,
    watchedChatIds: [...new Set([...Object.keys(projects.chatProjectMap ?? {}), ...Object.keys(projects.chatProfileProjectMap ?? {})])].filter(id=>!projects.retiredChatIds?.includes(id)),
    cliEntry: config.feishu.cliEntry,
    larkConfigFile: process.env.AGENTOS_LARK_CONFIG_FILE,
    eventConfigRoot: process.env.AGENTOS_EVENT_CONFIG_ROOT,
  }, agents.agents);
  const localRunnerConfig = await runnerConfig({
    serverUrl: `http://${config.host}:${config.port}`,
    runnerToken,
    localExecutionRegistry,
    dataDir:config.dataDir,
    projects: projects.projects,
    executor: process.env.AGENTOS_RUNNER_EXECUTOR || 'codex',
  });
  const localRunners = createRunnerPool(localRunnerConfig);
  const runnerRunning = Promise.all(localRunners.map((runner) => runner.start()));
  const stop = () => {
    app.botReadPilot?.stop();
    app.botInquiries?.stop();
    for (const { source } of eventSources) source.stop();
    for (const runner of localRunners) runner.stop();
    server.close();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
  await Promise.all([...eventSources.map(({ running }) => running), runnerRunning]);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
