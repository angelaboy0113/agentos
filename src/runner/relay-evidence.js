import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {git} from './source-sync.js';
import {syncSnapshot,verifySnapshot} from './source-snapshot.js';
import {parallelRead} from '../shared/parallel-read.js';
import {sourceRuntimeTier} from '../shared/source-environments.js';
import {digest,noEvidence,unsafeText} from '../control-plane/relay-policy.js';
import {RelayLogRead} from './relay-log-read.js';

const deny=()=>{throw Error('Relay evidence scope or input rejected');};
const allowedExtensions=['java','kt','js','jsx','ts','tsx','vue','dart','go','py','cs','swift','m','wxml','html','xml'];
const allowedFile=file=>!path.isAbsolute(file)&&!file.includes('\\')&&!file.split('/').some(s=>!s||s.startsWith('.'))
  &&!/(?:^|\/)(?:config(?:s|uration)?|secrets?|credentials?|certs?|test|mock|node_modules|vendor|dist|target|build)(?:\/|\.|$)|(?:application|bootstrap)[.-]|\.min\.|password|passwd|privatekey|keystore|secret|token|credential|\.lock\b|[\x00-\x1f:]/i.test(file)
  &&allowedExtensions.includes(file.split('.').at(-1));
function lineText(line){
  if(!line||line.length>1500||unsafeText(line)||/https?:\/\/|(?:\d{1,3}\.){3}\d{1,3}|(?:authorization|access[_-]?key|private[_-]?key|signature|api[_-]?key|authentication|access[_-]?id|user[_-]?name)\s*[:=]|jdbc:|BEGIN .*KEY/i.test(line))return '';
  return line.trim().slice(0,360);
}

