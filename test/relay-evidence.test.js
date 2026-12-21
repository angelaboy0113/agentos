import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,mkdir,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {RelayEvidence} from '../src/runner/relay-evidence.js';
import {logCue,RelayLogRead} from '../src/runner/relay-log-read.js';
import {RelayModel} from '../src/control-plane/relay-model.js';

const git=async (cwd,...args)=>(await promisify(execFile)('git',['-c','core.hooksPath='+os.devNull,
  '-c','user.name=Test','-c','user.email=test@example.invalid','-C',cwd,...args])).stdout.trim();
const project={displayName:'演示系统',analysisSourceMode:'isolated',analysisEnvironments:{prd:{runtimeTier:'prd',repositories:[{path:'web',branch:'release'}]}}};
const policy={sourceProfile:'business',identity:{sourceOwner:'ou_owner'},projectId:'example',project,logEnvironmentIds:['logs']};
const question={text:'生产环境上传失败，追踪号 T2026121312398821，如何解决',at:Date.parse('2026-12-13T01:00:00Z'),
  scope:{environment:'prd',kind:'incident',explicit:true}};
const stamp=question.at;
const env={projectId:'example',kind:'tsf',tier:'prd',membersRead:true,credentialRef:'vault',tsf:{timeZone:'Asia/Shanghai'},
  ownerOpenIdsByProfile:{business:['ou_owner']},queries:{investigate:{parameters:[{type:'string',name:'purpose'}],description:'Logs',
    mode:'investigate',maxRows:20,timeoutMs:30000,logApplications:['application'],applications:[{applicationId:'application',applicationName:'upload',groups:[{groupId:'group'}]}]}}};
const catalog={environments:{logs:env}};
async function sourceFixture(t){
  const workspace=await realpath(await mkdtemp(path.join(os.tmpdir(),'aos-relay-source-')));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const dir=path.join(workspace,'web');await mkdir(dir);await git(dir,'init','-b','release');
  await writeFile(path.join(dir,'entry.js'),"const steps = ['选择文件','提交审核'];\nconst token='neverReturn';\n");
  await writeFile(path.join(dir,'credentials.js'),"const hidden = '提交审核neverReturn';");
  await writeFile(path.join(dir,'config.yml'),"hidden: '提交审核neverReturn'");
  await git(dir,'add','.');await git(dir,'commit','-m','source');
  const commit=await git(dir,'rev-parse','HEAD');
  await writeFile(path.join(dir,'entry.js'),'untracked working copy text');
  const report={environment:'prd',workspace,repositories:[{path:'web',branch:'release',commit}]};
  return new RelayEvidence(policy,question,report);
}
test('relay reads only allowed committed source; unsafe files, arguments, raw credentials, and wrong citations are refused',async t=>{
  const evidence=await sourceFixture(t);
  const results=await evidence.search({repository:'',literal:'提交审核',offset:0});
  assert.equal(results.matches.length,1);const match=results.matches[0];
  assert.equal(match.file,'entry.js');assert(!JSON.stringify(results).includes('neverReturn'));
  const r=await evidence.read({ref:match.ref,start:1});
  assert.match(JSON.stringify(r),/选择文件/);assert.doesNotMatch(JSON.stringify(r),/neverReturn|working copy/);
  for(const input of [{repository:'..',literal:'公司',offset:0},{repository:'web',literal:'token',offset:0},
    {repository:'web',literal:'提交\n操作',offset:0}])await assert.rejects(evidence.search(input));
  await assert.rejects(evidence.read({ref:'../../config.json',start:1}));
  assert(!evidence.result({answer:'已查清',refs:['made-up']}).reusable);
  assert.doesNotMatch(evidence.result({answer:'已查清',refs:['made-up']}).text,/已查清/);
  assert.doesNotMatch(evidence.result({answer:'密码: neverReturn',refs:[match.ref]}).text,/neverReturn/);
  assert.match(evidence.result({answer:'选择文件后再提交审核。',refs:[match.ref]}).basis,/源码/);
});
test('a targeted log read needs an explicit runtime, trace ID, approved project, scope and live revalidation',async()=>{
  assert.equal(logCue(question),'T2026121312398821');
  for(const q of [{...question,text:'我的报错代码500'},{...question,scope:{...question.scope,explicit:false}},
    {...question,scope:{...question.scope,kind:'guide'}}])assert.equal(logCue(q),null);
  let data=structuredClone(catalog),called=0,credentialReads=0;
  const logs=await RelayLogRead.open(policy,question,{load:async()=>data,readCredential:async()=>{credentialReads++;return {};},
    makeTools:async(entry,query,credential,{authorize})=>({async run(tool,args){
      called++;await authorize();assert.equal(tool,'search_logs');assert.equal(args.groupId,'group');
      assert.deepEqual(args.searchWords,['T2026121312398821']);assert.equal(args.endTime,'2026-12-13 09:00:00');
      return {rows:[{content:'unrelated phone 13512345678 Exception'},{content:'T2026121312398821 file broken FileSizeException password=neverReturn'}],
        nextOffset:null,complete:true};
    },close:async()=>{}})});
  assert.equal(logs.catalog.length,1);
  await assert.rejects(logs.read('fake'));assert.equal(credentialReads,0);
  const result=await logs.read(logs.catalog[0].id);
  assert.equal(called,1);assert.equal(credentialReads,1);
  assert.match(JSON.stringify(result),/FileSizeException/);
  assert.doesNotMatch(JSON.stringify(result),/neverReturn|13512345678|T2026121312398821/);
  data.environments.logs.membersRead=false;await assert.rejects(logs.read(logs.catalog[0].id));
  assert.equal(called,1);
  for(const patch of [{projectId:'wrong'},{tier:'uat'},{membersRead:false},{kind:'mysql'},{ownerOpenIdsByProfile:{}},
    {ownerOpenIdsByProfile:{business:['ou_other']}}]){
    const read=await RelayLogRead.open(policy,question,{load:async()=>({environments:{logs:{...env,...patch}}})});
    assert.equal(read.catalog.length,0);
  }
});
test('classifier receives only anonymous messages, no tools, and answers require actual in-scope evidence',async t=>{
  const evidence=await sourceFixture(t);
  let calls=0;
  const engine=new RelayModel(policy,{run:async input=>{
    calls++;
    if(input.kind==='classify'){assert.equal(input.tools.length,0);return {decisions:[{id:'m0',kind:'guide'}]};}
    assert.deepEqual(input.tools.map(t=>t.name).sort(),['relay_read','relay_search']);
    return {title:'提交成功了吗？',lead:'伪造完成',steps:[],refs:['fake'],complete:true};
  },prepare:async()=>evidence,verify:async()=>{}});
  assert.equal((await engine.classify({messages:[{id:'m0',text:'如何退货？'}],candidates:[]}))[0].kind,'guide');
  const result=await engine.investigate(question);
  assert(!result.text.includes('伪造完成'));assert.equal(calls,2);
});

