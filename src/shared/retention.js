// Retention is opt-in per deployment; no process other than the state owner writes state.
import path from 'node:path';
import {selectDraft} from './state-draft.js';
import {lstat,readdir,readFile,rm} from 'node:fs/promises';
const DAY=86400000;
const terminalJobs=new Set(['completed','failed','cancelled','blocked']);
const activeTurns=new Set(['queued','thinking','decided','ready']);
const closedEnrollments=new Set(['complete','failed','cancelled','superseded','expired']);
const date=v=>typeof v==='number'?v:Date.parse(v);
export const recordTime=v=>Math.max(...['createdAt','updatedAt','completedAt','deliveredAt','supersededAt','at','lastSeenAt'].map(k=>date(v?.[k])).filter(Number.isFinite),-Infinity);
const old=(v,cutoff)=>Number.isFinite(recordTime(v))&&recordTime(v)<cutoff;
const values=v=>Object.values(v??{});
const visit=(v,fn)=>{if(typeof v==='string')fn(v);else if(v&&typeof v==='object')for(const x of Object.values(v))visit(x,fn);};
export function retentionPolicy(days=0){
 if(!Number.isInteger(days)||days<0||days>3650)throw new Error('Invalid retentionDays');
 return {enabled:days>0,days,intervalMs:DAY};
}
function expiredHistory(state,cutoff,{busyJobs=new Set(),busyCards=new Set(),archive=false,exportCache=false}={}){
 // Connected records are retained together: stages, supplements, enrollments and cross-job evidence.
 const nodes=[...(state.jobs??[]),...(state.conversations??[]),...values(state.questions),...values(state.environmentEnrollments)];
 const parent=new Map(nodes.map(x=>[x.id,x.id]));
 const root=id=>{let p=parent.get(id);while(p!==parent.get(p))p=parent.get(p);return p;};
 const join=(a,b)=>{if(parent.has(a)&&parent.has(b))parent.set(root(a),root(b));};
 for(const x of nodes){
  join(x.id,x.questionId);join(x.id,x.rootTurnId);join(x.id,x.latestTurnId);join(x.id,x.turnId);
  // Parent question is a historical navigation link, not a requirement to keep every old topic forever.
  for(const [key,value] of Object.entries(x))if(!['parentQuestionId','parentId','questionId','rootTurnId','latestTurnId','turnId'].includes(key))visit(value,id=>join(x.id,id));
 }
 if(exportCache){
  // A new reply can reuse an ancestor's file even when its job ID is not yet known.
  const topics=new Map();
  for(const q of [...values(state.questions),...(state.conversations??[])]){
   join(q.id,q.parentQuestionId);join(q.id,q.parentId);
   if(q.threadRootId){
    const key=JSON.stringify([q.chatId,q.threadRootId]);
    join(q.id,topics.get(key));topics.set(key,q.id);
   }
  }
  for(const x of nodes)visit(x,value=>{
   if(value.includes('/exports/JOB-'))join(x.id,value.split('/exports/').at(-1).split('/')[0]);
  });
  for(const d of values(state.reportDeliveries)){
   join(d.sourceJobId,d.questionId);
   for(const item of d.items??[])join(d.sourceJobId,item.sourceJobId);
  }
 }
 const retained=new Set();
 const keep=id=>{if(parent.has(id))retained.add(root(id));};
 for(const x of nodes)if(!old(x,cutoff)||!archive&&!exportCache&&x.archivedAt)keep(x.id);
 if(exportCache){
  // Files referenced by another subsystem outlive the owning job. Delivery
  // metadata is handled separately below, so a sent receipt does not pin itself.
  const connected=new Set(['jobs','questions','conversations','environmentEnrollments','reportDeliveries']);
  for(const [field,records] of Object.entries(state)){
   if(!connected.has(field))visit(records,value=>{
    if(value.startsWith('/')&&value.includes('/exports/JOB-'))keep(value.split('/exports/').at(-1).split('/')[0]);
   });
  }
  const fresh=x=>recordTime(x)>=cutoff||date(x?.sentAt)>=cutoff||date(x?.diagnosedAt)>=cutoff;
  for(const j of state.jobs??[]){
   const q=state.questions?.[j.questionId],card=state.cardMessages?.['question:'+j.questionId];
   if(!q||q.id!==j.questionId||q.prd||j.prd||j.lease||j.result?.browserLoginRequired||
     ['needs_approval','needs_clarification'].includes(j.result?.outcome)||
     !card?.terminal||!card.messageId||card.error||!Number.isInteger(card.revision)||fresh(card)||
     ![card.sentAt,card.updatedAt].some(v=>Number.isFinite(date(v))))keep(j.id);
   if(q?.sequenceDocument&&!['delivered','completed','failed','cancelled'].includes(q.sequenceDocument.phase))keep(j.id);
  }
  for(const e of values(state.recoveryEvents)){
   if(fresh(e)||['queued','diagnosing'].includes(e.status)){keep(e.jobId);keep(e.questionId);}
  }
  for(const e of values(state.receptionInbox)){
   if(fresh(e)||['queued','waiting','reconciliation_required'].includes(e.status))keep(e.questionId);
  }
  const receipt=(source,f)=>JSON.stringify([source,f.id,f.sha256,f.verificationHash]);
  const delivered=new Set();
  for(const d of values(state.reportDeliveries)){
   const missingPart=d.partCount!=null&&d.partCount!==d.parts?.length;
   if(!d.superseded&&(fresh(d)||missingPart||d.parts?.some(part=>!part.messageId||fresh(part)))){
    keep(d.sourceJobId);keep(d.questionId);continue;
   }
   if(d.superseded||!d.messageId||!Number.isFinite(date(d.deliveredAt)))continue;
   for(const {sourceJobId,item} of d.items??[d]){
    if(item?.id&&item.sha256)delivered.add(receipt(sourceJobId,item));
   }
  }
  for(const j of state.jobs??[]){
   if(j.reportFiles?.length&&!j.reportFiles.some(f=>delivered.has(receipt(f.sourceJobId??j.id,f))))keep(j.id);
  }
  for(const c of state.conversations??[])if(c.prdDraftReading)keep(c.id);
 }
 if(archive){
  for(const q of values(state.questions))if(q.prd)keep(q.id);
  for(const t of state.conversations??[])if(t.outcome?.contactCandidates?.length||t.prdDraftReading)keep(t.id);
  for(const j of state.jobs??[])if(j.status==='blocked'||j.status!=='cancelled'&&(
   ['needs_approval','needs_clarification'].includes(j.result?.outcome)||j.result?.browserLoginRequired))keep(j.id);
  for(const e of values(state.recoveryEvents))if(['queued','diagnosing','delegated','maintenance_required'].includes(e.status)){
   keep(e.jobId);keep(e.questionId);
  }
  for(const entry of Object.values(state.reportDeliveries??{})){
   if(!entry.superseded&&entry.parts?.some(part=>!part.messageId))keep(entry.sourceJobId);
  }
 }
 for(const j of state.jobs??[])if(!terminalJobs.has(j.status)||busyJobs.has(j.id))keep(j.id);
 for(const t of state.conversations??[])if(activeTurns.has(t.status)||t.setupPending)keep(t.id);
 for(const e of values(state.environmentEnrollments))if(!closedEnrollments.has(e.status))keep(e.id);
 for(const [key,c] of Object.entries(state.cardMessages??{}))if(busyCards.has(key)||c.revision!==c.deliveredRevision||(c.terminalMention&&!c.mentionDelivered)||c.retiredMessageIds?.length){
  keep(key.split(':')[1]);
 }
 for(const e of [...values(state.reportDeliveries),...values(state.websiteEvidenceDeliveries),...values(state.stickerDeliveries),...values(state.longInvestigationNotices)])if(!e.messageId&&!e.superseded) {keep(e.sourceJobId);keep(e.questionId);}
 return new Set(nodes.filter(x=>!retained.has(root(x.id))).map(x=>x.id));
}
// Select only. Never archive or otherwise rewrite conversations to expire a file.
export function exportCandidates(state,cutoff,{busyJobs,busyCards}={}){
 const eligible=expiredHistory(state,cutoff,{busyJobs,busyCards,exportCache:true});
 return new Set((state.jobs??[]).filter(j=>eligible.has(j.id)).map(j=>j.id));
}
function referencedPaths(state){
 const paths=new Set();
 visit(state,v=>{if(path.isAbsolute(v))paths.add(path.resolve(v));});
 return paths;
}

