import {cloudReadRoute} from '../shared/feishu-cloud-sheet.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, copyFile, readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {stat} from 'node:fs/promises';
import {findReportCloudAudience,uploadReportCloud,shareReportCloud} from './report-cloud-delivery.js';
import { verifyPublicPrdDraft } from './prd-public-draft.js';

export function resolveLarkCliEntry(explicit = '', executable = process.execPath) {
  if (explicit) return path.resolve(explicit);
  const relative = path.join('@larksuite', 'cli', 'scripts', 'run.js');
  const directory = path.dirname(executable);
  const candidates = process.platform === 'win32'
    ? [path.join(directory, 'node_modules', relative)]
    : [path.join(path.dirname(directory), 'lib', 'node_modules', relative), path.join(directory, 'node_modules', relative)];
  return path.resolve(candidates.find(existsSync) ?? candidates[0]);
}

export function spawnLarkCli(args, options = {}) {
  const entry = resolveLarkCliEntry(options.cliEntry);
  const profileArgs = options.profile ? ['--profile', options.profile] : [];
  return spawn(process.execPath, [entry, ...profileArgs, ...args], {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...(options.configDir ? { LARKSUITE_CLI_CONFIG_DIR: options.configDir } : {}),
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    },
    windowsHide: true,
    stdio: options.stdio ?? [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

export function runLarkCli(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnLarkCli(args, options);
    if (options.input) { child.stdin.on('error', () => {}); child.stdin.end(options.input); }
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const timer = setTimeout(() => { child.kill(); reject(new Error('lark-cli request timed out')); }, options.timeoutMs ?? 30_000);
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`lark-cli exited ${code}: ${stderr || stdout}`));
      try {
        const result = stdout.trim() ? JSON.parse(stdout) : {};
        if (result.ok === false || (typeof result.code === 'number' && result.code !== 0)) return reject(new Error(`lark-cli API request rejected: ${result.code ?? 'unknown'} ${String(result.msg ?? result.message ?? '').slice(0,300)}`));
        resolve(result);
      } catch {
        resolve({ raw: stdout.trim() });
      }
    });
  });
}

// Preserve existing valid keys; hash longer business effect IDs deterministically.
export function larkIdempotencyKey(value) {
  if (typeof value !== 'string' || value.length <= 50) return value;
  return `agentos-${createHash('sha256').update(value).digest('hex').slice(0, 40)}`;
}

export class LarkCliFeishuClient {
  constructor(config = {}) {
    this.cliEntry = config.cliEntry;
    this.cwd = path.resolve(config.dataDir ?? './data', 'lark-cli');
  }

  async reply(messageId, text, options = {}) {
    await mkdir(this.cwd, { recursive: true });
    const digest = createHash('sha256').update(`${messageId}\n${text}`).digest('hex').slice(0, 20);
    return runLarkCli([
      'im', '+messages-reply', '--as', 'bot', '--message-id', messageId,
      ...(options.replyInThread ? ['--reply-in-thread'] : []),
      '--text', text, '--idempotency-key', larkIdempotencyKey(options.idempotencyKey ?? `agentos-${digest}`), '--json',
    ], { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile, timeoutMs: options.timeoutMs });
  }

  async send(chatId, text, options = {}) {
    await mkdir(this.cwd, { recursive: true });
    const digest = createHash('sha256').update(`${chatId}\n${text}`).digest('hex').slice(0, 20);
    return runLarkCli([
      'im', '+messages-send', '--as', 'bot', '--chat-id', chatId,
      '--text', text, '--idempotency-key', `agentos-${digest}`, '--json',
    ], { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile });
  }

