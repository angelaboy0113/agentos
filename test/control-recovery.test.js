import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,rename,stat} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {JsonStore} from '../src/shared/store.js';import {ControlReceipts,controlDigest,CONTROL_PROTOCOL} from '../src/shared/control-receipts.js';import {controlPost} from '../src/runner/control-client.js';import {createControlPlane} from '../src/control-plane/server.js';import {planQuery} from '../src/shared/environment-access.js';
const config={serverUrl:'http://local',runnerToken:'test'},route='/api/v1/jobs/job/environment-claim',body={runnerId:'r',leaseId:'lease'};
async function temp(t){const dir=await mkdtemp(path.join(os.tmpdir(),'agentos-control-recovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
const response=value=>({ok:true,json:async()=>value});
test('a lost response is recovered from its committed receipt without another POST',async()=>{let posts=0;const out=await controlPost(config,route,body,{pollMs:1,fetcher:async(url,options)=>{if(options.method==='POST'){posts++;throw new TypeError('response lost');}return response({protocol:CONTROL_PROTOCOL,state:'committed',response:{plan:{startedAt:'saved'}}});}});assert.equal(posts,1);assert.equal(out.plan.startedAt,'saved');});
test('an unreceived command reuses exactly the same ID and body only after the server confirms unknown',async()=>{let posts=0;const seen=[];const out=await controlPost(config,route,body,{pollMs:1,fetcher:async(url,options)=>{if(options.method==='POST'){seen.push([options.headers['x-agentos-request-id'],options.body]);if(++posts===1)throw new TypeError('lost');return response({plan:{}});}return response({protocol:CONTROL_PROTOCOL,state:'unknown'});}});assert.deepEqual(out,{plan:{}});assert.deepEqual(seen[0],seen[1]);});
test('pending operations can outlive repeated network timeouts and remain cancellable without a total cutoff',async()=>{let polls=0;const controller=new AbortController();await assert.rejects(controlPost(config,route,body,{signal:controller.signal,pollMs:1,fetcher:async(url,o)=>{if(o.method==='POST')throw new TypeError('lost');if(++polls===5)controller.abort(new Error('user stopped'));return response({protocol:CONTROL_PROTOCOL,state:'pending'});}}),/user stopped/);assert.equal(polls,5);});
test('old servers or foreign lease errors never authorize blind replay',async()=>{let posts=0;await assert.rejects(controlPost(config,route,body,{fetcher:async(url,o)=>{if(o.method==='POST'){posts++;throw new TypeError('lost');}return response({ok:false});}}),/不支持持久回执/);assert.equal(posts,1);await assert.rejects(controlPost(config,route,body,{fetcher:async()=>({ok:false,status:409,json:async()=>({error:'stale lease'})})}),/stale lease/);});
test('mutation plus receipt commit once, survives restart, detects conflicts and refuses missing receipt payloads',async t=>{const dir=await temp(t),store=new JsonStore(path.join(dir,'state.json')),receipts=new ControlReceipts(store),meta={id:randomUUID(),route,runnerId:'r',digest:controlDigest(route,body)};await store.transact(s=>{s.count=0;});let executed=0;const operation=async()=>{executed++;await store.transact(s=>s.count++);return {ok:true,plan:{token:'immutable'}};};await Promise.all([receipts.commit(meta,operation),receipts.commit(meta,operation)]);assert.equal(executed,1);assert.equal((await store.read()).count,1);const reopened=new ControlReceipts(new JsonStore(store.file));assert.equal((await reopened.committed(meta)).plan.token,'immutable');await assert.rejects(reopened.committed({...meta,digest:'changed'}),/identity mismatch/);await rm(path.join(dir,'control-receipts',meta.id+'.json'));await assert.rejects(reopened.commit(meta,operation));assert.equal(executed,1);});
test('a failed mutation does not commit partial state or its receipt',async t=>{const dir=await temp(t),store=new JsonStore(path.join(dir,'state.json')),receipts=new ControlReceipts(store),meta={id:randomUUID(),route,runnerId:'r',digest:controlDigest(route,body)};await store.transact(s=>{s.count=0;});await assert.rejects(receipts.commit(meta,async()=>{await store.transact(s=>s.count++);throw new Error('rejected');}));assert.equal((await store.read()).count,0);assert.equal(await receipts.committed(meta),null);});
test('cached job reads remain detached, notice external replacement, and idle polling avoids rewriting the full state',async t=>{const dir=await temp(t),file=path.join(dir,'state.json'),store=new JsonStore(file);await store.transact(s=>{s.jobs=[{id:'j',status:'completed',events:[]}];});const before=(await stat(file)).ino;const j=await store.getJob('j');j.status='queued';assert.equal((await store.getJob('j')).status,'completed');await store.leaseNext('r');assert.equal((await stat(file)).ino,before);const external=await store.read();external.jobs[0].status='blocked';await writeFile(file+'.other',JSON.stringify(external));await rename(file+'.other',file);assert.equal((await store.getJob('j')).status,'blocked');await store.heartbeat({runnerId:'r'});const first=(await stat(file)).ino;await store.heartbeat({runnerId:'r'});assert.equal((await stat(file)).ino,first);});
async function appFixture(t){const dir=await temp(t),prev=process.env.AGENTOS_ENVIRONMENTS_FILE;process.env.AGENTOS_ENVIRONMENTS_FILE=path.join(dir,'env.json');const environment={projectId:'p',tier:'prd',kind:'mysql',host:'127.0.0.1',port:3306,database:'demo',credentialRef:'ref',membersRead:false,ownerOpenIdsByProfile:{owner:['ou_owner']},queries:{q:{reviewed:true,description:'Synthetic read',sql:'SELECT 1 AS n',parameters:[],outputColumns:['n'],maxRows:1,timeoutMs:1000}}};const cfg={version:1,environments:{env:environment}};await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify(cfg));const app=await createControlPlane({dataDir:dir,storeFile:path.join(dir,'state.json'),runnerToken:'test',projects:{projects:{p:{}},chatProjectMap:{}},agents:{agents:{}},feishuClient:{enabled:false},conversationResponder:async()=>({action:'reply',reply:''})});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const serverUrl='http://127.0.0.1:'+app.server.address().port;const plan=planQuery(cfg,{environmentId:'env',queryId:'q',parameters:[]},'p',{senderId:'u',profile:'owner'});await app.store.transact(s=>s.jobs.push({id:'job',status:'running',stage:'developer',taskIntent:'analysis',projectId:'p',environmentAccess:plan,events:[],lease:{id:'lease',runnerId:'r',expiresAt:new Date(Date.now()+120000).toISOString()}}));t.after(async()=>{app.server.closeAllConnections();await new Promise(r=>app.server.close(r));await app.conversations.stop();await app.cards.stop();if(prev===undefined)delete process.env.AGENTOS_ENVIRONMENTS_FILE;else process.env.AGENTOS_ENVIRONMENTS_FILE=prev;});return {app,serverUrl,dir};}
test('HTTP environment claim response loss returns the same committed grant with one start event, and cancellation rejects replay',async t=>{const {app,serverUrl}=await appFixture(t);let posts=0,uuid;const payload=await controlPost({...config,serverUrl},route,body,{pollMs:1,fetcher:async(url,o)=>{const res=await fetch(url,o);if(o.method==='POST'){posts++;uuid=o.headers['x-agentos-request-id'];await res.json();throw new TypeError('synthetic lost reply');}return res;}});assert.ok(payload.plan.startedAt);assert.equal(posts,1);assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='environment_query_started').length,1);await app.store.transact(s=>{s.jobs[0].status='cancelling';});const rejected=await fetch(serverUrl+route,{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json','x-agentos-request-id':uuid},body:JSON.stringify(body)});assert.equal(rejected.status,409);});
test('HTTP slow claim recovers through pending receipts instead of repeating the grant mutation',async t=>{const {app,serverUrl}=await appFixture(t);const original=app.store.claimEnvironment.bind(app.store);let count=0;app.store.claimEnvironment=async(...args)=>{count++;await new Promise(r=>setTimeout(r,80));return original(...args);};const payload=await controlPost({...config,serverUrl},route,body,{timeoutMs:20,pollMs:5});assert.ok(payload.plan.startedAt);assert.equal(count,1);});
test('HTTP result acknowledgement loss commits one environment result and a later failed-event receipt only once',async t=>{const {app,serverUrl}=await appFixture(t);await app.store.transact(s=>{s.jobs[0].context=[];s.jobs[0].continuousInvestigation=true;});const claim=await controlPost({...config,serverUrl},route,body);const evidence={environmentId:'env',queryId:'q',scopeHash:claim.plan.scopeHash,readAt:new Date().toISOString(),rowCount:1,resultHash:'a'.repeat(64)};const resultBody={...body,result:{outcome:'ready',finalMessage:'Synthetic verified evidence',environmentEvidence:evidence}};let posts=0;const drop=async(url,o)=>{const res=await fetch(url,o);if(o.method==='POST'){posts++;await res.json();throw new TypeError('lost after commit');}return res;};const result=await controlPost({...config,serverUrl},'/api/v1/jobs/job/continuous-environment-result',resultBody,{fetcher:drop,pollMs:1});assert.equal(result.job.environmentAccess,undefined);assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='continuous_environment_completed').length,1);assert.equal(posts,1);const done=await controlPost({...config,serverUrl},'/api/v1/jobs/job/events',{...body,type:'failed',message:'synthetic failure'}, {fetcher:drop,pollMs:1});assert.equal(done.job.status,'failed');assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='failed').length,1);});
test('pending request status is authenticated, and the same ID with changed input or owner cannot replay a receipt',async t=>{const {app,serverUrl}=await appFixture(t),id=randomUUID(),headers={authorization:'Bearer test','content-type':'application/json','x-agentos-request-id':id};let r=await fetch(serverUrl+route,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(r.status,200);await r.json();r=await fetch(serverUrl+route,{method:'POST',headers,body:JSON.stringify({...body,leaseId:'foreign'})});assert.equal(r.status,409);r=await fetch(serverUrl+'/api/v1/control-requests/'+id);assert.equal(r.status,401);r=await fetch(serverUrl+'/api/v1/control-requests/'+id,{headers:{authorization:'Bearer test','x-agentos-runner':'foreign','x-agentos-request-digest':controlDigest(route,body)}});assert.equal(r.status,409);assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='environment_query_started').length,1);});
test('a control operation taking longer than the production ten-second request timeout still completes once',async t=>{const {app,serverUrl}=await appFixture(t),claim=app.store.claimEnvironment.bind(app.store);let attempts=0,recoveries=0;app.store.claimEnvironment=async(...a)=>{attempts++;await new Promise(r=>setTimeout(r,11000));return claim(...a);};const result=await controlPost({...config,serverUrl},route,body,{pollMs:50,onRecovery:()=>recoveries++});assert.ok(result.plan.startedAt);assert.equal(attempts,1);assert.equal(recoveries,1);});
test('HTTP lost preparation response resumes the original continuous job instead of creating another environment round',async t=>{const {app,serverUrl}=await appFixture(t);await app.store.transact(s=>{const j=s.jobs[0];delete j.environmentAccess;Object.assign(j,{context:[],continuousInvestigation:true,senderId:'ou_member',originProfile:'owner'});});let posts=0;const prepared=await controlPost({...config,serverUrl},'/api/v1/jobs/job/continuous-environment',{...body,result:{outcome:'needs_clarification',finalMessage:'Need current evidence',environmentQuery:{environmentId:'env',queryId:'q',parameters:[]}}},{pollMs:1,fetcher:async(url,o)=>{const r=await fetch(url,o);if(o.method==='POST'){posts++;await r.json();throw new TypeError('lost preparation response');}return r;}});assert.equal(prepared.planned,true);assert.equal(prepared.job.id,'job');assert.equal(posts,1);assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='continuous_environment_started').length,1);});
test('a post-commit server error recovers the receipt rather than incorrectly marking the investigation blocked',async()=>{let posts=0;const out=await controlPost(config,route,body,{fetcher:async(u,o)=>{if(o.method==='POST'){posts++;return {ok:false,status:500,json:async()=>({error:'post-commit notification failed'})};}return response({protocol:CONTROL_PROTOCOL,state:'committed',response:{plan:{saved:true}}});}});assert.equal(out.plan.saved,true);assert.equal(posts,1);});
test('the request payload is immutable even when its caller changes the original object during recovery',async()=>{const original={...body,result:{value:1}},sent=[];await controlPost(config,route,original,{fetcher:async(u,o)=>{if(o.method==='POST'){sent.push(o.body);if(sent.length===1){original.result.value=2;throw new TypeError('lost');}return response({plan:{}});}return response({protocol:CONTROL_PROTOCOL,state:'unknown'});}});assert.equal(sent.length,2);assert.equal(sent[0],sent[1]);assert.equal(JSON.parse(sent[1]).result.value,1);});
test('recovered environment grants recheck current configuration instead of replaying revoked approval',async t=>{const {app,serverUrl,dir}=await appFixture(t);await assert.rejects(controlPost({...config,serverUrl},route,body,{fetcher:async(url,o)=>{const r=await fetch(url,o);if(o.method==='POST'){await r.json();const cfg=JSON.parse(await readFile(path.join(dir,'env.json'),'utf8'));cfg.environments.env.host='changed.example';await writeFile(path.join(dir,'env.json'),JSON.stringify(cfg));throw new TypeError('lost before revocation');}return r;}}),/authorization is no longer valid/);assert.equal((await app.store.getJob('job')).events.filter(e=>e.type==='environment_query_started').length,1);});
test('async resources inherited from durable operations release the closed transaction on success and failure',async t=>{
  const dir=await temp(t),store=new JsonStore(path.join(dir,'state.json')),receipts=new ControlReceipts(store);
  for(const fail of [false,true]){
    const meta={id:randomUUID(),route,runnerId:'r',digest:controlDigest(route,body)};
    const {promise,resolve}=Promise.withResolvers();
    let inspect;
    const run=receipts.commit(meta,async()=>{
      inspect=promise.then(()=>store.transactionContext.getStore());
      assert.ok(store.transactionContext.getStore().state);
      await store.transact(s=>{s.persisted=!fail;});
      if(fail)throw Error('rollback');
      return {ok:true};
    });
    if(fail)await assert.rejects(run,/rollback/);else await run;
    resolve();
    const scope=await inspect;
    assert.equal(scope.active,false);
    assert.equal(scope.state,null);
    assert.equal(await store.select(s=>s.persisted),true);
  }
});

