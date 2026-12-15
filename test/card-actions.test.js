import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonStore } from '../src/shared/store.js';
import { LiveCards } from '../src/control-plane/live-cards.js';
import { jobCard, jobActionVersion } from '../src/control-plane/message-cards.js';
import { handleCardAction } from '../src/control-plane/card-actions.js';
import { createControlPlane, notifyJobEvent } from '../src/control-plane/server.js';
import { AgentRunner } from '../src/runner/index.js';
import { executeTaskProcess } from '../src/runner/task-process.js';

async function setup(t, autoCleanup = true) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentos-action-test-'));
  const store = new JsonStore(path.join(directory, 'store.json'));
  let sequence = 0;
  const notices = [];
  const feishu = { sendCard: async () => ({ message_id: `om_${++sequence}` }), replyCard: async () => ({ message_id: `om_${++sequence}` }),
    updateCard: async () => {}, reply: async (...args) => { notices.push(args); } };
  const cards = new LiveCards(store, feishu, { intervalMs: 0 });
  const context = { store, cards, feishu, projects: { ownerOpenIdsByProfile: { owner: ['admin'], pm: ['admin-pm'] } },
    agents: { agents: { owner_intake: { profile: 'owner' }, pm: { profile: 'pm' } } } };
  context.notifyJobEvent = (result) => notifyJobEvent(context, result);
  const create = async (status = 'awaiting_clarification', taskIntent = 'implementation') => {
    const { job } = await store.createJob({ stage: 'owner_intake', agentProfile: 'owner', originProfile: 'owner', senderId: 'creator',
      chatId: 'group', projectId: 'demo', projectName: 'demo', workflow: 'full_delivery', taskIntent, instruction: '原始要求', status });
    const key = `job:${job.id}:first`;
    const messageId = await cards.upsert(key, jobCard(job), { chatId: 'group', replyTo: null, profile: 'owner' },
      { terminal: !['queued', 'running'].includes(status), immediate: true });
    const event = (action, extra = {}) => ({ type: 'card.action.trigger', event_id: `event-${++sequence}`, operator_id: 'creator',
      chat_id: 'group', message_id: messageId, agent_profile: 'owner', card_content: JSON.stringify(jobCard(job)),
      action_value: JSON.stringify({ action, version: jobActionVersion(job) }), ...extra });
    return { job, key, event };
  };
  if (autoCleanup) t.after(async () => { await cards.stop(); await rm(directory, { recursive: true, force: true }); });
  return { context, create, store, cards, directory, feishu, notices };
}

test('waiting card has bounded form and state-specific buttons, no callbacks on form submit', () => {
  const job = { id: 'JOB-test', stage: 'owner_intake', events: [], status: 'awaiting_clarification', createdAt: new Date().toISOString() };
  const card = jobCard(job);
  const form = card.body.elements.find((e) => e.tag === 'form');
  assert.equal(form.elements[0].required, true);
  assert.equal(form.elements[0].max_length, 1000);
  assert.equal(form.elements[1].behaviors, undefined);
  assert.match(form.elements[1].name, /^clarify_/);
  assert.ok(card.body.elements.length <= 5);
  assert.doesNotMatch(JSON.stringify(jobCard({ ...job, status: 'cancelled' })), /"tag":"button"/);
});

test('clarification is atomic, duplicate event retries do not rerun, old card cannot cancel new attempt', async (t) => {
  const { context, create, store } = await setup(t);
  const { job, event } = await create('awaiting_clarification', 'analysis');
  const submit = event('clarify', { action_name: `clarify_${jobActionVersion(job)}`, form_value: JSON.stringify({ clarification: '允许只读分析路径 D:/demo' }) });
  assert.equal((await handleCardAction(context, submit)).ok, true);
  assert.equal((await handleCardAction(context, submit)).ok, true);
  const updated = await store.getJob(job.id);
  assert.equal(updated.status, 'queued');
  assert.equal(updated.events.filter((e) => e.type === 'clarification_received').length, 1);
  assert.equal((await handleCardAction(context, event('cancel'))).ok, false);
  assert.equal((await store.getJob(job.id)).status, 'queued');
});

