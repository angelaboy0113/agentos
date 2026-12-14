import {runLarkCli} from './lark-cli.js';
import {relayInput} from './relay-policy.js';

export const readerScopes=['im:chat:read','im:message:readonly','im:message.group_msg:get_as_user'];
const messages='/open-apis/im/v1/messages';
const failure=code=>Object.assign(Error(code),{code});
export class RelayTransport {
  constructor(policy,{call=runLarkCli,configDir,cliEntry}={}){
    this.policy=policy;
    this.cli=(args,opts={})=>call([...args,'--json'],{profile:policy.profile,configDir,cliEntry,...opts});
  }
  async userGet(path,params){
    const result=await this.cli(['api','GET',path,'--as','user','--params',JSON.stringify(params)]);
    if(!result.data)throw failure('RELAY_READ');
    return result.data;
  }
  async identity(){
    let auth=await this.cli(['auth','status']);
    // Let the CLI validate/refresh an expiring grant only for the pinned user.
    if(auth.appId===this.policy.appId&&auth.identities?.user?.openId===this.policy.recipient&&
      !auth.identities.user.available)auth=await this.cli(['auth','status','--verify']);
    const user=auth.identities?.user;
    const scopes=new Set(user?.scope?.split(/\s+/));
    if(auth.appId!==this.policy.appId||!user?.available||user.openId!==this.policy.recipient
      ||readerScopes.some(s=>!scopes.has(s))||[...scopes].some(s=>s.startsWith('im:')&&!readerScopes.includes(s)))
      throw failure('RELAY_IDENTITY');
  }
  async verify(){
    await this.identity();
    const p=this.policy;
    const chat=await this.userGet('/open-apis/im/v1/chats/'+p.chatId,{user_id_type:'open_id'});
    if(chat.name!==p.chatName||chat.tenant_key!==p.tenantKey||chat.chat_mode!=='group'
      ||chat.chat_id&&chat.chat_id!==p.chatId||chat.external!==false||chat.chat_status&&chat.chat_status!=='normal')throw failure('RELAY_CHAT');
    return chat;
  }
  async list(from,to){
    const items=[],tokens=new Set();
    let cursor;
    do{
      const data=await this.userGet(messages,{container_id_type:'chat',container_id:this.policy.chatId,
        start_time:String(Math.floor(from/1000)),end_time:String(Math.ceil(to/1000)),sort_type:'ByCreateTimeAsc',
        page_size:50,user_id_type:'open_id',...(cursor?{page_token:cursor}:{})});
      if(!Array.isArray(data.items)||typeof data.has_more!=='boolean'||data.items.some(m=>m.chat_id!==this.policy.chatId))
        throw failure('RELAY_INCOMPLETE');
      items.push(...data.items);
      if(!data.has_more)break;
      cursor=data.page_token;
      if(!cursor||tokens.has(cursor))throw failure('RELAY_INCOMPLETE');
      tokens.add(cursor);
    }while(cursor);
    return items;
  }
  async confirm(members){
    // Keep rechecks inside the pinned group. Never follow a user-supplied
    // message link, thread, quoted message or chat identifier.
    const times=[...new Set(members.map(m=>m.at))].sort((a,b)=>a-b);
    const current=new Map();
    for(let i=0;i<times.length;){
      const first=times[i++];
      while(i<times.length&&times[i]-first<30000)i++;
      const rows=await this.list(Math.max(Date.parse(this.policy.since),first-1000),times[i-1]+1000);
      for(const row of rows)current.set(row.message_id,relayInput(row,this.policy));
    }
    return members.filter(m=>current.get(m.id)?.signature===m.signature).map(m=>m.id);
  }
  async receipt(messageId,text){
    if(!/^om_[a-zA-Z0-9]+$/.test(messageId))return false;
    // Read only this bot's own direct delivery, never the recipient's inbox.
    const result=await this.cli(['api','GET',messages+'/'+messageId,'--as','bot','--params','{"user_id_type":"open_id"}']);
    const row=result.data?.items?.find(r=>r.message_id===messageId);
    if(row?.deleted!==false||row.chat_id===this.policy.chatId||row.sender?.sender_type!=='app'||
      ![this.policy.appId,this.policy.botId].includes(row.sender.id))return false;
    const expected=[...text.matchAll(/<at user_id="(ou_[a-zA-Z0-9]+)"><\/at>/g)].map(m=>m[1]);
    const mentions=row.mentions?.map(m=>m.id)??[];
    const answer=text.split('\n\n')[1];
    return !!answer&&JSON.parse(row.body.content).text.includes(answer)&&expected.length>0&&
      mentions.length===expected.length&&expected.every(id=>mentions.includes(id));
  }
  async send({uuid,text}){
    const {recipient,chatId}=this.policy;
    if(!/^ou_[a-zA-Z0-9]+$/.test(recipient)||typeof text!=='string'||!text||Buffer.byteLength(text)>14000
       ||!/^relay-[a-z0-9-]{8,43}$/.test(uuid))throw failure('RELAY_OUTPUT');
    // Only capability exposed to the relay. User identity can never POST.
    const sent=await this.cli(['api','POST',messages,'--as','bot','--data','-','--params','{"receive_id_type":"open_id"}'],
      {input:JSON.stringify({receive_id:recipient,msg_type:'text',content:JSON.stringify({text}),uuid})});
    if(!/^om_[a-zA-Z0-9]+$/.test(sent.data?.message_id)||!/^oc_[a-zA-Z0-9]+$/.test(sent.data?.chat_id)
      ||sent.data.chat_id===chatId)throw failure('RELAY_RECEIPT');
    return sent.data.message_id;
  }
}
