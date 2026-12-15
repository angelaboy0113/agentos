const state = { overview: null, settings: null, records: [] };
let overviewSeq=0;
const titles = { overview: '运行概览', records: '任务记录', settings: '模型设置', knowledge: '团队知识', usage: '使用统计', checkins: '签到统计', deliveries: '投递待维护' };
const statusMap = {
  queued: ['排队中', 'warn'], running: ['执行中', 'live'], cancelling: ['停止中', 'warn'],
  completed: ['完整完成', 'good'], partial: ['部分完成', 'warn'], unverified: ['结果未标明', 'warn'], sent: ['已回复', 'good'], failed: ['失败', 'bad'],
  blocked: ['受阻', 'bad'], cancelled: ['已取消', 'bad'], awaiting_approval: ['待确认', 'warn'],
  awaiting_clarification: ['待补充', 'warn'], decided: ['待发送', 'live'], pending: ['处理中', 'live'],
};
const stageMap = { owner_intake: '项目负责人', pm: '产品经理', developer: '开发', qa: '测试', owner_audit: '审计', owner_report: '负责人汇总' };
const effortMap = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '超强' };
const modelLabels = { 'gpt-6.3-astra': 'GPT-6.3 Astra', 'gpt-6-astra': 'GPT-6 Astra', 'gpt-5.6-sol': 'GPT-5.6 Sol', 'gpt-5.6-terra': 'GPT-5.6 Terra', 'gpt-5.6-luna': 'GPT-5.6 Luna', 'gpt-5.5': 'GPT-5.5' };