test('relay isolation uses explicit ephemeral tool isolation and fails closed on an older or inherited thread',async()=>{
  const {checkIsolation,relayServerArgs,relayThread}=await import('../src/control-plane/relay-model.js');
  const args=relayServerArgs();assert(!args.some(a=>a.includes('features.skills')));
  for(const setting of ['features.shell_tool=false','features.apps=false','features.plugins=false','features.memories=false',
    'mcp_servers={}','web_search="disabled"'])assert(args.includes(setting));
  const params=relayThread('empty','model','only classify',[]);
  assert(params.baseInstructions&&params.developerInstructions&&params.ephemeral&&params.isolatedDynamicTools);
  assert.equal(params.sandbox,'read-only');assert.equal(params.approvalPolicy,'never');
  assert.deepEqual(params.environments,[]);assert.deepEqual(params.dynamicTools,[]);
  const good={thread:{ephemeral:true},isolatedDynamicTools:true,instructionSources:[],sandbox:{type:'readOnly'}};
  checkIsolation(good);
  for(const patch of [{thread:{}},{isolatedDynamicTools:false},{isolatedDynamicTools:undefined},
    {instructionSources:['inherited']},{instructionSources:undefined},{sandbox:{type:'workspaceWrite'}}])
    assert.throws(()=>checkIsolation({...good,...patch}),{code:'RELAY_ISOLATION'});
});

test('public review sees only inspected evidence, no recipient or tools, and fails closed while preserving a private answer',async t=>{
  const evidence=await sourceFixture(t);
  const q={...question,publicReview:true,text:'如何提交审核？',scope:{...question.scope,kind:'guide',cases:[]}};
  evidence.question=q;
  const steps=[];
  let mode='approve';
  const engine=new RelayModel(policy,{prepare:async()=>evidence,verify:async()=>{},run:async req=>{
    steps.push(req.kind);
    if(req.kind==='investigate'){
      const result=await req.call('relay_search',{repository:'',literal:'提交审核',offset:0});
      const ref=result.matches[0].ref;await req.call('relay_read',{ref,start:1});
      assert.deepEqual(req.schema.required,['title','lead','steps','refs','complete']);
      return {title:'怎么提交审核？',lead:'选好文件就能提交。',steps:['点【选择文件】。','点【提交审核】。'],
        refs:[ref],complete:mode!=='incomplete'};
    }
    assert.equal(req.kind,'review');assert.deepEqual(req.tools,[]);assert(!req.call);
    assert.deepEqual(req.input.answer,{title:'怎么提交审核？',lead:'选好文件就能提交。',steps:['点【选择文件】。','点【提交审核】。']});
    assert.match(JSON.stringify(req.input.excerpts),/选择文件/);
    assert.doesNotMatch(JSON.stringify(req.input),/neverReturn|ou_|om_|entry\.js/);
    if(mode==='failure')throw Error('review failed');
    return {approved:mode==='approve'};
  }});
  for(mode of ['approve','refuse','failure','incomplete']){
    const a=await engine.investigate(q);
    assert.equal(a.groupApproved===true,mode==='approve');
    assert.equal(a.text,'怎么提交审核？ 选好文件就能提交。 点【选择文件】。 点【提交审核】。');
    assert.equal(a.card.steps.length,2);
    assert(!JSON.stringify(a).includes('neverReturn'));
  }
  assert.equal(steps.filter(s=>s==='review').length,3);
  assert.equal(steps.filter(s=>s==='investigate').length,4);
});
