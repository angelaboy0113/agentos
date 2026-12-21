import {randomUUID} from 'node:crypto';
import {dayOf,digest,midnight,noEvidence,previewText,questionScope,relayInput,safePreview,unsafeText} from './relay-policy.js';
import {RelayStore} from './relay-store.js';
import {during,groupText,publicScope,safeGroupAnswer} from './relay-trial.js';
import {isRelayCard,previewCard} from './relay-card.js';
import {RelayFeedback} from './relay-feedback.js';

const batchSize=12;
const inFlight=(q,at)=>q.answered&&q.at<=at&&at<=q.answered;
const inWindow=(q,now,at)=>!q.answer||q.answer.reusable&&now-q.answered<15*60000||inFlight(q,at);
const rejected=()=>{throw Error('Invalid relay classification');};
function privateReply(members,q){
  if(q.protected||q.answer.card||q.answer.text===noEvidence.text)return previewCard(members,q);
  // A still-reusable legacy answer has no reviewed card copy.
  const answer=q.scope.image?{...q.answer,basis:q.answer.basis+'。仅处理配文，未读取图片'}:q.answer;
  return previewText(members.map(m=>m.author),q.title,answer);
}
function failureReason(e){
  if(/^RELAY_(?:ISOLATION|READ|IDENTITY|CHAT|INCOMPLETE|OUTPUT|RECEIPT|REPLY|WINDOW|RECHECK|BOT|MEMBERSHIP|GROUP|PERMISSION)$/.test(e?.code))return e.code;
  if(e?.message==='Codex app-server disconnected')return 'codex-disconnected';
  if(e?.message==='Invalid relay classification')return 'invalid-classification';
  if(['initialize','thread/start','turn/start'].includes(e?.rpcMethod))return e.rpcMethod;
  return null;
}

