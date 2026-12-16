// A deployment exclusion can only remove sources. It is never a grant.
const invalid=()=>new Error('excludedWebsiteHosts 须为不带协议、端口、路径或通配符的主机名数组');
const normalize=host=>host.toLowerCase().replace(/\.+$/,'');
export function excludedWebsiteHosts(config){
  const list=config?.excludedWebsiteHosts;
  if(list===undefined)return [];
  if(!Array.isArray(list))throw invalid();
  return [...new Set(list.map(raw=>{
    if(typeof raw!=='string'||!raw||/[\s\\/?#@*:%\x00-\x1f\x7f]/u.test(raw)||raw.endsWith('..'))throw invalid();
    let host;
    try{host=normalize(new URL('https://'+raw).hostname);}catch{throw invalid();}
    if(host.length>253||host.split('.').some(s=>!(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))))throw invalid();
    return host;
  }))];
}
export function websiteExcluded(config,scope,...urls){
  const hosts=excludedWebsiteHosts(config);
  if(!hosts.length)return false;
  const matches=value=>{
    const host=normalize(value.hostname);
    return hosts.some(suffix=>host===suffix||host.endsWith('.'+suffix));
  };
  for(const url of urls){
    if(!url)continue;
    const target=new URL(url);
    if(matches(target))return true;
    // A corrected entry may have been registered before the exclusion. Only
    // exclude the mapped path in its own project and tier, not sibling apps.
    for(const alias of config.websiteAliases??[]){
      if(scope?.projectId!==alias.projectId||scope?.tier!==alias.tier||!matches(new URL(alias.to)))continue;
      const from=new URL(alias.from),root=from.pathname.replace(/\/+$/,'');
      if(target.origin===from.origin&&(target.pathname===root||target.pathname.startsWith(root+'/')))return true;
    }
  }
  return false;
}
export const alternativeRead='保留原问题、附件和已核实证据。改查同环境源码、授权只读库、日志或可核验的原始导出。不要重试该站、申请登录、调用其接口或通过别名绕行。核对日期、粒度、单位和计算规则，能确认的先答，无法还原的指标明确列出，不将替代数据称为原表。';
export function assertWebsiteAllowed(config,scope,...urls){
  if(websiteExcluded(config,scope,...urls))throw Object.assign(new Error('该网页来源已由部署方排除'),{
    code:'WEBSITE_SOURCE_EXCLUDED',queryDiagnostic:{code:'WEBSITE_SOURCE_EXCLUDED'}
  });
}
export function sourcePolicy(config){
  const hosts=excludedWebsiteHosts(config);
  return hosts.length?{excludedWebsiteHosts:hosts,excludedWebsiteRule:'这些主机及子域不可作为网页或接口来源。'+alternativeRead}:{};
}