test('overlapping deliveries share one scoped card read, effect, presentation and audit per exact request', async t => {
  const { context, create, store, cards } = await setup(t);
  const { job, event } = await create('awaiting_clarification', 'analysis');
  const submit = event('clarify', { action_name: `clarify_${jobActionVersion(job)}`,
    form_value: JSON.stringify({ clarification: '补充只读说明' }) });
  await store.transact(s => { s.jobs.push({ id: 'unrelated', result: { text: '旧记录'.repeat(20000) } }); });
  const select = store.select.bind(store);
  const full = store.readMetrics.full;
  let writes = 0;
  const upsert = cards.upsert.bind(cards);
  cards.upsert = (...args) => { writes++; return upsert(...args); };
  store.select = async fn => {
    const value = await select(fn);
    assert.equal(JSON.stringify(value)?.includes('旧记录旧记录') ?? false, false);
    return value;
  };
  const results = await Promise.all([...Array.from({length: 8}, () =>
    handleCardAction({...context}, structuredClone(submit))),
    handleCardAction({...context}, {...submit, operator_id:'not-the-creator'}),
    handleCardAction({...context}, {...submit, message_id:'other-card'})]);
  assert.ok(results.slice(0,8).every(r => r.ok));
  assert.equal(results[8].ok, false);
  assert.equal(results[9].ignored, true);
  assert.equal(store.readMetrics.full, full);
  assert.equal(writes, 1);
  assert.equal((await store.getJob(job.id)).events.filter(e => e.type === 'clarification_received').length, 1);
  const audit = await store.select(s => s.cardCallbackAudit);
  assert.deepEqual(audit.map(x => x.outcome).sort(), ['accepted','ignored','rejected']);
  assert.equal((await handleCardAction(context, submit)).ok, true);
  assert.equal(writes, 2, 'later delivery can repair presentation');
});

test('failed card delivery releases its in-flight slot and the original callback can resume', async t => {
  const { context, create, store } = await setup(t);
  const { job, event } = await create('awaiting_clarification', 'analysis');
  const submit = event('clarify', {action_name: `clarify_${jobActionVersion(job)}`, form_value:{ clarification:'继续' }});
  const select = store.select.bind(store);
  store.select = async () => {throw Error('temporary load failure');};
  await assert.rejects(handleCardAction(context, submit), /temporary load failure/);
  store.select = select;
  assert.equal((await handleCardAction(context, submit)).ok, true);
  assert.equal((await store.getJob(job.id)).status, 'queued');
});

test('ordinary creator cannot continue implementation from a clarification card; administrator can', async (t) => {
  const { context, create, store } = await setup(t);
  const { job, event } = await create('awaiting_clarification', 'implementation');
  const submit = (operatorId) => event('clarify', { operator_id: operatorId,
    action_name: `clarify_${jobActionVersion(job)}`, form_value: JSON.stringify({ clarification: '继续修改登录接口' }) });
  assert.equal((await handleCardAction(context, submit('creator'))).ok, false);
  assert.equal((await store.getJob(job.id)).status, 'awaiting_clarification');
  assert.equal((await handleCardAction(context, submit('admin'))).ok, true);
  assert.equal((await store.getJob(job.id)).status, 'queued');
});

test('reject stranger, cross-profile and cross-chat; creator cannot approve; administrator can approve only once', async (t) => {
  const { context, create, store } = await setup(t);
  const { job, event } = await create('awaiting_approval');
  assert.equal((await handleCardAction(context, event('approve'))).ok, false);
  assert.equal((await handleCardAction(context, event('cancel', { operator_id: 'stranger' }))).ok, false);
  assert.equal((await handleCardAction(context, event('cancel', { agent_profile: 'pm', operator_id: 'admin-pm' }))).ignored, true);
  assert.equal((await handleCardAction(context, event('cancel', { chat_id: 'other' }))).ignored, true);
  const approve = event('approve', { operator_id: 'admin' });
  assert.equal((await handleCardAction(context, approve)).ok, true);
  assert.equal((await handleCardAction(context, approve)).ok, true);
  assert.equal((await store.read()).jobs.length, 2);
  assert.equal((await store.getJob(job.id)).status, 'completed');
  assert.equal((await store.read()).jobs[1].agentProfile, 'pm');
});

test('queued cancellation prevents lease; late completion and stale lease cannot revive a task', async (t) => {
  const { context, create, store } = await setup(t);
  const { job, event } = await create('queued');
  assert.equal((await handleCardAction(context, event('cancel'))).ok, true);
  assert.equal(await store.leaseNext('runner'), null);
  await assert.rejects(store.appendEvent(job.id, { type: 'completed', result: { outcome: 'ready' } }), /terminal/);
  const { job: running } = await create('queued');
  const leased = await store.leaseNext('runner');
  await store.cancel(running.id, 'creator', 'cancel-running');
  await assert.rejects(store.appendEvent(running.id, { type: 'cancelled', runnerId: 'other', leaseId: leased.lease.id, processesExited: true }), /lease/);
  assert.equal((await store.getJob(running.id)).status, 'cancelling');
});