// Only attach self-contained qualifiers to the same speaker's nearby question.
// Every constituent message remains independently subject to revocation.
function combineParts(rows){
  const latest=new Map(),output=[];
  for(const row of rows){
    const base=latest.get(row.author);
    const qualifier=/^(?:补充[ :]*|是)?(?:(?:生产|正式|测试)(?:环境|服)|prd|sit|uat|web端|pc端|手机端|电脑端|安卓|ios|(?:(?:订单|门店|客户|业务|工单)?(?:号|编号|编码|单号)|追踪号)[ :]*\[已隐藏\])[,。 !]*$/i;
    if(base&&base.trial===row.trial&&!base.protected&&!row.protected&&!row.hasImage&&row.at-base.at<=90000&&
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
    const store=await RelayStore.open(options.dataDir,policy.scope,policy.mode==='group-live'?policy.chatId:null);
    try{return new GroupRelay(policy,store,options);}catch(e){store.close();throw e;}
  }
  constructor(policy,store,options){
    this.p=policy;this.store=store;this.file=store.file;this.options=options;
    this.now=options.now??Date.now;this.transport=options.transport;
    this.permanent=policy.mode==='group-live';
    if(this.permanent)this.feedback=new RelayFeedback(store);
    this.active=new Map();this.metrics={joined:0,accepted:0,classified:0,queries:0,scans:0,failures:0};
  }
  health(){
    const trial=this.window;
    const live=this.trialStatus==='live'&&during(trial,this.now());
    const state=this.permanent?{mode:'group-live',status:this.readError?'unavailable':this.trialStatus??'starting',
      since:Date.parse(this.p.since),feedback:this.feedback.stats(),suppressed:this.suppressed??0}:
      {mode:live?'group-trial':'owner-preview',trial:trial?{start:trial.start,end:trial.end,status:this.now()>=trial.end?'expired':this.trialStatus,
        ...this.store.trialStats(trial.id)}:this.trialStatus?{status:this.trialStatus}:null};
    return {...state,...this.metrics,...this.store.stats(),active:this.active.size,
      scanning:Boolean(this.scanning),through:this.store.through,readError:this.readError??null,workError:this.workError??null,
      readCause:this.readCause??null,workCause:this.workCause??null};
  }
  async refreshTrial(){
    if(!this.options.trial)return;
    let invalid=false;
    try{this.window=await this.options.trial();}
    catch{this.window=null;invalid=true;}
    const trial=this.window,now=this.now(),live=during(trial,now);
    if(trial&&this.permanent!==(trial.permanent===true)){this.trialStatus='invalid';return;}
    if(!this.active.size)this.store.closePublicRetries(live?trial.id:null);
    if(!trial){this.trialStatus=invalid?'invalid':null;return;}
    if(now<trial.start){this.trialStatus='scheduled';return;}
    if(!live){
      this.trialStatus='expired';
      // Never turn a timed-out public delivery into a second channel.
      if(this.active.size||this.closed||!this.transport.summary)return;
      const out=this.store.report(trial.id,now);
      if(!out)return;
      try{
        const receipt=await this.transport.summary(out,trial.id);
        if(!/^om_[a-zA-Z0-9]+$/.test(receipt))throw Error('Missing report receipt');
        this.store.reported(trial.id,1);
        if(this.transport.receipt&&await this.transport.receipt(receipt,out.text,null,true))this.store.reported(trial.id,2);
      }catch{this.metrics.failures++;}
      return;
    }
    if(!this.permanent)this.store.recordTrial(trial);
    try{await this.transport.verifyGroup();this.trialStatus='live';}
    catch{this.trialStatus='unavailable';}
  }
  async permitted(id,members){
    if(!id||this.closed||this.trialStatus!=='live'||this.window?.id!==id||!this.transport.reply)return false;
    try{
      const trial=await this.options.trial();
      return trial?.id===id&&this.permanent===(trial.permanent===true)&&during(trial,this.now())&&members.length>0&&members.every(m=>
        during(trial,m.at)&&(m.parts??[]).every(part=>during(trial,part.at)));
    }catch{return false;}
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
      this.feedback?.purge();
      phase='identity';
      await this.transport.verify();
      await this.refreshTrial();
      if(this.closed)return;
      if(this.permanent&&this.trialStatus!=='live')return;
      this.pump();
      const from=Math.max(Date.parse(this.p.since),midnight(now),this.store.through-90000);
      if(to<=from||this.options.admit?.()===false)return;
      phase='source';
      const rows=await this.transport.list(from,to);
      const inputs=new Map();
      for(const row of rows){
        if(row?.chat_id!==this.p.chatId||!/^om_[a-zA-Z0-9]+$/.test(row.message_id))continue;
        const m=relayInput(row,this.p);
        if(this.feedback?.observe(row,m))continue;
        if(!m||m.at<from||m.at>=to||this.store.seen(m))continue;
        if(this.trialStatus==='live'&&during(this.window,m.at)&&during(this.window,this.now()))m.trial=this.window.id;
        if(this.permanent&&(!m.trial||m.protected)){
          this.store.accept(m,day,null,false);continue;
        }
        inputs.set(m.id,m);
      }
      phase='classification';
      const fresh=combineParts([...inputs.values()].sort((a,b)=>a.at-b.at));
      // Don't offer questions with private answers as matches for a public
      // audience. This also keeps a backlog from splitting a new cluster.
      const audiences=Map.groupBy(fresh,m=>!m.trial?'preview':m.privateOnly?'directed':'trial');
      for(const rows of audiences.values()){
        if(this.permanent&&rows[0].privateOnly){
          for(const m of rows)this.store.accept(m,day,null,false);
          continue;
        }
        for(let i=0;i<rows.length;i+=batchSize){
          if(this.closed||this.options.admit?.()===false)return;
          await this.admit(rows.slice(i,i+batchSize),day);
          this.pump();
        }
      }
      if(!this.closed){this.store.advance(to);this.readError=this.readCause=null;this.metrics.scans++;}
      if(!this.closed&&this.feedback&&this.transport.likes)await this.feedback.poll(now,id=>this.transport.likes(id));
    }catch(e){this.metrics.failures++;this.readError=phase;this.readCause=failureReason(e);throw e;}
  }
  async admit(batch,day){
    const choices=this.store.candidates(day).filter(q=>!q.protected&&q.scope.kind!=='unclear'&&
      q.trial===batch[0].trial&&!!q.privateOnly===(!!batch[0].trial&&batch[0].privateOnly)&&
      (!this.permanent||!q.answer||q.answer.card&&q.answer.groupApproved===true&&safeGroupAnswer(q.answer))&&
      batch.some(m=>inWindow(q,this.now(),m.at))&&!this.feedback?.blocked(q.id));
    const aliases=new Map(),authors=new Map();
    const author=id=>{if(!authors.has(id))authors.set(id,'a'+authors.size);return authors.get(id);};
    const ids=new Map(batch.map((m,i)=>[m.id,'m'+i]));
    const candidates=shortlist(choices,batch,this.active).map((q,i)=>{
      const id='q'+i;aliases.set(id,q);
      ids.set(q.source,id);
      return {id,kind:q.scope.kind,environment:q.scope.explicit?q.scope.environment:'',text:q.text.slice(0,320),
        author:author(q.author),title:q.title};
    });
    const messages=batch.filter(m=>!m.protected).map(m=>({id:ids.get(m.id),text:m.text,author:author(m.author),addressed:m.addressed,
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
      if(this.permanent&&!publicScope(scope)){this.store.accept(m,day,null,false);continue;}
      const safe=m.protected||d.kind==='safety';
      const q={id:randomUUID(),scope:scope??{kind:'unclear'},source:m.id,text:m.text,author:m.author,at:m.at,
        trial:m.trial,privateOnly:!!m.trial&&m.privateOnly,
        protected:safe,title:safe?'账号安全':!unsafeText(d.title)&&d.title.trim()?d.title.slice(0,140):m.text.slice(0,140)};
      // References only point at already admitted questions from this scope.
      // An exact duplicate is safe even if the classifier omitted its pointer.
      const eligible=prior=>prior&&scope&&!safe&&prior.trial===q.trial&&!!prior.privateOnly===q.privateOnly&&
        digest(prior.scope)===digest(scope)&&inWindow(prior,this.now(),m.at);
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
        stage='investigation';
        // No conversation, Job, attachment workspace, reply address or stable
        // user identity crosses into the analysis connection.
        const live=current.find(m=>m.id===q.source)??current[0];
        if(live.id!==q.source)this.store.replaceSource(q.id,live);
        const publicReview=!q.privateOnly&&publicScope(q.scope)&&await this.permitted(q.trial,current);
        if(this.permanent&&!publicReview){this.store.cancel(current);return;}
        this.metrics.queries++;
        const result=await this.options.investigate({text:live.text,trace:live.trace,at:live.at,scope:q.scope,publicReview});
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
        const publish=!q.privateOnly&&publicScope(q.scope)&&q.answer.groupApproved===true&&
          safeGroupAnswer(q.answer)&&await this.permitted(q.trial,members);
        if(this.permanent&&(!publish||!q.answer.card||this.feedback.blocked(q.id))){
          this.suppressed=(this.suppressed??0)+members.length;
          this.store.cancel(members);continue;
        }
        const text=publish?groupText(members,q.answer,this.permanent):privateReply(members,q);
        await this.send(this.store.prepare(q.id,members,text,publish?members[0].id:null));
      }
      this.workError=this.workCause=null;
    }catch(e){this.metrics.failures++;this.workError=stage;this.workCause=failureReason(e);throw e;}
  }
  async send(batch){
    if(this.closed)return;
    let out={uuid:batch.id,text:batch.body};
    if(this.permanent&&(batch.parent===null||!isRelayCard(batch.body)||this.feedback.blocked(batch.question))){
      this.store.hold(batch.id);return;
    }
    if(batch.parent!==null){
      const q=this.store.question(batch.question);
      const members=this.store.members(batch.question,batch.id);
      if(q?.privateOnly||!publicScope(q?.scope)||batch.trial!==q.trial||members[0]?.id!==batch.parent||
        !await this.permitted(batch.trial,members)||batch.body!==groupText(members,q.answer,this.permanent)){
        this.store.hold(batch.id);return;
      }
      out={...out,parent:batch.parent,trial:batch.trial,members,answer:q.answer};
    }else if(isRelayCard(batch.body)){
      const q=this.store.question(batch.question);
      const members=this.store.members(batch.question,batch.id);
      if(!q?.answer||!members.length||batch.body!==privateReply(members,q)){
        this.store.hold(batch.id);return;
      }
    }
    if(this.closed)return;
    this.store.attempt(batch.id,this.now());
    const id=batch.parent!==null?await this.transport.reply(out):await this.transport.send(out);
    if(!/^om_[a-zA-Z0-9]+$/.test(id))throw Error('Missing relay acknowledgement');
    this.store.delivered(batch.id,id);
    if(this.transport.receipt){
      let ok=false;
      try{ok=await this.transport.receipt(id,batch.body,batch.parent);}catch{/* Never re-send after an acknowledged delivery. */}
      this.store.checked(batch.id,ok);
    }
  }
}
