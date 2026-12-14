import { reportFile } from './report-files.js';
import { prdIntentDigest } from './prd-workspace.js';

export function prdDeliveryLink(delivery) {
  if (!delivery?.sentAt || !Number.isSafeInteger(delivery.revision) || delivery.revision < 1) return null;
  try {
    const url = new URL(delivery.url);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash
      && /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)
      && /^\/docx\/[A-Za-z0-9_-]+$/.test(url.pathname)) return url.href;
  } catch {}
  return null;
}

export function previousPrdDelivery(question, revision) {
  const reviews=[question.prd?.designDelivery,...Object.values(question.prd?.designHistory??{})]
    .filter(d=>d?.phase==='delivered').map(d=>({...d,designReview:true}));
  // A final document wins a same-revision tie.
  return [question.prd?.delivery, ...Object.values(question.prd?.deliveryHistory ?? {}), ...reviews]
    .filter(d => prdDeliveryLink(d) && d.revision < revision).sort((a, b) => b.revision - a.revision)[0];
}

export async function readPrdRevisionBaseline(dataDir, job, previous) {
  if (!prdDeliveryLink(previous) || previous.revision >= job.prd.revision) return null;
  if(previous.designReview){
    const review=priorDesignReview(job,previous);
    if(!review)return null;
    const {content}=await reportFile(dataDir,job.id,review.files[0]);
    return {markdown:content.toString('utf8'),designReview:true};
  }
  if(previous.artifacts?.layout){
    const prior=verifiedFinalLayout(job,previous);
    if(!prior)return null;
    const {content}=await reportFile(dataDir,job.id,prior.markdown);
    return {markdown:content.toString('utf8')};
  }
  const generation = previous.artifacts?.generation ?? previous.revision;
  const files = (job.reportFiles ?? []).filter(f => f.questionGeneration === generation);
  if (Array.isArray(previous.artifacts?.prototypeIds)) {
    const markdownGeneration = previous.artifacts.markdownGeneration ?? generation;
    const markdown = job.reportFiles?.find(f => f.format === 'md' && f.id === previous.artifacts.markdownId
      && f.questionGeneration === markdownGeneration && (f.sourceJobId ?? job.id) === job.id);
    const prototypes = previous.artifacts.prototypeIds.map(id => files.find(f => f.format === 'png' && f.id === id));
    if (!markdown || prototypes.some(f => !f) ||
      previous.digest !== prdIntentDigest([job.questionId,job.chatId,previous.revision,generation,markdown.sha256,...prototypes.map(f=>f.sha256)])) return null;
    const { content } = await reportFile(dataDir,job.id,markdown);
    return { markdown:content.toString('utf8') };
  }
  for (const markdown of files.filter(f => f.format === 'md')) {
    for (const prototype of files.filter(f => f.format === 'png')) {
      if (previous.artifacts && (markdown.id !== previous.artifacts.markdownId || prototype.id !== previous.artifacts.prototypeId)) continue;
      if (previous.digest !== prdIntentDigest([job.questionId, job.chatId, previous.revision, generation, markdown.sha256, prototype.sha256])) continue;
      const { content } = await reportFile(dataDir, job.id, markdown);
      return { markdown: content.toString('utf8'), prototypeHash: prototype.sha256 };
    }
  }
  return null;
}

export function revisionBody(markdown) {
  return markdown.replace(/!\[[^\]\r\n]*\]\(data:image\/[\w+.-]+;base64,[A-Za-z0-9+/]+={0,2}\)/gi, '').trim();
}

