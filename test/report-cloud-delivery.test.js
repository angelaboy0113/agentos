import test from 'node:test';
import assert from 'node:assert/strict';
import {findReportCloudAudience,shareReportCloud} from '../src/control-plane/report-cloud-delivery.js';

const upload={file_token:'file_token_1',file_name:'业务清单.csv',size:30_000_000,url:'https://tenant.feishu.cn/file/file_token_1',
 permission_grant:{user_open_id:'ou_platform'}};
const part={name:upload.file_name,bytes:upload.size};
const audience={type:'openchat',id:'oc_original'};
const owner={member_type:'appid',member_id:'cli_owner',perm:'full_access'};

function fixture({closed=true,other=false}={}){
 let shares=0;
 let members=[owner,{member_type:'openid',member_id:'ou_platform',perm:'full_access'},...(other?[{member_type:'openid',member_id:'ou_other',perm:'view'}]:[])];
 const run=async args=>{
  if(args[0]==='api')return {data:{permission_public:{link_share_entity:closed?'closed':'tenant_readable',external_access_entity:'closed',security_entity:'anyone_can_view'}}};
  if(args[1]==='+member-list')return {data:{items:members}};
  if(args[1]==='+member-remove')members=members.filter(item=>item.member_id!=='ou_platform');
  if(args[1]==='+member-add'){shares++;members=[...members,{member_type:audience.type,member_id:audience.id,perm:'view'}];}
  return {data:{}};
 };
 return {run,shares:()=>shares};
}

test('large report link is restricted to the original audience and reuses the same permission on retry',async()=>{
 const f=fixture();
 for(let n=0;n<2;n++)assert.equal(await shareReportCloud(f.run,upload,part,audience),upload.url);
 assert.equal(f.shares(),1);
});

test('large report link stops before granting access on an open link, unexpected member or stale card',async()=>{
 for(const caseOptions of [{closed:false},{other:true},{}]){
  const f=fixture(caseOptions);
  const check=async()=>{if(!Object.keys(caseOptions).length)throw Error('stale');};
  await assert.rejects(shareReportCloud(f.run,upload,part,audience,check));
  assert.equal(f.shares(),0);
 }
});

test('cloud delivery verifies the original destination and rejects external or mismatched chats',async()=>{
 const client={getMessage:async()=>({chat_id:'oc_original'}),chatInfo:async()=>({external:false})};
 const destination={profile:'test-app',messageId:'om_original'};
 assert.deepEqual(await findReportCloudAudience(client,destination,'oc_original'),audience);
 await assert.rejects(findReportCloudAudience(client,destination,'oc_other'));
 client.chatInfo=async()=>({external:true});
 await assert.rejects(findReportCloudAudience(client,destination,'oc_original'));
});
