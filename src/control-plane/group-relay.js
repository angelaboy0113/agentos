import {randomUUID} from 'node:crypto';
import {dayOf,digest,midnight,noEvidence,previewText,questionScope,relayInput,safePreview,unsafeText} from './relay-policy.js';
import {RelayStore} from './relay-store.js';

const batchSize=12;
const inFlight=(q,at)=>q.answered&&q.at<=at&&at<=q.answered;
const inWindow=(q,now,at)=>!q.answer||q.answer.reusable&&now-q.answered<15*60000||inFlight(q,at);
const rejected=()=>{throw Error('Invalid relay classification');};

// Only attach self-contained qualifiers to the same speaker's nearby question.
// Every constituent message remains independently subject to revocation.
function combineParts(rows){
  const latest=new Map(),output=[];
  for(const row of rows){
    const base=latest.get(row.author);
    const qualifier=/^(?:补充[ :]*|是)?(?:(?:生产|正式|测试)(?:环境|服)|prd|sit|uat|web端|pc端|手机端|电脑端|安卓|ios|(?:(?:订单|门店|客户|业务|工单)?(?:号|编号|编码|单号)|追踪号)[ :]*\[已隐藏\])[,。 !]*$/i;
    if(base&&!base.protected&&!row.protected&&!row.hasImage&&row.at-base.at<=90000&&
      (!row.parent||row.parent===base.id)&&qualifier.test(row.text)&&
      (!row.trace||!base.trace)&&(!row.records.length||!base.records.length)&&base.text.length+row.text.length<3998){
      (base.parts??=[]).push({id:row.id,at:row.at,signature:row.signature});
      base.text+='。'+row.text;base.trace??=row.trace;base.records.push(...row.records);
    }else{
      output.push(row);latest.set(row.author,row);
    }
  }
  return output;
}

