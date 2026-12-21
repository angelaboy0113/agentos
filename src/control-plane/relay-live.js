import {digest,validateRelay} from './relay-policy.js';

// A durable opt-in is distinct from the legacy, expiring trial. Never infer
// additional rooms from discovery, ordinary project routes or an old trial.
export function livePolicies(raw,context){
  const {groups,mode,...shared}=raw;
  if(mode!=='group-live'||shared.enabled!==true||!Array.isArray(groups)||!groups.length||
    Object.hasOwn(shared,'chatId')||Object.hasOwn(shared,'chatName'))throw Error('Invalid live relay list');
  const ids=new Set(),names=new Set();
  return groups.map(group=>{
    if(!group||Object.keys(group).some(k=>k!=='chatId'&&k!=='chatName')||
      typeof group.chatId!=='string'||ids.has(group.chatId)||names.has(group.chatName)||typeof group.chatName!=='string'||
      group.chatName.trim()!==group.chatName)throw Error('Invalid live relay group');
    const {chatId,chatName}=group;
    const policy=validateRelay({...shared,mode:'owner-preview',chatId,chatName},context);
    ids.add(chatId);names.add(chatName);
    return {...policy,mode,scope:digest([mode,policy.scope])};
  });
}

export function liveAuthorization(policy){
  if(policy.mode!=='group-live'||!policy.enabled)throw Error('Live relay not configured');
  return {id:digest(['live',policy.scope]),start:Date.parse(policy.since),permanent:true};
}

// Preserve the control plane's existing liveness and maintenance interface.
// No worker, evidence cache, cursor or outbox is shared between groups.
export class LiveRelays {
  constructor(rooms){this.rooms=rooms;}
  get active(){return {size:this.rooms.reduce((n,r)=>n+r.active.size,0)};}
  get scanning(){return this.rooms.some(r=>r.scanning);}
  start(){for(const room of this.rooms)room.start();}
  async close(){await Promise.all(this.rooms.map(r=>r.close()));}
  async scan(){await Promise.allSettled(this.rooms.map(r=>r.scan()));}
  async drain(){await Promise.all(this.rooms.map(r=>r.drain()));}
  health(){
    const groups=this.rooms.map((r,index)=>({slot:index+1,...r.health()}));
    const totals={};
    for(const key of ['accepted','joined','classified','queries','scans','failures','retained','pending',
      'delivered','verified','unverified','uncertain','active','suppressed'])
      totals[key]=groups.reduce((sum,g)=>sum+(g[key]??0),0);
    return {mode:'group-live',...totals,scanning:this.scanning,through:Math.min(...groups.map(g=>g.through)),
      readError:groups.find(g=>g.readError)?.readError??null,workError:groups.find(g=>g.workError)?.workError??null,groups};
  }
}
