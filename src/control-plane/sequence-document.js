import { runLarkCli } from './lark-cli.js';
import { createHash } from 'node:crypto';
import { resolveProjectId } from '../shared/project-scope.js';
import { currentUserQuestion, diagramDocumentRequested } from '../shared/user-request-scope.js';
import { stateView } from '../shared/state-view.js';

const tokenPattern = /^[A-Za-z0-9_-]{6,150}$/;
const fence = /^\x60{3}mermaid[ \t]*\r?\n([\s\S]*?)^\x60{3}[ \t]*(?=\r?$)/gm;
const escape = value => value.replace(/[&<>]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[char]));
const unescape = value => value.replace(/&(amp|lt|gt|quot|apos|#39);/g,
  (_, entity) => ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",'#39':"'" }[entity]));

export const sequenceDocumentRequested = diagramDocumentRequested;

export function diagramCardText(markdown = '') {
  return typeof markdown === 'string' ? markdown.replaceAll(fence,'').replace(/\n{3,}/g,'\n\n').trim() : '';
}

export function sequenceDocumentBody(markdown) {
  const sources = [];
  const prose = text => text.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    return heading ? '<h'+heading[1].length+'>'+escape(heading[2])+'</h'+heading[1].length+'>'
      : '<p>'+escape(line)+'</p>';
  }).join('\n');
  let body = '', offset = 0;
  for (const block of markdown.matchAll(fence)) {
    const source = block[1].trim().replace(/\r\n/g,'\n');
    const sequence = /^sequenceDiagram\s*\n/.test(source)
      && /^\s*(?:actor|participant)\s+\w+/m.test(source)
      && /^\s*\w+\s*(?:-+>?[>x)]|<<-+>>)/m.test(source);
    const flowchart = /^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)[ \t]*\n/.test(source)
      && /(?:-->|-.->|==>)/.test(source);
    if (!(sequence || flowchart)
      || /%%\{|(?:^|;)\s*(?:links?|click)\b/im.test(source)
      || /(?:https?:\/\/|javascript:|data:|file:)|<(?!br\s*\/?\s*>)/i.test(source)) {
      throw Error('SEQUENCE_DIAGRAM_CONTENT');
    }
    body += prose(markdown.slice(offset,block.index)) + '\n<whiteboard type="mermaid">\n'
      + escape(source) + '\n</whiteboard>\n';
    offset = block.index + block[0].length;
    sources.push(source);
  }
  if (!sources.length) throw Error('SEQUENCE_DIAGRAM_MISSING');
  return { body:body + prose(markdown.slice(offset)), sources };
}

