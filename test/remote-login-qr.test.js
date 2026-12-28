import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {RemoteLoginQr} from '../src/control-plane/remote-login-qr.js';
import {validateLoginNavigation} from '../src/shared/login-navigation.js';
const waiting={loginRequired:true,verificationRequired:true};
async function fixture(t){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'private-qr-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const e={projectId:'one',tier:'uat',baseUrl:'https://auth.fixture.test/',loginNavigation:{interactive:true,steps:['微信登录'],remoteQr:true},ownerOpenIdsByProfile:{bot:['ou_admin']}};
 const job={id:'j',projectId:'one',originProfile:'bot',status:'awaiting_clarification',result:{browserLoginRequired:true},environmentAccess:{environmentId:'web',scopeHash:'scope'}};
 const state={jobs:[job]},calls=[];
 const context={config:{dataDir},projects:{humanIdentities:{groupOwner:{bot:'ou_admin',other:'ou_other'}},ownerOpenIdsByProfile:{bot:['ou_admin'],other:['ou_other']}},store:{getJob:async id=>state.jobs.find(j=>j.id===id),read:async()=>structuredClone(state),view:async fn=>structuredClone(fn(state)),transact:async fn=>fn(state)},websiteBrowser:{captureLoginQr:async()=>({buffer:Buffer.from('private challenge'),sha256:'a'.repeat(64)})},feishu:{cardRequest:async(...args)=>{calls.push(args);return {data:{message_id:'notice'}};},replyImage:async(_,file,options)=>{assert.equal((await readFile(file)).toString(),'private challenge');calls.push(['image',options]);return {data:{message_id:'image'}};}}};
 let now=1000000;const service=new RemoteLoginQr(context,{now:()=>now});return {e,job,state,calls,context,service,advance:n=>now+=n};
}
test('remote QR configuration requires explicit interactive opt-in',()=>{assert.throws(()=>validateLoginNavigation({steps:['登录'],remoteQr:true}));assert.throws(()=>validateLoginNavigation({interactive:true,steps:['登录'],remoteQr:false}));assert.ok(validateLoginNavigation({interactive:true,steps:['登录'],remoteQr:true}));});
test('private administrator delivery persists receipt, cleans local QR and deduplicates concurrent observers',async t=>{const f=await fixture(t);await Promise.all([f.service.observe(f.job,f.e,waiting),f.service.observe(f.job,f.e,waiting)]);await f.service.observe(f.job,f.e,waiting);assert.equal(f.calls.filter(c=>c[0]==='image').length,1);assert.deepEqual(f.calls.find(c=>c[0]==='image')[1].privateRecipient,'ou_admin');assert.deepEqual(await readdir(path.join(f.context.config.dataDir,'private-login-qr')),[]);assert.equal(JSON.stringify(f.state).includes('private challenge'),false);});
test('no code is sent on ready page, missing opt-in, missing owner or changed task grant',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,{pageReady:true});await f.service.observe(f.job,{...f.e,loginNavigation:{}},waiting);await f.service.observe({...f.job,originProfile:'unknown'},f.e,waiting);await f.service.observe({...f.job,environmentAccess:{...f.job.environmentAccess,scopeHash:'other'}},f.e,waiting);assert.equal(f.calls.length,0);});
test('cancelled and withdrawn tasks cannot create a QR delivery',async t=>{const f=await fixture(t);f.job.status='cancelled';await f.service.observe(f.job,f.e,waiting);assert.equal(f.calls.length,0);});
test('pending image delivery retries with identical idempotency key after restart',async t=>{const f=await fixture(t),send=f.context.feishu.replyImage,keys=[];f.context.feishu.replyImage=async(a,b,o)=>{keys.push(o.idempotencyKey);throw Error('network');};await f.service.observe(f.job,f.e,waiting);f.advance(31000);f.context.feishu.replyImage=async(a,b,o)=>{keys.push(o.idempotencyKey);return send(a,b,o);};const restarted=new RemoteLoginQr(f.context,{now:()=>1031000});await restarted.observe(f.job,f.e,waiting);assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);});
test('successful authentication retires the QR without querying or changing original job',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,waiting);await f.service.observe(f.job,f.e,{pageReady:true,loginRequired:false});assert.equal(f.calls.filter(c=>c[0]==='DELETE').length,1);assert.equal(Object.values(f.state.remoteLoginQr)[0].state,'authenticated');assert.equal(f.job.status,'awaiting_clarification');});
test('expired pixels are never delivered twice when no refresh adapter is available',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,waiting);await f.service.observe(f.job,f.e,{...waiting,verificationExpired:true});f.advance(200000);await f.service.observe(f.job,f.e,waiting);assert.equal(f.calls.filter(c=>c[0]==='image').length,1);assert.equal(Object.values(f.state.remoteLoginQr)[0].state,'expired');});
test('project/environment and robot identities have independent challenge keys',async t=>{const f=await fixture(t);const b=f.service.binding(f.job,f.e);assert.notEqual(b.key,f.service.binding(f.job,{...f.e,tier:'prd'}).key);assert.equal(f.service.binding({...f.job,originProfile:'other'},f.e),null);});
test('non-administrator and group refresh commands are never accepted',async t=>{const f=await fixture(t);assert.equal(await f.service.handle({content:'刷新扫码',chat_type:'group',agent_profile:'bot',sender_id:'ou_admin'}),null);assert.equal(await f.service.handle({content:'刷新扫码',chat_type:'p2p',agent_profile:'bot',sender_id:'ou_other'}),null);});
test('QR deletion failure preserves receipt and retries without preventing login recovery',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,waiting);const request=f.context.feishu.cardRequest;f.context.feishu.cardRequest=async()=>{throw Error('offline');};await f.service.observe(f.job,f.e,{pageReady:true,loginRequired:false});const v=Object.values(f.state.remoteLoginQr)[0];assert.equal(v.retirePending,true);assert.equal(v.messageId,'image');f.context.feishu.cardRequest=request;await f.service.sweep();assert.equal(v.retirePending,false);assert.equal(v.state,'authenticated');});
test('cancelled original task QR is retired and a later task receives a new generation',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,waiting);const first=Object.values(f.state.remoteLoginQr)[0];f.job.status='cancelled';await f.service.sweep();const next={...f.job,id:'next',status:'awaiting_clarification'};f.state.jobs.push(next);await f.service.observe(next,f.e,waiting);const last=Object.values(f.state.remoteLoginQr)[0];assert.equal(last.generation,first.generation+1);assert.equal(last.jobId,'next');assert.equal(f.calls.filter(c=>c[0]==='image').length,2);});
test('private owner refresh serializes the same scoped challenge and issues a new generation',async t=>{const f=await fixture(t);await f.service.observe(f.job,f.e,waiting);await f.service.observe(f.job,f.e,{...waiting,verificationExpired:true});let refreshed=0;f.context.websiteBrowser.refreshLoginQr=async(j,e)=>{assert.equal(j.id,f.job.id);assert.equal(e.tier,'uat');refreshed++;f.context.websiteBrowser.captureLoginQr=async()=>({sha256:'b'.repeat(64),buffer:Buffer.from('private challenge')});};f.context.websiteBrowser.loginStatusFor=async()=>waiting;const service=new RemoteLoginQr(f.context,{now:()=>1200000,load:async()=>({environments:{web:f.e}})});await service.handle({content:'刷新扫码',chat_type:'p2p',agent_profile:'bot',sender_id:'ou_admin'});assert.equal(refreshed,1);assert.equal(Object.values(f.state.remoteLoginQr)[0].generation,2);assert.equal(f.job.status,'awaiting_clarification');});

