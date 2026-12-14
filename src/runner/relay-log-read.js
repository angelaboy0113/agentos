import {loadEnvironments,planQuery,verifyApprovedPlan,fingerprint} from '../shared/environment-access.js';
import {sourceRuntimeTier} from '../shared/source-environments.js';
import {credential} from './environment-connector.js';
import {createTsfTools} from './tsf-tools.js';
import {traceFor} from '../control-plane/relay-policy.js';

const deny=()=>{throw Error('Relay log scope or input rejected');};
const localClock=at=>new Date(at+8*3600000).toISOString().slice(0,19).replace('T',' ');

// A chat cannot choose a service URL, free-text log query, time range or
// tenant. An explicitly supplied trace is necessary even for a single hit.
export function logCue({text,scope,trace}){
  if(!scope.explicit||scope.kind!=='incident'||!scope.environment)return null;
  if(trace)return traceFor('traceId '+trace)===trace?trace:null;
  return traceFor(text);
}
export class RelayLogRead {
  static async open(policy,question,{load=loadEnvironments,makeTools=createTsfTools,readCredential=credential}={}){
    const result=new RelayLogRead();
    const literal=logCue(question);
    if(!literal||!policy.logEnvironmentIds.length)return result;
    const config=await load(),tier=sourceRuntimeTier(policy.project,question.scope.environment);
    for(const envId of policy.logEnvironmentIds){
      const env=config.environments[envId],query=env?.queries?.investigate;
      if(env?.kind!=='tsf'||env.projectId!==policy.projectId||env.tier!==tier||env.membersRead!==true||
        !env.ownerOpenIdsByProfile?.[policy.sourceProfile]?.includes(policy.identity?.sourceOwner)||env.tsf?.timeZone!=='Asia/Shanghai'
        ||query?.mode!=='investigate'||query.logReadWindow)continue;
      for(const app of query.applications.filter(a=>query.logApplications?.includes(a.applicationId))){
        for(const group of app.groups){
          const id='log'+result.catalog.length;
          result.catalog.push({id,service:app.applicationName});
          result.sources.set(id,{policy,envId,literal,load,expected:fingerprint(env),makeTools,readCredential,
            at:question.at,applicationId:app.applicationId,groupId:group.groupId});
        }
      }
    }
    return result;
  }
  constructor(){this.sources=new Map();this.catalog=[];this.cache=new Map();}
  async read(id){
    const s=this.sources.get(id);
    if(!s)deny();
    const {policy,envId,literal,load,expected,makeTools,readCredential,at,applicationId,groupId}=s;
    const authorize=async()=>{
      const cfg=await load(),env=cfg.environments[envId];
      if(!env||fingerprint(env)!==expected)deny();
      const grant=planQuery(cfg,{environmentId:envId,queryId:'investigate',parameters:['按本次故障追踪号核对异常类型']},
        policy.projectId,{profile:policy.sourceProfile});
      return verifyApprovedPlan(cfg,grant);
    };
    const entry=await authorize();
    if(this.cache.has(id))return this.cache.get(id);
    const tools=await makeTools(entry,entry.queries.investigate,await readCredential(entry.credentialRef),{authorize});
    try{
      const exceptions=new Set();
      let offset=0,hits=0;
      do{
        await authorize();
        const page=await tools.run('search_logs',{applicationId,groupId,source:'stdout',searchWords:[literal],
          startTime:localClock(at-15*60000),endTime:localClock(at),offset});
        for(const row of page.rows){
          if(!row.content.includes(literal))continue;
          hits++;
          for(const word of row.content.match(/\b[A-Z][a-zA-Z0-9]{1,70}(?:Exception|Error)\b/g)??[])exceptions.add(word);
        }
        if(page.complete)break;
        if(!Number.isSafeInteger(page.nextOffset)||page.nextOffset<=offset)deny();
        offset=page.nextOffset;
      }while(true);
      await authorize();
      const summary={hits,exceptions:[...exceptions],window:'提问前15分钟，已登记服务的标准输出。未命中不代表无故障。'};
      this.cache.set(id,summary);
      return summary;
    }finally{await tools.close();}
  }
}