// Keep recent, replied-to and running questions in view even with no lexical
// overlap. Ranking is just a shortlist for the semantic classifier.
function shortlist(choices,batch,running){
  if(choices.length<=32)return choices;
  const keywords=s=>new Set(s.toLowerCase().match(/[a-z]+|[\u4e00-\u9fff]/g)??[]);
  const selected=new Set(choices.slice(0,16));
  const texts=choices.map(q=>({q,terms:keywords(q.title+' '+q.text)}));
  for(const m of batch){
    const input=keywords(m.text);
    const ranked=texts.map(({q,terms})=>{
      if(q.source===m.parent||running.has(q.id))selected.add(q);
      const common=[...input].filter(k=>terms.has(k)).length;
      return {q,score:common/Math.max(1,terms.size+input.size)};
    }).sort((a,b)=>b.score-a.score);
    for(const {q} of ranked.slice(0,3))selected.add(q);
  }
  return [...selected];
}
export class GroupRelay {
  static async open(policy,options){
    const store=await RelayStore.open(options.dataDir,policy.scope);
    return new GroupRelay(policy,store,options);
  }
  constructor(policy,store,options){
    this.p=policy;this.store=store;this.file=store.file;this.options=options;
    this.now=options.now??Date.now;this.transport=options.transport;
    this.active=new Map();this.metrics={joined:0,accepted:0,classified:0,queries:0,scans:0,failures:0};
  }
  health(){
    return {mode:'owner-preview',...this.metrics,...this.store.stats(),active:this.active.size,
      scanning:Boolean(this.scanning),through:this.store.through,readError:this.readError??null,workError:this.workError??null};
  }
  start(){
    const tick=async()=>{
      try{await this.scan();}catch{/* Status is redacted. No chat text or CLI diagnostics in logs. */}
      if(!this.closed)this.timer=setTimeout(tick,this.readError?Math.max(60000,this.p.intervalMs):this.p.intervalMs);
    };
    void tick();
  }
  async close(){
    if(this.closed)return this.closing;
    this.closed=true;clearTimeout(this.timer);
    this.closing=(async()=>{
      await this.options.stop?.();
      await this.scanning?.catch(()=>{});
      await Promise.allSettled(this.active.values());
      this.store.close();
    })();
    return this.closing;
  }
  scan(){
    if(this.closed)return Promise.resolve();
    if(!this.scanning)this.scanning=this.read().finally(()=>{this.scanning=null;});
    return this.scanning;
  }
  async read(){
    const now=this.now(),day=dayOf(now),to=Math.floor(now/1000)*1000;
    let phase='storage';
    try{
      this.store.purge(day);
      phase='identity';
      await this.transport.verify();
      if(this.closed)return;
      this.pump();
      const from=Math.max(Date.parse(this.p.since),midnight(now),this.store.through-90000);
      if(to<=from||this.options.admit?.()===false)return;
      phase='source';
      const rows=await this.transport.list(from,to);
      const inputs=new Map();
      for(const row of rows){
        const m=relayInput(row,this.p);
        if(!m||m.at<from||m.at>=to||this.store.seen(m))continue;
        inputs.set(m.id,m);
      }
      phase='classification';
      const fresh=combineParts([...inputs.values()].sort((a,b)=>a.at-b.at));
      for(let i=0;i<fresh.length;i+=batchSize){
        if(this.closed||this.options.admit?.()===false)return;
        await this.admit(fresh.slice(i,i+batchSize),day);
        this.pump();
      }
      if(!this.closed){this.store.advance(to);this.readError=null;this.metrics.scans++;}
    }catch(e){this.metrics.failures++;this.readError=phase;throw e;}
  }
  async admit(batch,day){
    const choices=this.store.candidates(day).filter(q=>!q.protected&&q.scope.kind!=='unclear'&&
      batch.some(m=>inWindow(q,this.now(),m.at)));
    const aliases=new Map(),authors=new Map();
    const author=id=>{if(!authors.has(id))authors.set(id,'a'+authors.size);return authors.get(id);};
    const ids=new Map(batch.map((m,i)=>[m.id,'m'+i]));
    const candidates=shortlist(choices,batch,this.active).map((q,i)=>{
      const id='q'+i;aliases.set(id,q);
      ids.set(q.source,id);
      return {id,kind:q.scope.kind,environment:q.scope.explicit?q.scope.environment:'',text:q.text.slice(0,320),
        author:author(q.author),title:q.title};
    });
    const messages=batch.filter(m=>!m.protected).map(m=>({id:ids.get(m.id),text:m.text,author:author(m.author),
      replyTo:ids.get(m.parent)??null,hasImage:m.hasImage}));
    const classified=messages.length?await this.options.classify({messages,candidates}):[];
    if(!Array.isArray(classified)||classified.length!==messages.length
       ||messages.some(m=>classified.filter(d=>d?.id===m.id).length!==1))rejected();
    this.metrics.classified+=messages.length;
    for(const m of batch){
      const id=ids.get(m.id);
      const d=m.protected?{kind:'safety',environment:'',title:m.text}:classified.find(d=>d.id===id);
      if(!['ignore','personal','guide','incident','shared','safety'].includes(d.kind))rejected();
      if(d.kind==='ignore'){this.store.accept(m,day,null,false);continue;}
      const scope=questionScope(m,d,this.p);
      const safe=m.protected||d.kind==='safety';
      const q={id:randomUUID(),scope:scope??{kind:'unclear'},source:m.id,text:m.text,author:m.author,at:m.at,
        protected:safe,title:safe?'账号安全':!unsafeText(d.title)&&d.title.trim()?d.title.slice(0,140):m.text.slice(0,140)};
      // References only point at already admitted questions from this scope.
      // An exact duplicate is safe even if the classifier omitted its pointer.
      const eligible=prior=>prior&&scope&&!safe&&digest(prior.scope)===digest(scope)&&inWindow(prior,this.now(),m.at);
      const exact=[...aliases.values(),...choices].find(other=>other.text===m.text&&eligible(other));
      let same=exact??(d.certainty==='same'?aliases.get(d.match):null);
      if(same)same=this.store.question(same.id);
      if(!eligible(same)||same?.answer&&!inFlight(same,m.at)&&this.options.reusable&&!await this.options.reusable(same))same=null;
      if(this.closed)return;
      this.store.accept(m,day,same??q,!!same);
      if(!same&&(safe||!scope)){
        q.answer=safe?safePreview:{...noEvidence,basis:'系统或环境信息存在冲突，未混用数据'};
        this.store.answered(q.id,q.answer,this.now());
      }
      if(same)this.metrics.joined++;
      this.metrics.accepted++;
      aliases.set(id,same??q);
    }
  }
  pump(){
    if(this.closed||this.options.admit?.()===false)return;
    for(const q of this.store.ready(this.now())){
      if(this.active.size>=this.p.concurrency)return;
      if(this.active.has(q.id))continue;
      const work=this.process(q).catch(()=>{
        this.store.postpone(q.id,this.now());
      }).finally(()=>{
        this.active.delete(q.id);
        this.pump();
      });
      this.active.set(q.id,work);
    }
  }
  async drain(){
    while(this.active.size)await Promise.allSettled(this.active.values());
  }
  async current(members){
    await this.transport.verify();
    const live=new Set(await this.transport.confirm(members.flatMap(m=>[m,...(m.parts??[])])));
    return members.filter(m=>live.has(m.id)&&m.parts?.every(p=>live.has(p.id))!==false);
  }
  async process(q){
    let stage='recheck';
    try{
      if(!q.answer){
        const pending=this.store.members(q.id);
        const current=await this.current(pending);
        this.store.cancel(pending.filter(m=>!current.includes(m)));
        if(this.closed||!current.length)return;
        stage='investigation';this.metrics.queries++;
        // No conversation, Job, attachment workspace, reply address or stable
        // user identity crosses into the analysis connection.
        const live=current.find(m=>m.id===q.source)??current[0];
        if(live.id!==q.source)this.store.replaceSource(q.id,live);
        const result=await this.options.investigate({text:live.text,trace:live.trace,at:live.at,scope:q.scope});
        if(this.closed)return;
        q.answer=(!result||unsafeText(result.text)||!result.text.trim()||result.text.length>2000||
          unsafeText(result.basis)||result.basis.length>500)?noEvidence:result;
        this.store.answered(q.id,q.answer,this.now());
      }
      stage='delivery';
      for(const batch of this.store.pending(q.id,this.now())){
        if(this.closed)return;
        const original=this.store.members(q.id,batch.id);
        if(batch.started!==null&&this.now()-batch.started>=55*60000||
          (await this.current(original)).length!==original.length){
          this.store.hold(batch.id);continue;
        }
        await this.send(batch);
      }
      const pending=this.store.members(q.id);
      const pages=new Map();
      for(const member of pending){
        if(!pages.has(member.author))pages.set(member.author,[]);
        pages.get(member.author).push(member);
      }
      const groups=[...pages.values()];
      for(let i=0;i<groups.length;i+=20){
        const page=groups.slice(i,i+20).flat();
        const members=await this.current(page);
        if(this.closed)return;
        this.store.cancel(page.filter(m=>!members.includes(m)));
        if(!members.length)continue;
        const text=previewText(members.map(m=>m.author),q.title,q.scope.image?
          {...q.answer,basis:q.answer.basis+'。仅处理配文，未读取图片'}:q.answer);
        await this.send(this.store.prepare(q.id,members,text));
      }
      this.workError=null;
    }catch(e){this.metrics.failures++;this.workError=stage;throw e;}
  }
  async send(batch){
    if(this.closed)return;
    this.store.attempt(batch.id,this.now());
    const id=await this.transport.send({uuid:batch.id,text:batch.body});
    if(!/^om_[a-zA-Z0-9]+$/.test(id))throw Error('Missing DM acknowledgement');
    this.store.delivered(batch.id,id);
    if(this.transport.receipt){
      let ok=false;
      try{ok=await this.transport.receipt(id,batch.body);}catch{/* Never re-send after an acknowledged delivery. */}
      this.store.checked(batch.id,ok);
    }
  }
}