test('a previously retired challenge cannot block a later task even if deleting it again would fail',async t=>{
 const f=await fixture(t);
 await f.service.observe(f.job,f.e,waiting);
 await f.service.observe(f.job,f.e,{pageReady:true,loginRequired:false});
 const previous=Object.values(f.state.remoteLoginQr)[0];assert.ok(previous.retiredAt);
 previous.retryAt=2000000;
 const request=f.context.feishu.cardRequest;
 f.context.feishu.cardRequest=async(method,...args)=>{
  if(method==='DELETE')throw Error('Already withdrawn');
  return request(method,...args);
 };
 f.job.status='completed';
 const later={...f.job,id:'later',status:'awaiting_clarification'};
 f.state.jobs.push(later);
 await f.service.observe(later,f.e,waiting);
 const active=Object.values(f.state.remoteLoginQr)[0];
 assert.equal(active.jobId,later.id);assert.equal(active.generation,2);assert.equal(active.state,'sent');
 assert.equal(f.calls.filter(c=>c[0]==='image').length,2);
});

const expired={...waiting,verificationExpired:true};
const adminEvent={type:'im.message.receive_v1',sender_type:'user',message_type:'text',content:'刷新扫码',chat_type:'p2p',agent_profile:'bot',agent_role:'developer',sender_id:'ou_admin',message_id:'private-command'};
const entryOf=f=>Object.values(f.state.remoteLoginQr)[0];
const images=f=>f.calls.filter(c=>c[0]==='image');
function rotating(f){
 const web=f.context.websiteBrowser;
 let value=0;
 web.loginStatusFor=async()=>waiting;
 web.refreshLoginQr=async()=>{value++;return waiting;};
 web.captureLoginQr=async()=>({sha256:String(value).repeat(64),buffer:Buffer.from('private challenge')});
 return web;
}
test('observed expiry replaces the withdrawn image once in the same private conversation, even across restart',async t=>{
 const f=await fixture(t);rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 const first=entryOf(f);
 f.advance(10500);
 await Promise.all([f.service.observe(f.job,f.e,expired),f.service.observe(f.job,f.e,expired)]);
 assert.equal(images(f).length,2);
 assert.equal(entryOf(f).generation,2);
 assert.equal(entryOf(f).state,'sent');
 assert.notEqual(images(f)[0][1].idempotencyKey,images(f)[1][1].idempotencyKey);
 assert.equal(f.calls.filter(c=>c[0]==='DELETE').length,1);
 assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);
 assert.ok(images(f).every(c=>c[1].privateRecipient==='ou_admin'&&c[1].profile==='bot'));
 const restarted=new RemoteLoginQr(f.context,{now:()=>1020000});
 await restarted.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,2);
 assert.ok(first.sentAt);
});
test('an already expired first observation refreshes without sending the old pixels',async t=>{
 const f=await fixture(t);rotating(f);
 await f.service.observe(f.job,f.e,expired);
 assert.equal(images(f).length,1);
 assert.equal(entryOf(f).sha256,'1'.repeat(64));
});
test('a slow provider repaint never sends an old or duplicate QR and accepts a later fresh image',async t=>{
 const f=await fixture(t),web=rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 web.refreshLoginQr=async()=>waiting;
 await f.service.observe(f.job,f.e,expired);
 assert.equal(images(f).length,1);
 f.advance(8000);
 await f.service.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,1);
 web.captureLoginQr=async()=>({sha256:'b'.repeat(64),buffer:Buffer.from('private challenge')});
 f.advance(31000);
 await f.service.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,2);
});
test('a QR rotated by the provider before three minutes is replaced without a navigation',async t=>{
 const f=await fixture(t),web=rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 await web.refreshLoginQr();f.advance(12000);
 await f.service.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,2);
 assert.equal(entryOf(f).sha256,'1'.repeat(64));
});
test('a successful phone scan, revoked grant or task withdrawal stops renewal',async t=>{
 for(const reason of ['phone','withdrawn','scope','auth']){
  const f=await fixture(t),web=rotating(f);
  await f.service.observe(f.job,f.e,waiting);
  let count=0;
  web.refreshLoginQr=async()=>{count++;return waiting;};
  if(reason==='phone')web.loginStatusFor=async()=>({...expired,verificationScanned:true});
  if(reason==='withdrawn'){f.job.questionId='q';f.state.questions={q:{withdrawnAt:'now'}};}
  if(reason==='scope')f.state.jobs[0]={...f.job,environmentAccess:{...f.job.environmentAccess,scopeHash:'revoked'}};
  if(reason==='auth')web.loginStatusFor=async()=>({pageReady:true,loginRequired:false});
  await f.service.observe(f.job,f.e,reason==='phone'?{...expired,verificationScanned:true}:expired);
  assert.equal(count,0,reason);
  assert.equal(images(f).length,1);
 }
});
test('private refresh reaches the designated robot before owner chat and does not go through the model',async t=>{
 const {handleLarkCliEvent}=await import('../src/control-plane/server.js');
 const f=await fixture(t),web=rotating(f);
 const ctx=f.context;
 ctx.agents={agents:{one:{profile:'bot',role:'developer',systemAssistant:true}}};
 ctx.remoteLoginQr=new RemoteLoginQr(ctx,{load:async()=>({environments:{web:f.e}})});
 ctx.reception={direct:async()=>({ordinary:true})};
 await ctx.remoteLoginQr.observe(f.job,f.e,waiting);
 assert.equal((await handleLarkCliEvent(ctx,adminEvent)).remoteLoginQr,true);
 assert.equal(images(f).length,2);
 await handleLarkCliEvent(ctx,adminEvent);assert.equal(images(f).length,2);
 assert.equal((await handleLarkCliEvent(ctx,{...adminEvent,content:'在吗'})).ordinary,true);
 assert.equal((await handleLarkCliEvent(ctx,{...adminEvent,sender_id:'ou_other'})).ordinary,true);
 assert.equal(images(f).length,2);
});
test('automatic deliveries are bounded per interaction, a private owner refresh reopens delivery',async t=>{
 const f=await fixture(t);rotating(f);
 let now=1000000;
 const svc=new RemoteLoginQr(f.context,{load:async()=>({environments:{web:f.e}}),now:()=>now});
 await svc.observe(f.job,f.e,waiting);
 for(let i=0;i<5;i++){now+=90000;await svc.observe(f.job,f.e,expired);}
 assert.equal(images(f).length,3);
 assert.equal(entryOf(f).state,'expired');
 await svc.handle(adminEvent);
 assert.equal(images(f).length,4);
 await svc.observe(f.job,f.e,expired);
 assert.equal(images(f).length,5);
});

