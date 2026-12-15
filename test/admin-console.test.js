import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createControlPlane } from '../src/control-plane/server.js';
import{deliveryFailure,deliveryFingerprint}from'../src/shared/delivery-retry.js';
import { adminOverview } from '../src/control-plane/admin-view.js';

test('admin overview keeps a runner online while it holds a live job lease', () => {
  const now = Date.now();
  const overview = adminOverview({
    jobs: [{ status: 'running', lease: { runnerId: 'runner-1', expiresAt: new Date(now + 60_000).toISOString() } }],
    runners: { 'runner-1': { runnerId: 'runner-1', lastSeenAt: new Date(now - 60_000).toISOString() } },
  }, {}, now);
  assert.equal(overview.runner.online, true);
  assert.deepEqual(overview.runnerPool, { total: 1, online: 1, busy: 1 });
});

test('admin runner pool ignores historical heartbeat records when reporting current capacity', () => {
  const now = Date.now();
  const overview = adminOverview({ jobs: [], runners: {
    old: { runnerId: 'old', lastSeenAt: new Date(now - 86_400_000).toISOString() },
    'runner-1': { runnerId: 'runner-1', lastSeenAt: new Date(now - 1_000).toISOString() },
    'runner-2': { runnerId: 'runner-2', lastSeenAt: new Date(now - 1_000).toISOString() },
  } }, { runnerConcurrency: 3 }, now);
  assert.deepEqual(overview.runnerPool, { total: 3, online: 2, busy: 0 });
  assert.deepEqual(overview.runners.map((runner) => runner.runnerId).sort(), ['runner-1', 'runner-2']);
});