const plain = /[\[\]<>*_`~\\]/;
export const prdRevisionColorNotice = '浅黄色底纹表示助手本次新增或修改的内容。';
export const prdRevisionBackground = 3;
const highlight = text => '<span background-color="light-yellow">' +
  text.replaceAll('&', '&amp;') + '</span>';

function inlineChange(before, after) {
  if (before === after || !after.trim()) return after;
  const [start, end] = [after.match(/^\s*/)[0], after.match(/\s*$/)[0]];
  const next = after.trim(), old = before.trim();
  if (plain.test(next)) {
    const formatted = /^(\*\*|__)(.+)\1$/.exec(next);
    if (formatted && !plain.test(formatted[2])) {
      return start + formatted[1] + inlineChange(old.replace(/^(\*\*|__)(.*)\1$/, '$2'), formatted[2]) + formatted[1] + end;
    }
    // Keep links, code, and existing emphasis syntactically intact; compare
    // the text before and after them when the markup did not move.
    const split = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__)/;
    const chunks = next.split(split), prior = old.split(split);
    if (chunks.length > 1 && chunks.length === prior.length && chunks.every((text,i)=>i%2===0||text===prior[i])) {
      return start + chunks.map((text,i)=>i%2?text:inlineChange(prior[i],text)).join('') + end;
    }
    return after;
  }
  let left = 0, right = 0;
  const a = [...old], b = [...next];
  while (left < a.length && left < b.length && a[left] === b[left]) left++;
  while (right < a.length - left && right < b.length - left && a.at(-1 - right) === b.at(-1 - right)) right++;
  if (left + right === b.length) return start + highlight(next) + end;
  return start + b.slice(0,left).join('') + highlight(b.slice(left,b.length-right).join('')) + b.slice(b.length-right).join('') + end;
}

export function prdHighlightChanges(baseline, markdown) {
  if (!baseline) return markdown;
  const prior = new Map(), seen = new Map();
  const lines = input => {
    let section = '开篇', heading = false, code = false;
    const headings = [];
    return revisionBody(input).split(/\r?\n/).map(line => {
      if (/^\s*(?:`{3,}|~{3,})/.test(line)) { code = !code; return { line }; }
      if (code || !line.trim() || /^\s*\|?[\s:|-]+\|?\s*$/.test(line)) return { line };
      const h = /^(#{1,6})\s+(.+)$/.exec(line);
      if (h) {
        headings.length = h[1].length;
        headings[h[1].length-1] = !heading && h[1].length === 1 ? '' : h[2];
        heading = true;
        section = headings.filter(Boolean).join('/') || '标题';
      }
      const kind = h ? 'heading' : /^\s*\|.+\|\s*$/.test(line) ? 'table' : 'text';
      return { line, section, kind };
    });
  };
  for (const item of lines(baseline.markdown)) {
    if (!item.kind) continue;
    const key = JSON.stringify([item.section,item.kind]);
    if (!prior.has(key)) prior.set(key, []);
    prior.get(key).push(item.line);
  }
  return lines(markdown).map(({line,section,kind})=>{
    if (!kind) return line;
    const key = JSON.stringify([section,kind]), index = seen.get(key) ?? 0;
    seen.set(key,index+1);
    const previous = prior.get(key) ?? [];
    if (previous.includes(line)) return line;
    const old = previous[index] ?? '';
    if (kind === 'table' && !/\\\|/.test(line)) {
      const oldCells = old.split('|');
      return line.split('|').map((cell,i)=>inlineChange(oldCells[i]??'',cell)).join('|');
    }
    const syntax = /^(\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)?)(.*)$/.exec(line);
    const oldText = old.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)?/,'');
    return syntax[1] + inlineChange(oldText,syntax[2]);
  }).join('\n');
}

// A published review can be the next round's editing baseline. Its files
// stay out of reportFiles so no waiting draft can become an outgoing report.
export const designOrigin=job=>prdIntentDigest([job.id,job.questionId,job.chatId,job.senderId,job.originMessageId,
  job.projectId,job.originProfile,job.sourceEnvironment,job.analysisSourceSnapshot?.cacheKey]);

