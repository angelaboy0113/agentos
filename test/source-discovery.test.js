import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {JsonStore} from '../src/shared/store.js';
import {ConversationService} from '../src/control-plane/conversations.js';
import {catalog,routingCatalog} from '../src/shared/environment-access.js';
test('missing configuration source schedules scoped source discovery before asking the user; its unchanged handoff does not loop',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-discovery-')),prev=process.env.AGENTOS_ENVIRONMENTS_FILE;
 process.env.AGENTOS_ENVIRONMENTS_FILE=path.join(root,'env.json');await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify({version:1,environments:{}}));
 t.after(async()=>{if(prev===undefined)delete process.env.AGENTOS_ENVIRONMENTS_FILE;else process.env.AGENTOS_ENVIRONMENTS_FILE=prev;await rm(root,{recursive:true,force:true});});
 const store=new JsonStore(path.join(root,'state.json'));
 const turn={id:'setup',questionId:'q',chatId:'group',chatType:'group',profile:'owner',role:'owner_intake',senderId:'ou_member',messageId:'message',setupPending:true,decision:{action:'request_environment_setup',intent:'analysis',instruction:'export recent business objects',sourceEnvironment:'prd',environmentSetup:{kind:'mysql',tier:'prd',url:''},attachmentIds:[]}};
 await store.transact(s=>{s.questions={q:{id:'q',projectId:'p',chatId:'group',rootTurnId:'setup'}};s.conversations=[structuredClone(turn)];});
 const context={store,projects:{chatProjectMap:{group:'p'},projects:{p:{analysisSourceMode:'isolated',analysisEnvironments:{prd:{}}}}},agents:{agents:{developer:{profile:'dev'}}}};
 const service={context,update:async(id,patch)=>store.transact(s=>Object.assign(s.conversations.find(t=>t.id===id),patch))};
 const first=await ConversationService.prototype.apply.call(service,structuredClone(turn));assert.ok(first.jobId);
 let s=await store.read(),j=s.jobs[0];assert.equal(j.connectionSourceDiscovery.tier,'prd');assert.equal(j.sourceEnvironment,'prd');assert.equal(j.senderId,'ou_member');assert.equal(j.environmentAccess,undefined);assert.match(j.instruction,/不能默认是Nacos/);assert.match(j.instruction,/注释地址/);assert.equal(s.conversations[0].setupPending,false);
 await store.transact(s=>{s.jobs[0].status='completed';});
 const follow={...structuredClone(turn),id:'follow',setupSourceJobId:j.id};
 await store.transact(s=>s.conversations.push(structuredClone(follow)));
 const repeated=await ConversationService.prototype.apply.call(service,follow);assert.equal(repeated.jobId,undefined);assert.match(repeated.notice,/已自动检查/);assert.equal((await store.read()).jobs.length,1);
 const configured={projectId:'p',tier:'prd',kind:'mysql',host:'known.test',port:3306,database:'sales',credentialRef:'read_only',
  membersRead:true,ownerOpenIdsByProfile:{owner:['ou_admin']},queries:{investigate:{mode:'investigate',reviewed:true,
   description:'Obsolete SIT display label',tables:['orders'],maxRows:10,timeoutMs:1000,parameters:[{name:'purpose',type:'string'}]}}};
 await writeFile(process.env.AGENTOS_ENVIRONMENTS_FILE,JSON.stringify({version:1,environments:{known:configured}}));
 const registeredCatalog=catalog({environments:{known:configured}},'p');
 assert.deepEqual(routingCatalog(registeredCatalog).environments.map(e=>[e.tier,e.database]),[['prd','sales']]);
 const missing={...structuredClone(turn),id:'missing-specific',setupSourceJobId:j.id};
 missing.decision.environmentSetup.url='mysql://other.test:3306/warehouse';
 await store.transact(state=>state.conversations.push(structuredClone(missing)));
 const notice=await ConversationService.prototype.apply.call(service,missing);
 assert.match(notice.notice,/PRD 已有只读数据库入口/);
 assert.match(notice.notice,/本题所需的 warehouse/);
 assert.match(notice.notice,/已有核查结果继续保留/);
 assert.doesNotMatch(notice.notice,/other\.test|尚未查询/);
 assert.equal((await store.read()).jobs.length,1);
 const registered={...structuredClone(turn),id:'registered'};
 registered.decision.environmentSetup.url='mysql://known.test:3306/sales';
 await store.transact(state=>state.conversations.push(structuredClone(registered)));
 assert.ok((await ConversationService.prototype.apply.call(service,registered)).jobId);
 assert.equal((await store.read()).jobs.at(-1).environmentAccess.environmentId,'known');
 await store.transact(state=>{state.jobs.at(-1).status='completed';});
 // A different environment is a different scope, not evidence that it was already inspected.
 const other={...structuredClone(turn),id:'other',setupSourceJobId:j.id,decision:{...turn.decision,sourceEnvironment:'sit',environmentSetup:{kind:'mysql',tier:'uat',url:''}}};context.projects.projects.p.analysisEnvironments.sit={};
 await store.transact(s=>{s.conversations.push(structuredClone(other));});assert.ok((await ConversationService.prototype.apply.call(service,other)).jobId);
});
