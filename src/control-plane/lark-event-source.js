import {receptionSensitive} from '../shared/reception-policy.js';
import {normalizePrdDraftLinks} from './prd-drafts.js';
import { EditedMentionWatcher } from './edited-mentions.js';
import { copyFile, mkdir, readdir, stat, readFile, writeFile, rename, unlink, lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {createReadStream} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeSegment } from '../shared/protocol.js';
import { runLarkCli, spawnLarkCli } from './lark-cli.js';

export class LarkEventSource {
  constructor(config) {
    this.config = config;
    this.stopped = false;
    this.child = null;
    this.pendingEvents = Promise.resolve();
    this.retryDelayMs = 3000;
    this.callbackRetries = new Map();
    this.topicDownloads = new Map();
  }

  async start() {
    if (this.config.eventKey === 'card.action.trigger' || this.config.successStickers || this.config.reception?.enabled) {
      await mkdir(this.callbackDirectory, { recursive: true });
      for (const name of await readdir(this.callbackDirectory)) {
        if (!name.endsWith('.json')) continue;
        this.pendingEvents = this.pendingEvents.then(() => this.deliverCallback(path.join(this.callbackDirectory, name)))
          .catch(() => console.error(this.logPrefix, '卡片回调重放失败，已保留本地记录'));
      }
    }
    while (!this.stopped) {
      try {
        await this.consumeOnce();
      } catch (error) {
        if (!this.stopped) console.error(this.logPrefix, error.message);
      }
      if (!this.stopped) await delay(this.retryDelayMs);
    }
  }

  stop() {
    this.stopped = true;
    this.child?.stdin.end();
    this.editedWatcher?.stop();
    for (const timer of this.callbackRetries.values()) clearTimeout(timer);
    this.callbackRetries.clear();
  }

  get logPrefix() {
    return `[lark-event:${this.config.role ?? 'default'}:${this.config.profile ?? 'default'}:${this.config.eventKey ?? 'im.message.receive_v1'}]`;
  }

  get callbackDirectory() { return path.join(this.config.cwd, this.config.eventKey==='card.action.trigger'?'pending-card-actions':'pending-stickers'); }