test('a slow notice cannot cause a stale image to be sent, and failed old delete is retried separately',async t=>{
 const f=await fixture(t),web=rotating(f),request=f.context.feishu.cardRequest;
 let blockDelete=true;
 f.context.feishu.cardRequest=async(method,...args)=>{
  if(method==='POST')await web.refreshLoginQr();
  if(method==='DELETE'&&blockDelete)throw Error('offline');
  return request(method,...args);
 };
 await f.service.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,0);
 await f.service.observe(f.job,f.e,waiting);
 assert.equal(images(f).length,1);
 const original=entryOf(f).messageId;
 const send=f.context.feishu.replyImage;
 f.context.feishu.replyImage=async(...args)=>{await send(...args);return {data:{message_id:'fresh-image'}};};
 await f.service.observe(f.job,f.e,expired);
 assert.equal(entryOf(f).messageId,'fresh-image');
 assert.equal(Object.values(f.state.remoteLoginQrRetirements)[0].messageId,original);
 blockDelete=false;await f.service.sweep();
 assert.deepEqual(f.state.remoteLoginQrRetirements,{});
 assert.equal(entryOf(f).state,'sent');
 assert.ok(f.calls.filter(c=>c[0]==='DELETE').every(c=>c[1].endsWith('/'+original)));
});
test('a stuck refresh does not create a tight navigation loop or keep sending a cancelled job',async t=>{
 const f=await fixture(t),web=rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 let attempts=0;
 web.refreshLoginQr=async()=>{attempts++;return expired;};
 for(let n=0;n<4;n++)await f.service.observe(f.job,f.e,expired);
 assert.equal(attempts,1);
 f.advance(31000);
 web.refreshLoginQr=async()=>{f.job.status='cancelled';return waiting;};
 await f.service.observe(f.job,f.e,expired);
 assert.equal(images(f).length,1);
});
test('two tasks on the same binding cannot replace one another’s pending private challenge',async t=>{
 const f=await fixture(t);rotating(f);
 const second={...f.job,id:'job2'};f.state.jobs.push(second);
 await f.service.observe(f.job,f.e,waiting);
 await f.service.observe(second,f.e,expired);
 assert.equal(entryOf(f).jobId,f.job.id);
 assert.equal(images(f).length,1);assert.equal(f.calls.filter(x=>x[0]==='DELETE').length,0);
});
test('a private refresh racing the first poll survives repeated callback delivery and restart',async t=>{
 const f=await fixture(t),web=rotating(f);
 const options={load:async()=>({environments:{web:f.e}})};
 const cmd={...adminEvent,message_id:undefined,id:'private-first'};
 await new RemoteLoginQr(f.context,options).handle(cmd);
 await new RemoteLoginQr(f.context,options).handle(cmd);
 assert.equal(images(f).length,1);
 assert.equal(entryOf(f).sha256,'1'.repeat(64));
});

