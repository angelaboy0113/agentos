import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,readFile,writeFile,rm}from'node:fs/promises';import os from'node:os';import path from'node:path';import{chromium}from'playwright';
import{createEnvironmentTools}from'../src/runner/environment-tools.js';import{loadEnvironments}from'../src/shared/environment-access.js';import{failureDetails}from'../src/shared/failure-diagnostic.js';import{websiteFields,controlMetadataBatch}from'../src/shared/website-controls.js';
const q={mode:'investigate',reviewed:true,description:'Synthetic reads',parameters:[{name:'purpose',type:'string'}],maxRows:20,timeoutMs:1000,collections:['Records'],exportMaxRows:'all'};
const e={projectId:'alpha',tier:'prd',kind:'mongodb',host:'db.example',port:27017,database:'example',credentialRef:'ref',membersRead:true,ownerOpenIdsByProfile:{bot:['ou_owner']},transport:{mode:'ssh-remote-execution',host:'jump.example',port:22,credentialRef:'jump',knownHostsFile:'/tmp/hosts'},queries:{investigate:q}};
test('Mongo missing collection is correctable input, scoped schema reaches remote reader',async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'mongo-recovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));const calls=[];const tools=await createEnvironmentTools(e,q,{username:'test',password:'synthetic'},{exportDirectory:dir,mongoConnection:async()=>({destroy(){},request:async(op,args)=>{calls.push({op,args});return{fields:[],sampled:true}}})});await assert.rejects(tools.run('schema',{}),x=>x.code==='REPORT_INPUT'&&/collections/.test(x.message));assert.equal(calls.length,0);await tools.run('schema',{collection:'Records'});assert.equal(calls[0].op,'schema');await assert.rejects(tools.run('schema',{collection:'OtherTenant'}),x=>x.code==='REPORT_INPUT');assert.equal(calls.length,1);await tools.close();});
test('fixed replica-set config preserves system scope and rejects arbitrary URI/discovery flags',async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'mongo-config-')),file=path.join(dir,'env.json');t.after(()=>rm(dir,{recursive:true,force:true}));for(const replicaSet of ['replica-0','bad/name','mongodb://secret@host',true]){await writeFile(file,JSON.stringify({version:1,environments:{one:{...e,replicaSet}}}));if(replicaSet==='replica-0')assert.equal((await loadEnvironments(file)).environments.one.replicaSet,replicaSet);else await assert.rejects(loadEnvironments(file));}assert.equal(failureDetails({code:'MONGO_PRIMARY_UNAVAILABLE'}).code,'MONGO_PRIMARY_UNAVAILABLE');});
test('visible configuration checkbox/switch state is read without changing it; only reviewed internal navigation becomes actionable',async()=>{const browser=await chromium.launch({headless:true});try{const page=await browser.newPage();await page.setContent(`<label>门头照<input type="checkbox" checked></label><label>店内照<input type="checkbox"></label><div role="switch" aria-label="距离校验" aria-checked="true"></div><div role="checkbox" aria-label="不确定状态" aria-checked="mixed"></div><input type="password" value="never-return"><button class="admin-home" onclick="document.body.dataset.navigation='yes'"><strong>管理后台</strong><span>经营分析 · 业务管理 · 系统配置</span></button><button class="save" onclick="window.wrote=true">保存</button>`);const fields=await page.evaluate(websiteFields,{secretSelector:'input[type=password]'});assert.equal(fields.find(x=>x.label==='门头照').checked,true);assert.equal(fields.find(x=>x.label==='店内照').checked,false);assert.equal(fields.find(x=>x.label==='距离校验').checked,true);assert.equal(fields.find(x=>x.label==='不确定状态').checked,'mixed');assert.ok(!JSON.stringify(fields).includes('never-return'));const result=await page.evaluate(controlMetadataBatch,{elements:await page.locator('button').elementHandles(),options:{readNavigationSelectors:['.admin-home','.save']}});assert.equal(result[0].type,'read-action');assert.equal(result[0].kind,'navigation');assert.equal(result[1].type,null);assert.equal(await page.evaluate(()=>window.wrote),undefined);}finally{await browser.close()}});