// Assigning a new filtered array to a lazy draft would serialize every retained
// record. Move only changed positions, in order, reusing the source branches.
function retainRows(rows,keep){
 let write=0;
 for(let read=0;read<rows.length;read++){
  const row=rows[read];
  if(!keep(row))continue;
  if(write!==read)rows[write]=row;
  write++;
 }
 const removed=rows.length-write;
 if(removed)rows.length=write;
 return removed;
}

export function pruneHistory(state,cutoff,options){
 const {removed,effects}=selectDraft(state,source=>{
  const removed=expiredHistory(source,cutoff,options),ids=[...removed],effects=[];
  for(const [key,value] of Object.entries(source.effects??{})){
   let matched=false;
   visit(value,id=>{if(removed.has(id))matched=true;});
   if(matched||ids.some(id=>key.includes(id))||old(value,cutoff))effects.push(key);
  }
  return {removed,effects};
 });
 const counts={};
 for(const key of ['jobs','conversations'])if(state[key])counts[key]=retainRows(state[key],x=>!removed.has(x.id));
 for(const key of ['questions','environmentEnrollments'])for(const [id] of Object.entries(state[key]??{}))if(removed.has(id)){delete state[key][id];counts[key]=(counts[key]??0)+1;}
 const keptJobs=new Set((state.jobs??[]).map(x=>x.id));
 const keptTurns=new Set((state.conversations??[]).map(x=>x.id));
 for(const [key,value] of Object.entries(state.processedMessages??{}))if(!keptJobs.has(value)&&!keptTurns.has(value))delete state.processedMessages[key];
 for(const [key,value] of Object.entries(state.cardMessages??{}))if(removed.has(key.split(':')[1])){delete state.cardMessages[key];counts.cards=(counts.cards??0)+1;}
 for(const collection of ['reportDeliveries','websiteEvidenceDeliveries','stickerDeliveries','longInvestigationNotices'])for(const [key,value] of Object.entries(state[collection]??{}))if(removed.has(value.sourceJobId)||removed.has(value.questionId))delete state[collection][key];
 for(const key of effects)delete state.effects[key];
 for(const [key,value] of Object.entries(state.controlReceipts??{}))if(old(value,cutoff)&&!keptJobs.has(value.jobId))delete state.controlReceipts[key];
 for(const key of ['adminAudit','cardCallbackAudit','cardActionPresentationFailures'])if(state[key])retainRows(state[key],x=>!old(x,cutoff));
 for(const [key,value] of Object.entries(state.runners??{}))if(old(value,cutoff)&&!(state.jobs??[]).some(j=>j.lease?.runnerId===key))delete state.runners[key];
 // Navigation to expired questions must not imply that their content can still be retrieved.
 for(const q of values(state.questions))if(removed.has(q.parentQuestionId))delete q.parentQuestionId;
 const keptIds=new Set([...keptJobs,...keptTurns,...Object.keys(state.questions??{}),...Object.keys(state.environmentEnrollments??{}),...(state.conversations??[]).map(t=>t.messageId).filter(Boolean)]);
 const paths=selectDraft(state,referencedPaths);
 return {counts,removed,keptIds,paths};
}
const select=(value,keys)=>Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
const jobRecordKeys=['id','questionId','missionId','stage','workflow','status','projectId','projectName','chatId','senderId','originProfile','agentProfile',
 'originMessageId','originChatType','sourceMessageId','replyToMessageId','visibility','createdAt','updatedAt','completedAt','sourceEnvironment','instruction','originalQuestion',
 'isMaintenanceTest','nextJobId','reportFiles'];