export async function publishSequenceDocument({profile, appId, requester, title, markdown, checkpoint, save, documentOrigin, authorize=async()=>{}, cli=runLarkCli, cliEntry}) {
  const {body,sources} = sequenceDocumentBody(markdown);
  const origin = new URL(documentOrigin ?? (checkpoint.url && new URL(checkpoint.url).origin));
  if (origin.protocol!=='https:' || origin.username || origin.password || origin.port || origin.pathname!=='/'
    || !/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(origin.hostname) || origin.search || origin.hash) throw Error('SEQUENCE_DOCUMENT_ORIGIN');
  if (!/^ou_[A-Za-z0-9]+$/.test(requester??'')||!/^cli_[A-Za-z0-9]+$/.test(appId??'')) throw Error('SEQUENCE_DOCUMENT_AUDIENCE');
  const call = (args, options={}) => cli([...args,'--as','bot','--json'],{profile,cliEntry,timeoutMs:90000,...options});
  const drive = (method, token, args=[]) => call(['drive',method,'--type','docx','--token',token,...args]);
  if (!checkpoint.token) {
    if (checkpoint.creating) throw Error('SEQUENCE_DOCUMENT_CREATE_UNVERIFIED');
    checkpoint.creating = true;
    await save(checkpoint);
    await authorize();
    const result = await call(['api','POST','/open-apis/docx/v1/documents','--data',JSON.stringify({title})]);
    const created = result.data?.document;
    if (!tokenPattern.test(created?.document_id??'')) throw Error('SEQUENCE_DOCUMENT_LINK');
    Object.assign(checkpoint,{token:created.document_id,url:new URL('/docx/'+created.document_id,origin).href});
    await save(checkpoint);
  }
  const {token,url} = checkpoint;
  if(!tokenPattern.test(token) || url!==new URL('/docx/'+token,origin).href) throw Error('SEQUENCE_DOCUMENT_LINK');
  const verifyAudience = async () => {
    const acl = (await drive('+permission-get-setting',token)).data?.permission_public;
    const members = (await drive('+member-list',token)).data;
    if (acl?.link_share_entity!=='closed'||acl?.external_access_entity!=='closed'
      || !Array.isArray(members?.items) || members.has_more
      || !members.items.every(m=>m.member_type==='appid'&&m.member_id===appId
        || m.member_type==='openid'&&m.member_id===requester)) throw Error('SEQUENCE_DOCUMENT_ACL');
    return members.items.some(m=>m.member_type==='openid'&&m.member_id===requester
      && ['view','edit','full_access'].includes(m.perm));
  };
  const alreadyGranted = await verifyAudience();
  const verifiedContent = async () => {
    const content = (await call(['docs','+fetch','--doc',token])).data?.document?.content ?? '';
    const boards = [...content.matchAll(/<whiteboard\b[^>]*\btoken="[^"]+"[^>]*>([\s\S]*?)<\/whiteboard>/gi)];
    return boards.length===sources.length && boards.every((board,index)=>unescape(board[1].trim())===sources[index]);
  };
  if (!await verifiedContent()) {
    if (alreadyGranted) throw Error('SEQUENCE_DOCUMENT_BOARD_READBACK');
    await authorize();
    await call(['docs','+update','--doc',token,'--command','overwrite','--doc-format','xml','--content','-'],{input:body});
    if (!await verifiedContent()) throw Error('SEQUENCE_DOCUMENT_BOARD_READBACK');
  }
  if (!alreadyGranted) {
    await authorize();
    await drive('+member-add',token,['--member-id',requester,'--member-type','openid','--perm','view','--yes']);
    if (!await verifyAudience()) throw Error('SEQUENCE_DOCUMENT_ACL');
  }
  return {url,boards:sources.length};
}

export class SequenceDocumentDelivery {
  constructor(context, documentOrigin, publishQuestion) {
    this.context = context;
    this.documentOrigin = documentOrigin;
    this.publishQuestion = publishQuestion;
    this.running = new Map();
  }

  eligible(state, jobId) {
    const job = state.jobs.find(item => item.id===jobId);
    const q = state.questions?.[job?.questionId];
    if (!q || q.withdrawnAt || q.closedAt || q.archivedAt || q.prd || job.prd || job.status!=='completed'
      || job.taskIntent!=='analysis' || job.result?.outcome!=='ready' || !job.result.handoffGate?.passed
      || !diagramDocumentRequested(currentUserQuestion(job))
      || state.jobs.findLast(item=>item.questionId===q.id)?.id!==jobId
      || q.profile!==job.originProfile || q.senderId!==job.senderId || q.chatId!==job.chatId
      || q.projectId!==job.projectId || resolveProjectId(this.context.projects,q.chatId,q.profile)!==q.projectId) return null;
    const app = Object.values(this.context.agents.agents).find(item=>item.profile===q.profile);
    if (!app?.appId || !app.allowedChatIds?.includes(q.chatId)) return null;
    return {job,q,app};
  }

  start(jobId) {
    if (!this.documentOrigin || this.running.has(jobId)) return this.running.get(jobId);
    const work = this.deliver(jobId);
    this.running.set(jobId,work);
    work.finally(()=>this.running.delete(jobId)).catch(()=>{});
    return work;
  }

  async recover() {
    const jobs = await stateView(this.context.store,state=>Object.values(state.questions??{})
      .filter(q=>q.sequenceDocument?.phase==='pending').map(q=>q.sequenceDocument.jobId));
    await Promise.allSettled(jobs.map(jobId=>this.start(jobId)));
  }

  async deliver(jobId) {
    const selected = await stateView(this.context.store,state=>this.eligible(state,jobId));
    if (!selected) return;
    const {job,q,app} = selected;
    const markdown = job.result.finalMessage;
    if (typeof markdown!=='string') return;
    const binding = createHash('sha256').update(markdown).digest('hex');
    const old = q.sequenceDocument;
    if (old?.jobId===jobId && (old.generation!==q.generation || old.binding!==binding || old.phase==='delivered')) return;
    const checkpoint = old?.jobId===jobId ? old.checkpoint : {};
    const save = (phase, value, result) => this.context.store.transact(state=>{
      const current = this.eligible(state,jobId);
      if (!current || current.q.generation!==q.generation || current.job.result.finalMessage!==markdown)
        throw Error('SEQUENCE_DOCUMENT_SCOPE_CHANGED');
      current.q.sequenceDocument = {jobId,generation:q.generation,binding,phase,checkpoint:structuredClone(value),...result};
    });
    try {
      await save('pending',checkpoint);
      await this.publishQuestion(this.context,q.id).catch(()=>{});
      const result = await publishSequenceDocument({profile:q.profile,appId:app.appId,requester:q.senderId,
        title:String(q.title).replace(/[\r\n]/g,' ').slice(0,100),markdown,checkpoint,
        documentOrigin:this.documentOrigin,cliEntry:this.context.config.feishu.cliEntry,
        authorize:()=>save('pending',checkpoint),save:value=>save('pending',value)});
      await save('delivered',checkpoint,result);
    } catch {
      await save('failed',checkpoint).catch(()=>{});
    }
    await this.publishQuestion(this.context,q.id);
  }
}