export function priorDesignReview(job,prior=job.prd?.previousRevision){
  const active=job.prd?.previousRevision;
  if(prior?.designReview!==true || active?.designReview!==true || !prdDeliveryLink(prior)
    || prior.url!==active.url || active.digest!==prior.digest || active.designOrigin!==designOrigin(job)
    || prior.revision!==active.revision || prior.revision>=job.prd.revision)return null;
  const a=prior.artifacts,cp=active.designSnapshot;
  if(!cp||!a||!Number.isSafeInteger(cp.generation)||!Number.isSafeInteger(job.prd.revision)
     ||prdIntentDigest(cp)!==active.designDigest||cp.jobId!==job.id
     ||cp.revision!==prior.revision||cp.generation!==a.generation||cp.version!==1
     ||!Array.isArray(cp.files)||cp.files.length<2||!Array.isArray(a.prototypeIds)||!Array.isArray(cp.figures)
     ||cp.files.length!==a.prototypeIds.length+1||cp.figures.length!==a.prototypeIds.length
     ||cp.review?.status!=='pass'||cp.review.digest!==cp.files[0].sha256||cp.files[0].id!==a.markdownId
     ||cp.files.slice(1).some((file,i)=>file.id!==a.prototypeIds[i]||file.sha256!==cp.figures[i].sha256)
     ||prior.digest!==prdIntentDigest([job.questionId,job.chatId,prior.revision,cp.generation,
       'design',cp.digest,...cp.files.map(f=>f.sha256)]))return null;
  return cp;
}

// Files are hashed in generation order. The document can put them in a
// different order, or replace a previously reviewed page with a newer file.
// Only the files actually illustrated in the document may be a design input.
export function finalPrdLayout(job,digest,files,figures){
  const order=files.map(f=>f.id);
  const drafts=figures.filter(f=>f.draft).map(f=>[f.key,f.fileId]);
  // A final document may trigger a fresh source sync. Resolve only designs
  // derived from user input here, never carry over live system screenshots.
  const stamp=prdIntentDigest([job.id,job.questionId,job.chatId,job.senderId,job.originMessageId,
    job.projectId,job.originProfile,job.sourceEnvironment,digest,
    files.map(f=>[f.id,f.sha256,f.verificationHash,f.questionGeneration]),
    figures.map(f=>f.fileId),drafts]);
  return {order,drafts,stamp};
}

function verifiedFinalLayout(job,previous){
  const a=previous.artifacts,layout=a.layout;
  if(!Array.isArray(layout?.order)||!Array.isArray(layout.drafts)||!Array.isArray(a.prototypeIds)
    ||!Number.isSafeInteger(a.generation)||layout.order[0]!==a.markdownId)return null;
  const lookup=new Map((job.reportFiles??[]).map(f=>[f.id,f]));
  const files=layout.order.map(id=>lookup.get(id));
  if(!files.length||files.some((f,i)=>!f||f.format!==(i?'png':'md')||(f.sourceJobId??job.id)!==job.id)
    ||files[0].questionGeneration!==(a.markdownGeneration??a.generation)
    ||previous.digest!==prdIntentDigest([job.questionId,job.chatId,previous.revision,a.generation,...files.map(f=>f.sha256)]))return null;
  const drafts=new Map();
  for(const pair of layout.drafts){
    if(!Array.isArray(pair)||pair.length!==2||!a.prototypeIds.includes(pair[1])||!layout.order.includes(pair[1])
      ||lookup.get(pair[1])?.questionGeneration!==a.generation)return null;
    drafts.set(pair[1],pair[0]);
  }
  const figures=a.prototypeIds.map(fileId=>({fileId,key:drafts.get(fileId),draft:drafts.has(fileId)}));
  if(layout.stamp!==finalPrdLayout(job,previous.digest,files,figures).stamp)return null;
  return {markdown:files[0],pages:[...drafts].map(([id,prototypeKey])=>({
    file:lookup.get(id),prototypeKey,generation:a.generation,revision:previous.revision
  }))};
}

export function previousFinalDrafts(job){
  const prior=job.prd?.previousRevision;
  if(!prior?.artifacts?.layout||prior.designReview||!prdDeliveryLink(prior)||prior.revision>=job.prd.revision)return [];
  return verifiedFinalLayout(job,prior)?.pages??[];
}
