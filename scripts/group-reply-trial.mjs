import path from 'node:path';
import {parseArgs} from 'node:util';
import {writeFile,realpath} from 'node:fs/promises';
import {loadAgents,loadProjects} from '../src/control-plane/config.js';
import {readRelayConfig} from '../src/control-plane/relay-service.js';
import {RelayTransport} from '../src/control-plane/relay-transport.js';
import {parseTrial,readTrial,trialFile} from '../src/control-plane/relay-trial.js';

try{
  const {values}=parseArgs({options:{config:{type:'string'},runtime:{type:'string'},hours:{type:'string'},activate:{type:'boolean'}}});
  const root=await realpath(values.runtime),dir=await realpath(values.config);
  const context={agents:await loadAgents(path.join(dir,'agents.local.json')),projects:await loadProjects(path.join(dir,'projects.local.json'))};
  const {policy,configDir}=await readRelayConfig(root,context);
  if(policy.mode==='group-live')throw Object.assign(Error(),{code:'RELAY_LIVE'});
  const api=new RelayTransport(policy,{configDir});
  const chat=await api.preflight();
  const original=await readTrial(root,policy);
  let trial=original;
  if(values.activate){
    if(original)throw Object.assign(Error(),{code:'RELAY_EXISTING_TRIAL'});
    if(!/^[1-9]\d*$/.test(values.hours)||!Number.isSafeInteger(Number(values.hours)))throw Error();
    const {scope,chatId,appId}=policy;
    const start=Math.ceil(Date.now()/1000)*1000;
    const raw={mode:'group-trial',enabled:true,scope,chatId,appId,startsAt:new Date(start).toISOString(),
      endsAt:new Date(start+Number(values.hours)*3600000).toISOString()};
    const planned=parseTrial(policy,raw);
    // Never replace or extend a previous authorization. An incomplete file
    // is invalid and cannot arm the sender.
    await writeFile(path.join(root,trialFile),JSON.stringify(raw,null,2)+'\n',{mode:0o600,flag:'wx'});
    trial=await readTrial(root,policy);
    if(trial?.id!==planned.id)throw Error();
  }
  console.log(JSON.stringify({ready:true,members:Number(chat.user_count),bots:Number(chat.bot_count),
    configured:!!trial,created:!!values.activate,...(trial?{startsAt:new Date(trial.start),endsAt:new Date(trial.end)}:{})}));
}catch(e){
  console.error(JSON.stringify({ready:false,step:/^RELAY_[A-Z_]+$/.test(e.code)?e.code:'settings-or-api'}));
  process.exitCode=1;
}
