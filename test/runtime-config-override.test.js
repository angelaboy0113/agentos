import test from'node:test';import assert from'node:assert/strict';import{mkdtemp,writeFile,readFile,rm}from'node:fs/promises';import path from'node:path';import os from'node:os';
import{loadCodexRuntimeSettings,saveCodexRuntimeSettings,codexEnvironment,resolveCodexBinary}from'../src/shared/codex-runtime.js';import{failureDetails}from'../src/shared/failure-diagnostic.js';
test('worker defaults honor deployment runtime path for model/effort/proxy/binary, explicit options win and saves target same file',async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'runtime-override-')),file=path.join(dir,'custom.json'),explicit=path.join(dir,'explicit.json'),bin=path.join(dir,'fake-bin');const keys=['AGENTOS_CODEX_RUNTIME_FILE','AGENTOS_CODEX_MODEL','AGENTOS_CODEX_REASONING_EFFORT','AGENTOS_CODEX_PROXY_URL','CODEX_BIN'],saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));t.after(async()=>{for(const k of keys)if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];await rm(dir,{recursive:true,force:true});});for(const k of keys)delete process.env[k];await writeFile(bin,'synthetic non-executed binary');await writeFile(file,JSON.stringify({model:'gpt-6.1-sol',reasoningEffort:'medium',proxyUrl:'http://127.0.0.1:12345',codexBin:bin}));await writeFile(explicit,JSON.stringify({model:'gpt-6.1-sol',reasoningEffort:'low',proxyUrl:null}));process.env.AGENTOS_CODEX_RUNTIME_FILE=file;assert.deepEqual(await loadCodexRuntimeSettings(),{model:'gpt-6.1-sol',reasoningEffort:'medium'});assert.equal((await codexEnvironment()).HTTPS_PROXY,'http://127.0.0.1:12345');assert.equal(await resolveCodexBinary(),bin);assert.equal((await loadCodexRuntimeSettings({file:explicit})).reasoningEffort,'low');assert.equal((await codexEnvironment({file:explicit})).HTTPS_PROXY,undefined);await saveCodexRuntimeSettings({model:'gpt-6.1-sol',reasoningEffort:'high'});assert.equal(JSON.parse(await readFile(file)).reasoningEffort,'high');assert.equal(JSON.parse(await readFile(explicit)).reasoningEffort,'low');});
test('unsupported account model is specific and never echoes upstream details or suggests database permission changes',()=>{const d=failureDetails(new Error("The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."));assert.equal(d.code,'MODEL_UNAVAILABLE');assert.doesNotMatch(JSON.stringify(d),/gpt-5\.5/);assert.match(d.next,/不会自动更换模型/);});
test('runtime offers Astra 6.3, retains a configured custom model and keeps settings private',async t=>{
  const { CODEX_MODELS, runtimeModelChoices }=await import('../src/shared/codex-runtime.js');
  const {stat}=await import('node:fs/promises');
  assert.equal(CODEX_MODELS.find(x=>x.id==='gpt-6.3-astra')?.label,'GPT-6.3 Astra');
  assert.equal(runtimeModelChoices('gpt-6.3-astra').filter(x=>x.id==='gpt-6.3-astra').length,1);
  assert.equal(runtimeModelChoices('custom-model-7').filter(x=>x.id==='custom-model-7').length,1);
  assert.deepEqual(runtimeModelChoices(null), CODEX_MODELS);
  assert.ok(!CODEX_MODELS.some(x=>x.id==='custom-model-7'));
  const dir=await mkdtemp(path.join(os.tmpdir(),'runtime-model-file-')),file=path.join(dir,'settings.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(file,JSON.stringify({proxyUrl:'http://127.0.0.1:12345',model:'old',reasoningEffort:'high'}));
  await saveCodexRuntimeSettings({model:'gpt-6.3-astra',reasoningEffort:'high'},{file});
  assert.deepEqual(JSON.parse(await readFile(file)),{proxyUrl:'http://127.0.0.1:12345',model:'gpt-6.3-astra',reasoningEffort:'high'});
  if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o077,0);
});
