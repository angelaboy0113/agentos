import{inquiryExecutionContract}from '../shared/inquiry-execution.js';
import {websiteFinding} from '../shared/website-finding.js';
import {cloudSheetTarget} from '../shared/feishu-cloud-sheet.js';
import{loadIntegrationProjects,assertTaskReadScope}from '../shared/integration-peers.js';
import {modelCapacityWait}from '../shared/model-capacity-wait.js';
import {readBusinessDefinitions,definitionActor} from '../shared/business-definitions.js';
import {BrowserInputError,validateBrowserTool,correctableBrowserCodes,screenshotAvailable} from '../shared/browser-tool-input.js';
import {QueryInputError} from './environment-tools.js';
import {controlPost} from './control-client.js';
import {buildTaskSourceQueryContext} from './source-query-context.js';
import { connectionEndpoints } from '../shared/connection-endpoints.js';
import { failureDiagnostic,failureDetails } from '../shared/failure-diagnostic.js';
import { presentEnvironmentResult } from './environment-result-presentation.js';
import { investigateEnvironment } from './environment-investigator.js';
import { taskEnvironmentReader } from '../shared/environment-access.js';
import {priorToolResults} from '../shared/job-tool-results.js';
import {verifiedPriorDatasetScopes} from '../shared/job-dataset-scopes.js';
import { readEnvironment } from './environment-connector.js';
import { CodexConversationEngine } from '../control-plane/codex-conversation.js';
import path from 'node:path';
import {questionCloudSheets} from '../shared/feishu-cloud-sheet.js';
import { publicText } from '../control-plane/result-presentation.js';
export async function executeEnvironmentJob(job, config, emit, {planner} = {}) {
  const began = Date.now();
  let heartbeat;
  const startHeartbeat = () => {
    heartbeat = setInterval(() => Promise.resolve(emit({ type: 'progress', phase: 'codex_working', elapsedSeconds: Math.round((Date.now() - began) / 1000) })).catch(() => {}), 10_000);
    heartbeat.unref();
  };
  startHeartbeat();
  let phase='environment_claim';
  try {
  const {plan}=await controlPost(config,`/api/v1/jobs/${encodeURIComponent(job.id)}/environment-claim`,{leaseId:job.lease.id,runnerId:job.lease.runnerId});phase='environment_read';
  await emit({ type: 'progress', phase: 'tool_activity', activity: { current: '执行已批准范围的环境只读查询', total: 1, completed: 0, recent: [] } });
  let result, environment;
  const sourceQueryContext=await buildTaskSourceQueryContext(job);
  const renewPlan=async current=>(await controlPost(config,`/api/v1/jobs/${encodeURIComponent(job.id)}/environment-renew`,{leaseId:job.lease.id,runnerId:job.lease.runnerId,scopeHash:current.scopeHash})).plan;
  const loadEnvironments=taskEnvironmentReader();
  try { const cfg=await loadEnvironments();environment=cfg.environments[plan.environmentId];const authorizeTaskScope=async()=>assertTaskReadScope(await loadIntegrationProjects(config.projectsFile),job,await loadEnvironments(),plan);if(plan.projectId!==job.projectId)await authorizeTaskScope();
    job={...job,businessDefinitions:await readBusinessDefinitions({dataDir:config.dataDir??path.dirname(config.worktreeRoot),file:config.knowledgeFile,actor:definitionActor(job),projectId:job.projectId,environment:job.sourceEnvironment}).catch(()=>[{unavailable:true,rule:'共享口径暂不可读，不代表此前没有确认；保留已有成果，报告具体读取缺口，不要求用户重定已有口径。'}])};
    const subjectJob=plan.projectId===job.projectId?job:{...job,projectId:plan.projectId,requestingProjectId:job.projectId,businessDefinitions:[]};
    const adapters={load:loadEnvironments,priorToolResultCatalog:[...priorToolResults(job,cfg,plan)].map(([resultRef,p])=>({resultRef,tool:p.tool,...(p.applicationId?{applicationId:p.applicationId}:{}),...(p.groupId?{groupId:p.groupId}:{}),provenance:p})),authorizePriorToolResult:async(ref,scope)=>{const current=await loadEnvironments();const p=priorToolResults(job,current,plan).get(ref);if(!p||p.scope!==scope)return null;await assertTaskReadScope(await loadIntegrationProjects(config.projectsFile),job,current,{environmentId:p.environmentId,queryId:p.queryId});return p;},continuationJob:job,hasTaskSheetInputs:plan.projectId===job.projectId&&questionCloudSheets(job).some(source=>source.kind==='sheets'),priorDatasetScopes:verifiedPriorDatasetScopes(job,cfg,plan),loadIntegrationProjects:()=>loadIntegrationProjects(config.projectsFile),readReportLineage:async (id,{offset=0,limit=4}={})=>{
      if(!subjectJob.attachments?.some(a=>a.id===id&&a.source?.kind==='delivered-report'))throw new Error('报表来源未绑定当前任务');
      const params=new URLSearchParams({view:'report-lineage',offset:String(offset),limit:String(limit)});
      const response=await fetch(`${config.serverUrl}/api/v1/jobs/${encodeURIComponent(job.id)}/attachments/${encodeURIComponent(id)}?${params}`,{headers:{authorization:`Bearer ${config.runnerToken}`}});
      if(!response.ok)throw new Error('当前报表来源或核验记录暂不可读');
      return response.json();
    },readTaskInput:async id=>{if(!subjectJob.attachments?.some(x=>x.id===id))throw new Error('Foreign input');const response=await fetch(`${config.serverUrl}/api/v1/jobs/${encodeURIComponent(job.id)}/attachments/${encodeURIComponent(id)}`,{headers:{authorization:`Bearer ${config.runnerToken}`}});if(!response.ok)throw new Error('Task input read failed');return Buffer.from(await response.arrayBuffer());},authorizeTaskScope:plan.projectId!==job.projectId?authorizeTaskScope:null,capacityCheckpoint:job.modelCheckpoint?.stage==='environment'?job.modelCheckpoint:null,renewPlan,reportJob:subjectJob,dataDir:config.dataDir??path.dirname(config.worktreeRoot),exportDirectory:path.join(config.dataDir??path.dirname(config.worktreeRoot),'exports',job.id),investigationContext:{...reportInvestigationContext(subjectJob),requestingProjectId:job.projectId,subjectProjectId:plan.projectId,scopeNote:plan.projectId!==job.projectId?'关联系统独立只读取证：本轮表结构和口径以目标系统真实来源核验，不能把原系统源码或字段含义套用到此库。':''},sourceQueryContext:plan.projectId===job.projectId?sourceQueryContext:null,...(environment.kind==='website'?{tools:async()=>websiteTools(job,config,environment),checkpoint:job.browserCheckpoint}:{})};
    if(planner)adapters.planner=planner;
    adapters.onDatabaseWait=()=>emit({type:'progress',phase:'tool_activity',activity:{current:'正在等待生产库空闲连接，排队期间不占用数据库连接',total:1,completed:0,recent:[]}});
    result=environment?.queries[plan.queryId]?.mode==='investigate'?await investigateEnvironment(plan,emit,adapters):await readEnvironment(plan,adapters);
  }
  catch (error) {
    const diagnostic = failureDiagnostic(error);
    if (/^错误码：BROWSER_BRIDGE\b/.test(diagnostic)) return { outcome:'needs_clarification', browserLoginRequired:true,
      browserActionRequired:'automation', summary:'AgentOS 正在等待 macOS 放行后台 Chrome 自动化。业务网站登录态仍然有效，放行后会自动继续原问题，无需回复“继续”。',
      finalMessage:`${diagnostic}\n\n这不是业务账号未登录，也不会丢失原问题和已有证据。`, verification:[] };
    return { outcome: 'blocked', summary: diagnostic, finalMessage: diagnostic, environmentFailure:{...failureDetails(error,{stage:'environment_read'}),diagnostic,...(error.originalFailureCode?{originalFailureCode:error.originalFailureCode,checkpointFailureCode:error.checkpointFailureCode}:{})}, verification: [] };
  }
  if(result.modelCapacityWaiting)return modelCapacityWait(result.modelCheckpoint,job.modelRecovery);
  if(result.loginRequired) {
    const loginUrl = environment?.kind === 'website' ? environment.baseUrl : '';
    return {outcome:'needs_clarification',browserLoginRequired:true,browserCheckpoint:result.checkpoint,loginUrl,
      summary:`正在等待登录：${loginUrl || '当前业务网站'}。正在优先复用登录态和本机已存凭据；恢复后自动继续原问题，无需重复发送已有账号密码。`,
      finalMessage:`当前需要登录的网站：${loginUrl || '入口尚未登记，请补充对应环境的网址'}。系统优先读取本机 Mac 钥匙串中的既有凭据自动重登；不把账号密码交给模型或长期记忆。首次未保存、凭据明确失效或需验证码/短信/扫码时才需要人工配合，后续卡片会显示具体原因。`,verification:[]};
  }
  let explanation = '';
  // Investigate planners already synthesize their evidence. The final source
  // review still checks the full user request; avoid a second prose-only model
  // call after every intermediate database hop. Fixed templates keep theirs.
  const needsExplanation=!planner&&environment?.queries[plan.queryId]?.mode!=='investigate';
  if(needsExplanation){
  const engine = new CodexConversationEngine({ dataDir: path.join(config.worktreeRoot, 'environment-summary') });
  try {
    const answer = await engine.decide({ role: 'developer', administrator: false, memory: { enabled: true }, history: [], jobs: [], attachments: [],
      message: '用业务用户能懂的中文直接回答原问题，控制在200字内，分为“已确认”“尚未确认”“下一步”。先说明是否找到原因；记录数量不是业务单据总数，字段值不是根因。超时是本次排查中断，不得当作用户报错的原因。解释关键术语，不罗列原始字段。除非原问题就是询问连接地址，否则不要把主机端口库名当作业务答案；仅发现入口而未查实际单据时明确“实际单据尚未核实”。只陈述本次确实存在的缺口，不套用无关的记录数、超时、根因提醒。不执行工具、不建立任务、不推断未知事实、不承诺已重试。',
      queryPurpose: plan.description,
      originalQuestion: String(job.instruction ?? '').slice(0, 4000),
      priorSourceEvidence: (job.context ?? []).filter(x => !x.result?.environmentEvidence).slice(-1).map(x => ({ stage: x.stage,
        summary: String(x.result?.summary ?? '').slice(0, 1000), findings: String(x.result?.finalMessage ?? '').slice(0, 6000) })),
      environmentResult: result, sourcePolicy: { historicalSnapshot: true } }, { sessionKey: `environment-result:${job.id}` });
    if (answer.action === 'reply') explanation = publicText(answer.reply);
  } catch { explanation = '自动解释暂不可用，以下为本次实际查询结果。'; }
  finally { await engine.close(); }
  }
  if(Date.parse(plan.expiresAt)-Date.now()<=60000){Object.assign(plan,await renewPlan(plan));if(result.evidence)result.evidence.scopeHash=plan.scopeHash;}
  const presented = presentEnvironmentResult(plan, result, explanation);
  const safeSummary = presented.metadata;
  const scopeDetails = publicText(`查询范围与授权\n环境：${plan.environmentId} (${plan.tier}) · 模板：${plan.queryId}\n参数：${JSON.stringify(plan.parameters)}\n最多 ${plan.maxRows} 条 · 超时 ${plan.timeoutMs} ms\n授权截止：${plan.expiresAt}\n仅本次只读查询，不授权修改。`);
  return { outcome: result.partial ? 'partial' : 'ready', summary: presented.summary, finalMessage: [presented.summary, explanation ? `业务解释\n${explanation}` : '', result.toolInputErrors?.length?`工具修正记录（按具体提示修正，不代表授权不足）\n${JSON.stringify(result.toolInputErrors)}`:'', result.summary ? `排查记录\n${result.summary}` : '', result.runtimeDiscoveries?.length ? `调度入口证据（待网页核验）\n${JSON.stringify(result.runtimeDiscoveries)}` : '', presented.details, result.schemaEvidence?.length?`数据库结构元数据证据（不是业务记录；完整溢出内容使用resultRef续读）\n${JSON.stringify(result.schemaEvidence)}`:'', result.fileInspections?.length?`已绑定文件的审阅证据\n${JSON.stringify(result.fileInspections)}`:'', result.toolResultCatalog?.length?`任务内可接续的大结果\n${JSON.stringify(result.toolResultCatalog.filter(x=>!x.inherited))}`:'',result.datasetCatalog?.length?`任务内可接续的数据集\n${JSON.stringify(result.datasetCatalog)}`:'', result.websiteScreenshots?.length?`实际页面截图（由控制服务独立发送原话题）\n${JSON.stringify(result.websiteScreenshots)}`:'', result.exportFiles?.length?`完整报表文件\n${JSON.stringify(result.exportFiles)}\n文件由受控工具生成，最终结论通过后回复至原提问；尚需核对原问题的所有字段及业务口径。`:'', (result.steps ?? []).join(' → '), safeSummary, scopeDetails].filter(Boolean).join('\n\n'),
    repairContinuation:result.repairContinuation??null,reportRepairResolution:result.reportRepairResolution??null,schemaEvidence:result.schemaEvidence??[],nextEnvironmentQuery:result.nextEnvironmentQuery??null,toolResultCatalog:result.toolResultCatalog??[],websiteMismatch: result.websiteMismatch === true,websiteFinding:result.websiteFinding??null, runtimeDiscoveries: result.runtimeDiscoveries ?? [], connectionEndpoints: connectionEndpoints(result.rows), environmentEvidence: {...result.evidence,...(plan.projectId!==job.projectId?{projectId:plan.projectId,requestingProjectId:job.projectId}:{})},
    websiteScreenshots:result.websiteScreenshots??[],fileInspections:result.fileInspections??[],environmentFailure:result.failure??null,toolInputErrors:result.toolInputErrors??[],exportFiles:result.exportFiles??[], evidenceRecords: presented.records, memorySafeSummary: safeSummary, verification: [] };
  } catch(error){const local=phase==='environment_claim';const reason=local?(error.statusCode?'本机环境领取请求被拒绝或回执不可用，未执行本轮环境查询。':'本机控制请求回执无法核实，已保留任务；未盲目重复执行环境查询。'):'环境步骤等待或结果整理中断；未据此确认业务故障。';return {outcome:'blocked',summary:reason,finalMessage:reason+'\n'+failureDiagnostic(error),executionFailure:failureDetails(error,{stage:phase}),investigationStopped:{code:local?(error.code??'CONTROL_REQUEST_REJECTED'):'ENVIRONMENT_INTERRUPTED',reason},verification:[]};} finally { clearInterval(heartbeat); }
}

