import {sshMysqlConnection} from './ssh-mysql.js';
import {DatabaseReadSession,openLocalMysql} from './database-read-session.js';
import { accountGrantsStatement, accountMode } from '../shared/database-account-policy.js';
import { safeExecutionError } from '../shared/failure-diagnostic.js';
import { databaseEndpoints } from './config-endpoints.js';
import { loadEnvironments, verifyApprovedPlan, fingerprint } from '../shared/environment-access.js';
import {readEncryptedCredential} from '../shared/credential-vault.js';
export async function credential(ref) {
  try { return await readEncryptedCredential(ref); }
  catch (error) {
    if(error?.code==='CREDENTIAL_NOT_FOUND')throw new Error(`本机加密凭据尚未迁移（引用：${ref}）；请由维护者运行受控迁移或隐藏录入，不会弹出 macOS 钥匙串确认`);
    throw new Error('本机加密凭据不可读取或完整性校验失败；请由维护者核对本机加密库');
  }
}
const clean = (value, secrets = []) => {
  let s = String(value ?? '').slice(0, 500);
  for (const secret of secrets.filter((x) => typeof x === 'string' && x.length)) s = s.split(secret).join('[已隐藏]');
  return s.replace(/(?:password|passwd|secret|token)\s*[:=]\s*[^\s,;]+/gi, '[敏感字段已隐藏]').replace(/[\x00-\x08\x0b-\x1f]/g, '');
};
export function assertReadOnlyGrants(rows) {
  if (!rows.length) throw new Error('无法核验数据库只读账号权限');
  for (const row of rows) {
    const text = String(Object.values(row)[0]);
    const m = /^GRANT (.+) ON /i.exec(text);
    if (!m || /WITH GRANT OPTION/i.test(text) || m[1].split(',').some((p) => !['USAGE', 'SELECT', 'SHOW VIEW'].includes(p.trim().toUpperCase()))) throw new Error('数据库账号含写权限、角色授权或不可核验权限；拒绝查询');
  }
}
export function checkAccountGrants(e, rows) {
  const mode = accountMode(e);
  if(mode === 'strict-readonly') assertReadOnlyGrants(rows);
  else if(!Array.isArray(rows) || !rows.length || rows.some(r=>!/^GRANT /i.test(String(Object.values(r)[0])))) throw new Error('无法核验业务账号权限信息');
}
export async function mysqlRead(e, q, parameters, cred, adapters = {}) {
  const session=new DatabaseReadSession(e,adapters);
  let timer;
  try {
    const connection=await session.open(signal=>{
      timer=setTimeout(()=>session.stop.abort(Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})),q.timeoutMs);
      return e.transport ? sshMysqlConnection(e,q,cred,{...adapters,signal}) : openLocalMysql({ host: e.host, port: e.port, database: e.database, user: cred.username, password: cred.password,
      connectTimeout: q.timeoutMs, multipleStatements: false, enableCleartextPlugin: false,
      supportBigNumbers: true, bigNumberStrings: true,
      ...(e.tls ? { ssl: { rejectUnauthorized: true } } : {}) },signal,adapters.mysql);
    });
    const [grants] = await connection.query(accountGrantsStatement(e)); checkAccountGrants(e, grants);
    await connection.query(`SET SESSION MAX_EXECUTION_TIME=${q.timeoutMs}`);
    await connection.query('START TRANSACTION READ ONLY');
    const [rows] = await connection.execute({ sql: `SELECT * FROM (${q.sql}) AS agentos_read_scope LIMIT ${q.maxRows + 1}`, timeout: q.timeoutMs }, parameters);
    session.signal.throwIfAborted();
    return { truncated: rows.length > q.maxRows, rows: rows.slice(0, q.maxRows).map((row) => Object.fromEntries(q.outputColumns.map((key) => [key, clean(row[key], [cred.password, cred.username])])) ) };
  } finally { clearTimeout(timer); await session.close(); }
}
export async function boundedFetch(url, options, maxBytes = 1024 * 1024) {
  const response = await fetch(url, { ...options, redirect: 'error' });
  if (!response.ok) throw new Error(`环境接口未成功响应 HTTP ${response.status}`);
  if (Number(response.headers.get('content-length') || 0) > maxBytes) { await response.body?.cancel(); throw new Error('环境响应超过限制'); }
  const reader = response.body.getReader(); let length = 0; const chunks = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > maxBytes) throw new Error('环境响应超过限制'); chunks.push(value); } }
  finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString('utf8');
}
export { databaseEndpoints } from './config-endpoints.js';
export async function nacosRead(e, q, cred, adapters = {}) {
  const request = adapters.fetch ?? boundedFetch, base = e.baseUrl.replace(/\/$/, '');
  const signal = AbortSignal.timeout(q.timeoutMs);
  const login = JSON.parse(await request(`${base}/v1/auth/login`, { method: 'POST', signal, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: cred.username, password: cred.password }) }, 16000));
  if (!login.accessToken || typeof login.accessToken !== 'string') throw new Error('环境认证未成功');
  const url = new URL(`${base}/v1/cs/configs`); url.search = new URLSearchParams({ dataId: q.dataId, group: q.group, tenant: q.namespace, accessToken: login.accessToken }).toString();
  const content = await request(url, { signal });
  const endpoints = databaseEndpoints(content);
  return { rows: endpoints.slice(0, q.maxRows), truncated: endpoints.length > q.maxRows, partial: !endpoints.length || endpoints.unresolved,
    steps: ['Nacos 登录成功', '指定配置读取成功', endpoints.length ? '数据库地址已解析' : '未解析出数据库地址'],
    note: `${endpoints.unresolved ? '部分配置引用未解析。' : ''}${!endpoints.length ? '未提取到数据库地址，排查未完成。' : ''}数据库连接尚未验证；需要独立配置的只读数据库连接。未返回账号密码或原配置。` };
}
export async function readEnvironment(plan, adapters = {}) {
  const config = adapters.config ?? await loadEnvironments(); const e = verifyApprovedPlan(config, plan);
  if (!plan.approvedBy) throw new Error('查询尚未批准');
  const q = e.queries[plan.queryId];
  try {
    const cred = await (adapters.credential ?? credential)(e.credentialRef);
    if (typeof cred.username !== 'string' || typeof cred.password !== 'string') throw new Error('credential');
    const result = e.kind==='mysql' ? await mysqlRead(e,q,plan.parameters,cred,{...adapters,authorize:async()=>{
      await adapters.authorizeTaskScope?.();
      verifyApprovedPlan(adapters.config??await loadEnvironments(),plan);
      await adapters.authorize?.();
    }}) : await nacosRead(e,q,cred,adapters);
    while (Buffer.byteLength(JSON.stringify(result.rows)) > 24000) { result.rows.pop(); result.truncated = true; }
    return { ...result, evidence: { environmentId: plan.environmentId, queryId: plan.queryId, scopeHash: plan.scopeHash,
      readAt: new Date().toISOString(), rowCount: result.rows.length, resultHash: fingerprint(result.rows) } };
  } catch (error) {
    if (/^(本机凭据|数据库账号|无法核验|环境响应)/.test(error.message)) throw error;
    throw safeExecutionError(error);
  }
}