  consumeOnce() {
    return new Promise((resolve, reject) => {
      let pending = '';
      this.child = spawnLarkCli([
        'event', 'consume', this.config.eventKey ?? 'im.message.receive_v1', '--as', 'bot',
      ], {
        cliEntry: this.config.cliEntry,
        cwd: this.config.cwd,
        profile: this.config.profile,
        configDir: this.config.configDir,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child.stdout.setEncoding('utf8');
      this.child.stdout.on('data', (chunk) => {
        pending += chunk.toString();
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          this.pendingEvents = this.pendingEvents.then(() => this.handleLine(line))
            .catch((error) => console.error(this.logPrefix, error.message));
        }
      });
      this.child.stderr.on('data', (chunk) => {
        const message = chunk.toString().trim();
        if (/failed_precondition|not subscribed in console/.test(message)) this.retryDelayMs = 30_000;
        if (/\[event\] ready/.test(message)) this.retryDelayMs = 3000;
        if (message) console.error(this.logPrefix, message);
      });
      this.child.once('error', reject);
      this.child.once('close', (code) => {
        this.child = null;
        if (this.stopped || code === 0) resolve();
        else reject(new Error(`event consumer exited with code ${code}`));
      });
    });
  }

  async handleLine(line) {
    const event = JSON.parse(line);
    if (this.config.eventKey === 'card.action.trigger') {
      if (event.type !== 'card.action.trigger' || !event.event_id) return;
      // Persist before HTTP forwarding: failures/restarts retry the same business effect, not a new one.
      const payload = Object.fromEntries(['type', 'event_id', 'operator_id', 'message_id', 'chat_id', 'action_tag',
        'action_value', 'action_name', 'form_value', 'card_content', 'timestamp'].map((field) => [field, event[field]]));
      payload.agent_profile = this.config.profile ?? null;
      payload.agent_role = this.config.role ?? null;
      await mkdir(this.callbackDirectory, { recursive: true });
      const file = path.join(this.callbackDirectory, `${createHash('sha256').update(event.event_id).digest('hex')}.json`);
      await writeFile(`${file}.tmp`, JSON.stringify(payload), 'utf8');
      await rename(`${file}.tmp`, file);
      return this.deliverCallback(file);
    }
    if (event.type !== 'im.message.receive_v1') return;
    if (event.sender_type==='app'||event.sender_type==='bot') {
      return this.config.botInquiries?.signal({...event,agent_profile:this.config.profile});
    }
    if(event.message_type==='sticker'){
      if(!this.config.successStickers||event.chat_type!=='p2p'||event.sender_type!=='user')return;
      const payload=Object.fromEntries(['type','message_id','id','chat_id','chat_type','sender_id','sender_type','message_type'].map(k=>[k,event[k]]));
      payload.agent_profile=this.config.profile??null;payload.agent_role=this.config.role??null;
      if(!payload.message_id&&!payload.id)return;
      await mkdir(this.callbackDirectory,{recursive:true,mode:0o700});
      const file=path.join(this.callbackDirectory,createHash('sha256').update(payload.message_id??payload.id).digest('hex')+'.json');
      await writeFile(file+'.tmp',JSON.stringify(payload),{encoding:'utf8',mode:0o600});await rename(file+'.tmp',file);
      return this.deliverCallback(file);
    }
    const reception=receptionIngress(event,this.config);
    if (this.config.groupOnly && event.chat_type === 'p2p' && !reception) return;
    if (!isForThisBot(event, this.config.botOpenId,this.config.botAppId) && !reception) return;
    if (this.config.allowedChatIds && event.chat_type !== 'p2p' && !this.config.allowedChatIds.includes(event.chat_id)) return;
    event.agent_profile = this.config.profile ?? null;
    event.agent_role = this.config.role ?? null;
    if(reception){
      // Durable, text-only reception. The control plane checks exact topic/owner again.
      const {canonical, plainText}=normalizePrdDraftLinks(event.content);
      if(!['text','post',undefined].includes(event.message_type)||receptionSensitive(plainText))return;
      event.content=canonical;
      const file=path.join(this.callbackDirectory,createHash('sha256').update(event.message_id??event.id).digest('hex')+'.json');
      await mkdir(this.callbackDirectory,{recursive:true,mode:0o700});
      await writeFile(file+'.tmp',JSON.stringify(event),{mode:0o600});await rename(file+'.tmp',file);
      return this.deliverCallback(file);
    }
    const ownAttachments = await this.downloadAttachments(event);
    const relatedAttachments = await this.downloadTopicAttachments(event);
    event.attachments = [...new Map([...ownAttachments,...relatedAttachments].map(x=>[x.id,x])).values()];
    if (event.attachments.length > 0 && isAttachmentPlaceholder(event.content, event.message_type)) {
      event.content = '';
    }
    const response = await fetch(`${this.config.serverUrl}/api/v1/events/lark-cli`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(event),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`control plane rejected ${event.message_id}: ${response.status} ${body}`);
    }
  }

