import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {ReportDatasets} from '../src/runner/report-datasets.js';
import {ReportDelivery} from '../src/control-plane/report-delivery.js';
test('report outbox sends only complete accepted question artifacts, retries delivery, freezes profile and survives restart',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'agentos-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const d=new ReportDatasets({maxRows:10,directory:path.join(root,'exports','JOB-a')});
 const data=await d.collect({sql:'x',columns:['id','amount'],params:[]},async()=>[[{id:'1',amount:'0.1'}]]);
 const report=await d.compose({sources:[{name:'s1',datasetRef:data.datasetRef,keyColumn:'id'}],columns:[{label:'客户',value:{op:'key'}},{label:'金额',value:{op:'field',source:'s1',column:'amount'}}]});
 const final=await d.finalize({datasetRef:report.datasetRef,requirement:'逐客户金额清单',expectedColumns:report.columns,scopeEvidence:'完整客户取数范围',populationRef:data.datasetRef,populationKey:'id',columnRules:report.columns.map(label=>({label,definition:'客户或金额字段',evidence:'字段业务说明'})),checks:[]});
 const source={id:'JOB-a',questionId:'q',reportFiles:[{...final.exportFile,questionGeneration:1}]};
 const job={id:'JOB-b',questionId:'q',status:'running',result:{outcome:'ready'}};
 const state={jobs:[source,job],questions:{q:{messageId:'om-root',profile:'owner',generation:1,replyInThread:true}}};
 const store={read:async()=>structuredClone(state),transact:async fn=>fn(state)};
 let failed=true;const calls=[];const feishu={replyFile:async(message,file,options)=>{calls.push({message,file,options});if(failed)throw new Error('offline');return {data:{message_id:'om-report'}};}};
 const context={store,feishu,config:{dataDir:root}},service=new ReportDelivery(context);
 await service.enqueue(job);assert.equal(calls.length,0);
 job.status='completed';job.result.outcome='partial';await service.enqueue(job);assert.equal(calls.length,0);
 job.result.outcome='ready';await service.enqueue(job);assert.equal(calls.length,1);const [key]=Object.keys(state.reportDeliveries);assert.equal(state.reportDeliveries[key].failures,1);
 assert.equal(calls[0].message,'om-root');assert.equal(calls[0].options.profile,'owner');assert.equal(calls[0].options.replyInThread,true);
 await service.close();state.reportDeliveries[key].retryAt=0;failed=false;state.questions.q.profile='changed';
 const restarted=new ReportDelivery(context);await restarted.retry();assert.equal(calls.length,2);assert.equal(calls[1].options.profile,'owner');assert.equal(calls[0].options.idempotencyKey,calls[1].options.idempotencyKey);await restarted.retry();assert.equal(calls.length,2);assert.equal(state.reportDeliveries[key].messageId,'om-report');await restarted.close();
});
test('old question generations are never sent as the latest report',async()=>{
 const job={id:'j',questionId:'q',status:'completed',result:{outcome:'ready'},reportFiles:[{id:'old',questionGeneration:1}]};
 const state={jobs:[job],questions:{q:{messageId:'root',profile:'owner',generation:2}}};let sent=0;
 const service=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},feishu:{replyFile:async()=>{sent++;}},config:{dataDir:'/unused'}});
 await service.enqueue(job);assert.equal(sent,0);assert.equal(Object.keys(state.reportDeliveries??{}).length,0);await service.close();
});
test('intermediate jobs cannot send and recovery enqueues only the latest completed question job',async()=>{
 const source={id:'source',questionId:'q',status:'completed',nextJobId:'last',result:{outcome:'ready'},reportFiles:[{id:'report',verificationHash:'a'.repeat(64),questionGeneration:1}]};
 const last={id:'last',questionId:'q',status:'running',result:{outcome:'ready'}};
 const state={jobs:[source,last],questions:{q:{id:'q',messageId:'root',generation:1,profile:'owner'}}};
 const store={read:async()=>structuredClone(state),transact:async f=>f(state)};
 const service=new ReportDelivery({store,config:{dataDir:'/unused'},feishu:{}});
 await service.enqueue(source);await service.recover();assert.equal(Object.keys(state.reportDeliveries??{}).length,0);
 last.status='completed';await service.recover();assert.equal(Object.keys(state.reportDeliveries??{}).length,1);
 await service.close();
});
test('CLI report reply uses a confined relative file and the original bot profile',async t=>{
 const {writeFile,readFile}=await import('node:fs/promises');const {LarkCliFeishuClient}=await import('../src/control-plane/lark-cli.js');
 const root=await mkdtemp(path.join(os.tmpdir(),'agentos-file-cli-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const entry=path.join(root,'fake-cli.cjs'),file=path.join(root,'report-example.csv');await writeFile(file,'private-csv');
 await writeFile(entry,`const fs=require('fs');const args=process.argv.slice(2);const p=args[args.indexOf('--file')+1];process.stdout.write(JSON.stringify({ok:true,data:{message_id:'sent',args,content:fs.readFileSync(p,'utf8')}}));`);
 const client=new LarkCliFeishuClient({dataDir:root,cliEntry:entry});const result=await client.replyFile('om-original',file,{profile:'owner',replyInThread:true,idempotencyKey:'stable-key'});
 assert.equal(result.ok,true);assert.equal(result.data.content,'private-csv');assert.ok(result.data.args.includes('owner'));assert.ok(result.data.args.includes('--reply-in-thread'));const relative=result.data.args[result.data.args.indexOf('--file')+1];assert.match(relative,/^reports\/send-[^/]+\/report-example\.csv$/);await assert.rejects(readFile(path.join(root,'lark-cli',relative)),{code:'ENOENT'});
});
test('only the newest finalized report is queued; intermediate drafts and historical unverified files remain local',async()=>{
 const proof='a'.repeat(64),files=[{id:'draft',questionGeneration:1},{id:'verified-old',verificationHash:proof,questionGeneration:1},{id:'verified-new',verificationHash:proof,questionGeneration:1}];
 const job={id:'j',questionId:'q',status:'completed',result:{outcome:'ready'},reportFiles:files};
 const state={jobs:[job],questions:{q:{messageId:'root',generation:1}},reportDeliveries:{older:{questionId:'q',questionGeneration:1,item:{id:'verified-old'}}}};
 const service=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},config:{dataDir:'/unused'},feishu:{}});
 await service.enqueue(job);assert.equal(state.reportDeliveries.older.superseded,true);assert.deepEqual(Object.values(state.reportDeliveries).filter(x=>!x.superseded).map(x=>x.item.id),['verified-new']);await service.close();
});
test('an old pending delivery without a verification receipt is retired without sending or querying',async()=>{
 const state={jobs:[],reportDeliveries:{old:{sourceJobId:'old-job',item:{id:'old'},destination:{messageId:'old'},retryAt:0}}};let sent=0;
 const service=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},config:{dataDir:'/unused'},feishu:{replyFile:async()=>sent++}});
 await service.retry();assert.equal(sent,0);assert.equal(state.reportDeliveries.old.superseded,true);await service.close();
});
test('new lifecycle sends accepted versions only and retires a queued version when a material issue is recorded',async()=>{
 const item={id:'verified',verificationHash:'a'.repeat(64),questionGeneration:1},job={id:'j',questionId:'q',status:'completed',result:{outcome:'ready'},reportFiles:[item],reportReviews:{verified:{status:'awaiting_review',verificationHash:item.verificationHash}}};
 const state={jobs:[job],questions:{q:{generation:1,messageId:'root'}}},store={read:async()=>structuredClone(state),transact:async f=>f(state)};
 const service=new ReportDelivery({store,config:{dataDir:'/unused'},feishu:{}});await service.enqueue(job);assert.equal(Object.keys(state.reportDeliveries??{}).length,0);
 job.reportReviews.verified.status='accepted';await service.enqueue(job);assert.equal(Object.keys(state.reportDeliveries).length,1);
 job.reportReviews.verified.status='revision_required';service.context.feishu.replyFile=async()=>assert.fail('invalidated version must not send');await service.retry();assert.equal(Object.values(state.reportDeliveries)[0].superseded,true);await service.close();
});
test('a later review preserves the original file location when accepted report metadata is inherited',async()=>{
 const item={id:'verified',verificationHash:'a'.repeat(64),questionGeneration:1,sourceJobId:'origin'},source={id:'origin',questionId:'q',reportFiles:[item],reportReviews:{verified:{status:'awaiting_review',verificationHash:item.verificationHash}}},reviewer={...source,id:'reviewer',status:'completed',result:{outcome:'ready'},reportReviews:{verified:{status:'accepted',verificationHash:item.verificationHash}}};
 const state={jobs:[source,reviewer],questions:{q:{generation:1,messageId:'root'}}};const service=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},config:{dataDir:'/unused'},feishu:{}});
 await service.enqueue(reviewer);assert.equal(Object.values(state.reportDeliveries)[0].sourceJobId,'origin');await service.close();
});
test('private report outbox preserves private recipient through retry and never sends a public attachment',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'agentos-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const d=new ReportDatasets({maxRows:10,directory:path.join(root,'exports','JOB-a')});
 const data=await d.collect({sql:'x',columns:['id','amount'],params:[]},async()=>[[{id:'1',amount:'0.1'}]]);
 const report=await d.compose({sources:[{name:'s1',datasetRef:data.datasetRef,keyColumn:'id'}],columns:[{label:'客户',value:{op:'key'}},{label:'金额',value:{op:'field',source:'s1',column:'amount'}}]});
 const final=await d.finalize({datasetRef:report.datasetRef,requirement:'逐客户金额清单',expectedColumns:report.columns,scopeEvidence:'完整客户取数范围',populationRef:data.datasetRef,populationKey:'id',columnRules:report.columns.map(label=>({label,definition:'客户或金额字段',evidence:'字段业务说明'})),checks:[]});
 const source={id:'JOB-a',questionId:'q',reportFiles:[{...final.exportFile,questionGeneration:1}]};
 const job={id:'JOB-b',questionId:'q',status:'running',result:{outcome:'ready'}};
 const state={jobs:[source,job],questions:{q:{messageId:'om-root',profile:'owner',generation:1,replyInThread:true,visibility:'requester',senderId:'ou_asker'}}};
 const store={read:async()=>structuredClone(state),transact:async fn=>fn(state)};
 let failed=true;const calls=[];const feishu={replyFile:async(message,file,options)=>{calls.push({message,file,options});if(failed)throw new Error('offline');return {data:{message_id:'om-report'}};}};
 const context={store,feishu,config:{dataDir:root}},service=new ReportDelivery(context);
 await service.enqueue(job);assert.equal(calls.length,0);
 job.status='completed';job.result.outcome='partial';await service.enqueue(job);assert.equal(calls.length,0);
 job.result.outcome='ready';await service.enqueue(job);assert.equal(calls.length,1);const [key]=Object.keys(state.reportDeliveries);assert.equal(state.reportDeliveries[key].failures,1);
 assert.equal(calls[0].options.privateRecipient,'ou_asker');assert.equal(calls[0].message,'om-root');assert.equal(calls[0].options.profile,'owner');assert.equal(calls[0].options.replyInThread,true);
 await service.close();state.reportDeliveries[key].retryAt=0;failed=false;state.questions.q.profile='changed';
 const restarted=new ReportDelivery(context);await restarted.retry();assert.equal(calls.length,2);assert.equal(calls[1].options.privateRecipient,'ou_asker');assert.equal(calls[1].options.profile,'owner');assert.equal(calls[0].options.idempotencyKey,calls[1].options.idempotencyKey);await restarted.retry();assert.equal(calls.length,2);assert.equal(state.reportDeliveries[key].messageId,'om-report');await restarted.close();
});