import mongoPolicy from '../src/runner/ssh-mongo-worker.cjs';
import {validateWebsiteReadEndpoints,websiteRequestAllowed} from '../src/shared/website-policy.js';
test('many exact repository read routes remain scoped by method and path',()=>{
 const reads=Array.from({length:96},(_,i)=>({method:'GET',path:'/org/repo'+i+'/-/git/head',reviewed:true}));
 assert.equal(validateWebsiteReadEndpoints(reads).length,96);
 assert.equal(websiteRequestAllowed('https://code.example/org', {url:'https://code.example/org/repo95/-/git/head',method:'GET',resourceType:'fetch'},false,reads),true);
 assert.equal(websiteRequestAllowed('https://code.example/org', {url:'https://code.example/org/repo95/-/git/head',method:'POST',resourceType:'fetch'},false,reads),false);
 assert.throws(()=>validateWebsiteReadEndpoints(Array.from({length:513},()=>reads[0])));
 assert.throws(()=>validateWebsiteReadEndpoints([...reads,{method:'GET',path:'/org/repo/save',reviewed:true}]));
});
test('semantic span controls and reviewed span navigation survive duplicate-label filtering without allowing mutations',async()=>{
 const browser=await chromium.launch({headless:true});try{const page=await browser.newPage();await page.setContent(`<span role="button">查看引用</span><span role="tab">分支</span><span class="reviewed">引用</span><button><span class="child">查看详情</span></button><span role="button">删除</span><span class="bad-reviewed">发布</span><span>引用</span>`);
 const controls=await page.evaluate(controlMetadataBatch,{elements:await page.locator('span').elementHandles(),options:{readNavigationSelectors:['.reviewed','.bad-reviewed']}});
 assert.equal(controls[0].type,'read-action');assert.equal(controls[1].type,'read-action');assert.equal(controls[2].kind,'navigation');assert.equal(controls[2].type,'read-action');assert.equal(controls[3].type,null);assert.equal(controls[4].type,null);assert.equal(controls[5].type,null);assert.equal(controls[6].type,null);
 }finally{await browser.close();}
});
test('remote Mongo topology always selects primary and never accepts model read preference overrides',()=>{assert.deepEqual(mongoPolicy.topologyOptions({}),{directConnection:true,readPreference:'primary'});assert.deepEqual(mongoPolicy.topologyOptions({replicaSet:'replica-0',readPreference:'secondary'}),{directConnection:false,replicaSet:'replica-0',readPreference:'primary'});assert.throws(()=>mongoPolicy.topologyOptions({replicaSet:'mongodb://foreign'}),x=>x.code==='MONGO_CONNECTION_CONFIG');});

test('step buttons are exposed only in a named view dialog without a write action', async () => {
 const browser=await chromium.launch({headless:true});
 try {
  const page=await browser.newPage();
  await page.setContent(`<div class="el-dialog"><div class="el-dialog__header"><span class="el-dialog__title">查看任务</span></div><button>下一步</button><button>上一步</button><button>取消</button></div>
    <div role="dialog" aria-label="Edit task"><button>Next step</button><button>Save</button></div>
    <div role="dialog" aria-label="View task"><button>Next step</button><button>提交</button></div>
    <div role="dialog" aria-label="View order"><form><button>Next step</button></form></div>
    <button>下一步</button>`);
  const steps=await page.getByRole('button',{name:/^(?:下一步|上一步|Next step)$/}).elementHandles();
  const rows=await page.evaluate(controlMetadataBatch,{elements:steps});
  assert.deepEqual(rows.map(row=>row.type),['read-action','read-action',null,null,null,null]);
  assert.equal(rows[0].kind,'navigation');
  const first=page.locator('.el-dialog');
  await first.locator('.el-dialog__title').evaluate(title=>{title.innerText='新增任务';});
  const changed=await page.evaluate(controlMetadataBatch,{elements:[steps[0]]});
  assert.equal(changed[0].type,null);
 } finally { await browser.close(); }
});
