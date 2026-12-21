import path from 'node:path';
import {parseArgs} from 'node:util';
import {readFile,writeFile,realpath} from 'node:fs/promises';
import {loadAgents,loadProjects} from '../src/control-plane/config.js';
import {provisionRelay} from '../src/control-plane/relay-provision.js';

try{
  const {values}=parseArgs({options:Object.fromEntries(['config','runtime','request','output'].map(k=>[k,{type:'string'}]))});
  const {request,output}=values;
  const root=await realpath(values.runtime);
  const dest=path.join(await realpath(path.dirname(output)),path.basename(output));
  if(!dest.startsWith(root+path.sep)||dest===path.join(root,'group-relay.local.json')||!dest.endsWith('.json'))throw Error();
  const dir=await realpath(values.config);
  const context={agents:await loadAgents(path.join(dir,'agents.local.json')),projects:await loadProjects(path.join(dir,'projects.local.json'))};
  const {config,members,bots}=await provisionRelay(JSON.parse(await readFile(request,'utf8')),context,{runtime:root});
  await writeFile(dest,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({prepared:true,matched:config.groups?.length??1,members,bots,mode:config.mode,active:false}));
}catch(error){
  const step=error.step??(/^RELAY_[A-Z_]+$/.test(error.code)?error.code:'settings-or-api');
  console.error(JSON.stringify({prepared:false,step}));process.exitCode=1;
}