test('explicit accepted report set queues one package recording every reviewed component',async()=>{
 const files=['main','supplement'].map((id,i)=>({id,verificationHash:String(i+1).repeat(64),questionGeneration:1}));
 const job={id:'j',questionId:'q',status:'completed',result:{outcome:'ready'},reportFiles:files,reportReviews:Object.fromEntries(files.map(f=>[f.id,{status:'accepted',verificationHash:f.verificationHash}])),reportDeliverySet:{files:files.map(f=>({fileId:f.id,verificationHash:f.verificationHash}))}};
 const state={jobs:[job],questions:{q:{generation:1,messageId:'root'}}};const svc=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},config:{dataDir:'/unused'},feishu:{}});
 await svc.enqueue(job);await svc.enqueue(job);assert.equal(Object.keys(state.reportDeliveries).length,1);const [entry]=Object.values(state.reportDeliveries);assert.deepEqual(entry.items.map(e=>e.item.id),['main','supplement']);assert.ok(!entry.superseded);
 await svc.close();
});

test('explicitly separate files require an affirmative current request',async()=>{
 const files=['main','detail'].map((id,i)=>({id,verificationHash:String(i+1).repeat(64),questionGeneration:1}));
 for(const [text,expected] of [['每张表单独发送为独立附件',2],['不要拆成两个附件，汇总和明细分别作为工作表',1],['统计和明细分开导出，放同一个工作簿',1],['两张表各单独发一个 CSV 文件',2],['Send these two tables as separate files',2],['Make one workbook with separate sheets',1],['汇总和明细都给我',1]]){
  const job={id:'j',questionId:'q',status:'completed',result:{outcome:'ready'},reportFiles:files,reportReviews:Object.fromEntries(files.map(f=>[f.id,{status:'accepted',verificationHash:f.verificationHash}])),reportDeliverySet:{files:files.map(f=>({fileId:f.id,verificationHash:f.verificationHash}))}};
  const state={jobs:[job],questions:{q:{generation:1,messageId:'root',latestTurnId:'latest'}},conversations:[{id:'latest',content:text}]};
  const svc=new ReportDelivery({store:{read:async()=>structuredClone(state),transact:async f=>f(state)},config:{dataDir:'/unused'},feishu:{}});
  await svc.enqueue(job);assert.equal(Object.keys(state.reportDeliveries).length,expected,text);await svc.close();
 }
});