  async replyFile(messageId,file,options={}){
    const reports=path.join(this.cwd,'reports');
    await mkdir(reports,{recursive:true,mode:0o700});
    const staging=await mkdtemp(path.join(reports,'send-'));
    const staged=path.join(staging,path.basename(file));
    try {
      await copyFile(file,staged);
      return await runLarkCli(['im',options.privateRecipient?'+messages-send':'+messages-reply','--as','bot',...(options.privateRecipient?['--user-id',options.privateRecipient]:['--message-id',messageId]),'--file',path.relative(this.cwd,staged),
        ...(!options.privateRecipient&&options.replyInThread?['--reply-in-thread']:[]),'--idempotency-key',larkIdempotencyKey(options.idempotencyKey),'--json'],
        {cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:30000+Math.ceil((await stat(staged)).size/64000)*1000});
    } catch(error) {
      // Only a definite size rejection is safe to reroute. A timeout may
      // have sent the original attachment successfully.
      if (error.status===413||/HTTP (?:status )?413\b|"status(?:_code)?":\s*413\b|(?:file|attachment) size (?:exceeds?|is above|is too large|should be (?:less|smaller) than)|(?:file|attachment) (?:is )?too large|(?:文件|附件)(?:大小|体积)?(?:超过|超出|过大|不能超过|不得超过)/i.test(error.message))
        error.code='DELIVERY_ATTACHMENT_TOO_LARGE';
      throw error;
    } finally {
      await rm(staging,{recursive:true,force:true});
    }
  }

  reportCloudAudience(options,chatId) {
    return findReportCloudAudience(this,options,chatId);
  }

  reportCloudCli(profile) {
    return (args,options={})=>runLarkCli([...args,'--as','bot','--json'],{
      cwd:this.cwd,cliEntry:this.cliEntry,profile,timeoutMs:options.timeoutMs,
    });
  }

  async uploadReportLink(part,{profile}) {
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    return uploadReportCloud(this.reportCloudCli(profile),this.cwd,part);
  }

  shareReportLink(upload,part,{profile,audience,checkCurrent}) {
    return shareReportCloud(this.reportCloudCli(profile),upload,part,audience,checkCurrent);
  }

  async replyReportLink(messageId,text,options) {
    if(!options.privateRecipient)return this.reply(messageId,text,options);
    return this.reportCloudCli(options.profile)(['im','+messages-send','--user-id',options.privateRecipient,
      '--text',text,'--idempotency-key',larkIdempotencyKey(options.idempotencyKey)]);
  }

