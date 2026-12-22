// Source environment IDs and runtime access tiers are separate namespaces.
const aliases={sit:'uat',uat:'uat',test:'uat',testing:'uat',prd:'prd',prod:'prd',production:'prd'};
export function confirmedSourceEnvironment(project,content){
 const direct=String(content??'').trim().match(/^(?:确认(?:本次)?(?:查|是)?|就是|是|查|用|使用|本次查|本次是)?\s*(prd|prod|production|sit|uat|生产|测试)(?:\s*(生产|测试))?(?:\s*环境)?[。.!！]?\s*$/i);
 if(!direct)return explicitSourceEnvironment(project,content);
 const tier=/^(?:prd|prod|production|生产)$/i.test(direct[1])?'prd':'uat';
 if(direct[2]&&(direct[2]==='生产'?'prd':'uat')!==tier)return undefined;
 return sourceEnvironmentForTier(project,tier);
}
// Only explicit denial of the selected runtime tier is a conflict. Technical
// comparisons and phrases such as "不是生产故障" are not environment changes.
export function sourceEnvironmentConflict(project,selected,content){
 if(!selected)return null;
 let text=String(content??'').replace(/https?:\/\/[^\s<>]+|```[\s\S]*?```|`[^`]*`/g,' ');
 const supplement=text.split(/(?:后续补充|用户补充信息)\s*[：:]/).at(-1);
 if(supplement!==text&&/(?:\b(?:prd|prod|production|sit|uat)\b|生产|测试)/i.test(supplement))text=supplement;
 if(!/(?:不是|非|并非)\s*(?:生产|测试)(?:环境)?(?=\s*(?:[）)。，,；;！!？?]|$))/.test(text))return null;
 const tier=sourceRuntimeTier(project,selected),label=tier==='prd'?'生产':'测试';
 const denied=new RegExp('(?:不是|非|并非)\\s*'+label+'(?:环境)?(?=\\s*(?:[）)。，,；;！!？?]|$))');
 if(!denied.test(text))return null;
 return {code:'SOURCE_ENVIRONMENT_CONFLICT',selected,tier,message:`你写的环境说明存在冲突：所选 ${selected} 对应${label}环境，但正文又说明“不是${label}”。请确认本次查 PRD 生产环境，还是 SIT/UAT 测试环境？已有结果和文件保留，确认前不继续取数或投递业务明细。`};
}
// Fallback for intake omitting its structured choice despite an explicit user
// subject. URLs, snippets and competing/negative subjects are not a selection.
export function explicitSourceEnvironment(project, content) {
 const text=String(content??'').replace(/https?:\/\/[^\s<>]+|```[\s\S]*?```|`[^`]*`/g,' ');
 const pattern=/(?:^|[\s，。！？:：\[\]【】()（）]|在|查看|看看|(?:查询|核查|排查|核实|请查|查|看)(?:一下|下)?|核对|梳理|检查|和|与|及|对比)(prd|prod(?:uction)?|sit|uat|生产|测试)(?=\s*(?:环境|机|库|最近|近\d|中|下|里|的|[，。,:：\s\]】)）]))/gi;
 // Allow a full environment label after a system name without matching bare product terms.
 const named=text.replace(/(生产|测试)环境/g,' $1环境');
 const tiers=new Set([...named.matchAll(pattern)].map(m=>/^(?:prd|prod|production|生产)$/i.test(m[1])?'prd':'uat'));
 if(/\b(?:sit|uat|test|testing)\b|测试(?:环境|机|库)/i.test(text)&&/\b(?:prd|prod|production)\b|生产(?:环境|机|库)/i.test(text))return undefined;
 if(/(?:非|不(?:要|用|必|是|查|在|看)|禁止|别(?:查|看|在)|无需|排除|示例|名称|叫做)[^，。！？；\n]*(?:生产|测试)环境/i.test(text))return undefined;
 if(tiers.size!==1||/(?:不(?:要|用|必|是)?|禁止|别|无需|排除|仅|只|示例|名称|叫做)\s*(?:(?:查询|核查|排查|核实|检查|查看|看|查|读)(?:一下|下)?)?\s*在?\s*[\[【(（]?\s*(?:prd|prod|sit|uat|生产|测试)/i.test(text))return undefined;
 const tier=[...tiers][0],candidates=Object.keys(project?.analysisEnvironments??{}).filter(id=>{try{return sourceRuntimeTier(project,id)===tier;}catch{return false;}});
 return candidates.length===1?candidates[0]:undefined;
}
function mappingError(code,reason,correction){return Object.assign(new Error(reason),{queryDiagnostic:{code,reason,correction}});}
export function sourceRuntimeTier(project,id){
 const configured=project?.analysisEnvironments;
 if(configured&&!Object.hasOwn(configured,id))throw mappingError('SOURCE_ENVIRONMENT_UNKNOWN','所选源码环境未在本项目登记。','核对本项目源码环境目录，不回退到其它环境。');
 const explicit=configured?.[id]?.runtimeTier,known=Object.hasOwn(aliases,String(id).toLowerCase())?aliases[String(id).toLowerCase()]:undefined;
 if(explicit!==undefined&&(!['uat','prd'].includes(explicit)||known&&explicit!==known))throw mappingError('SOURCE_TIER_CONFIG','源码环境的运行分级配置无效或与标准环境名称冲突。','维护者核对 analysisEnvironments 中的 runtimeTier；不得把生产环境映射为测试环境。');
 const tier=explicit??known;
 if(!tier)throw mappingError('SOURCE_TIER_UNMAPPED','自定义源码环境尚未配置运行环境分级。','维护者在该源码环境配置 runtimeTier 为 uat（测试）或 prd（生产），不能从分支名猜测。');
 return tier;
}
export function assertSourceRuntimeTier(project,selected,tier){
 if(!selected)return;
 if(sourceRuntimeTier(project,selected)!==tier)throw mappingError('ENVIRONMENT_MISMATCH','运行环境与本问题选择的源码环境不一致，未执行访问。','保持原问题环境，核对所选数据源或网页；不能切换测试与生产来绕过校验。');
}
export function sourceEnvironmentForTier(project,tier,selected){
 if(selected){assertSourceRuntimeTier(project,selected,tier);return selectSourceEnvironment(project,selected);}
 if(project?.analysisSourceMode!=='isolated')return undefined;
 const candidates=Object.keys(project.analysisEnvironments??{}).filter(id=>sourceRuntimeTier(project,id)===tier);
 if(candidates.length!==1)throw mappingError('SOURCE_ENVIRONMENT_SELECTION',candidates.length?'该运行分级对应多个源码环境，请明确本次源码环境。':'该运行分级没有匹配的源码环境。','从本项目源码环境目录明确选择，不自动使用默认环境或其它环境。');
 return candidates[0];
}
function mappingInfo(project,id){try{return {runtimeTier:sourceRuntimeTier(project,id)};}catch(error){return {runtimeTier:null,mappingIssue:error.queryDiagnostic?.code??'SOURCE_TIER_CONFIG'};}}
export function sourceEnvironmentCatalog(project) {
  if (project?.analysisSourceMode !== 'isolated') return [];
  return Object.entries(project.analysisEnvironments ?? {}).map(([id, value]) => ({ id, ...mappingInfo(project,id), description: value.description ?? id, default: project.defaultSourceEnvironment === id,
    ...(value.unavailableRepositories?.length ? { unavailableRepositories: value.unavailableRepositories } : {}) }));
}
export function selectSourceEnvironment(project, selected) {
  if (project?.analysisSourceMode !== 'isolated') return undefined;
  const id = selected || project.defaultSourceEnvironment;
  if (!id || !Object.hasOwn(project.analysisEnvironments ?? {}, id)) {
    throw new Error(`请明确本次要分析哪个源码环境：${sourceEnvironmentCatalog(project).map(x => `${x.id}（${x.description}）`).join('、') || '尚未配置，请管理员配置 analysisEnvironments'}。本次尚未启动分析。`);
  }
  return id;
}