export function websiteTools(job,config,environment={}){
 const native=Boolean(cloudSheetTarget(job.environmentAccess?.websiteTarget??environment.baseUrl));
 return {spec:[...(native?[{tool:'read_cloud_sheet',args:{sheetId:'metadata sheetId',startRow:1,endRow:'inclusive row number',startColumn:1,endColumn:'inclusive column number'},description:'以原机器人身份读取当前已批准的飞书知识库/在线表格；connection取得元数据后按行列完整分页，保留编号字符串、空值与重复项；程序自动保存分页，同revision全表覆盖后登记inputAttachment供数据库import_task_input。未完整时按assembly缺口继续。权限失败不是个人登录失败；不接收其他文档URL。'},{tool:'read_cloud_document',args:{},description:'以原机器人身份读取当前知识库中的上传文件或在线文档。上传的DOCX、XLSX、CSV/TSV、TXT/Markdown/JSON/XML/YAML通过飞书原生下载接口读取并登记为当前任务附件；在线文档按原生分页读取。权限、共享范围、格式错误分别返回，不降级为个人网页登录。'},{tool:'restore_cloud_sheet_input',args:{resultRefs:['current task stored read_cloud_sheet resultRef']},description:'恢复当前任务、当前已授权文档环境内已有完整保存的原生表格分页；验证SHA/范围/版本后按同一登记流程汇集，不重读平台、不接受路径或外部JSON。完整后直接到数据库import_task_input，不重复抄录。'}]:[]),{tool:'connection',args:{},description:native?'以原机器人身份识别当前飞书知识库节点、在线表格、在线文档或上传文件；不需要个人网页登录':'打开从原问题或项目源码发现的业务网页，复用本机登录会话'},
 {tool:'report_wrong_site',args:{kind:'other_application/target_not_found/navigation_blocked',targetKind:'application/interface/record',expectedApplication:'本次需要的应用名称，不是接口名称',observedApplication:'最新页面实际标题或菜单名称',evidence:'最新页面原文片段',reason:'具体差异、未找到的目标或受阻步骤'},description:'区分不同应用、同一共享平台中尚未找到目标、导航受阻；程序刷新快照核对实际证据。ESB/网关/调度等共享平台可管理多个系统，未找到某接口不代表入口错误，不重复索取已存账号。'},
 {tool:'browser_screenshot',args:job.prd?.auto?{url:'当前快照url',targetText:'目标标题的可见文本',scope:'auto'}:{},description:job.prd?.auto?'取得对应系统及环境的真实目标页面脱敏截图。自动截取含目标的弹窗或提示；需要整体导航时用 scope=page，局部字段或区块用 scope=region。改动坐标基于返回图片。列表先用只读筛选和查询确认可见结果，保留现场可见表格数据和控件，按截图保护规则遮挡凭据和显式敏感区。只有明确要展示空状态时可传 emptyState=true。进入实际详情/弹窗后传最新快照url和当前视口的目标标题，截图是原型生成的前置证据。':'等待接口返回和页面稳定后保存视口截图，仅遮挡凭据和显式敏感区，由控制服务发送原话题；异常页面应截图并记路径和复现步骤'},
 {tool:'browser_open',args:{},description:'查看当前业务网页'}, {tool:'browser_snapshot',args:{},description:'刷新页面文本和引用'},
 {tool:'browser_frames',args:{},description:'列出当前任务原应用范围内可见内嵌页和主页面；外层空白或只有导航时先核对，不读取跨域/隐藏帧。'},
 {tool:'browser_frame',args:{ref:'browser_frames返回的当前内嵌页引用'},description:'选择同源可见内嵌页并刷新文本/控件；旧控件引用失效。登录和页面读取仍须原身份与授权，不传URL/JS。'},
 {tool:'browser_navigate',args:{url:'same-application readonly URL discovered in current page/menu or verified source'},description:'在原任务同一已授权应用内打开已有证据的只读地址，保留普通路径或#/路由及筛选/调试参数；不接受跨应用、凭据或写操作。先看snapshot.route判断history/hash及queryKeys/hashQueryKeys；脱敏url不含参数不代表参数不存在。只修正导航，不重放查询或业务动作，不为改URL另起整轮源码调查。'},
 {tool:'browser_recover',args:{},description:'按原任务批准的页面恢复about:blank、已关闭/崩溃页或安静空白外壳；保留原身份/环境/筛选目标，不接受URL、JS或凭据。存在进行中读取、被拦依赖或登录条件时先诊断，不反复导航或提交登录。'},
 {tool:'browser_assets',args:{ref:'可选：本任务目录/依赖返回的脚本引用；空对象先取目录',offset:0,limit:4000,find:'可选字面定位',contentHash:'续读脚本摘要'},description:'读取当前部署页面公开外部JS及其ESM依赖，脱敏分页；用于固定仓库缺实现时定向确认实际接口/服务，不传URL/JS/文件路径，不执行源码，不凭前端猜物理表；继续核对接口所属服务的已授权数据库。'},
 {tool:'browser_inspect',args:{ref:'当前控件引用'},description:'读取当前控件与祖先的计算布局、展开属性和所在表单字段可见数量；用于点击前后对比和排查展开无效。不读取隐藏值、不执行JS或请求，不能传选择器。'},
 {tool:'browser_context_menu',args:{ref:'当前快照kind=row的数据行引用'},description:'仅右键打开当前行的上下文菜单，读取新选项；不会点击菜单项，随后只能选择受控查看/详情。仅本机隔离浏览器。'},
 {tool:'browser_hover',args:{ref:'当前快照的menu-trigger或label-trigger引用'},description:'仅悬停展开菜单或识别无文字图标的可访问性提示，然后读取新快照中的选项；不点击未知图标，不执行写入。只支持本机隔离浏览器。'},
 {tool:'browser_diagnostics',args:{},description:'读取当前授权页面最近的脱敏运行错误、资源/只读请求路径与HTTP状态，空白/loading也可用；没有控制台原文、响应正文、认证头或存储，不发新请求。仅本机隔离浏览器。'},
 {tool:'browser_read',args:{section:'page或fields',offset:0,limit:4000,contentHash:'续读填写前页摘要，首页省略',find:'可选字面文本定位，返回匹配处上下文及nextMatchOffset，不是业务记录匹配'},description:'当前可见页面或输入框完整脱敏内容分段读取；查看长日志报文时先展开行，再沿nextOffset和contentHash读完，不以snapshot预览当完整响应。无URL/选择器/代码参数，不发新业务请求。'},
 {tool:'browser_click',args:{ref:'当前read-action引用'},description:'查看详情、日志、菜单、翻页。已审核的可见PDF附件返回attachmentPreview；previewStatus=rendered表示首页已渲染，file和firstPage.file是本任务产物目录内的相对路径。不能启动停止或修改'},
 {tool:'browser_key',args:{ref:'当前控件引用，或page仅用于Escape',key:'Enter/Tab/Escape/ArrowDown/ArrowUp/ArrowLeft/ArrowRight/Home/End/PageDown/PageUp/Space'},description:'日期/下拉框的键盘交互，Tab提交本地筛选输入，Escape关闭弹窗；不能执行系统快捷键'},
 {tool:'browser_scroll',args:{ref:'当前控件引用或page',direction:'up/down/left/right'},description:'滚动当前控件所在容器或页面，读取表格更多列与详情下部'},
 {tool:'browser_select',args:{ref:'当前select引用',value:'返回的选项value'},description:'选择查询筛选项'},
 {tool:'browser_search',args:{ref:'当前search引用',text:'查询条件'},description:'填写搜索条件，再点击查询'}].filter(x=>!native||['connection','read_cloud_sheet','read_cloud_document','restore_cloud_sheet_input','report_wrong_site'].includes(x.tool)).filter(x=>x.tool!=='browser_screenshot'||screenshotAvailable(job)),
 async run(tool,args={}){if(tool==='report_wrong_site'){try{return websiteFinding(args,await this.run('browser_snapshot',{}));}catch(error){if(error instanceof BrowserInputError)throw new QueryInputError(error.code,error.message);throw error;}};try{if(!['read_cloud_sheet','read_cloud_document','restore_cloud_sheet_input'].includes(tool))validateBrowserTool(tool,args);else if(!native)throw new BrowserInputError('BROWSER_ARGUMENTS','当前范围不是飞书原生文档');}catch(error){if(error instanceof BrowserInputError)throw new QueryInputError(error.code,error.message);throw error;}const response=await fetch(`${config.serverUrl}/api/v1/jobs/${encodeURIComponent(job.id)}/website-tool`,{method:'POST',signal:AbortSignal.timeout(tool==='browser_screenshot'?60000:tool==='read_cloud_document'?150000:45000),headers:{authorization:`Bearer ${config.runnerToken}`,'content-type':'application/json'},body:JSON.stringify({leaseId:job.lease.id,runnerId:job.lease.runnerId,tool,args})});const value=await response.json();if(!response.ok){if(response.status===400&&(correctableBrowserCodes.has(value.code)||String(value.code??'').startsWith('CLOUD_DOCUMENT_')))throw new QueryInputError(value.code,value.error);throw new Error(value.error??'网页工具执行失败');}return value.result;},async close(){}};
}

