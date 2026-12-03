import {renewReadPlan} from './read-plan-renewal.js';

export function websiteTimeoutRecoveryPlan(config, job, result, now=Date.now(), activeFailures=[]) {
  const recovery=job.environmentAccess?.kind==='website'?{
    plan:job.environmentAccess,failures:activeFailures,sourceEnvironment:job.sourceEnvironment,revision:job.prd?.revision
  }:job.websiteTransientRead;
  const blocker=result?.investigation?.blocker;
  if(!recovery?.plan||job.environmentAccess&&job.environmentAccess!==recovery.plan||job.taskIntent!=='analysis'||!job.continuousInvestigation||
    recovery.plan.kind!=='website'||recovery.plan.projectId!==job.projectId||
    recovery.sourceEnvironment!==job.sourceEnvironment||recovery.revision!==job.prd?.revision||
    !['partial','blocked'].includes(result?.outcome)||blocker?.kind!=='unavailable')return null;
  const diagnostic=[blocker.evidence,blocker.needed].join(' ');
  const failure=recovery.failures.find(f=>{
    const path=f.path.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return new RegExp(path+'(?![\\w./%-])').test(diagnostic)&&new RegExp('\\b'+f.status+'\\b').test(diagnostic);
  });
  if(!failure)return null;
  try{
    const plan=renewReadPlan(config,recovery.plan,{projectId:job.projectId,
      profile:job.originProfile??job.agentProfile,senderId:job.senderId},now);
    delete plan.startedAt;
    return {plan,failure,scopeHash:recovery.plan.scopeHash,active:job.environmentAccess===recovery.plan};
  }catch{
    return null;
  }
}
