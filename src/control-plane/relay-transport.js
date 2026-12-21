import {runLarkCli} from './lark-cli.js';
import {relayInput} from './relay-policy.js';
import {during,groupText} from './relay-trial.js';
import {cardReceipt,relayPayload} from './relay-card.js';

export const readerScopes=['im:chat:read','im:message:readonly','im:message.group_msg:get_as_user'];
const messages='/open-apis/im/v1/messages';
const failure=code=>Object.assign(Error(code),{code});
export class RelayTransport {
  constructor(policy,{call=runLarkCli,configDir,cliEntry,trial,now=Date.now}={}){
    this.policy=policy;
    this.trial=trial;this.now=now;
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
  async verifyGroup(){
    const p=this.policy;
    const result=await this.cli(['api','GET','/open-apis/im/v1/chats/'+p.chatId,'--as','bot','--params','{"user_id_type":"open_id"}']);
    const chat=result.data;
    if(chat?.tenant_key!==p.tenantKey||chat.name!==p.chatName||chat.chat_mode!=='group'||chat.chat_status!=='normal'||
      chat.external!==false||chat.chat_id&&chat.chat_id!==p.chatId||chat.moderation_permission!=='all_members')
      throw failure('RELAY_GROUP');
    return chat;
  }
  async preflight(){
    await this.verify();
    const p=this.policy;
    const bot=(await this.cli(['api','GET','/open-apis/bot/v3/info','--as','bot'])).data;
    if(bot?.open_id!==p.botId||bot.activate_status!==2)throw failure('RELAY_BOT');
    const result=(await this.cli(['im','+chat-search','--query',p.chatName,'--disable-search-by-user',
      '--search-types','private,public_joined','--as','bot','--page-size','100'])).data;
    if(result?.has_more!==false||result.chats?.filter(c=>c.name===p.chatName&&c.external===false&&c.chat_id===p.chatId).length!==1)
      throw failure('RELAY_MEMBERSHIP');
    const permissions=(await this.cli(['api','GET','/open-apis/application/v6/scopes','--as','bot'])).data?.scopes;
    if(!permissions?.some(s=>s.scope_type==='tenant'&&s.grant_status===1&&s.scope_name==='im:message:send_as_bot'))
      throw failure('RELAY_PERMISSION');
    return this.verifyGroup();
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
  async confirm(members,group=false){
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
    return members.filter(m=>{
      const live=current.get(m.id);
      return live&&live.signature===m.signature&&live.at===m.at&&(!m.author||live.author===m.author)&&
        (!group||m.qualifier===true||!live.privateOnly);
    }).map(m=>m.id);
  }
  async receipt(messageId,text,parent=null,summary=false){
    if(!/^om_[a-zA-Z0-9]+$/.test(messageId))return false;
    // Only the just-acknowledged bot delivery, never the recipient's inbox.
    const payload=relayPayload(text);
    const card=payload.msg_type==='interactive';
    const params={user_id_type:'open_id',...(card?{card_msg_content_type:'user_card_content'}:{})};
    const result=await this.cli(['api','GET',messages+'/'+messageId,'--as','bot','--params',JSON.stringify(params)]);
    const row=result.data?.items?.find(r=>r.message_id===messageId);
    if(row?.deleted!==false||!/^oc_[a-zA-Z0-9]+$/.test(row.chat_id)||row.sender?.sender_type!=='app'||
      ![this.policy.appId,this.policy.botId].includes(row.sender.id))return false;
    if(parent?row.chat_id!==this.policy.chatId||row.parent_id!==parent:row.chat_id===this.policy.chatId)return false;
    if(card){
      if(summary||row.msg_type!=='interactive')return false;
      try{return cardReceipt(JSON.parse(row.body.content),JSON.parse(payload.content));}catch{return false;}
    }
    if(summary)return !parent&&!row.mentions?.length&&JSON.parse(row.body.content).text===text;
    const expected=[...text.matchAll(/<at user_id="(ou_[a-zA-Z0-9]+)"><\/at>/g)].map(m=>m[1]);
    const mentions=row.mentions?.map(m=>m.id)??[];
    const answer=text.split('\n\n')[1];
    const body=JSON.parse(row.body.content).text;
    return !!answer&&(parent?body.endsWith('\n\n'+answer):body.includes(answer))&&expected.length>0&&
      mentions.length===expected.length&&expected.every(id=>mentions.includes(id));
  }
  async send({uuid,text}){
    const {recipient,chatId}=this.policy;
    if(this.policy.mode==='group-live'||!/^ou_[a-zA-Z0-9]+$/.test(recipient)||typeof text!=='string'||!text||Buffer.byteLength(text)>14000
       ||!/^relay-[a-z0-9-]{8,43}$/.test(uuid))throw failure('RELAY_OUTPUT');
    // No caller-provided destination. User identity can never POST.
    const sent=await this.cli(['api','POST',messages,'--as','bot','--data','-','--params','{"receive_id_type":"open_id"}'],
      {input:JSON.stringify({receive_id:recipient,...relayPayload(text),uuid})});
    if(!/^om_[a-zA-Z0-9]+$/.test(sent.data?.message_id)||!/^oc_[a-zA-Z0-9]+$/.test(sent.data?.chat_id)
      ||sent.data.chat_id===chatId)throw failure('RELAY_RECEIPT');
    return sent.data.message_id;
  }
  async reply({uuid,text,parent,trial,members,answer}){
    const live=this.policy.mode==='group-live';
    if(!this.trial||!/^relay-[a-z0-9-]{8,43}$/.test(uuid)||!/^om_[a-zA-Z0-9]+$/.test(parent)||
      parent!==members?.[0]?.id||text!==groupText(members,answer,live)||Buffer.byteLength(text)>14000)
      throw failure('RELAY_REPLY');
    const valid=async()=>{
      const window=await this.trial();
      return !!window&&live===(window.permanent===true)&&window.id===trial&&during(window,this.now())&&members.every(m=>during(window,m.at)&&
        (m.parts??[]).every(part=>during(window,part.at)));
    };
    if(!await valid())throw failure('RELAY_WINDOW');
    await this.verifyGroup();
    const original=members.flatMap(m=>[{...m,qualifier:false},...(m.parts??[]).map(part=>({...part,author:m.author,qualifier:true}))]);
    if((await this.confirm(original,true)).length!==original.length||!await valid())throw failure('RELAY_RECHECK');
    // The only group write is a bot reply to a verified, unchanged source
    // message in this group. Never accept an address from a caller or model.
    const sent=await this.cli(['api','POST',messages+'/'+parent+'/reply','--as','bot','--data','-'],
      {input:JSON.stringify({...relayPayload(text),uuid})});
    if(!/^om_[a-zA-Z0-9]+$/.test(sent.data?.message_id)||sent.data.chat_id!==this.policy.chatId||
      sent.data.parent_id&&sent.data.parent_id!==parent)throw failure('RELAY_RECEIPT');
    return sent.data.message_id;
  }
  // Called only with this room's read-back-verified receipt, never an ID
  // from a comment. Partial or failed pages cannot erase an earlier vote.
  async likes(id){
    if(this.policy.mode!=='group-live'||typeof id!=='string'||!/^om_[a-zA-Z0-9]+$/.test(id))throw failure('RELAY_READ');
    const users=new Set(),tokens=new Set();
    let cursor;
    do{
      const params={user_id_type:'open_id',reaction_type:'THUMBSUP',page_size:50,...(cursor?{page_token:cursor}:{})};
      const {data}=await this.cli(['api','GET',messages+'/'+id+'/reactions','--as','bot','--params',JSON.stringify(params)]);
      if(!Array.isArray(data?.items)||typeof data.has_more!=='boolean')throw failure('RELAY_INCOMPLETE');
      for(const item of data.items){
        const actor=item?.operator;
        if(item?.reaction_type?.emoji_type==='THUMBSUP'&&actor?.operator_type==='user'&&
          typeof actor.operator_id==='string'&&/^ou_[a-zA-Z0-9]+$/.test(actor.operator_id))
          users.add(actor.operator_id);
      }
      if(!data.has_more)break;
      cursor=data.page_token;
      if(typeof cursor!=='string'||!cursor||tokens.has(cursor))throw failure('RELAY_INCOMPLETE');
      tokens.add(cursor);
    }while(cursor);
    return [...users];
  }
}
