import {sourceRuntimeTier} from './source-environments.js';

// Feishu application identities are never open_ids. Preserve that distinction
// through queued work, restarts, follow-up environment reads and presentation.
export const appId = value => typeof value==='string' && /^cli_[a-zA-Z0-9]+$/.test(value);
export const applicationActor = record => Boolean(record?.botInquiry || appId(record?.senderId));

export function appReadAllowed(projects, job, entry, query) {
  if (!applicationActor(job)) return true;
  if (!appId(job.senderId) || job.taskIntent!=='analysis' || !job.questionId ||
      job.originChatType!=='group' || job.visibility==='requester' || job.prd ||
      job.projectId!==entry?.projectId || !job.originProfile || !job.sourceEnvironment ||
      projects.retiredChatIds?.includes(job.chatId) ||
      projects.chatProfileProjectMap?.[job.chatId]?.[job.originProfile]!==job.projectId ||
      entry.membersRead!==true || query?.mode!=='investigate') return false;
  const project=projects.projects?.[job.projectId];
  if (!project || !Object.hasOwn(project.analysisEnvironments??{},job.sourceEnvironment)) return false;
  try { return job.botInquiry?.tiers?.includes(entry.tier)===true && sourceRuntimeTier(project,job.sourceEnvironment)===entry.tier; }
  catch { return false; }
}
