import {applicationActor} from "../shared/app-inquiry-scope.js";
import { runLarkCli } from './lark-cli.js';
import { createHash } from 'node:crypto';
import { resolveProjectId } from '../shared/project-scope.js';
import { currentUserQuestion, diagramDocumentRequested, narrativeDocumentRoute } from '../shared/user-request-scope.js';
import { reportFile } from '../shared/report-files.js';
import { reportEligible } from '../shared/report-acceptance.js';
import {colorRevisionAdditions,createRevisionCopy,insertRevisionSections,sourceRevisionLink,insertNarrativeFigures,readRevisionBlocks} from './document-revision.js';
import {readReportFigure} from '../shared/report-figures.js';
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

// Use the original verified artifact as the text source. Import headings and tables, while
// leaving remote images and active HTML outside the independently verified draft.
export function revisedPrdBody(markdown) {
 const body=markdown.replace(/^\uFEFF/,'').replace(/!\[([^\]]*)\]\([^\n]*?\)/g,'$1')
  .replace(/\[([^\]]+)\]\(https?:[^\s)]+\)/g,'$1').replace(/[<>]/g,c=>escape(c));
 const normalize=value=>unescape(value).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,'');
 const anchors=body.split(/\r?\n/).map(normalize).filter(line=>line.length>=12);
 if(!anchors.length||!/^#{1,3}\s+\S/m.test(body))throw Error('PRD_REVISION_BODY');
 return {body,matches:actual=>{const found=normalize(actual);return anchors.every(anchor=>found.includes(anchor));}};
}

export function revisionDiagrams(markdown) {
 const diagrams=[];
 const lines=new Set(markdown.split(/\r?\n/).map(line=>line.trim()));
 const content=markdown.replace(fence,block=>{
  const marker='本次修订 · 流程图 '+(diagrams.length+1);
  if(lines.has(marker))throw Error('REVISION_DIAGRAM_MARKER');
  diagrams.push({marker,xml:sequenceDocumentBody(block).body});
  return marker;
 });
 return {markdown:content,diagrams};
}

export async function insertRevisionDiagrams({call,token,diagrams,authorize,alreadyGranted}) {
 const locate=async marker=>{
  const blocks=await readRevisionBlocks(call,token);
  const anchors=blocks.flatMap((block,index)=>block.text===marker?[index]:[]);
  if(anchors.length!==1)throw Error('REVISION_DIAGRAM_MARKER');
  return {anchor:blocks[anchors[0]],board:blocks[anchors[0]+1]?.tree.data.board};
 };
 for(const {marker,xml} of diagrams){
  const {anchor,board}=await locate(marker);
  if(board)continue;
  if(alreadyGranted)throw Error('REVISION_DIAGRAM_READBACK');
  await authorize();
  await call(['docs','+update','--doc',token,'--command','block_insert_after','--block-id',anchor.blockId,
   '--doc-format','xml','--content','-'],{input:xml});
  if(!(await locate(marker)).board)throw Error('REVISION_DIAGRAM_READBACK');
 }
}

export function narrativeDocumentArtifact(job){
 if(job?.prd||job?.taskIntent!=='analysis'||job.status!=='completed'||!job.result?.handoffGate?.passed
    ||!['ready','partial'].includes(job.result.outcome)||!narrativeDocumentRoute(currentUserQuestion(job)))return null;
 return job.reportFiles?.findLast(file=>file.format==='md'&&file.kind==='document'
   &&['accepted','accepted_partial'].includes(job.reportReviews?.[file.id]?.status)&&reportEligible(job,file))??null;
}

