import {constants} from 'node:fs';
import {copyFile,mkdir,mkdtemp,rm,chmod} from 'node:fs/promises';
import path from 'node:path';
import {hashFile} from '../shared/file-digest.js';

const tokenPattern=/^[A-Za-z0-9_-]{8,128}$/;
const fileArgs=token=>['--type','file','--token',token];

export async function findReportCloudAudience(client, destination, chatId) {
 const {messageId,profile,privateRecipient}=destination;
 if(!profile)throw Error('缺少原任务助手身份');
 const origin=await client.getMessage(messageId,{profile});
 if(!origin||origin.deleted||!origin.chat_id||chatId&&origin.chat_id!==chatId)throw Error('无法核对原话题');
 if(privateRecipient){
  if(!/^ou_[A-Za-z0-9]+$/.test(privateRecipient))throw Error('私聊接收身份无法核对');
  return {type:'openid',id:privateRecipient};
 }
 if(!/^oc_[A-Za-z0-9]+$/.test(origin.chat_id))throw Error('无法核对原群身份');
 const chat=await client.chatInfo(origin.chat_id,{profile});
 if(chat.external!==false)throw Error('云空间导出链接只允许投递原内部群');
 return {type:'openchat',id:origin.chat_id};
}

export async function uploadReportCloud(run,cwd,part) {
 const dir=await mkdtemp(path.join(cwd,'download-report-'));
 const staged=path.join(dir,path.basename(part.name));
 try {
  await copyFile(part.file,staged,constants.COPYFILE_FICLONE|constants.COPYFILE_EXCL);
  await chmod(staged,0o600);
  if(await hashFile(staged)!==part.sha256)throw Error('云空间投递副本摘要不符');
  return (await run(['drive','+upload','--file',path.relative(cwd,staged),'--name',part.name],{
   timeoutMs:Math.max(120_000,60_000+Math.ceil(part.bytes/64_000)*1000)
  })).data;
 } finally {await rm(dir,{recursive:true,force:true});}
}

export async function shareReportCloud(run,upload,part,audience,checkCurrent=async()=>{}) {
 const token=upload?.file_token;
 if(!tokenPattern.test(token??'')||Number(upload.size)!==part.bytes||upload.file_name!==part.name)throw Error('云空间文件名或字节数与已核验文件不符');
 const url=new URL(upload.url);
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||
    !/^[a-z0-9-]+\.(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)||url.pathname!=='/file/'+token)throw Error('云空间下载地址无法核对');
 const args=fileArgs(token);
 const list=async()=> {
  const items=(await run(['drive','+member-list',...args])).data?.items;
  if(!Array.isArray(items))throw Error('无法读取云空间协作者');
  return items;
 };
 const isAudience=item=>item.member_type===audience.type&&item.member_id===audience.id;
 const isOwner=item=>item.member_type==='appid'&&item.perm==='full_access';
 const automatic=upload.permission_grant?.user_open_id;
 await checkCurrent();
 await run(['drive','permission.public','patch',...args,'--data',JSON.stringify({external_access:false,link_share_entity:'closed',security_entity:'anyone_can_view'}),'--yes']);
 const settings=(await run(['api','GET','/open-apis/drive/v2/permissions/'+token+'/public','--params',JSON.stringify({type:'file'})])).data?.permission_public;
 if(settings?.link_share_entity!=='closed'||settings.external_access_entity!=='closed'||settings.security_entity!=='anyone_can_view')throw Error('下载范围或禁止外部分享的设置未生效');
 const members=await list();
 if(members.some(item=>!isOwner(item)&&!isAudience(item)&&!(automatic&&item.member_type==='openid'&&item.member_id===automatic)))throw Error('云空间存在其他协作者');
 if(members.some(item=>!isAudience(item)&&item.member_type==='openid'&&item.member_id===automatic))
  await run(['drive','+member-remove',...args,'--member-type','openid','--member-id',automatic,'--yes']);
 await checkCurrent();
 if(!members.some(item=>isAudience(item)&&item.perm==='view'))
  await run(['drive','+member-add',...args,'--member-type',audience.type,'--member-id',audience.id,'--perm','view','--yes']);
 const confirmed=await list();
 if(!confirmed.some(item=>isAudience(item)&&item.perm==='view')||confirmed.some(item=>!isOwner(item)&&!(isAudience(item)&&item.perm==='view')))throw Error('云空间协作者与原接收范围不符');
 return url.href;
}