test('a pending generation consumes no replacement until Feishu returns the image receipt',async t=>{
 const f=await fixture(t),web=rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 const capture=web.captureLoginQr;
 let calls=0;
 web.captureLoginQr=()=>++calls===2?null:capture();
 f.advance(70000);
 await f.service.observe(f.job,f.e,expired);
 assert.equal(entryOf(f).state,'pending');
 assert.equal(entryOf(f).replacements,0);
 f.advance(70000);
 await f.service.observe(f.job,f.e,expired);
 assert.equal(entryOf(f).replacements,1);
 assert.equal(images(f).length,2);
 f.advance(70000);
 await f.service.observe(f.job,f.e,expired);
 assert.equal(images(f).length,3);
 assert.equal(entryOf(f).replacements,2);
 f.advance(70000);
 await f.service.observe(f.job,f.e,expired);
 assert.equal(images(f).length,3);
});

test('legacy unsent replacement is recovered exactly once without resetting a delivered batch',async t=>{
 const f=await fixture(t);rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 const old=entryOf(f);
 Object.assign(old,{generation:19,replacements:2,state:'expired'});
 for(const key of ['pendingReplacement','sentAt','messageId','retiredAt'])delete old[key];
 const svc=new RemoteLoginQr(f.context);
 await svc.observe(f.job,f.e,waiting);
 assert.equal(entryOf(f).generation,19); // stale pixels are not redelivered
 await f.context.websiteBrowser.refreshLoginQr();
 await svc.observe(f.job,f.e,waiting);
 assert.equal(entryOf(f).generation,20);
 assert.equal(entryOf(f).replacements,2);
 await svc.observe(f.job,f.e,expired);
 assert.equal(entryOf(f).state,'expired');
 assert.equal(images(f).length,2);
});

test('a changing second capture cannot withdraw a still valid private code',async t=>{
 const f=await fixture(t),web=rotating(f);
 await f.service.observe(f.job,f.e,waiting);
 const previous=entryOf(f).generation;
 const capture=web.captureLoginQr;
 web.captureLoginQr=async()=>{await web.refreshLoginQr();return capture();};
 f.advance(10000);await f.service.observe(f.job,f.e,waiting);
 assert.equal(entryOf(f).state,'sent');
 assert.equal(entryOf(f).generation,previous);
 assert.equal(f.calls.filter(c=>c[0]==='DELETE').length,0);
});