test('expired lease requests stop instead of spawning a second worker', async (t) => {
  const { create, store } = await setup(t);
  const { job } = await create('queued');
  await store.leaseNext('old', [], -1);
  assert.equal(await store.leaseNext('new'), null);
  assert.equal((await store.getJob(job.id)).status, 'cancelling');
});

test('HTTP callback -> cancellation poll -> actual worker AND descendant exit -> cancelled card', { timeout: 20000 }, async (t) => {
  const { directory, feishu, cards: fixtureCards } = await setup(t, false);
  const app = await createControlPlane({ dataDir: directory, storeFile: path.join(directory, 'integration.json'),
    adminToken: 'test-admin', runnerToken: 'test-runner',
    projects: { projects: { demo: {} }, chatProjectMap: { group: 'demo' }, ownerOpenIdsByProfile: { owner: ['admin'] } },
    agents: { agents: { owner_intake: { profile: 'owner' } } }, feishuClient: feishu,
    conversationResponder: async () => ({ action: 'reply', reply: 'unused' }) });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { job } = await app.store.createJob({ stage: 'owner_intake', agentProfile: 'owner', originProfile: 'owner', senderId: 'creator',
    chatId: 'group', projectId: 'demo', projectName: 'demo', workflow: 'full_delivery', instruction: 'fixture only' });
  const leased = await app.store.leaseNext('test-worker');
  let signalReady;
  const ready = new Promise((resolve) => { signalReady = resolve; });
  const fixture = fileURLToPath(new URL('../test-support/cancellable-worker.mjs', import.meta.url));
  const runner = new AgentRunner({ serverUrl: base, runnerToken: 'test-runner', runnerId: 'test-worker' },
    (job, config, emit, signal) => executeTaskProcess(job, config, async (event) => {
      if (event.type === 'fixture_ready') signalReady(event);
      await emit(event);
    }, signal, fixture));
  const running = runner.run(leased);
  running.catch((error) => t.diagnostic(`Runner failed: ${error.message}`));
  t.after(async () => {
    const current = await app.store.getJob(job.id);
    if (current.status === 'running') await app.store.cancel(job.id, 'admin', 'test-cleanup');
    await running.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    await app.conversations.stop(); await app.cards.stop(); await fixtureCards.stop();
    await new Promise((resolve) => app.server.close(resolve));
    await app.store.queue;
    await rm(directory, { recursive: true, force: true });
  });
  t.diagnostic('Awaiting fixture readiness');
  const pids = await ready;
  t.diagnostic('Fixture ready');
  const current = await app.store.getJob(job.id);
  const key = `job:${job.id}:${current.events.find((e) => e.type === 'started').id}`;
  await app.cards.flush(key, true);
  t.diagnostic('Card flushed');
  const card = (await app.store.read()).cardMessages[key];
  const response = await fetch(`${base}/api/v1/events/card-action`, { method: 'POST',
    headers: { authorization: 'Bearer test-admin', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'card.action.trigger', event_id: 'stop-integration', operator_id: 'creator', chat_id: 'group',
      agent_profile: 'owner', message_id: card.messageId, card_content: JSON.stringify(card.card),
      action_value: JSON.stringify({ action: 'cancel', version: jobActionVersion(current) }) }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
  t.diagnostic('Cancellation callback accepted');
  await running;
  assert.equal((await app.store.getJob(job.id)).status, 'cancelled');
  for (const pid of [pids.parentPid, pids.childPid]) assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('owned card actions work without optional remote card_content; missing ownership still fails closed',async t=>{
 const {context,create,store}=await setup(t);const {job,event}=await create('awaiting_clarification','analysis');
 assert.equal((await handleCardAction(context,event('refresh',{card_content:''}))).ok,true);
 assert.equal((await handleCardAction(context,event('cancel',{card_content:undefined,message_id:'unowned-card'}))).ignored,true);
 assert.equal((await store.getJob(job.id)).status,'awaiting_clarification');
 assert.equal((await handleCardAction(context,event('cancel',{card_content:undefined}))).ok,true);
 const audit=(await store.read()).cardCallbackAudit;assert.equal(audit.at(-1).outcome,'accepted');assert.equal(audit.at(-1).cardContentPresent,false);assert.equal(audit.at(-2).outcome,'ignored');
});

test('legacy expired approval renewal is idempotent and resumes under read-only policy',async t=>{
 const {writeFile}=await import('node:fs/promises');const {planQuery}=await import('../src/shared/environment-access.js');const {refreshExpiredApprovalCards}=await import('../src/control-plane/approval-expiry.js');
 const {context,create,store,cards,directory}=await setup(t);const old=process.env.AGENTOS_ENVIRONMENTS_FILE;process.env.AGENTOS_ENVIRONMENTS_FILE=path.join(directory,'env.json');t.after(()=>{if(old)process.env.AGENTOS_ENVIRONMENTS_FILE=old;else delete process.env.AGENTOS_ENVIRONMENTS_FILE;});
 const config={version:1,environments:{uat:{projectId:'demo',tier:'uat',kind:'nacos',baseUrl:'http://example.test/nacos',credentialRef:'fixture',membersRead:true,ownerOpenIdsByProfile:{owner:['ou_admin']},queries:{investigate:{reviewed:true,mode:'investigate',description:'test only',namespaces:['uat'],maxRows:20,timeoutMs:5000,parameters:[{name:'purpose',type:'string'}]}}}}};await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(config));
 const plan=planQuery(config,{environmentId:'uat',queryId:'investigate',parameters:['查看配置']},'demo',{profile:'owner',senderId:'creator'},Date.now()-16*60000);
 const {job,key,event}=await create('awaiting_environment_approval','analysis');await store.transact(s=>{const j=s.jobs.find(x=>x.id===job.id);j.environmentAccess={...plan,approvalRequired:true,approvedBy:null,approvedAt:null};});
 const current=await store.getJob(job.id);const originalMessage=(await store.read()).cardMessages[key].messageId;
 await cards.upsert(key,jobCard(current,Date.parse(plan.expiresAt)-1000),{chatId:'group',replyTo:null,profile:'owner'},{terminal:true,immediate:true});
 await refreshExpiredApprovalCards(context);
 let state=await store.read();assert.match(JSON.stringify(state.cardMessages[key].card),/renew_environment/);assert.doesNotMatch(JSON.stringify(state.cardMessages[key].card),/"action":"approve_environment"/);assert.equal(state.jobs[0].environmentAccess.scopeHash,plan.scopeHash);assert.equal(state.jobs[0].status,'awaiting_environment_approval');
 const renewal=event('renew_environment',{card_content:'',message_id:originalMessage,action_value:JSON.stringify({action:'renew_environment',version:jobActionVersion(current)})});
 assert.equal((await handleCardAction(context,renewal)).ok,true);assert.equal((await handleCardAction(context,renewal)).ok,true);
 const renewed=await store.getJob(job.id);assert.equal(renewed.status,'queued');assert.equal(renewed.environmentAccess.approvedBy,'policy:read-only');assert.deepEqual(renewed.environmentAccess.parameters,plan.parameters);assert.notEqual(renewed.environmentAccess.scopeHash,plan.scopeHash);assert.equal(renewed.events.filter(e=>e.type==='environment_policy_authorized').length,1);

 assert.equal((await handleCardAction(context,event('approve_environment',{card_content:'',action_value:JSON.stringify({action:'approve_environment',version:jobActionVersion(current)})}))).ok,false);
});

test('stale refresh repairs presentation without mutation; stale mutations and foreign actors never broadcast',async t=>{
 const {context,create,store,notices}=await setup(t);const {job,event}=await create('running','analysis');
 const before=await store.getJob(job.id),stale=JSON.stringify({action:'refresh',version:'old-version'});
 assert.equal((await handleCardAction(context,event('refresh',{action_value:stale}))).ok,true);
 assert.deepEqual(await store.getJob(job.id),before);
 assert.equal((await handleCardAction(context,event('cancel',{action_value:JSON.stringify({action:'cancel',version:'old-version'})}))).ok,false);
 const denied=event('refresh',{operator_id:'someone-else'});assert.equal((await handleCardAction(context,denied)).ok,false);
 assert.equal((await handleCardAction(context,denied)).ok,false);assert.equal(notices.length,0);
 const audit=(await store.read()).cardCallbackAudit.at(-1);assert.equal(audit.operatorId,'someone-else');assert.equal(audit.action,'refresh');
 assert.deepEqual(await store.getJob(job.id),before);
});

test('same refresh event persists a small receipt and never refreshes again after restart or changes actor/group',async t=>{
 const{context,create,store,feishu}=await setup(t);const{event}=await create('completed','analysis');let updates=0;feishu.updateCard=async()=>{updates++;};const e=event('refresh');
 assert.equal((await handleCardAction(context,e)).ok,true);assert.equal(updates,1);
 const receipts=await store.select(s=>s.effects);assert.ok(JSON.stringify(receipts).length<600);
 const restarted={...context,store:new JsonStore(store.file)},read=restarted.store.read.bind(restarted.store);restarted.store.read=()=>{throw Error('Duplicate refresh cannot read full history');};
 assert.equal((await handleCardAction(restarted,e)).duplicate,true);assert.equal(updates,1);restarted.store.read=read;
 for(const changed of[{...e,operator_id:'someone-else'},{...e,chat_id:'other-group'},{...e,message_id:'other-card'}])assert.equal((await handleCardAction(restarted,changed)).ignored,true);
});
test('lost refresh acknowledgement while native update is pending returns duplicate receipt without concurrent rerender',async t=>{
 const{context,create,feishu}=await setup(t);const{event}=await create('completed','analysis');let enter,release,updates=0;const entered=new Promise(r=>enter=r);feishu.updateCard=()=>{updates++;enter();return new Promise(r=>release=r);};const e=event('refresh');
 const first=handleCardAction(context,e);await entered;const second=await handleCardAction(context,e);assert.equal(second.duplicate,true);assert.equal(updates,1);release();assert.equal((await first).ok,true);
});


test('environment clarification card accepts actual confirmation for same or changed tier without replaying old denial',async t=>{
 const {sourceEnvironmentConflict}=await import('../src/shared/source-environments.js');
 for(const [answer,selected]of [['prd','prd'],['确认本次查PRD生产环境。','prd'],['SIT测试环境','sit']]){
  const {context,create,store,cards}=await setup(t);
  const project={analysisSourceMode:'isolated',analysisEnvironments:{prd:{runtimeTier:'prd'},sit:{runtimeTier:'uat'}}};context.projects.projects={demo:project};
  const {job,event,key}=await create('awaiting_clarification','analysis');
  await store.transact(s=>{const j=s.jobs.find(x=>x.id===job.id);j.sourceEnvironment='prd';j.currentQuestion='PRD环境（不是生产）';j.result={outcome:'needs_clarification',environmentConflict:{code:'SOURCE_ENVIRONMENT_CONFLICT'}};j.reportFiles=[{id:'saved-file'}];});
  const current=await store.getJob(job.id);await cards.upsert(key,jobCard(current),{chatId:'group',replyTo:null,profile:'owner'},{terminal:true,immediate:true});
  const submit=event('clarify',{action_name:`clarify_${jobActionVersion(current)}`,form_value:JSON.stringify({clarification:answer})});
  const first=await handleCardAction(context,submit);assert.equal(first.ok,true,JSON.stringify(first));const again=await handleCardAction(context,submit);assert.equal(again.ok,true,JSON.stringify(again));
  const updated=await store.getJob(job.id);assert.equal(updated.status,'queued');assert.equal(updated.sourceEnvironment,selected);assert.equal(updated.senderId,'creator');assert.equal(sourceEnvironmentConflict(project,selected,updated.currentQuestion),null);assert.equal(updated.events.filter(e=>e.type==='clarification_received').length,1);
  assert.equal(updated.reportFiles.length,selected==='prd'?1:0);
 }
});
test('environment clarification cannot be bypassed with ordinary continue or ambiguous tier',async t=>{
 const {context,create,store}=await setup(t);context.projects.projects={demo:{analysisSourceMode:'isolated',analysisEnvironments:{prd:{runtimeTier:'prd'},sit:{runtimeTier:'uat'}}}};
 const {job,event}=await create('awaiting_clarification','analysis');await store.transact(s=>{s.jobs.find(x=>x.id===job.id).result={outcome:'needs_clarification',environmentConflict:{code:'SOURCE_ENVIRONMENT_CONFLICT'}};});
 for(const answer of ['继续','SIT生产环境'])assert.equal((await handleCardAction(context,event('clarify',{action_name:`clarify_${jobActionVersion(job)}`,form_value:JSON.stringify({clarification:answer})}))).ok,false);
 await assert.rejects(store.resumeClarification(job.id,{instruction:'继续'}),/确认本次运行环境/);assert.equal((await store.getJob(job.id)).status,'awaiting_clarification');
});