document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view)));
document.querySelectorAll('[data-goto]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.goto)));
document.querySelector('#refresh').addEventListener('click', refreshCurrent);
document.querySelector('#overview-include-tests').addEventListener('change', loadOverview);
document.querySelector('#runtime-form').addEventListener('submit', saveRuntime);
document.querySelector('#close-drawer').addEventListener('click', closeDrawer);
document.querySelector('#drawer-backdrop').addEventListener('click', closeDrawer);
for (const id of ['record-kind', 'record-status']) document.querySelector(`#${id}`).addEventListener('change', loadRecords);
let searchTimer;
document.querySelector('#record-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadRecords, 220); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeDrawer();
  if (/^[123456]$/.test(event.key) && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) showView(['overview', 'records', 'settings', 'knowledge', 'usage', 'checkins'][Number(event.key) - 1]);
});

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers ?? {}) } });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`);
  return body;
}

async function loadOverview() {
  const seq=++overviewSeq;
  try {
    const { overview } = await api('/api/v1/admin/overview?includeMaintenance='+document.querySelector('#overview-include-tests').checked); if(seq!==overviewSeq)return; state.overview = overview;
    document.querySelector('#service-dot').classList.add('online');
    document.querySelector('#service-label').textContent = 'AgentOS 正常';
    setText('delivery-badge',overview.deliveryAttentionCount||'');const warning=document.querySelector('#delivery-warning');warning.hidden=!overview.deliveryAttentionCount;warning.textContent=`${overview.deliveryAttentionCount} 条投递待维护：自动重试已停止，点击核对`;
    const runtime = overview.runtime;
    document.querySelector('#hero-model').textContent = modelName(runtime.model);
    document.querySelector('#hero-effort').textContent = runtime.reasoningEffort ? `推理强度：${effortMap[runtime.reasoningEffort] ?? runtime.reasoningEffort}` : '推理强度继承本机 Codex 设置';
    setText('metric-active', overview.counts.active);
    setText('metric-completed', overview.counts.completed24h);
    setText('metric-success', overview.performance.successRate === null ? '—' : `${overview.performance.successRate}%`);
    setText('metric-median', duration(overview.performance.medianMs));
    setText('runner-state', overview.runnerPool?.total ? `${overview.runnerPool.online}/${overview.runnerPool.total} 在线 · ${overview.runnerPool.busy} 忙碌` : '尚未注册');
    setText('health-model', modelName(runtime.model)); setText('health-failed', `${overview.counts.blocked24h} / ${overview.counts.failed24h}`);
    const c=overview.counts;
    setText('metric-breakdown', `已结束 ${c.finished24h} · 完整 ${c.completed24h} · 部分 ${c.partial24h} · 受阻 ${c.blocked24h} · 失败 ${c.failed24h} · 结果未标明 ${c.unverified24h} · 取消 ${c.cancelled24h}；当前等待补充/审批 ${c.waiting}。维护自测 ${c.maintenance24h}（默认排除）；普通回复 ${c.replies24h}、接单回复 ${c.intake24h}（均不计成功）。`);
    const date=value=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(value));
    setText('metric-window', `滚动24小时：${date(overview.metricPolicy.from)} — ${date(overview.metricPolicy.to)}（北京时间，按结束时点统计）；耗时样本 ${overview.performance.sampleCount}。`);
    document.querySelector('#recent-list').innerHTML = overview.recent.length ? overview.recent.map(recordRow).join('') : '<div class="loading-row">暂无处理记录</div>';
    bindRecordButtons(document.querySelector('#recent-list'));
    document.querySelector('#audit-list').innerHTML = overview.audit.length ? overview.audit.map((item) => `<p>${escapeHtml(dateTime(item.at))} · ${item.type==='delivery_resume'?'已人工恢复原投递':'模型设置已更新'}</p>`).join('') : '<p>暂无变更</p>';
    markUpdated();
  } catch (error) { if(seq===overviewSeq)offline(error); }
}

async function loadRecords() {
  const params = new URLSearchParams({ kind: value('record-kind'), status: value('record-status'), q: value('record-search'), limit: '200' });
  try {
    const body = await api(`/api/v1/admin/records?${params}`); state.records = body.records;
    document.querySelector('#records-body').innerHTML = body.records.length ? body.records.map(recordTableRow).join('') : '<tr><td colspan="5" class="empty">没有符合条件的记录</td></tr>';
    bindRecordButtons(document.querySelector('#records-body')); markUpdated();
  } catch (error) { toast(error.message); }
}

async function loadSettings() {
  try {
    const body = await api('/api/v1/admin/settings/runtime'); state.settings = body;
    const options = [{ id: '', label: '继承本机 Codex', description: '沿用当前账号的默认模型', inherit: true }, ...body.models];
    document.querySelector('#model-options').innerHTML = options.map((model) => `<label class="model-choice${model.inherit ? ' inherit' : ''}"><input type="radio" name="model" value="${escapeHtml(model.id)}" ${model.id === (body.runtime.model ?? '') ? 'checked' : ''}><strong>${escapeHtml(model.label)}</strong><small>${escapeHtml(model.description)}</small></label>`).join('');
    const efforts = [{ id: '', label: '继承本机设置' }, ...body.efforts.map((id) => ({ id, label: effortMap[id] ?? id }))];
    document.querySelector('#reasoning-effort').innerHTML = efforts.map((item) => `<option value="${item.id}" ${item.id === (body.runtime.reasoningEffort ?? '') ? 'selected' : ''}>${item.label}</option>`).join('');
    markUpdated();
  } catch (error) { toast(error.message); }
}

async function saveRuntime(event) {
  event.preventDefault();
  const button = event.submitter; button.disabled = true; button.textContent = '正在保存';
  try {
    const model = new FormData(event.currentTarget).get('model') || null;
    const reasoningEffort = value('reasoning-effort') || null;
    const body = await api('/api/v1/admin/settings/runtime', { method: 'PUT', headers: { 'x-agentos-admin': '1' }, body: JSON.stringify({ model, reasoningEffort }) });
    document.querySelector('#save-message').textContent = body.message;
    toast('模型设置已保存'); await loadOverview();
  } catch (error) { document.querySelector('#save-message').textContent = ''; toast(error.message); }
  finally { button.disabled = false; button.textContent = '保存模型设置'; }
}

async function openRecord(id) {
  try {
    const { record } = await api(`/api/v1/admin/records/${encodeURIComponent(id)}`);
    document.querySelector('#detail-title').textContent = record.title;
    document.querySelector('#detail-body').innerHTML = detailMarkup(record);
    document.querySelector('#drawer-backdrop').hidden = false;
    document.querySelector('#record-drawer').classList.add('open');
    document.querySelector('#record-drawer').setAttribute('aria-hidden', 'false');
  } catch (error) { toast(error.message); }
}

function closeDrawer() { document.querySelector('#record-drawer').classList.remove('open'); document.querySelector('#record-drawer').setAttribute('aria-hidden', 'true'); document.querySelector('#drawer-backdrop').hidden = true; }
function showView(name) { if(name==='deliveries')loadDeliveries(); document.querySelectorAll('.view').forEach((item) => item.classList.toggle('active', item.id === `view-${name}`)); document.querySelectorAll('[data-view]').forEach((item) => item.classList.toggle('active', item.dataset.view === name)); setText('page-title', titles[name]); if (name === 'usage') loadUsage(); if (name === 'checkins') loadCheckins(); if (name === 'records') loadRecords(); if (name === 'settings') loadSettings(); if (name === 'knowledge') loadKnowledge(); }
function refreshCurrent() { const current = document.querySelector('.nav-item.active')?.dataset.view; if(current==='deliveries')loadDeliveries(); else if (current === 'usage') loadUsage(); else if (current === 'checkins') loadCheckins(); else if (current === 'records') loadRecords(); else if (current === 'settings') loadSettings(); else if (current === 'knowledge') loadKnowledge(); else loadOverview(); }
function bindRecordButtons(root) { root.querySelectorAll('[data-record]').forEach((item) => item.addEventListener('click', () => openRecord(item.dataset.record))); }

function recordRow(item) { const status = statusInfo(item.displayStatus ?? item.status); return `<button class="record-row" data-record="${escapeHtml(item.id)}"><span class="record-icon">${item.kind === 'job' ? '任' : '答'}</span><span class="record-main"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.projectName)} · ${escapeHtml(stageMap[item.stage] ?? item.stage ?? '普通回复')}</small></span><span class="record-meta"><span class="pill ${status[1]}">${status[0]}</span><small>${dateTime(item.createdAt)}</small></span></button>`; }
function recordTableRow(item) { const status = statusInfo(item.displayStatus ?? item.status); return `<tr data-record="${escapeHtml(item.id)}"><td class="task-cell"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.id)} · ${escapeHtml(item.projectName)}</small></td><td><span class="pill ${status[1]}">${status[0]}</span></td><td>${escapeHtml(modelName(item.model))}</td><td>${duration(item.durationMs)}</td><td>${dateTime(item.createdAt)}</td></tr>`; }
function detailMarkup(item) {
  const status = statusInfo(item.displayStatus ?? item.status);
  const events = item.events?.length ? `<div class="timeline">${item.events.map((event) => `<div class="timeline-item"><strong>${escapeHtml(eventLabel(event))}</strong><small>${dateTime(event.at)}${event.message ? ` · ${escapeHtml(event.message)}` : ''}</small></div>`).join('')}</div>` : '<p>这条记录没有分阶段事件。</p>';
  return `<div class="detail-grid"><div class="detail-stat"><small>状态</small><strong><span class="pill ${status[1]}">${status[0]}</span></strong></div><div class="detail-stat"><small>模型</small><strong>${escapeHtml(modelName(item.model))}</strong></div><div class="detail-stat"><small>总耗时</small><strong>${duration(item.durationMs)}</strong></div><div class="detail-stat"><small>推理强度</small><strong>${escapeHtml(effortMap[item.reasoningEffort] ?? item.reasoningEffort ?? '未记录')}</strong></div><div class="detail-stat"><small>工具调用</small><strong>${item.toolCount ?? 0} 次</strong></div><div class="detail-stat"><small>处理角色</small><strong>${escapeHtml(stageMap[item.stage] ?? item.stage ?? '普通回复')}</strong></div></div>${section('用户问题', item.originalQuestion ?? item.content ?? item.title)}${section('AgentOS 回复', item.result?.finalMessage ?? item.response ?? '暂无回复')}${item.result?.summary && item.result.summary !== item.result.finalMessage ? section('结论摘要', item.result.summary) : ''}<section class="detail-section"><h3>处理时间线</h3>${events}</section>`;
}
function section(title, content) { return `<section class="detail-section"><h3>${title}</h3><p>${escapeHtml(content)}</p></section>`; }
function eventLabel(event) { if (event.phase === 'tool_activity') return event.activity?.current ?? '调用工具'; return ({ started: '开始执行', progress: '处理进展', completed: '执行完成', failed: '执行失败', cancelled: '任务取消' })[event.type] ?? event.type; }
function statusInfo(status) { return statusMap[status] ?? [status || '未知', '']; }
function modelName(id) { return state.settings?.models?.find((item) => item.id === id)?.label ?? modelLabels[id] ?? id ?? '继承本机设置'; }
function duration(ms) { if (!Number.isFinite(ms)) return '—'; if (ms < 1000) return `${ms} 毫秒`; const seconds = Math.round(ms / 1000); if (seconds < 60) return `${seconds} 秒`; const minutes = Math.floor(seconds / 60); return `${minutes} 分 ${seconds % 60} 秒`; }
function dateTime(value) { if (!value) return '—'; return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }
function value(id) { return document.querySelector(`#${id}`).value.trim(); }
function setText(id, text) { document.querySelector(`#${id}`).textContent = text; }
function markUpdated() { setText('updated-at', `更新于 ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date())}`); }
function offline(error) { document.querySelector('#service-dot').classList.remove('online'); setText('service-label', '连接失败'); toast(error.message); }
function toast(message) { const box = document.querySelector('#toast'); box.textContent = message; box.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { box.hidden = true; }, 3200); }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]); }