  async deliverCallback(file) {
    let payload;
    try { payload = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (this.stopped) return;
    try {
      const response = await fetch(`${this.config.serverUrl}/api/v1/events/${this.config.eventKey==='card.action.trigger'?'card-action':'lark-cli'}`, {
        method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${this.config.adminToken}`, 'content-type': 'application/json' }, body: payload,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await unlink(file).catch(() => {});
      clearTimeout(this.callbackRetries.get(file));
      this.callbackRetries.delete(file);
    } catch {
      console.warn(this.logPrefix, '卡片回调尚未送达，保留记录并稍后重试；继续处理其他按钮');
      if (!this.stopped && !this.callbackRetries.has(file)) {
        const timer = setTimeout(() => {
          this.callbackRetries.delete(file);
          this.pendingEvents = this.pendingEvents.then(() => this.deliverCallback(file))
            .catch(() => console.error(this.logPrefix, '卡片回调重试失败，已保留本地记录'));
        }, this.config.callbackRetryMs ?? 3000);
        timer.unref?.();
        this.callbackRetries.set(file, timer);
      }
    }
  }

  async downloadAttachments(event, resources) {
    if (!['image', 'file', 'audio', 'media', 'post'].includes(event.message_type)) return [];
    const messageId = event.message_id ?? event.id;
    if (!messageId) return [];
    const directory = path.resolve(this.config.cwd, 'messages', sanitizeSegment(messageId), ...(event.resourceVersion ? [sanitizeSegment(event.resourceVersion)] : []));
    await mkdir(directory, { recursive: true });
    const cliOptions = {
      cliEntry: this.config.cliEntry,
      cwd: directory,
      profile: this.config.profile,
      configDir: this.config.configDir,
    };
    let files;
    if(resources){
      files=[];
      for(const {key,type} of resources){
        const result=await runLarkCli(['im','+messages-resources-download','--as','bot','--message-id',messageId,
          '--file-key',key,'--type',type,'--output',key,'--json'],cliOptions);
        const savedPath=result.data?.saved_path;
        const output=typeof savedPath==='string'&&path.resolve(directory,savedPath);
        if(!output||path.dirname(output)!==directory||!(await stat(output)).size){
          throw Error('Invalid message resource download');
        }
        files.push(output);
      }
    }else{
      await runLarkCli(['im','+messages-mget','--as','bot','--message-ids',messageId,
        '--download-resources','--no-reactions','--json'],cliOptions);
      files=await listFiles(directory);
    }
    return Promise.all(files.map(async (file, index) => ({
      id: `${sanitizeSegment(messageId)}-${event.resourceVersion ? sanitizeSegment(event.resourceVersion).slice(0,16)+'-' : ''}${index + 1}`,
      path: file,
      contentType: contentType(file),
      type: /\.(png|jpe?g|gif|webp|bmp)$/i.test(file) ? 'image' : 'file',
    })));
  }

  async readMessage(messageId) {
    const result=await runLarkCli(['api','GET','/open-apis/im/v1/messages/'+encodeURIComponent(messageId),'--as','bot','--json'],{
      cliEntry:this.config.cliEntry,cwd:this.config.cwd,profile:this.config.profile,configDir:this.config.configDir,
    });
    return result.data?.items?.find(x=>x.message_id===messageId)??null;
  }

  async downloadTopicAttachments(event) {
    const key=event.root_id;
    if(!key)return [];
    const previous=this.topicDownloads.get(key)??Promise.resolve();
    const next=previous.catch(()=>{}).then(()=>this.downloadTopicAttachmentsNow(event));
    this.topicDownloads.set(key,next);
    try{return await next;}finally{if(this.topicDownloads.get(key)===next)this.topicDownloads.delete(key);}
  }

  async downloadTopicAttachmentsNow(event) {
    const id=event.root_id;
    if(event.chat_type!=='group'||!/^om_[A-Za-z0-9]+$/.test(id??'')||id===(event.message_id??event.id)||!this.config.profile)return [];
    const root=await this.readMessage(id);
    if(!root||root.deleted||root.message_id!==id||root.chat_id!==event.chat_id||root.root_id&&root.root_id!==id)return [];

    const inputs = hasMessageResources(root) ? await this.downloadRelatedMessage(root) : [];
    if (!/^omt_[A-Za-z0-9]+$/.test(root.thread_id??'') || event.sender_type!=='user'
        || !event.mentions?.length || !isForThisBot(event,this.config.botOpenId,this.config.botAppId)) return inputs;
    try {
      for (const message of await this.findThreadAttachments(event,root)) {
        try { inputs.push(...await this.downloadRelatedMessage(message)); }
        catch { console.warn(this.logPrefix,'无法读取话题补充附件',message.message_id); }
      }
    } catch { console.warn(this.logPrefix,'无法读取话题补充消息',id); }
    return inputs;
  }

  async readThreadPage(threadId,pageToken) {
    const params={container_id_type:'thread',container_id:threadId,sort_type:'ByCreateTimeDesc',page_size:50,
      ...(pageToken?{page_token:pageToken}:{})};
    const result=await runLarkCli(['api','GET','/open-apis/im/v1/messages','--as','bot','--params',JSON.stringify(params),'--json'],{
      cliEntry:this.config.cliEntry,cwd:this.config.cwd,profile:this.config.profile,configDir:this.config.configDir,
    });
    if(!Array.isArray(result.data?.items))throw Error('Invalid thread history response');
    return result.data;
  }

  async findThreadAttachments(event,root) {
    const currentId=event.message_id??event.id;
    const scoped=message=>message.root_id===root.message_id&&message.chat_id===event.chat_id
      && message.thread_id===root.thread_id&&/^om_[A-Za-z0-9]+$/.test(message.message_id??'');
    const attachments=new Map();
    const seenPages=new Set();
    let token,author;
    do {
      const page=await this.readThreadPage(root.thread_id,token);
      for(const message of page.items){
        if(!scoped(message))continue;
        if(message.message_id===currentId){
          if(message.deleted||message.sender?.sender_type!=='user'||!message.sender.id)return [];
          author=message.sender;
          continue;
        }
        if(!author||message.sender?.sender_type!=='user'||message.sender.id!==author.id
            ||message.sender.id_type!==author.id_type||message.sender.tenant_key!==author.tenant_key)continue;
        if(message.mentions?.length&&isForThisBot(message,this.config.botOpenId,this.config.botAppId)){
          return [...attachments.values()].reverse();
        }
        if(!message.deleted&&hasMessageResources(message))attachments.set(message.message_id,message);
      }
      token=page.has_more?page.page_token:undefined;
      if(!token||seenPages.has(token))break;
      seenPages.add(token);
    }while(token);
    return [...attachments.values()].reverse();
  }

  async downloadRelatedMessage(message) {
    const id=message.message_id;
    const resources=messageResources(message);
    if(!resources.length)return [];
    const digest=createHash('sha256').update(JSON.stringify({profile:this.config.profile,chatId:message.chat_id,
      type:message.msg_type,body:message.body,updatedAt:message.update_time,resources})).digest('hex');
    const index=path.join(this.config.cwd,'related-input-index');await mkdir(index,{recursive:true,mode:0o700});
    const manifest=path.join(index,sanitizeSegment(id)+'.json');
    const verify=async files=>{
      if(!Array.isArray(files)||!files.length)return false;
      const base=await realpath(path.join(this.config.cwd,'messages',sanitizeSegment(id)));
      for(const x of files){const st=await lstat(x.path);const relative=path.relative(base,await realpath(x.path));
        if(!st.isFile()||st.isSymbolicLink()||relative.startsWith('..')||path.isAbsolute(relative)||!x.sha256||await inputHash(x.path)!==x.sha256)return false;}
      return true;
    };
    try {const saved=JSON.parse(await readFile(manifest));if(saved.digest===digest&&await verify(saved.files))return saved.files.map(({sha256,...x})=>x);}catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code)&&!(error instanceof SyntaxError))throw error;}
    const files=await this.downloadAttachments({message_id:id,message_type:message.msg_type,resourceVersion:digest},resources);
    if(!files.length)return [];
    const checked=await Promise.all(files.map(async x=>({...x,sha256:await inputHash(x.path)})));
    if(!await verify(checked))throw Error('Related topic input path or hash verification failed');
    await writeFile(manifest+'.tmp',JSON.stringify({digest,files:checked}),{mode:0o600});await rename(manifest+'.tmp',manifest);
    return files;
  }
}

function hasMessageResources(message) {
  return messageResources(message).length>0;
}

function messageResources(message) {
  if(!['file','image','audio','media','post'].includes(message.msg_type))return [];
  let content;
  try{content=JSON.parse(message.body?.content??'');}catch{return [];}
  const resources=new Map();
  const parts=[content];
  while(parts.length){
    const part=parts.pop();
    if(!part||typeof part!=='object')continue;
    for(const [field,value] of Object.entries(part)){
      const type=field==='image_key'?'image':field==='file_key'?'file':null;
      if(type&&typeof value==='string'&&/^[A-Za-z0-9_-]{1,512}$/.test(value))resources.set(value,{key:value,type});
      else if(value&&typeof value==='object')parts.push(value);
    }
  }
  return [...resources.values()];
}

async function inputHash(file){const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return hash.digest('hex');}

export async function startLarkEventSource(config) {
  const cwd = path.resolve(config.dataDir ?? './data', 'lark-cli-events', sanitizeSegment(config.profile ?? 'default'));
  const configDir = path.resolve(config.eventConfigRoot ?? path.resolve(config.dataDir ?? './data', 'lark-cli-config'), sanitizeSegment(config.profile ?? 'default'));
  if (process.platform !== 'win32' && Buffer.byteLength(path.join(configDir, 'events', 'cli_0000000000000000', 'bus.sock')) >= 104) throw new Error('飞书事件总线路径过长，请配置较短的独立 eventConfigRoot');
  await mkdir(cwd, { recursive: true });
  if (!config.reuseIsolatedConfig) await prepareIsolatedConfig(configDir, config.larkConfigFile);
  const source = new LarkEventSource({ ...config, cwd, configDir });
  console.log(`[lark-event] starting ${config.role ?? 'default'} via profile ${config.profile ?? 'default'} in ${configDir}`);
  const running = source.start();
  if(config.eventKey!=='card.action.trigger' && config.editedMentions?.enabled && config.editedMentions.profiles.includes(config.profile) && config.botOpenId) {
    source.editedWatcher=new EditedMentionWatcher(source,(config.watchedChatIds??[]).filter(chat=>!config.allowedChatIds||config.allowedChatIds.includes(chat)),config.editedMentions);
    source.editedWatcher.start();
  }
  return { source, running };
}

async function prepareIsolatedConfig(configDir, explicitSource) {
  const source = path.resolve(explicitSource ?? path.join(os.homedir(), '.lark-cli', 'config.json'));
  await mkdir(configDir, { recursive: true });
  await copyFile(source, path.join(configDir, 'config.json'));
}

export async function startLarkEventSources(config, agents = {}) {
  const sources = [];
  for (const plan of larkEventSourcePlans(config, agents)) {
    sources.push(await startLarkEventSource(plan));
    if (plan.eventKey !== 'card.action.trigger') await delay(1_000);
  }
  return sources;
}

export function larkEventSourcePlans(config, agents = {}) {
  const entries = Object.keys(agents).length ? Object.entries(agents) : [[config.role ?? 'owner_intake', { profile: config.profile }]];
  const plans = [];
  for (const [role, agent] of entries) {
    const scoped = {
      ...config,
      role: agent.routeFromText ? null : agent.role ?? role,
      ...(agent.systemAssistant ? { groupOnly: true } : {}),
      ...(agent.allowedChatIds ? { allowedChatIds: agent.allowedChatIds } : {}),
      successStickers: agent.successStickers===true,
      profile: agent.profile || null,
      botOpenId: agent.openId,
      botAppId: agent.appId,
    };
    plans.push(scoped);
    // Both subscriptions share this bot's bus and isolated auth, never another bot's profile.
    // A route-only legacy identity has no app/profile and cannot own card callbacks.
    if (scoped.profile) plans.push({ ...scoped, eventKey: 'card.action.trigger', reuseIsolatedConfig: true });
  }
  return plans;
}

export function isForThisBot(event, botOpenId, botAppId) {
  if (!Array.isArray(event.mentions) || event.mentions.length === 0) return true;
  if (!botOpenId) return event.chat_type === 'p2p';
  return event.mentions.some((mention) => [typeof mention.id==='object'?mention.id.open_id??mention.id.app_id:mention.id, mention.open_id, mention.user_id]
    .filter(Boolean).some(id=>id===botOpenId||botAppId&&id===botAppId));
}

async function listFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await listFiles(target));
    else if (entry.isFile() && (await stat(target)).size > 0) result.push(target);
  }
  return result;
}

function isAttachmentPlaceholder(content, messageType) {
  const text = String(content ?? '').trim();
  return messageType !== 'post' && (!text || /^\[(image|file|audio|media)\]$/i.test(text));
}

function contentType(file) {
  if (/\.(?:html?|h5)$/i.test(file)) return 'text/html';
  if (/\.png$/i.test(file)) return 'image/png';
  if (/\.jpe?g$/i.test(file)) return 'image/jpeg';
  if (/\.gif$/i.test(file)) return 'image/gif';
  if (/\.webp$/i.test(file)) return 'image/webp';
  return 'application/octet-stream';
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function receptionIngress(event,config){
 const p=config.reception;if(!p?.enabled||!p.profiles.includes(config.profile)||event.sender_type!=='user')return false;
 if(event.chat_type==='p2p')return event.sender_id===config.receptionOwners?.[config.profile];
 if(event.chat_type!=='group'||!p.chatIds.includes(event.chat_id)||config.allowedChatIds&&!config.allowedChatIds.includes(event.chat_id))return false;
 const mentions=(event.mentions??[]).flatMap(m=>[typeof m.id==='object'?m.id.open_id??m.id.app_id:m.id,m.open_id,m.user_id]).filter(Boolean);
 return !mentions.includes(config.botOpenId)&&!mentions.includes(config.botAppId);
}