test('compact runner progress persists the full event, avoids copying a long history, and honors lease and cancellation',async t=>{
  const {app,serverUrl}=await appFixture(t);
  const route='/api/v1/jobs/job/events', cfg={...config,serverUrl};
  const oldCount=12051;
  await app.store.transact(s=>{
    const j=s.jobs[0];j.workflow='analysis_review';j.lease.expiresAt='2020-01-01T00:00:00Z';
    j.events=Array.from({length:oldCount},(_,i)=>({id:'ev-'+i,type:'heartbeat',at:'2020-01-01T00:00:00Z'}));
  });
  const read=app.store.getJob.bind(app.store);let historyReads=0;
  app.store.getJob=async id=>{historyReads++;return read(id);};
  const send=(event,opts={})=>controlPost(cfg,route,{...body,...event},{compactProgress:true,...opts});
  const hb=await send({type:'heartbeat'});
  assert.deepEqual(Object.keys(hb.job).sort(),['id','status']);
  assert.deepEqual(hb,{ok:true,job:{id:'job',status:'running'}});
  const tool={type:'progress',phase:'tool_activity',activity:{completed:500,total:501,current:'正在核对汇总'}};
  const echo=await send(tool);
  assert.deepEqual(echo,hb);
  assert.deepEqual(await send({type:'progress',phase:'codex_working',elapsedSeconds:1234}),hb);
  const control='/api/v1/jobs/job/control';
  assert.deepEqual(await controlPost(cfg,control,body),{ok:true,cancelRequested:false});
  await assert.rejects(send({...tool,leaseId:'old'}),{statusCode:409});
  await assert.rejects(send({type:'heartbeat',runnerId:'other'}),{statusCode:409});
  await assert.rejects(controlPost(cfg,control,{...body,runnerId:'other'}),{statusCode:409});
  await assert.rejects(controlPost({...cfg,runnerToken:'wrong'},route,{...body,...tool},{compactProgress:true}),{statusCode:401});
  await app.store.transact(s=>{s.jobs[0].status='cancelling';});
  assert.equal((await controlPost(cfg,control,body)).cancelRequested,true);
  assert.equal((await send({type:'heartbeat'})).job.status,'cancelling');
  assert.equal(historyReads,0);
  const saved=await read('job');
  assert.equal(saved.events.length,oldCount+4);
  assert.equal(saved.events[oldCount-1].id,'ev-12050');
  assert.deepEqual(saved.events[oldCount+1].activity,tool.activity);
  assert.ok(Date.parse(saved.lease.expiresAt)>Date.now());
  const disk=JSON.parse(await readFile(app.store.file,'utf8'));
  assert.deepEqual(disk.jobs[0].events,saved.events);
});