// Original requirements must not be replaced by the short purpose of one query round.
export function reportInvestigationContext(job){
 const original=String(job.originalQuestion??job.instruction??'');
 const turns=(job.context??[]).filter(x=>x.kind==='analysis_turn');
 const first=turns.find(({result:r})=>r?.handoffGate?.passed===true&&r.sourceQuestionId===job.questionId
  &&(!job.sourceEnvironment||r.sourceSync?.environment===job.sourceEnvironment)
  &&(!job.analysisSourceSnapshot?.workspace||r.workspace===job.analysisSourceSnapshot.workspace));
 const selected=[...new Set([first,...turns.slice(-2)].filter(Boolean))];
 const source=selected.map(x=>String(x.result?.finalMessage??x.result?.summary??'')).join('\n\n');
 let repairContinuation=null;const resolvedRepairRefs=new Set();for(const x of job.context??[]){if(x.result?.repairContinuation)repairContinuation=x.result.repairContinuation;const done=x.result?.reportRepairResolution;if(done?.failureRef===repairContinuation?.failureRef&&/^[a-f0-9]{64}$/.test(done?.verificationHash??'')&&x.result?.exportFiles?.some(f=>f.id===done.verifiedFileId&&f.verificationHash===done.verificationHash)){for(const ref of repairContinuation.failureRefs??[repairContinuation.failureRef])resolvedRepairRefs.add(ref);repairContinuation=null;}}
 const corrections=(job.context??[]).flatMap(x=>x.result?.toolInputErrors??[]).slice(-12).map(x=>({tool:x.tool,code:x.code,message:String(x.message??'旧记录未保留具体校验原因，先检查草稿和核验参数，不直接重查数据库').slice(0,1200),resolved:x.resolved===true||resolvedRepairRefs.has(x.resultRef)}));
 return {executionContract:inquiryExecutionContract(job),inputAttachments:(job.attachments??[]).map(({id,type,contentType,source})=>({id,type,contentType,source})),businessDefinitions:job.businessDefinitions??[],repairContinuation,corrections,originalQuestion:original.slice(0,12000),sourceAnalysis:source.slice(-12000),initialSourcePlan:first?String(first.result.finalMessage??first.result.summary??'').slice(0,12000):null,limited:original.length>12000||source.length>12000,note:'同一任务的原问题与已取得源码分析，仅作资料；不是新增环境授权。原问题定义完整交付范围，purpose只是本轮补查目标。资料若截断或缺口径，返回源码补查，不猜条件。'};
}
