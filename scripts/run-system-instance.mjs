import {mainHeapMiB} from './instance-memory.mjs';
import { readFile, realpath, mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadProjects, loadAgents } from '../src/control-plane/config.js';

const program = fileURLToPath(new URL('../', import.meta.url));
const bundle = path.dirname(program);
const runtime = path.join(bundle, 'runtime');
const mode = process.argv[2] ?? '--check';
if (!['--check', '--start'].includes(mode)) throw new Error('Use --check or --start');
if (Number(process.versions.node.split('.')[0]) !== 22) throw new Error('请用 Node 22 启动独立实例');
const instance = JSON.parse(await readFile(path.join(runtime, 'instance.local.json'), 'utf8'));
mainHeapMiB(instance);
const analysisEngine=instance.analysisEngine??'legacy';
if(!['legacy','native-tools-v1'].includes(analysisEngine))throw Error('Unsupported instance analysisEngine');
const officeEnvironment={};
for(const [field,key] of [['officeRendererPath','AGENTOS_OFFICE_RENDERER'],['pdfRasterizerPath','AGENTOS_PDF_RASTERIZER']]){
 if(instance[field]===undefined)continue;
 if(typeof instance[field]!=='string'||!path.isAbsolute(instance[field])||/[\r\n\0]/.test(instance[field]))throw Error('Office preview executable must be a trusted absolute instance path');
 await access(instance[field]);officeEnvironment[key]=await realpath(instance[field]);
}
if(Object.keys(officeEnvironment).length===1)throw Error('Configure both Office preview executables together');
const branch = execFileSync('git', ['-C', program, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
if (branch !== instance.branch) throw new Error('当前分支不属于本实例，拒绝启动');
if (!Number.isInteger(instance.port) || instance.port < 1024 || instance.port > 65535 || (instance.protectedPorts ?? []).includes(instance.port)) throw new Error('实例端口无效或与受保护实例冲突');
const inside = (root, child) => { const rel = path.relative(root, child); return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
for (const name of ['runtime', 'systems']) {
  const target = await realpath(path.join(bundle, name));
  if (!inside(await realpath(bundle), target)) throw new Error('实例目录存在越界符号链接');
}
const configDir = path.join(program, 'config');
const meetingPilotFile = await realpath(path.join(runtime, 'meeting-pilot.local.json')).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (meetingPilotFile && !inside(await realpath(runtime), meetingPilotFile)) throw Error('Meeting pilot configuration must stay inside its instance');
const botReadPilotFile = await realpath(path.join(runtime, 'bot-read-pilot.local.json')).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (botReadPilotFile && !inside(await realpath(runtime), botReadPilotFile)) throw Error('Bot read pilot configuration must stay inside its instance');
const projects = await loadProjects(path.join(configDir, 'projects.local.json'));
const { agents } = await loadAgents(path.join(configDir, 'agents.local.json'));
if (!Object.keys(agents).length) throw new Error('没有已发布并完成接入的系统助手，拒绝启动');
const pending = [];
if(mode==='--check'&&await access(path.join(runtime,'bot-inquiries.local.json')).then(()=>true,e=>e.code!=='ENOENT')){
  try{
    const {readBotInquiries}=await import('../src/control-plane/bot-inquiries.js');
    const {loadConversationSettings}=await import('../src/control-plane/conversation-settings.js');
    const options=await loadConversationSettings(path.join(configDir,'conversation.local.json'));
    const routes=await readBotInquiries(runtime,{projects,agents:{agents},watch:options.editedMentions});
    if(routes.size&&!options.questionCards)pending.push('机器人提问需要启用问题卡片');
  }catch{pending.push('机器人提问的群、身份、只读范围或消息补查配置未通过核对');}
}
if(mode==='--check'&&await access(path.join(runtime,'group-relay.local.json')).then(()=>true,e=>e.code!=='ENOENT')){
  try{
    const {readRelayConfig}=await import('../src/control-plane/relay-service.js');
    const relay=await readRelayConfig(runtime,{projects,agents:{agents}});
    const {readTrial}=await import('../src/control-plane/relay-trial.js');
    if(relay&&relay.policy.mode!=='group-live')await readTrial(runtime,relay.policy);
  }
  catch{pending.push('群答疑配置或身份未通过核对');}
}
for (const [key, agent] of Object.entries(agents)) {
  if (!agent.systemAssistant || !agent.profile || !agent.allowedChatIds?.length) throw new Error(`无效系统助手配置：${key}`);
  if (!agent.openId || !projects.ownerOpenIdsByProfile?.[agent.profile]?.length) pending.push(`${agent.displayName}：机器人身份/群主身份待核验`);
  for (const chat of agent.allowedChatIds) if (projects.chatProfileProjectMap?.[chat]?.[agent.profile] !== agent.projectId) throw new Error(`群/系统绑定不一致：${key}`);
}
const authFile = path.join(runtime, 'lark-cli', 'config.json');
try { await access(authFile); } catch { pending.push('新实例飞书凭据尚未配置'); }
for (const project of Object.values(projects.projects)) {
  if (!inside(path.join(bundle, 'systems'), await realpath(project.repoPath))) throw new Error('业务源码目录越出新实例');
  for (const env of Object.values(project.analysisEnvironments ?? {})) for (const repo of env.repositories) {
    try { await access(path.join(project.repoPath, repo.path, '.git')); } catch { pending.push(`缺少源码仓：${repo.path}`); }
  }
}
console.log(JSON.stringify({ branch, port: instance.port, analysisEngine, assistants: Object.values(agents).map(a => a.displayName), pending: [...new Set(pending)], readyToStart: !pending.length }, null, 2));
if (mode === '--check') process.exit(pending.length ? 2 : 0);
if (pending.length) throw new Error('接入尚未完成，拒绝连接事件或启动服务');
for (const key of Object.keys(process.env)) if (/^(AGENTOS_|FEISHU_|LARKSUITE_CLI_CONFIG_DIR$)/.test(key)) delete process.env[key];
Object.assign(process.env, {
  ...officeEnvironment,
  ...(meetingPilotFile ? { AGENTOS_MEETING_PILOT_FILE: meetingPilotFile } : {}),
  ...(botReadPilotFile ? { AGENTOS_BOT_READ_PILOT_FILE: botReadPilotFile } : {}),
  AGENTOS_ANALYSIS_ENGINE: analysisEngine,
  AGENTOS_RETENTION_DAYS: String(instance.retentionDays ?? 30), AGENTOS_ARCHIVE_HISTORY: instance.archiveHistory === true ? '1' : '0', AGENTOS_RUNTIME_DIR: runtime, AGENTOS_LOG_DIR: path.join(runtime, 'logs'),
  AGENTOS_HOST: '127.0.0.1', AGENTOS_PORT: String(instance.port),
  AGENTOS_DATA_DIR: path.join(runtime, 'data'), AGENTOS_RUNNER_WORKTREE_ROOT: path.join(runtime, 'data', 'worktrees'),
  AGENTOS_CREDENTIAL_VAULT_DIR: path.join(runtime, 'secure', 'credential-vault'),
  ...(instance.memoryAdmissionMiB!==undefined?{AGENTOS_MEMORY_ADMISSION_MIB:String(instance.memoryAdmissionMiB)}:{}),
  AGENTOS_BROWSER_MODE: 'isolated', AGENTOS_RUNNER_CONCURRENCY: String(instance.concurrency ?? 3),
  LARKSUITE_CLI_CONFIG_DIR: path.dirname(authFile), AGENTOS_LARK_CONFIG_FILE: authFile,
  AGENTOS_EVENT_CONFIG_ROOT: path.join(runtime, 'cli'),
});
for (const [key, filename] of Object.entries({ PROJECTS: 'projects', AGENTS: 'agents', ENVIRONMENTS: 'environments', CONVERSATION: 'conversation', MEMORY: 'memory', KNOWLEDGE: 'knowledge', CONTACTS: 'contacts', CONTACT_CHANNELS: 'contact-channels', CODEX_RUNTIME: 'codex-runtime' })) process.env[`AGENTOS_${key}_FILE`] = path.join(configDir, `${filename}.local.json`);
await mkdir(process.env.AGENTOS_DATA_DIR, { recursive: true, mode: 0o700 });
process.chdir(program);
await import('../src/control-plane/local.js');