test('compact acknowledgement is opt-in and the server never applies it to evidence or lifecycle transitions',async t=>{
  const {app,serverUrl}=await appFixture(t), url='/api/v1/jobs/job/events';
  await app.store.transact(s=>{s.jobs[0].workflow='analysis_review';});
  const pulse={type:'progress',phase:'codex_working'};
  const legacy=await controlPost({...config,serverUrl},url,{...body,...pulse});
  assert.equal(legacy.job.events.length,1);
  const send=async (event,version='compact-v1')=>{
    const r=await fetch(serverUrl+url,{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json',
      'x-agentos-progress-ack':version},body:JSON.stringify({...body,...event})});
    assert.equal(r.status,200);return (await r.json()).job;
  };
  assert.equal((await send(pulse,'future')).events.length,2);
  assert.equal((await send({...pulse,sourceSnapshot:{policy:'other'}})).events.length,3);
  assert.equal((await send({...pulse,evidence:{count:1}})).events.length,4);
  assert.equal((await send({type:'progress',phase:'verification'})).events.length,5);
  assert.equal((await send({type:'heartbeat',extra:true})).events.length,6);
  assert.deepEqual(await send(pulse),{id:'job',status:'running'});
  const terminal=await send({type:'failed',message:'controlled test'});
  assert.equal(terminal.events.length,8);assert.equal(terminal.status,'failed');
  await assert.rejects(controlPost({...config,serverUrl},url,{...body,...pulse},{compactProgress:true}),{statusCode:409});
});