const resultRecordKeys=['outcome','summary','finalMessage','model','reasoningEffort','timing'];
const turnRecordKeys=['id','questionId','messageId','parentId','rootId','chatId','chatType','senderId','senderName','profile','projectId','role','visibility',
 'feishuThreadId','feishuRootId','sourceChatId','replyInThread',
 'directoryChannel','content','response','responseIds','feedbackMessageId','status','createdAt','updatedAt','completedAt','aiCompletedAt','timing','outcome','credentialSubmission','isMaintenanceTest'];
const turnDecisionKeys=['action','intent','reply','reason','jobId','sourceEnvironment','responseStyle','receptionIntent'];

function archivePlan(source,cutoff,{now=Date.now(),...options}){
 const eligible=expiredHistory(source,cutoff,{...options,archive:true});
 const state={...source},jobs=[],conversations=[],questions=[];
 const expiredRefs=new Set(),eligibleIds=new Set(),counts={jobs:0,conversations:0,questions:0};
 const archivedAt=new Date(now).toISOString();
 const archive=(key,record,fields,ref)=>{
  if(!eligible.has(record.id))return record;
  eligibleIds.add(record.id);
  if(ref)expiredRefs.add(ref+':'+record.id);
  if(record.archivedAt)return record;
  counts[key]++;
  return {...select(record,fields),archivedAt};
 };
 if(source.jobs)state.jobs=source.jobs.map((job,index)=>{
  const summary=archive('jobs',job,jobRecordKeys,'job');
  if(summary===job)return job;
  if(job.result){
   summary.result=select(job.result,resultRecordKeys);
   const progress=(job.events??[]).findLast(e=>e.type==='progress'&&e.activity);
   const toolCount=job.result.environmentEvidence?.toolCount??progress?.activity?.total;
   if(toolCount!=null)summary.result.environmentEvidence={toolCount};
  }
  // Keep the terminal time used by the dashboard without retaining execution traces.
  summary.events=(job.events??[]).filter(e=>['completed','failed','blocked','cancelled'].includes(e.type)).map(e=>select(e,['id','at','type']));
  jobs.push([index,summary]);
  return summary;
 });
 if(source.conversations)state.conversations=source.conversations.map((turn,index)=>{
  const summary=archive('conversations',turn,turnRecordKeys,'conversation');
  if(summary===turn)return turn;
  if(turn.decision)summary.decision=select(turn.decision,turnDecisionKeys);
  // The leaderboard distinguishes an attachment-only question from an empty message.
  if(turn.attachments?.length)summary.attachments=[{}];
  conversations.push([index,summary]);
  return summary;
 });
 if(source.questions)state.questions={...source.questions};
 for(const [key,q] of Object.entries(source.questions??{}))if(eligible.has(q.id)){
  eligibleIds.add(q.id);
  if(!q.archivedAt){
   state.questions[key]={...q,archivedAt};
   questions.push(key);
   counts.questions++;
  }
 }
 // Keep all paths referenced by the exact post-archive state, including paths
 // held outside jobs (e.g. receipts, cards, pending deliveries and sessions).
 return {jobs,conversations,questions,archivedAt,projection:{counts,expiredRefs,eligibleIds,paths:referencedPaths(state)}};
}