export async function publishSequenceDocument({profile, appId, requester, title, markdown, revision=false, sourceRequest, readFigure, checkpoint, save, documentOrigin, authorize=async()=>{}, cli=runLarkCli, cliEntry}) {
  const figures=[];
  if(revision)markdown=markdown.replace(/^!\[([^\n\]]+)\]\(report-screenshot:([a-f0-9-]+)\)[ \t]*$/gim,
    (_line,caption,ref)=>{
      if(figures.some(item=>item.ref===ref))throw Error('NARRATIVE_IMAGE_DUPLICATE');
      const marker='图 '+(figures.length+1)+'　'+caption.trim();
      figures.push({ref,marker,caption:caption.trim()});
      return marker;
    });
  if(figures.length&&typeof readFigure!=='function')throw Error('NARRATIVE_IMAGE_SOURCE');
  const {markdown:withDiagrams,diagrams} = revision?revisionDiagrams(markdown):{markdown,diagrams:[]};
  markdown=withDiagrams;
  const {body,sources=[],matches}=revision&&!sourceRequest?revisedPrdBody(markdown):sourceRequest?{}:sequenceDocumentBody(markdown);
  const origin = new URL(documentOrigin ?? (checkpoint.url && new URL(checkpoint.url).origin));
  if (origin.protocol!=='https:' || origin.username || origin.password || origin.port || origin.pathname!=='/'
    || !/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(origin.hostname) || origin.search || origin.hash) throw Error('SEQUENCE_DOCUMENT_ORIGIN');
  if (!/^ou_[A-Za-z0-9]+$/.test(requester??'')||!/^cli_[A-Za-z0-9]+$/.test(appId??'')) throw Error('SEQUENCE_DOCUMENT_AUDIENCE');
  const call = (args, options={}) => cli([...args,'--as','bot','--json'],{profile,cliEntry,timeoutMs:90000,...options});
  const drive = (method, token, args=[]) => call(['drive',method,'--type','docx','--token',token,...args]);
  let copy;
  if(sourceRequest){
    const source=sourceRevisionLink(sourceRequest,origin.origin);
    copy=await createRevisionCopy({call,source,title,markdown,checkpoint,authorize,save});
    Object.assign(checkpoint,{token:copy.token,url:new URL('/docx/'+copy.token,origin).href});
    await save(checkpoint);
  }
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
      && (revision?['edit','full_access']:['view','edit','full_access']).includes(m.perm));
  };
  const alreadyGranted = await verifyAudience();
  const verifiedContent = async () => {
    if(revision){
      const result=await call(['api','GET','/open-apis/docx/v1/documents/'+token+'/raw_content']);
      return matches(result.data?.content??'');
    }
    const content = (await call(['docs','+fetch','--doc',token])).data?.document?.content ?? '';
    const boards = [...content.matchAll(/<whiteboard\b[^>]*\btoken="[^"]+"[^>]*>([\s\S]*?)<\/whiteboard>/gi)];
    return boards.length===sources.length && boards.every((board,index)=>unescape(board[1].trim())===sources[index]);
  };
  if(copy){
    await insertRevisionSections({call,copy,markdownBody:revisedPrdBody,authorize,alreadyGranted});
  }else if (!await verifiedContent()) {
    if (alreadyGranted) throw Error('SEQUENCE_DOCUMENT_BOARD_READBACK');
    await authorize();
    await call(['docs','+update','--doc',token,'--command','overwrite','--doc-format',revision?'markdown':'xml','--content','-'],{input:body});
    if (!await verifiedContent()) throw Error('SEQUENCE_DOCUMENT_BOARD_READBACK');
  }
  if(diagrams.length)await insertRevisionDiagrams({call,token,diagrams,authorize,alreadyGranted});
  if(figures.length)await insertNarrativeFigures({call,token,figures,checkpoint,save,authorize,readFigure,alreadyGranted});
  if(copy)await colorRevisionAdditions({call,copy,sourceToken:checkpoint.sourceToken,authorize,alreadyGranted});
  if (!alreadyGranted) {
    await authorize();
    await drive('+member-add',token,['--member-id',requester,'--member-type','openid','--perm',revision?'edit':'view','--yes']);
    if (!await verifyAudience()) throw Error('SEQUENCE_DOCUMENT_ACL');
  }
  return revision?{url,...(copy?{revisionHighlighted:true}:{})}:{url,boards:sources.length};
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
    const artifact=narrativeDocumentArtifact(job);
    if (!q || applicationActor(job) || q.withdrawnAt || q.closedAt || q.archivedAt || q.prd || job.prd || job.status!=='completed'
      || job.taskIntent!=='analysis' || !job.result?.handoffGate?.passed
      || !(artifact || job.result.outcome==='ready'&&diagramDocumentRequested(currentUserQuestion(job)))
      || state.jobs.findLast(item=>item.questionId===q.id)?.id!==jobId
      || q.profile!==job.originProfile || q.senderId!==job.senderId || q.chatId!==job.chatId
      || q.projectId!==job.projectId || resolveProjectId(this.context.projects,q.chatId,q.profile)!==q.projectId) return null;
    const app = Object.values(this.context.agents.agents).find(item=>item.profile===q.profile);
    if (!app?.appId || !app.allowedChatIds?.includes(q.chatId)) return null;
    return {job,q,app,artifact};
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
    const {job,q,app,artifact} = selected;
    const markdown=artifact?(await reportFile(this.context.config.dataDir,job.id,artifact)).content.toString('utf8'):job.result.finalMessage;
    const mode=artifact?narrativeDocumentRoute(currentUserQuestion(job)):null;
    const marker=artifact?{kind:mode,artifactId:artifact.id}:{};
    if (typeof markdown!=='string') return;
    const binding = createHash('sha256').update(markdown).digest('hex');
    const old = q.sequenceDocument;
    if (old?.jobId===jobId && (old.generation!==q.generation || old.binding!==binding || old.phase==='delivered')) return;
    const checkpoint = old?.jobId===jobId ? old.checkpoint : {};
    const save = (phase, value, result) => this.context.store.transact(state=>{
      const current = this.eligible(state,jobId);
      if (!current || current.q.generation!==q.generation || (artifact?current.artifact?.verificationHash!==artifact.verificationHash:current.job.result.finalMessage!==markdown))
        throw Error('SEQUENCE_DOCUMENT_SCOPE_CHANGED');
      current.q.sequenceDocument = {jobId,generation:q.generation,binding,phase,checkpoint:structuredClone(value),...marker,...result};
    });
    try {
      await save('pending',checkpoint);
      await this.publishQuestion(this.context,q.id).catch(()=>{});
      const result = await publishSequenceDocument({profile:q.profile,appId:app.appId,requester:q.senderId,
        title:String(artifact?.title??q.title).replace(/[\r\n]/g,' ').slice(0,100),markdown,revision:Boolean(artifact),sourceRequest:mode==='source_revision'?currentUserQuestion(job):undefined,checkpoint,
        documentOrigin:this.documentOrigin,cliEntry:this.context.config.feishu.cliEntry,
        readFigure:ref=>readReportFigure(this.context.config.dataDir,job,ref),
        authorize:()=>save('pending',checkpoint),save:value=>save('pending',value)});
      await save('delivered',checkpoint,result);
    } catch(error) {
      const diagnostic=['REVISION_COPY_PERMISSION','REVISION_ANCHORS','REVISION_ORIGINAL_MISSING','REVISION_SOURCE_CHANGED','REVISION_SOURCE_LINK'].includes(error.code)?{diagnostic:error.code}:{};
      await save('failed',checkpoint,diagnostic).catch(()=>{});
    }
    await this.publishQuestion(this.context,q.id);
  }
}