test('startup leaves long histories cold and upgrades only the latest owned legacy card',async t=>{
  const dir=await temp(t), file=path.join(dir,'state.json'), store=new JsonStore(file);
  const now=new Date().toISOString();
  const job=(id,events=[])=>({id,events,status:'running',agentProfile:'demo',stage:'developer',createdAt:now,updatedAt:now,
    projectId:'test',projectName:'Project',instruction:'Example',taskIntent:'analysis',chatId:'group'});
  const card=(profile='demo',actionsVersion=1)=>({messageId:'old',destination:{profile},revision:4,actionsVersion});
  await store.transact(s=>{
    s.migrations={boundedInvestigationContextV1:now};
    s.jobs.push(job('long',Array.from({length:6000},(_,i)=>({id:'h-'+i,at:now,type:'heartbeat'}))));
    s.jobs.push(job('active',[{at:now,type:'started',id:'one'},{at:now,type:'started',id:'two'}]),job('foreign'),job('v2'));
    s.cardMessages={'job:active:one':card(),'job:active:two':card(),'job:foreign:first':card('other'),
      'job:v2:first':card('demo',2),'question:ignored':card()};
  });
  const opts={dataDir:dir,storeFile:file,projects:{projects:{},chatProjectMap:{}},agents:{agents:{}},
    feishuClient:{replyCard:async()=>assert.fail('no messages'),updateCard:async()=>assert.fail('no patches')}};
  for(let i=0;i<2;i++){
    const app=await createControlPlane(opts);
    try{
      assert.equal(app.cards.enabled,true);
      const current=await app.store.select(s=>({cards:s.cardMessages,count:s.jobs[0].events.length}));
      assert.equal(current.count,6000);
      assert.equal(current.cards['job:active:two'].actionsVersion,2);
      assert.equal(current.cards['job:active:two'].revision,5);
      for(const key of ['job:active:one','job:foreign:first','job:v2:first','question:ignored'])assert.equal(current.cards[key].revision,4);
      assert.equal(app.store.readMetrics.full,0);
      assert.ok(app.store.readMetrics.materializedBranches<500,'unrelated heartbeat drafts should not be constructed');
    }finally{await app.conversations.stop();await app.cards.stop();}
  }
});

test('compact progress keeps the original sender profile and privacy when rich cards are disabled',async t=>{
  const {app,serverUrl}=await appFixture(t);
  const calls=[];
  assert.equal(app.cards.enabled,false);
  app.cards.feishu.send=async(chat,text,{profile})=>{calls.push({chat,text,profile});return {message_id:'notice'};};
  const send=async visibility=>{
    await app.store.transact(s=>{
      const j=s.jobs[0];j.visibility=visibility;j.chatId='original-chat';j.agentProfile='bot-profile';delete j.progressNoticeAt;
    });
    await controlPost({...config,serverUrl},'/api/v1/jobs/job/events',
      {...body,type:'progress',phase:'codex_working',elapsedSeconds:41,message:'never send private raw content'},{compactProgress:true});
    for(let i=0;i<6;i++){await new Promise(resolve=>setImmediate(resolve));await app.store.queue;}
  };
  await send('requester');assert.equal(calls.length,0);
  await send('group');assert.equal(calls.length,1);
  assert.equal(calls[0].chat,'original-chat');assert.equal(calls[0].profile,'bot-profile');
  assert.match(calls[0].text,/41/);assert.doesNotMatch(calls[0].text,/private raw content/);
});