test('local admin console serves task records and safely updates runtime settings', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentos-admin-'));
  const runtimeFile = path.join(directory, 'codex-runtime.local.json');
  const app = await createControlPlane({
    host: '127.0.0.1', port: 0, dataDir: directory,
    storeFile: path.join(directory, 'agentos.json'), codexRuntimeFile: runtimeFile,
    adminToken: 'admin', runnerToken: 'runner',
    projects: { chatProjectMap: {}, projects: { demo: { displayName: 'Demo' } } },
    agents: { agents: {} }, conversationResponder: async () => ({ action: 'reply', intent: 'none', reply: 'ok' }),
    feishuClient: { enabled: false, reply: async () => {}, send: async () => {} },
    websiteBrowser: { health: async () => ({ running: true, windows: 2 }), close: async () => {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => app.server.close(resolve)); await app.conversations.stop(); await rm(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const created = await app.store.createJob({ projectId: 'demo', projectName: 'Demo', workflow: 'developer_delivery',
    stage: 'developer', instruction: '修复登录异常', status: 'running' });
  await app.store.appendEvent(created.job.id, { type: 'completed', result: { outcome: 'ready', finalMessage: '已经修复',
    model: 'gpt-5.6-sol', reasoningEffort: 'high', timing: { totalMs: 3200 } } });
  await app.store.transact((state) => { state.jobs[0].status = 'completed'; });

  const page = await fetch(`${base}/admin`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /AgentOS 控制台/);
  assert.match(html, /data-view="checkins"/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const cookie = page.headers.get('set-cookie').split(';')[0];

  await app.store.transact(s=>{s.cardMessages??={};const e={revision:2,deliveredRevision:1,card:{text:'private payload'},destination:{profile:'bot',replyTo:'root'}};deliveryFailure('cardMessages',e,e,{status:403},1);s.cardMessages['held-test']=e;});
  assert.equal((await fetch(base+'/api/v1/admin/deliveries')).status,401);
  const held=await(await fetch(base+'/api/v1/admin/deliveries',{headers:{cookie}})).json();assert.equal(held.deliveries.length,1);assert.ok(!JSON.stringify(held).includes('private payload'));
  const resume=base+'/api/v1/admin/deliveries/resume',request={group:'cardMessages',key:'held-test',fingerprint:held.deliveries[0].fingerprint};
  assert.equal((await fetch(resume,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(request)})).status,401);
  const resumeHeaders={cookie,origin:base,'x-agentos-admin':'1','content-type':'application/json'};
  assert.equal((await fetch(resume,{method:'POST',headers:resumeHeaders,body:JSON.stringify({...request,fingerprint:'wrong'})})).status,409);
  assert.equal((await fetch(resume,{method:'POST',headers:resumeHeaders,body:JSON.stringify(request)})).status,200);
  await app.store.transact(s=>{delete s.cardMessages['held-test'];});
  const prune=base+'/api/v1/admin/source-snapshots/prune';
  assert.equal((await fetch(prune,{method:'POST',headers:{cookie,'content-type':'application/json'},body:'{}'})).status,401);
  for(const body of [{},{apply:true}]){
    const response=await fetch(prune,{method:'POST',headers:{cookie,origin:base,'x-agentos-admin':'1','content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);const result=await response.json();assert.equal(result.ok,true);assert.equal(result.results[0].projectId,'demo');
  }

  assert.equal((await fetch(`${base}/api/v1/admin/usage`)).status,401);
  const checkinsUrl = base+'/api/v1/admin/checkins';
  assert.equal((await fetch(checkinsUrl)).status,401);
  const checkinsResponse = await fetch(checkinsUrl,{headers:{cookie}});
  assert.equal(checkinsResponse.status,200);
  assert.equal(checkinsResponse.headers.get('cache-control'),'no-store');
  assert.deepEqual((await checkinsResponse.json()).statistics.totalRanking,[]);
  assert.equal((await fetch(checkinsUrl+'?day=2026-02-30',{headers:{cookie}})).status,400);
  assert.equal((await fetch(`${base}/api/v1/admin/usage/export.xlsx`)).status,401);
  const exported=await fetch(`${base}/api/v1/admin/usage/export.xlsx`,{headers:{cookie}});
  assert.equal(exported.status,200);assert.match(exported.headers.get('content-type'),/spreadsheetml/);assert.equal(Buffer.from(await exported.arrayBuffer()).subarray(0,2).toString(),'PK');
  assert.equal((await fetch(`${base}/api/v1/admin/usage/export.xlsx?end=invalid`,{headers:{cookie}})).status,400);

  const usageResponse=await fetch(`${base}/api/v1/admin/usage`,{headers:{cookie}});
  assert.equal(usageResponse.status,200);assert.equal((await usageResponse.json()).usage.summary.messages,0);
  assert.equal((await fetch(`${base}/api/v1/admin/usage?start=2026-02-30`,{headers:{cookie}})).status,400);
  const overview = await fetch(`${base}/api/v1/admin/overview`, { headers: { cookie } });
  assert.equal(overview.status, 200);
  const summary = await overview.json();
  assert.equal(summary.overview.counts.completed24h, 1);
  assert.equal(summary.overview.recent[0].model, 'gpt-5.6-sol');
  await app.store.transact(s=>{
    const original=s.jobs[0];
    s.jobs.push({...original,id:'marked-maintenance',originalQuestion:'【维护自测】演示',result:{outcome:'ready'}},
      {...original,id:'partial-result',result:{outcome:'partial'}});
  });
  const corrected=await(await fetch(`${base}/api/v1/admin/overview`,{headers:{cookie}})).json();
  assert.equal(corrected.overview.counts.completed24h,1);
  assert.equal(corrected.overview.counts.partial24h,1);
  assert.equal(corrected.overview.counts.maintenance24h,1);
  assert.equal(corrected.overview.performance.successRate,50);
  const include=await(await fetch(`${base}/api/v1/admin/overview?includeMaintenance=true`,{headers:{cookie}})).json();
  assert.equal(include.overview.counts.completed24h,2);
  assert.equal(include.overview.metricPolicy.includeMaintenance,true);

  const browser = await fetch(`${base}/api/v1/admin/browser-health`, { headers: { cookie } });
  assert.deepEqual(await browser.json(), { ok: true, mode: 'shared-chrome', running: true, windows: 2 });

  const denied = await fetch(`${base}/api/v1/admin/settings/runtime`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 401);
  const saved = await fetch(`${base}/api/v1/admin/settings/runtime`, { method: 'PUT', headers: {
    cookie, origin: base, 'x-agentos-admin': '1', 'content-type': 'application/json',
  }, body: JSON.stringify({ model: 'gpt-6-astra', reasoningEffort: 'xhigh' }) });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).runtime, { model: 'gpt-6-astra', reasoningEffort: 'xhigh' });
  assert.deepEqual(JSON.parse(await readFile(runtimeFile, 'utf8')), { model: 'gpt-6-astra', reasoningEffort: 'xhigh' });
  assert.equal((await app.store.read()).adminAudit.at(-1).action, 'runtime_settings_changed');
  const settings = base + '/api/v1/admin/settings/runtime';
  const put = body => fetch(settings, {method:'PUT',headers:{cookie,origin:base,
    'x-agentos-admin':'1','content-type':'application/json'}, body:JSON.stringify(body)});
  const load = () => fetch(settings,{headers:{cookie}}).then(r=>r.json());
  assert.equal((await put({model:'gpt-6.3-astra'})).status,200);
  assert.deepEqual((await load()).runtime,{model:'gpt-6.3-astra',reasoningEffort:'xhigh'});
  assert.equal((await load()).models.filter(m=>m.id==='gpt-6.3-astra').length,1);
  assert.equal((await put({model:'custom-synthetic-model'})).status,200);
  assert.equal((await put({reasoningEffort:'high'})).status,200);
  const custom=await load();
  assert.ok(custom.models.some(m=>m.id===custom.runtime.model&&m.id==='custom-synthetic-model'));
  assert.equal((await put({model:null,reasoningEffort:null})).status,200);
  assert.deepEqual((await load()).runtime,{model:null,reasoningEffort:null});
  assert.ok(!(await load()).models.some(m=>m.id==='custom-synthetic-model'));
});