loadOverview();

async function loadKnowledge() {
  try {
    const body = await api('/api/v1/admin/knowledge');
    setText('knowledge-summary', body.enabled ? `已启用 · ${(body.counts ?? []).reduce((n,x)=>n+x.total,0)} 个版本 · 直接命中 ${(body.metrics ?? []).find(x=>x.reason==='direct_hit')?.total ?? 0} 次` : '尚未启用，请维护者配置本机知识范围');
    document.querySelector('#knowledge-body').innerHTML = (body.entries ?? []).map(x=>`<tr data-knowledge="${escapeHtml(x.id)}"><td>${escapeHtml(x.title)}</td><td>${escapeHtml(x.environment)} / v${x.version}</td><td>${x.validity?.reusable ? '可复用' : escapeHtml(knowledgeReason(x.validity?.reason ?? x.status))}</td><td>${dateTime(x.verified_at)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">暂无知识。新完成的已核实调查会自动提炼通用说明。</td></tr>';
    document.querySelectorAll('[data-knowledge]').forEach(el=>el.addEventListener('click',()=>openKnowledge(el.dataset.knowledge))); markUpdated();
  } catch(error) { toast(error.message); }
}
function knowledgeReason(reason) { return ({expired:'需要重新核实',source_changed:'相关源码变化',environment_branch_changed:'环境源码分支更新',source_scope_changed:'环境仓库配置变化',environment_proof_missing:'待补齐环境版本证据',deployment_changed:'部署标记变化',scope_changed:'共享范围变化',scope_removed:'共享已取消',verification_unavailable:'无法核对依据',conflict:'答案冲突',suspended:'已停用',superseded:'历史版本'})[reason] ?? reason; }
async function openKnowledge(id) {
  try {
    const {entry} = await api(`/api/v1/admin/knowledge/${encodeURIComponent(id)}`);
    setText('detail-title',entry.title);
    document.querySelector('#detail-body').innerHTML = section('知识说明',entry.answer)+section('适用与来源',`${entry.environment} · v${entry.version} · ${dateTime(entry.verifiedAt)}`)+`<button class="text-button" id="knowledge-suspend">停用这条知识</button>${entry.status==='conflict'||entry.status==='suspended'?'<button class="text-button" id="knowledge-resolve">确认采用此版本</button>':''}`;
    document.querySelector('#knowledge-suspend').onclick=()=>changeKnowledge(id,'suspend');
    const resolve=document.querySelector('#knowledge-resolve');if(resolve)resolve.onclick=()=>changeKnowledge(id,'resolve');
    document.querySelector('#drawer-backdrop').hidden=false;document.querySelector('#record-drawer').classList.add('open');document.querySelector('#record-drawer').setAttribute('aria-hidden','false');
  }catch(error){toast(error.message);}
}
async function changeKnowledge(id,action) {
  if(action==='resolve'&&!confirm('确认已经核对此版本的内容？采用此版本不会延长原证据有效期。'))return;
  try {await api(`/api/v1/admin/knowledge/${encodeURIComponent(id)}/${action}`,{method:'POST',headers:{'x-agentos-admin':'1'},body:'{}'});closeDrawer();await loadKnowledge();toast('知识状态已更新');}catch(error){toast(error.message);}
}

let usagePerson='',usagePage=1,usageSeq=0,usageData;
const assistantNames={};
function assistantLabel(key){return assistantNames[key]||key;}
for(const id of ['usage-start','usage-end','usage-profile','usage-scope','usage-grouping','usage-admin'])document.querySelector('#'+id).addEventListener('change',()=>{usagePage=1;usagePerson='';loadUsage();});
document.querySelector('#usage-week').onclick=()=>{const now=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Shanghai'}));now.setHours(0,0,0,0);const days=(now.getDay()+1)%7;now.setDate(now.getDate()-days);const end=new Date(now);end.setDate(end.getDate()-1);const start=new Date(now);start.setDate(start.getDate()-7);const date=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;document.querySelector('#usage-start').value=date(start);document.querySelector('#usage-end').value=date(end);usagePage=1;loadUsage();};
document.querySelector('#usage-clear').onclick=()=>{document.querySelector('#usage-start').value='';document.querySelector('#usage-end').value='';usagePage=1;loadUsage();};
document.querySelector('#usage-person-clear').onclick=()=>{usagePerson='';usagePage=1;loadUsage();};
document.querySelector('#usage-prev').onclick=()=>{if(usagePage>1){usagePage--;loadUsage();}};
document.querySelector('#usage-next').onclick=()=>{if(usagePage<(usageData?.pagination.pages||0)){usagePage++;loadUsage();}};
async function loadUsage(){const seq=++usageSeq;const params=new URLSearchParams({start:value('usage-start'),end:value('usage-end'),profile:value('usage-profile'),scope:value('usage-scope'),grouping:value('usage-grouping'),excludeAdmin:value('usage-admin'),person:usagePerson,page:String(usagePage)});
 try{const {usage:u}=await api('/api/v1/admin/usage?'+params);if(seq!==usageSeq)return;usageData=u;
 for(const a of u.profileOptions??[])assistantNames[a.key]=a.label;
 const select=document.querySelector('#usage-profile');for(const a of u.profileOptions??u.assistants)if(![...select.options].some(o=>o.value===a.key)){const o=document.createElement('option');o.value=a.key;o.textContent=assistantLabel(a.key);select.append(o);}
 setText('usage-points',u.summary.points);setText('usage-messages',u.summary.messages);setText('usage-people',u.summary.people);setText('usage-followups',u.summary.followups);
 setText('usage-method',u.pointRule+' '+u.method+(u.coverage.retentionDays == null ? ' 已归档记录仍参与统计；最早留存 ' : ' 留存策略 '+u.coverage.retentionDays+' 天；最早留存 ')+(u.coverage.firstAt?dateTime(u.coverage.firstAt):'暂无')+'。榜单不作绩效评价。');
 document.querySelector('#usage-ranking').innerHTML=u.ranking.map(p=>`<tr data-person="${escapeHtml(p.key)}"><td>${p.rank<=3?['🥇','🥈','🥉'][p.rank-1]:p.rank}</td><td>${escapeHtml(p.name)}</td><td><strong>${p.points}</strong></td><td>${p.count} / ${p.followups}</td><td>${escapeHtml(Object.entries(p.profiles).map(([k,v])=>assistantLabel(k)+' '+v).join(' · '))}</td></tr>`).join('')||'<tr><td colspan="5" class="empty">没有符合条件的记录</td></tr>';
 document.querySelectorAll('[data-person]').forEach(el=>el.onclick=()=>{usagePerson=el.dataset.person;usagePage=1;loadUsage();});
 const distribution=(items)=>items.map(x=>`<div class="usage-bar"><span>${escapeHtml(assistantLabel(x.key))}</span><meter min="0" max="${Math.max(1,u.summary.messages)}" value="${x.count}"></meter><strong>${x.count}</strong></div>`).join('');
 document.querySelector('#usage-distribution').innerHTML=distribution(u.assistants)+'<hr>'+distribution(u.timeline);
 setText('usage-person-title',usagePerson?(u.ranking.find(p=>p.key===usagePerson)?.name||'所选人员')+'的记录':'全部人员记录');
 document.querySelector('#usage-records').innerHTML=u.records.map(r=>`<tr${r.recordId?` data-record="${escapeHtml(r.recordId)}"`:''}><td class="task-cell"><strong>${escapeHtml(r.name)}</strong><small>${escapeHtml(r.title)}</small></td><td>${escapeHtml(assistantLabel(r.profile))}<small>${escapeHtml(r.sourceEnvironment||'未记录环境')}</small></td><td>${r.points}</td><td>${escapeHtml(statusInfo(r.status)[0])}</td><td>${escapeHtml(dateTime(r.createdAt))}</td></tr>`).join('')||'<tr><td colspan="5" class="empty">暂无记录</td></tr>';bindRecordButtons(document.querySelector('#usage-records'));
 setText('usage-page',`${u.pagination.total} 条 · 第 ${u.pagination.page} / ${Math.max(1,u.pagination.pages)} 页`);document.querySelector('#usage-prev').disabled=usagePage<=1;document.querySelector('#usage-next').disabled=usagePage>=u.pagination.pages;markUpdated();
 }catch(e){if(seq===usageSeq)toast(e.message);}}

document.querySelector('#usage-export').onclick=async()=>{
 const button=document.querySelector('#usage-export');button.disabled=true;button.textContent='正在导出…';
 try{const params=new URLSearchParams({start:value('usage-start'),end:value('usage-end'),profile:value('usage-profile'),scope:value('usage-scope'),grouping:value('usage-grouping'),excludeAdmin:value('usage-admin'),person:usagePerson});const response=await fetch('/api/v1/admin/usage/export.xlsx?'+params);if(!response.ok){const data=await response.json();throw Error(data.error||'导出失败');}const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='AgentOS-使用统计.xlsx';link.click();setTimeout(()=>URL.revokeObjectURL(url),10000);toast('Excel 已导出，包含当前筛选范围的全部明细');}
 catch(e){toast(e.message);}finally{button.disabled=false;button.textContent='导出 Excel';}
};

const checkinView = {rank:'total',type:'signins',person:'',page:1,request:0,data:null};
const checkinTime = new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
});
const checkinElement = id => document.getElementById('checkin-'+id);
for (const rank of ['total','streak']) {
  checkinElement('rank-'+rank).onclick = () => {checkinView.rank=rank;drawCheckinRanking();};
}
for (const type of ['signins','clicks']) {
  checkinElement('type-'+type).onclick = () => {checkinView.type=type;checkinView.page=1;loadCheckins();};
}
checkinElement('day').onchange = () => {checkinView.page=1;loadCheckins();};
checkinElement('person-clear').onclick = () => {checkinView.person='';checkinView.page=1;loadCheckins();};
checkinElement('prev').onclick = () => {checkinView.page--;loadCheckins();};
checkinElement('next').onclick = () => {checkinView.page++;loadCheckins();};

function drawCheckinRanking() {
  for (const rank of ['total','streak']) checkinElement('rank-'+rank).setAttribute('aria-pressed',String(rank===checkinView.rank));
  const data = checkinView.data;
  if (!data) return;
  const ranking = checkinView.rank==='streak' ? data.streakRanking : data.totalRanking;
  const cell = (value, selected) => selected ? '<strong class="checkin-ranked">'+value+' 天</strong>' : value+' 天';
  const body = checkinElement('ranking');
  body.innerHTML = ranking.map(person => `<tr><td>${person.rank}</td><td><button type="button" class="text-button checkin-person" data-checkin-person="${escapeHtml(person.key)}" aria-pressed="${person.key===checkinView.person}">${escapeHtml(person.name)}</button></td><td>${cell(person.total,checkinView.rank==='total')}</td><td>${cell(person.current,checkinView.rank==='streak')}</td><td>${person.longest} 天</td><td>${escapeHtml(person.lastDay)}</td></tr>`).join('') ||
    '<tr><td colspan="6" class="empty">暂无符合条件的签到排行。</td></tr>';
  body.querySelectorAll('[data-checkin-person]').forEach(button => button.onclick = () => {
    checkinView.person=button.dataset.checkinPerson;
    checkinView.page=1;
    loadCheckins();
  });
}

async function loadCheckins() {
  const request = ++checkinView.request;
  const {type,person,page} = checkinView;
  const params = new URLSearchParams({day:checkinElement('day').value,type,person,page:String(page)});
  checkinElement('prev').disabled = true;
  checkinElement('next').disabled = true;
  try {
    const {statistics:data,assistantNames:labels} = await api('/api/v1/admin/checkins?'+params);
    if (request!==checkinView.request) return;
    checkinView.data=data;
    checkinView.page=data.pagination.page;
    checkinElement('day').max=data.today;
    checkinElement('day').value=data.day;
    drawCheckinRanking();
    for (const item of ['signins','clicks']) checkinElement('type-'+item).setAttribute('aria-pressed',String(item===type));
    const isClick = type==='clicks';
    const selected = data.totalRanking.find(row=>row.key===person);
    checkinElement('person-clear').hidden=!person;
    checkinElement('record-status').hidden=!isClick;
    checkinElement('click-note').hidden=!isClick;
    setText('checkin-record-action',isClick?'按钮':'积分');
    setText('checkin-record-title',selected ? selected.name+'的'+(isClick?'点击明细':'签到明细') : isClick?'点击明细':'签到明细');
    setText('checkin-day-summary',`${data.summary.signedPeople} 人签到 · ${data.summary.signClicks} 次留存签到点击`);
    checkinElement('records').innerHTML = data.records.map(row=>`<tr><td>${escapeHtml(row.name)}</td><td>${escapeHtml(labels?.[row.profile]??assistantLabel(row.profile))}</td><td>${isClick?escapeHtml(row.action):row.points}</td>${isClick?`<td>${row.notified?'已发送':'待发送'}</td>`:''}<td>${checkinTime.format(new Date(row.createdAt))}</td></tr>`).join('') ||
      `<tr><td colspan="${isClick?5:4}" class="empty">这一天暂无${isClick?'点击':'签到'}记录。</td></tr>`;
    setText('checkin-page',`${data.pagination.total} 条 · 第 ${data.pagination.page} / ${data.pagination.pages} 页`);
    checkinElement('prev').disabled=data.pagination.page<=1;
    checkinElement('next').disabled=data.pagination.page>=data.pagination.pages;
    markUpdated();
  } catch (error) {
    if (request===checkinView.request) toast(error.message);
  }
}

async function loadDeliveries(){
 try{const{deliveries}=await api('/api/v1/admin/deliveries');document.querySelector('#delivery-list').innerHTML=deliveries.length?deliveries.map((e,i)=>`<article class="metric-explanation"><strong>${escapeHtml(e.questionId??'私聊登记')} · ${escapeHtml(e.profile??'')}</strong><p>${escapeHtml(e.group)} · 失败 ${e.attempts} 次 · ${escapeHtml(e.reason)} · ${dateTime(e.heldAt)}</p><button class="text-button" data-retry-delivery="${i}" ${e.reconciliationRequired?'disabled':''}>${e.reconciliationRequired?'先核对平台回执':'已检查，恢复原投递'}</button></article>`).join(''):'<p>暂无待维护投递</p>';document.querySelectorAll('[data-retry-delivery]').forEach(b=>b.addEventListener('click',async()=>{const e=deliveries[Number(b.dataset.retryDelivery)];if(!confirm('确认已核对权限及原消息回执？将恢复原投递，不会重新执行查询。'))return;try{await api('/api/v1/admin/deliveries/resume',{method:'POST',headers:{'x-agentos-admin':'1'},body:JSON.stringify({group:e.group,key:e.key,fingerprint:e.fingerprint})});await loadDeliveries();}catch(error){toast(error.message)}}));markUpdated();}catch(error){toast(error.message)}
}