test('a definite attachment size rejection switches to the same named verified file link and persists the route',async t=>{
 const {writeFile,mkdir}=await import('node:fs/promises');
 const {createHash}=await import('node:crypto');
 const root=await mkdtemp(path.join(os.tmpdir(),'agentos-report-link-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const job={id:'JOB-link',questionId:'q',status:'completed',currentQuestion:'这个文件名能不能改一下，是南区事业部12月。',result:{outcome:'ready'}};
 const dir=path.join(root,'exports',job.id);await mkdir(dir,{recursive:true});
 const id='report-00000000-0000-4000-8000-000000000001',filename=id+'.csv';
 const digest=value=>createHash('sha256').update(value).digest('hex');
 const bytes=Buffer.from('"编号"\r\n"1"\r\n');
 const item={id,filename,bytes:bytes.length,sha256:digest(bytes),rowCount:1,complete:true,questionGeneration:1};
 const body=JSON.stringify({version:1,status:'verified',file:{...item,title:'南区事业部12月新增订单明细.csv'},coverage:{rowCount:1}});
 item.verificationHash=digest(body);job.reportFiles=[item];
 await writeFile(path.join(dir,filename),bytes);
 await writeFile(path.join(dir,id+'.verification.json'),body);
 const state={jobs:[job],questions:{q:{messageId:'root',profile:'bot',chatId:'oc_group',generation:1,replyInThread:true}}};
 const calls=[],store={read:async()=>structuredClone(state),transact:async fn=>fn(state)};
 let failLink=true,attachmentError=Error('timed out');
 const feishu={
  replyFile:async(_root,file,opts)=>{calls.push(['attachment',path.basename(file),opts.idempotencyKey]);throw attachmentError;},
  reportCloudAudience:async()=>({type:'openchat',id:'oc_group'}),
  uploadReportLink:async part=>{calls.push(['upload',part.name,part.sha256]);return {token:'test'};},
  shareReportLink:async(_upload,_part,opts)=>{await opts.checkCurrent();return 'https://example.invalid/file';},
  replyReportLink:async(_root,text,opts)=>{calls.push(['link',text,opts.idempotencyKey]);if(failLink)throw Error('offline');return {data:{message_id:'link-message'}};}
 };
 const context={store,config:{dataDir:root},feishu};
 const first=new ReportDelivery(context);
 await first.enqueue(job);
 const entry=Object.values(state.reportDeliveries)[0],name='南区事业部12月新增订单明细.csv';
 assert.equal(calls.length,1);assert.equal(calls[0][1],name);assert(!entry.attachmentSizeRejected);
 attachmentError=Object.assign(Error('payload too large'),{code:'DELIVERY_ATTACHMENT_TOO_LARGE'});
 entry.retryAt=0;await first.retry();await first.close();
 assert.deepEqual(calls.map(x=>x[0]),['attachment','attachment','upload','link']);assert(entry.attachmentSizeRejected);
 assert.equal(calls[2][1],name);assert.equal(calls[2][2],item.sha256);
 failLink=false;entry.retryAt=0;
 const restarted=new ReportDelivery(context);await restarted.retry();await restarted.close();
 assert.deepEqual(calls.map(x=>x[0]),['attachment','attachment','upload','link','link']);
 assert.equal(calls[3][2],calls[4][2]);assert.notEqual(calls[1][2],calls[3][2]);
 assert.equal(entry.messageId,'link-message');assert.equal(entry.parts[0].name,name);
});