export class RelayEvidence {
  static async open(policy,question){
    const report=await syncSnapshot(policy.project,question.scope.environment);
    const logs=await RelayLogRead.open(policy,question);
    return new RelayEvidence(policy,question,report,logs);
  }
  constructor(policy,question,report,logs=new RelayLogRead()){
    if(!report||report.environment!==question.scope.environment||!report.repositories.length)deny();
    const expected=policy.project.analysisEnvironments[report.environment]?.repositories;
    if(!expected||report.repositories.length!==expected.length||
      report.repositories.some(r=>!expected.some(e=>e.path===r.path&&e.branch===r.branch)))deny();
    this.policy=policy;this.question=question;this.report=report;this.logs=logs;this.refs=new Map();
  }
  verify(){return verifySnapshot(this.policy.project,this.report);}
  async sourceDir(repo){
    const root=path.resolve(this.report.workspace),dir=path.resolve(root,repo.path);
    if(dir!==root&&!dir.startsWith(root+path.sep)||!/^[a-f0-9]{40,64}$/.test(repo.commit)||await realpath(dir)!==dir)deny();
    return dir;
  }
  async search({repository,literal,offset}){
    if(typeof literal!=='string'||literal.trim().length<2||literal.length>100||unsafeText(literal)||/[\x00-\x1f]/.test(literal)
       ||!Number.isSafeInteger(offset)||offset<0||typeof repository!=='string')deny();
    const selected=this.report.repositories.filter(r=>repository===''||r.path===repository);
    if(!selected.length)deny();
    const rows=await parallelRead(selected,async repo=>{
      const dir=await this.sourceDir(repo);
      let output;
      try{
        output=await git(dir,['grep','--no-textconv','--no-color','-I','-i','-z','-n','-F','-m','12',
          '-e',literal,repo.commit,'--',...allowedExtensions.map(s=>'*.'+s)]);
      }catch(e){
        if(e.sourceFailure?.exitCode===1)return [];
        throw e;
      }
      return output.split('\n').flatMap(row=>{
        const [name,num,code]=row.split('\0');
        if(!name.startsWith(repo.commit+':')||!/^\d+$/.test(num))return [];
        const file=name.slice(repo.commit.length+1),text=lineText(code);
        if(!text||!allowedFile(file))return [];
        const ref='s'+digest([repo.path,repo.commit,file,num]).slice(0,12);
        return [{ref,repository:repo.path,file,line:Number(num),text}];
      });
    });
    const all=rows.flat(),matches=all.slice(offset,offset+24);
    for(const item of matches)this.refs.set(item.ref,item);
    return {matches,nextOffset:offset+matches.length<all.length?offset+matches.length:null,
      coverage:'每文件最多展示前12处匹配。请用返回的 ref 读取上下文，不以搜索未命中断言功能不存在。'};
  }
  async read({ref,start}){
    const match=this.refs.get(ref);
    if(!match?.file||!Number.isSafeInteger(start)||start<1)deny();
    const repo=this.report.repositories.find(r=>r.path===match.repository);
    const text=await git(await this.sourceDir(repo),['cat-file','blob',repo.commit+':'+match.file]);
    const lines=text.split(/\r?\n/);
    const page=lines.slice(start-1,start+58).map((s,i)=>({line:start+i,text:lineText(s)})).filter(s=>s.text);
    if(this.question.publicReview){
      this.contexts??=new Map();
      const key=JSON.stringify([match.repository,match.file]);
      if(!this.contexts.has(key))this.contexts.set(key,new Map());
      for(const {line,text} of page)this.contexts.get(key).set(line,text);
    }
    return {ref,lines:page,next:start+59<=lines.length?start+59:null};
  }
  // A second, tool-free reader sees only evidence already inspected during
  // this investigation. These excerpts never enter SQLite or a reply body.
  async excerpts(refs){
    const files=new Set();
    for(const ref of new Set(refs)){
      const hit=this.refs.get(ref);
      if(!hit?.file)continue;
      const key=JSON.stringify([hit.repository,hit.file]);
      // A literal hit may be only the button label. Check its surrounding
      // menu, action and permission conditions in the same pinned commit.
      if(!this.contexts?.get(key)?.has(hit.line))await this.read({ref,start:Math.max(1,hit.line-26)});
      files.add(key);
    }
    return [...files].map(key=>[...this.contexts.get(key)].sort(([a],[b])=>a-b).map(([,text])=>text));
  }
  async log({id}){
    const summary=await this.logs.read(id);
    if(summary.hits)this.refs.set(id,{log:true});
    return {ref:summary.hits?id:null,...summary};
  }
  result({answer,refs,complete}={}){
    if(unsafeText(answer)||!answer.trim()||answer.length>1800||!Array.isArray(refs)||!refs.length
      ||refs.some(ref=>!this.refs.has(ref))||/[<>]|(?:[0-9]{1,3}\.){3}[0-9]{1,3}|\/Users\/|\x60{3}|(?:SELECT|INSERT|DELETE)\s+.+\s+(?:FROM|INTO)\b/i.test(answer))return noEvidence;
    const items=refs.map(r=>this.refs.get(r));
    const matched=items.some(r=>r.log),source=items.some(r=>r.file);
    const repositories=[...new Set(items.filter(r=>r.file).map(r=>r.repository))];
    const bindings=repositories.map(repository=>{
      const {branch,commit}=this.report.repositories.find(r=>r.path===repository);
      const originHash=this.report.repositorySources?.find(r=>r.path===repository)?.originHash;
      return {repository,branch,commit,originHash};
    });
    const tier=sourceRuntimeTier(this.policy.project,this.report.environment);
    const basis=[source?(tier==='prd'?'正式':'测试')+'分支源码':'',matched?'同一追踪号的服务日志':'',
      matched?'仅核实已登记服务的有限时间段':'未核实线上实例、实际账号和单据状态'].filter(Boolean).join('，');
    return {text:answer,basis,bindings,complete:source&&!matched&&complete===true,
      reusable:source&&!matched&&complete===true&&this.question.scope.kind==='guide'};
  }
}
