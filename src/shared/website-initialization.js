import { reviewedPathMatches } from './website-policy.js';

// These observations describe a failed read. They never grant a browser session,
// set an account identity, or authorize an additional endpoint.
export function authenticationPost(request) {
  return request.method()==='POST' && /\/(?:login|signin|sign-in|authenticate|auth|token)(?:\.[a-z]+)?\/?$/i.test(new URL(request.url()).pathname);
}

export function acceptedLoginStatus(status,payload) {
  if(!Number.isInteger(status)||status<200||status>=300||!payload||typeof payload!=='object')return null;
  // This is intentionally stricter than "no error detected". HTTP 200 alone,
  // HTML, an opaque body or an unexpected application code proves nothing.
  if(payload.success===false||payload.ok===false)return null;
  const codes=[payload.code,payload.resCode,payload.RETURN_CODE].filter(c=>c!=null);
  if(codes.some(c=>![0,200,'0','200','00000','000000'].includes(c)&&!(typeof c==='string'&&/^(ok|success)$/i.test(c))))return null;
  return codes.length||payload.success===true||payload.ok===true?status:null;
}

// Bind causality at *request* time. An old slow response arriving after the
// login, or after another login has begun, does not belong to the new attempt.
export function trackLoginRequest(state,request) {
  if(!state.waiting||new URL(request.url()).origin!==new URL(state.environment.baseUrl).origin)return;
  const metadata=state.pendingReadMetadata.get(request);
  if(!metadata)return;
  if(authenticationPost(request)){
    state.authObservation={scopeHash:state.job.environmentAccess?.scopeHash};
    state.bootstrapFailure=null;
    metadata.authentication=state.authObservation;
  }else if(state.authObservation?.responseSeen){
    metadata.afterLogin=state.authObservation;
  }
}

export function observeInitializationRead(state,request,status) {
  if(!state.waiting||!['xhr','fetch'].includes(request.resourceType()))return;
  const url=new URL(request.url()),method=request.method();
  if(url.origin!==new URL(state.environment.baseUrl).origin)return;
  const rules=state.environment.queries?.[state.job.environmentAccess?.queryId]?.readEndpoints??[];
  const rule=rules.find(x=>x.reviewed===true&&!x.documentOnly&&x.method===method&&reviewedPathMatches(x.path,url.pathname));
  if(!rule)return;
  const probe=state.authObservation;
  if(probe && state.pendingReadMetadata.get(request)?.afterLogin!==probe)return;
  // Persist the reviewed pattern only, never path IDs, query strings or bodies.
  const path=rule.path;
  if(status>=400){
    state.bootstrapFailure={method,path,status};
    if(probe)probe.failure={method,path,status,observedAt:new Date().toISOString()};
  }else if(status>=200&&status<300&&state.bootstrapFailure?.method===method&&state.bootstrapFailure?.path===path){
    state.bootstrapFailure=null;
    if(probe)delete probe.failure;
  }
}

// Revalidate the configured method and path and copy only scalar allowlisted
// evidence at the browser / control plane / runner boundaries.
export function initializationFailure(input,environment,queryId) {
  if(!input||!environment||environment.kind!=='website')return null;
  const {authStatus,method,path,status,observedAt}=input;
  if(!Number.isInteger(authStatus)||authStatus<200||authStatus>=300||!Number.isInteger(status)||status<500||status>599
    ||!['GET','POST'].includes(method)||typeof path!=='string'||!/^\/[a-zA-Z0-9_./{}-]+$/.test(path)
    ||typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt))||new Date(observedAt).toISOString()!==observedAt)return null;
  if(!environment.queries?.[queryId]?.readEndpoints?.some(rule=>rule.reviewed===true&&!rule.documentOnly&&rule.method===method&&rule.path===path))return null;
  return {authStatus,method,path,status,observedAt};
}

export function currentInitializationFailure(state,login) {
  const observed=state.authObservation;
  if(!observed?.authStatus||!observed.failure||observed.scopeHash!==state.job.environmentAccess?.scopeHash
    ||state.authResult||!login.loginRequired||login.pageReady||login.verificationRequired||login.passwordChangeRequired
    ||login.rateLimited||new URL(state.page.url()).origin!==new URL(state.environment.baseUrl).origin)return null;
  return initializationFailure({authStatus:observed.authStatus,...observed.failure},state.environment,state.job.environmentAccess?.queryId);
}

export function initializationSummary({authStatus,method,path,status,observedAt}) {
  const when=new Date(Date.parse(observedAt)+8*3600000).toISOString().slice(0,19).replace('T',' ');
  const label=/permissions?|autho[rz]|privilege|roles?|menus?|entitlement|access[-_]?rights/i.test(path)?'权限或菜单读取':'页面初始化';
  return '登录接口返回 HTTP '+authStatus+'，业务响应确认登录成功。随后'+label+'接口 '+method+' '+path+' 返回 HTTP '+status+
    '（北京时间 '+when+'），业务页面未就绪。请先找该接口的后端开发，必要时请环境运维按时间核对网关和服务日志。无需重发密码。具体服务端原因仍需日志核实。';
}

export function initializationResult(failure) {
  const summary=initializationSummary(failure);
  return {partial:true,pageReady:false,pageStatus:'initialization_error',websiteInitializationFailure:failure,
    stage:summary,rows:[]};
}