export function archiveHistory(state,cutoff,options={}){
 const plan=selectDraft(state,source=>archivePlan(source,cutoff,options));
 for(const [index,job] of plan.jobs)state.jobs[index]=job;
 for(const [index,turn] of plan.conversations)state.conversations[index]=turn;
 for(const key of plan.questions)state.questions[key].archivedAt=plan.archivedAt;
 return plan.projection;
}

const within=(root,p)=>p===root||p.startsWith(root+path.sep);
// Reject symlinks in every existing ancestor, not merely the leaf.
export async function realDirectory(directory){
 const resolved=path.resolve(directory);let current=path.parse(resolved).root;
 for(const part of resolved.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);try{const s=await lstat(current);if(!s.isDirectory()||s.isSymbolicLink())return false;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
 return true;
}
async function treeTime(file){
 const s=await lstat(file);if(s.isSymbolicLink())return Infinity;
 if(s.isFile())return s.mtimeMs;
 if(!s.isDirectory())return Infinity;
 let latest=s.mtimeMs;
 for(const name of await readdir(file)){
  // Never recursively delete a Git worktree with user changes or shared Git metadata.
  if(name==='.git'&&(await lstat(path.join(file,name))).isFile())return Infinity;
  latest=Math.max(latest,await treeTime(path.join(file,name)));
 }
 return latest;
}
export async function sweepArtifacts({root,cutoff,paths=new Set(),keptIds=new Set(),eligibleIds,pattern,manifest=false,depth=1}){
 if(!await realDirectory(root))return 0;
 let removed=0;
 for(const name of await readdir(root)){
  const full=path.join(root,name),s=await lstat(full);
  if(s.isSymbolicLink()||pattern&&!pattern.test(name)||eligibleIds&&!eligibleIds.has(name))continue;
  if(depth>1&&s.isDirectory()){removed+=await sweepArtifacts({root:full,cutoff,paths,keptIds,depth:depth-1});continue;}
  if([...paths].some(p=>within(full,p)||within(p,full))||[...keptIds].some(id=>name.includes(id)))continue;
  if(manifest){try{const m=JSON.parse(await readFile(path.join(full,'source-manifest.json'),'utf8'));if(m.policy!=='isolated-environment-source-v1'||path.resolve(m.workspace)!==path.join(full,'workspace'))continue;}catch{continue;}}
  if(s.mtimeMs>=cutoff||await treeTime(full)>=cutoff)continue;
  await rm(full,{recursive:true,force:true});removed++;
 }
 return removed;
}
