import {lstat,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {GroupRelay} from './group-relay.js';
import {RelayModel} from './relay-model.js';
import {validateRelay} from './relay-policy.js';
import {RelayTransport} from './relay-transport.js';
import {readTrial} from './relay-trial.js';

export async function relayProfile(root){
  const configDir=path.join(root,'relay-lark'),cli=path.join(configDir,'config.json');
  const stat=await lstat(cli);
  if(await realpath(cli)!==cli||!stat.isFile()||stat.nlink!==1||
    process.platform!=='win32'&&((stat.mode&0o077)||((await lstat(configDir)).mode&0o077)))
    throw Error('Unexpected relay profile location');
  const {apps}=JSON.parse(await readFile(cli,'utf8'));
  if(!Array.isArray(apps)||apps.length!==1||apps[0].users?.length!==1||apps[0].appSecret?.source!=='keychain')
    throw Error('Expected a single dedicated relay account');
  const {name,appId,users}=apps[0];
  return {profile:name,appId,recipient:users[0].userOpenId,configDir};
}

// A separate CLI configuration keeps the reader's user grant out of all
// existing document publishers and prevents an app picking a default profile.
export async function readRelayConfig(runtime,context){
  if(!runtime)return null;
  const root=await realpath(runtime).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(!root)return null;
  const file=path.join(root,'group-relay.local.json');
  const stat=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(!stat)return null;
  if(!stat.isFile()||stat.nlink!==1||process.platform!=='win32'&&(stat.mode&0o077))
    throw Error('Unsafe relay configuration');
  const raw=JSON.parse(await readFile(file,'utf8'));
  const policy=validateRelay(raw,context);
  if(!policy.enabled)return null;
  const {profile,appId,recipient,configDir}=await relayProfile(root);
  if(profile!==policy.profile||appId!==policy.appId||recipient!==policy.recipient)
    throw Error('Relay app or operator mismatch');
  return {policy,configDir};
}

export async function createRelayService(context,adapters={}){
  const {config,memoryAdmission}=context;
  const current=()=>readRelayConfig(config.runtimeDir,context);
  const binding=await current();
  if(!binding)return null;
  if(config.feishu.transport!=='lark-cli')throw Error('Relay requires CLI transport');
  const {policy,configDir}=binding;
  const model=adapters.model??new RelayModel(policy,{runtimeFile:config.codexRuntimeFile});
  const check=async()=>{
    if((await current())?.policy.scope!==policy.scope)throw Error('Private relay configuration changed');
  };
  const trial=async()=>{await check();return readTrial(config.runtimeDir,policy);};
  const now=adapters.now??Date.now;
  const api=new RelayTransport(policy,{configDir,cliEntry:config.feishu.cliEntry,call:adapters.call,trial,now});
  let checkedAt=0;
  return GroupRelay.open(policy,{
    dataDir:config.dataDir,now,trial,admit:()=>memoryAdmission.check().allowed,
    transport:{
      async verify(){await check();await api.verify();},
      async list(from,to){await check();return api.list(from,to);},
      async confirm(members){await check();return api.confirm(members);},
      async send(out){await check();return api.send(out);},
      async verifyGroup(){
        // Check admission periodically, then recheck the exact chat again on every reply.
        if(!checkedAt||now()-checkedAt>=300000){await api.preflight();checkedAt=now();}
      },
      async reply(out){await check();return api.reply(out);},
      async summary(out,id){
        const window=await trial();
        if(window?.id!==id||now()<window.end)throw Error('Trial has not ended');
        return api.send(out);
      },
      async receipt(...args){await check();return api.receipt(...args);},
    },
    classify:async batch=>{await check();return model.classify(batch);},
    investigate:async q=>{await check();return model.investigate(q);},
    reusable:q=>model.reusable(q),stop:()=>model.close(),
  });
}
