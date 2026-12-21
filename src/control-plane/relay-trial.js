import {lstat,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import {digest,printable,safeReplyText} from './relay-policy.js';
import {cardText,encodeCard} from './relay-card.js';

export const trialFile='group-relay-trial.local.json';
const instant=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  &&new Date(value).toISOString()===value?Date.parse(value):NaN;

export function parseTrial(policy,raw){
  const {scope,chatId,appId}=policy;
  const start=instant(raw?.startsAt),end=instant(raw?.endsAt);
  if(raw?.enabled===false)return null;
  if(!policy.enabled||raw?.enabled!==true||raw.mode!=='group-trial'||raw.scope!==scope||
    raw.chatId!==chatId||raw.appId!==appId||!(start>=Date.parse(policy.since)&&end>start)||
    Object.keys(raw).some(k=>!['mode','scope','chatId','appId','enabled','startsAt','endsAt'].includes(k)))
    throw Error('Invalid group trial binding');
  return {start,end,id:digest(['group-trial',scope,start,end])};
}
export async function readTrial(runtime,policy){
  const file=path.join(await realpath(runtime),trialFile);
  const stat=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(!stat)return null;
  if(!stat.isFile()||stat.nlink!==1||stat.size>4096||process.platform!=='win32'&&
    ((stat.mode&0o077)||stat.uid!==process.getuid()))throw Error('Unsafe group trial file');
  return parseTrial(policy,JSON.parse(await readFile(file,'utf8')));
}

export const during=(trial,at)=>!!trial&&at>=trial.start&&(trial.permanent===true&&trial.end===undefined||at<trial.end);
export const publicScope=scope=>!!scope&&['guide','shared','incident'].includes(scope.kind)&&
  !scope.image&&!scope.cases?.length&&!(scope.kind==='guide'&&scope.individual)&&!!scope.environment;

export function safeGroupAnswer(answer){
  return answer?.complete===true&&!!answer.bindings?.length&&safeReplyText(answer.text)&&
    (answer.card===undefined||cardText(answer.card)===answer.text);
}
export function groupText(members,answer,live=false){
  if(answer?.groupApproved!==true||!safeGroupAnswer(answer))throw Error('Group answer not approved');
  if(live&&!answer.card)throw Error('A live reply requires a verified card');
  if(answer.card)return encodeCard(members,answer.card,live?'feedback':'');
  const authors=[...new Set(members.map(m=>m.author))];
  if(!authors.length||authors.length>20||authors.some(id=>!/^ou_[a-zA-Z0-9]+$/.test(id)))
    throw Error('Invalid group participants');
  return authors.map(id=>'<at user_id="'+id+'"></at>').join(' ')+'\n\n'+printable(answer.text);
}
export function trialSummary(stats){
  const unresolved=stats.replies-stats.verified;
  return ['【答疑试运行结束】已停止群回复，恢复仅向你私聊预览。',
    '本次共接收 '+stats.accepted+' 条提问，合并 '+stats.joined+' 条。群内回复 '+stats.replies+' 条，提及 '+stats.mentions+' 人次，私聊预览 '+stats.previews+' 条。',
    '已回读核对 '+stats.verified+' 条群回复，回读未确认 '+unresolved+' 条，暂停重发 '+stats.held+' 条。',
    '统计截至试运行结束，仅反映投递情况。答复是否解决了问题，仍需结合群内反馈判断。'].join('\n');
}