  async cloudRequest(route,params={},options={}){
    if(!cloudReadRoute(route)||!options.profile)throw new Error('Invalid cloud read scope');
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    const result=await runLarkCli(['api','GET',route,'--as','bot','--params',JSON.stringify(params),'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile});
    if(!result.data||typeof result.data!=='object')throw new Error('Invalid cloud read response');return result.data;
  }
  async cloudDocumentMembers(token,{profile}={}){
    if(!/^[A-Za-z0-9]+$/.test(token??'')||!profile)throw new Error('Invalid cloud document scope');
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    const result=await runLarkCli(['drive','+member-list','--as','bot','--type','docx','--token',token,'--json'],
      {cwd:this.cwd,cliEntry:this.cliEntry,profile});
    return result.data;
  }
  verifyPublicPrdDraft(url, doc) {
    return verifyPublicPrdDraft(url, doc);
  }
  async cloudDocumentImage(token,{profile}={}){
    if(!/^[A-Za-z0-9]+$/.test(token??'')||!profile)throw Error('Invalid cloud image scope');
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    const dir=await mkdtemp(path.join(this.cwd,'cloud-image-'));
    try{
      await runLarkCli(['docs','+media-preview','--as','bot','--token',token,'--output','image','--json'],
        {cwd:dir,cliEntry:this.cliEntry,profile});
      const images=(await readdir(dir)).filter(name=>/^image\.[a-z0-9]+$/i.test(name));
      if(images.length!==1)throw Error('Cloud image preview missing');
      return await readFile(path.join(dir,images[0]));
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  async cloudFileTitle(token,{profile}={}){
    if(!/^[A-Za-z0-9]+$/.test(token??'')||!profile)throw Error('Invalid cloud file metadata scope');
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    const result=await runLarkCli(['drive','metas','batch_query','--as','bot','--data',
      JSON.stringify({request_docs:[{doc_token:token,doc_type:'file'}]}),'--json'],
      {cwd:this.cwd,cliEntry:this.cliEntry,profile});
    return result.data?.metas?.find(item=>item.doc_token===token&&item.doc_type==='file')?.title;
  }
  async cloudDownload(fileToken,options={}){
    if(!/^[A-Za-z0-9]+$/.test(fileToken??'')||!options.profile)throw new Error('Invalid cloud file scope');
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    const directory=await mkdtemp(path.join(this.cwd,'cloud-download-'));
    const output=path.join(directory,'source.download');
    try{
      try{
        await runLarkCli(['drive','+download','--as','bot','--file-token',fileToken,'--output',output,'--overwrite','--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:120000});
      }catch(error){
        const message=String(error?.message??'');
        if(!/current identity does not have export permission|Direct Drive download is unavailable|"subtype"\s*:\s*"permission_denied"/i.test(message))throw error;
        await runLarkCli(['drive','+preview','--as','bot','--file-token',fileToken,'--type','source_file','--output',output,'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:120000});
      }
      return await readFile(output);
    }finally{await rm(directory,{recursive:true,force:true});}
  }
  async contactRequest(route,params,options={}){
    await mkdir(this.cwd,{recursive:true,mode:0o700});
    if(route!=='/open-apis/application/v6/scopes'&&!/^\/open-apis\/contact\/v3\/(?:scopes|users\/find_by_department|users\/[^/]+|departments\/[^/]+(?:\/children)?)$/.test(route))throw new Error('Invalid contact route');
    const result=await runLarkCli(['api','GET',route,'--as','bot','--params',JSON.stringify(params),'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile});
    if(!result.data||typeof result.data!=='object')throw new Error('Invalid contact response');
    return result.data;
  }
  async replyImage(messageId,file,options={}){
    await mkdir(path.join(this.cwd,'images'),{recursive:true,mode:0o700});
    const relative=path.join('images',path.basename(file));await copyFile(file,path.join(this.cwd,relative));
    return runLarkCli(['im',options.privateRecipient?'+messages-send':'+messages-reply','--as','bot',...(options.privateRecipient?['--user-id',options.privateRecipient]:['--message-id',messageId]),'--image',relative,
      ...(!options.privateRecipient&&options.replyInThread?['--reply-in-thread']:[]),'--idempotency-key',larkIdempotencyKey(options.idempotencyKey),'--json'],
      {cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile});
  }

  async chatInfo(chatId,options={}){await mkdir(this.cwd,{recursive:true});const r=await runLarkCli(['api','GET','/open-apis/im/v1/chats/'+encodeURIComponent(chatId),'--as','bot','--params',JSON.stringify({user_id_type:'open_id'}),'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile});if(!r.data)throw new Error('Chat information unavailable');return r.data;}
  async groupMembersPage(chatId,{pageToken}={},options={}){
    if(!/^oc_[A-Za-z0-9]+$/.test(chatId??'')||!options.profile)throw Error('Invalid member-name scope');
    await mkdir(this.cwd,{recursive:true});
    const r=await runLarkCli(['api','GET','/open-apis/im/v1/chats/'+chatId+'/members','--as','bot','--params',JSON.stringify({member_id_type:'open_id',page_size:100,...(pageToken?{page_token:pageToken}:{})}),'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:options.timeoutMs??2000});
    if(!r.data||!Array.isArray(r.data.items))throw Error('Member names unavailable');return r.data;
  }
  async getMessage(messageId,options={}){
    await mkdir(this.cwd,{recursive:true});
    const r=await runLarkCli(['api','GET','/open-apis/im/v1/messages/'+encodeURIComponent(messageId),'--as','bot','--params',JSON.stringify({user_id_type:'open_id'}),'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:options.timeoutMs});
    return r.data?.items?.find(m=>m.message_id===messageId)??null;
  }
  async replySticker(messageId,fileKey,options={}){
    if(!/^[A-Za-z0-9_-]{1,512}$/.test(fileKey??'')||!options.idempotencyKey)throw Error('Invalid native sticker delivery');
    return this.cardRequest('POST','/open-apis/im/v1/messages/'+encodeURIComponent(messageId)+'/reply',{msg_type:'sticker',content:JSON.stringify({file_key:fileKey}),uuid:larkIdempotencyKey(options.idempotencyKey),...(options.replyInThread?{reply_in_thread:true}:{})},options);
  }
  async uploadImage(file,options={}){await mkdir(path.join(this.cwd,'images'),{recursive:true,mode:0o700});const relative=path.join('images',path.basename(file));await copyFile(file,path.join(this.cwd,relative));return runLarkCli(['im','images','create','--as','bot','--data',JSON.stringify({image_type:'message'}),'--file',relative,'--json'],{cwd:this.cwd,cliEntry:this.cliEntry,profile:options.profile,timeoutMs:30000});}
  async sendPrivateCard(chatId,openId,card,options={}){
    if(!chatId||!/^ou_[A-Za-z0-9]+$/.test(openId??''))throw new Error('Private card recipient missing');
    try{return await this.cardRequest('POST','/open-apis/ephemeral/v1/send',{chat_id:chatId,open_id:openId,msg_type:'interactive',card},options);}
    catch(error){if(options.strictGroup||!/18053/.test(error.message)||!/chat can not be thread/.test(error.message))throw error;
      const result=await this.cardRequest('POST','/open-apis/im/v1/messages',{receive_id:openId,msg_type:'interactive',content:JSON.stringify(card)},{...options,params:{receive_id_type:'open_id'}});return {...result,private_delivery_kind:'dm'};}
  }
  async recallMessage(messageId, options = {}) {
    return this.cardRequest('DELETE', '/open-apis/im/v1/messages/' + encodeURIComponent(messageId), {}, options);
  }
  async deletePrivateCard(messageId,options={}){try{return await this.cardRequest('POST','/open-apis/ephemeral/v1/delete',{message_id:messageId},options);}catch(e){if(!/18051/.test(e.message))throw e;}}
  async replyCard(messageId, card, options = {}) {
    await mkdir(this.cwd, { recursive: true });
    return runLarkCli(['im', '+messages-reply', '--as', 'bot', '--message-id', messageId,
      ...(options.replyInThread ? ['--reply-in-thread'] : []),
      '--msg-type', 'interactive', '--content', JSON.stringify(card), '--idempotency-key', larkIdempotencyKey(options.idempotencyKey), '--json'],
    { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile, timeoutMs: 15_000 });
  }

  async sendCheckinMessage({profile, receiveId, receiveIdType, type, content, uuid}) {
    return this.cardRequest('POST', '/open-apis/im/v1/messages', {
      receive_id: receiveId, msg_type: type, content: JSON.stringify(content), uuid,
    }, {profile, params: {receive_id_type: receiveIdType}});
  }

  async sendCard(chatId, card, options = {}) {
    await mkdir(this.cwd, { recursive: true });
    return runLarkCli(['im', '+messages-send', '--as', 'bot', '--chat-id', chatId,
      '--msg-type', 'interactive', '--content', JSON.stringify(card), '--idempotency-key', larkIdempotencyKey(options.idempotencyKey), '--json'],
    { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile, timeoutMs: 15_000 });
  }

  async updateCard(messageId, card, options = {}) {
    return this.cardRequest('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      { content: JSON.stringify(card) }, options);
  }

  async cardRequest(method, route, body, options) {
    await mkdir(this.cwd, { recursive: true });
    // stdin avoids Windows command-line limits and keeps message contents out of process arguments.
    return runLarkCli(['api', method, route, '--as', 'bot', '--data', '-', '--json',
      ...(options.params ? ['--params', JSON.stringify(options.params)] : [])],
    { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile, input: JSON.stringify(body), timeoutMs: 15_000 });
  }

  async downloadMessageResource(jobId, messageId, fileKey, type, options = {}) {
    await mkdir(this.cwd, { recursive: true });
    const relative = path.join('resources', jobId, fileKey);
    const result = await runLarkCli([
      'im', '+messages-resources-download', '--as', 'bot', '--message-id', messageId,
      '--file-key', fileKey, '--type', type, '--output', relative, '--json',
    ], { cwd: this.cwd, cliEntry: this.cliEntry, profile: options.profile });
    const output = findPath(result) ?? relative;
    return {
      id: fileKey,
      path: path.resolve(this.cwd, output),
      type,
      contentType: type === 'image' ? 'image/*' : 'application/octet-stream',
    };
  }
}

function findPath(value) {
  if (typeof value === 'string' && /[\\/]/.test(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPath(item);
      if (found) return found;
    }
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (/path|output|file/i.test(key) && typeof item === 'string') return item;
      const found = findPath(item);
      if (found) return found;
    }
  }
  return null;
}
