import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {WebsiteBrowser} from '../src/control-plane/website-browser.js';
import {SharedChromeBrowser} from '../src/control-plane/shared-chrome-browser.js';
import {validateBrowserTool} from '../src/shared/browser-tool-input.js';
import {websiteTools} from '../src/runner/environment-job.js';
import {controlMetadata,controlMetadataBatch} from '../src/shared/website-controls.js';
const html=`<style>.extra{display:none}.custom{cursor:pointer}</style><h1>Warehouse filters</h1><form><input placeholder="Visible query"><div id="extra" class="extra"><input placeholder="Optional query"></div><button type="button" onclick="this.textContent='收起'">展开全部</button><button type="button" aria-expanded="false" onclick="document.querySelector('#extra').style.display='block';this.textContent='收起筛选 ⌃';this.setAttribute('aria-expanded','true')">展开筛选（还有13项）⌄</button><div class="custom" onclick="this.setAttribute('aria-expanded','true')">展开全部</div><span class="custom" onclick="this.textContent='收起筛选'">展开筛选（还有2项）</span><p>展开全部</p><div>展开全部<p>删除</p></div><button type="button">展开全部并删除</button><input hidden type="password" value="private-fixture-password"><input name="api_token" value="private-fixture-token"></form>`;
test('isolated row menu hover reveals read-only actions without authorizing unknown clicks',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'hover-')),server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end('<style>.options{display:none}.el-dropdown:hover .options{display:block}</style><h1>Users</h1><div class="el-dropdown" style="width:100px;height:50px">更多菜单<div class="options"><button>查看</button><button>删除</button></div></div>');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const b=new WebsiteBrowser(dir,{launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP hover.test 127.0.0.1']})}),e={projectId:'people',tier:'prd',baseUrl:`http://hover.test:${server.address().port}/`},job={id:'hover-a'};
 t.after(async()=>{await b.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});let s=await b.run(job,e,'connection');const menu=s.controls.find(c=>c.kind==='menu-trigger');assert.ok(menu);await assert.rejects(b.run(job,e,'browser_click',{ref:menu.ref}),e=>e.code==='BROWSER_CONTROL_TYPE');s=await b.run(job,e,'browser_hover',{ref:menu.ref});assert.ok(s.controls.some(c=>c.label==='查看'));assert.ok(!s.controls.some(c=>c.label==='删除'));
 const latestMenu=s.controls.find(c=>c.kind==='menu-trigger');await assert.rejects(b.run(job,e,'browser_key',{ref:latestMenu.ref,key:'Enter'}),e=>e.code==='BROWSER_CONTROL_TYPE');
 const currentHandle=b.pages.get(job.id).refs.get(latestMenu.ref).el;
 currentHandle.hover=async()=>{throw Object.assign(new Error('Hover action timed out'),{name:'TimeoutError'});};
 await assert.rejects(b.run(job,e,'browser_hover',{ref:latestMenu.ref}),e=>e.code==='BROWSER_OPERATION_TIMEOUT');
 const refreshed=await b.run(job,e,'browser_snapshot');
 assert.ok(refreshed.controls.some(c=>c.kind==='menu-trigger'));
 const handles=await pageHandles(b.pages.get(job.id).page),individual=[];for(const el of handles)individual.push(await el.evaluate(controlMetadata));
 assert.deepEqual(await b.pages.get(job.id).page.evaluate(controlMetadataBatch,{elements:handles}),individual);for(const el of handles)await el.dispose();
 const page=b.pages.get(job.id).page;await page.goto('about:blank');const diag=await b.run(job,e,'browser_diagnostics');assert.equal(diag.readOnly,true);assert.equal(page.url(),'about:blank');
});
const pageHandles=page=>page.locator('div,button').elementHandles();
for(const linked of [true,false])test(`icon-only row links (${linked?'accessible link':'observed portal'}) require a visible tooltip; mutations stay blocked`,async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'row-tooltip-'));
 let html='<style>a{display:inline-block;width:25px;height:25px}</style><table><tr data-row-key="one"><td>Example</td><td>启用</td><td><a id="view" onmouseenter="document.getElementById(\'vt\').hidden=false" onclick="document.getElementById(\'detail\').hidden=false"><span aria-describedby="vt"><svg width="25" height="25"><rect width="25" height="25"/></svg></span></a><a id="write" onmouseenter="document.getElementById(\'wt\').hidden=false"><span aria-describedby="wt"><svg width="25" height="25"><rect width="25" height="25"/></svg></span></a></td></tr></table><div id="vt" role="tooltip" hidden>查看</div><div id="wt" role="tooltip" hidden>删除</div><div id="detail" hidden>Verified detail</div>';
 if(!linked)html=html.replaceAll(/ aria-describedby="[^"]+"/g,'');
 const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(html);});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const b=new WebsiteBrowser(dir,{launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP tooltip.test 127.0.0.1']})}),e={projectId:'icons',tier:'prd',baseUrl:`http://tooltip.test:${server.address().port}/`},job={id:'icon-a'};
 t.after(async()=>{await b.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 let s=await b.run(job,e,'connection');let icons=s.controls.filter(c=>c.kind==='label-trigger');assert.equal(icons.length,2);await assert.rejects(b.run(job,e,'browser_click',{ref:icons[0].ref}),err=>err.code==='BROWSER_CONTROL_TYPE');
 s=await b.run(job,e,'browser_hover',{ref:icons[0].ref});assert.ok(s.controls.some(c=>c.label==='查看'));assert.equal(s.controls.filter(c=>c.kind==='label-trigger').length,1,'another visible tooltip cannot authorize the other icon');
 const write=s.controls.find(c=>c.kind==='label-trigger');s=await b.run(job,e,'browser_hover',{ref:write.ref});assert.ok(!s.controls.some(c=>c.label==='删除'));if(linked){const view=s.controls.find(c=>c.label==='查看'),page=b.pages.get(job.id).page;await page.locator('#vt').evaluate(el=>el.textContent='编辑');await assert.rejects(b.run(job,e,'browser_click',{ref:view.ref}),err=>err.code==='BROWSER_CONTROL_CHANGED'||/改变业务/.test(err.message));await page.locator('#vt').evaluate(el=>el.textContent='查看');s=await b.run(job,e,'browser_snapshot');s=await b.run(job,e,'browser_click',{ref:s.controls.find(c=>c.label==='查看').ref});assert.match(s.pageText,/Verified detail/);}else assert.ok(!s.controls.some(c=>c.label==='查看'),'ambiguous simultaneous portals stay inspect-only');
});
test('row status text is data; context menu exposes view but never enables real mutation buttons',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'row-menu-'));
 const html='<table><tr data-row-key="one" oncontextmenu="event.preventDefault();document.getElementById(\'menu\').hidden=false"><td>Example</td><td>启用</td></tr></table><div id="menu" hidden><button onclick="document.getElementById(\'detail\').hidden=false">查看</button><button>删除</button><button>启用</button></div><div id="detail" hidden>Verified detail</div>';
 const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(html);});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const b=new WebsiteBrowser(dir,{launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP rows.test 127.0.0.1']})}),e={projectId:'rows',tier:'prd',baseUrl:`http://rows.test:${server.address().port}/`},job={id:'row-a'};
 t.after(async()=>{await b.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 let s=await b.run(job,e,'connection');const row=s.controls.find(c=>c.kind==='row');assert.ok(row);assert.match(row.label,/启用/);
 s=await b.run(job,e,'browser_context_menu',{ref:row.ref});assert.ok(s.controls.some(c=>c.label==='查看'));assert.ok(!s.controls.some(c=>['删除','启用'].includes(c.label)));
 const view=s.controls.find(c=>c.label==='查看');await assert.rejects(b.run(job,e,'browser_context_menu',{ref:view.ref}),err=>err.code==='BROWSER_CONTROL_TYPE');s=await b.run(job,e,'browser_click',{ref:view.ref});assert.match(s.pageText,/Verified detail/);
 validateBrowserTool('browser_context_menu',{ref:'current'});assert.throws(()=>validateBrowserTool('browser_context_menu',{ref:'current',button:'left'}));
});
for(const backend of ['isolated','shared'])test(`${backend}: dynamic and custom expansion controls, before/after inspection and safe stale refs`,async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'expansion-'));const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(html);});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP expansion.test 127.0.0.1']})};const e={projectId:'warehouse',tier:'prd',baseUrl:`http://expansion.test:${server.address().port}/`},job={id:'expand-a'};let context,page;
 const b=backend==='isolated'?new WebsiteBrowser(dir,driver):new SharedChromeBrowser(async()=>true,async q=>{if(q.operation==='find')return {tabId:'1',windowId:'1'};return JSON.parse(await page.evaluate(q.script));},async()=>{});
 if(backend==='shared'){context=await driver.launchPersistentContext(dir,{args:[]});page=await context.newPage();await page.goto(e.baseUrl);}
 t.after(async()=>{await b.close();await context?.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});let s=await b.run(job,e,'connection');if(backend==='isolated')page=b.pages.get(job.id).page;
 assert.equal(s.controls.filter(c=>c.label==='展开全部').length,2);assert.ok(s.controls.some(c=>c.label==='展开筛选（还有13项）⌄'));assert.equal(s.controls.some(c=>/删除/.test(c.label)),false);
 const expanded=s.controls.find(c=>c.label==='展开筛选（还有13项）⌄');const before=await b.run(job,e,'browser_inspect',{ref:expanded.ref});assert.deepEqual(before.scopeFields,{total:2,visible:1});assert.doesNotMatch(JSON.stringify(before),/private-fixture|api_token/);assert.equal(before.chain[0].expanded,'false');
 s=await b.run(job,e,'browser_click',{ref:expanded.ref});const after=await b.run(job,e,'browser_inspect',{ref:s.controls.find(c=>c.label==='收起筛选 ⌃').ref});assert.deepEqual(after.scopeFields,{total:2,visible:2});assert.equal(after.chain[0].expanded,'true');
 await assert.rejects(b.run(job,e,'browser_inspect',{ref:expanded.ref}));const ref=s.controls.find(c=>c.label==='展开全部').ref;await page.evaluate(()=>document.querySelector('button').textContent='删除');await assert.rejects(b.run(job,e,'browser_inspect',{ref}));
 if(backend==='isolated'){const other=await b.run({id:'expand-b'}, {...e,projectId:'orders',tier:'uat'},'connection');assert.ok(other.controls.some(c=>c.label.includes('还有13项')));await assert.rejects(b.run({id:'expand-b'},{...e,projectId:'orders',tier:'uat'},'browser_inspect',{ref:s.controls[0].ref}));}
});
test('inspection has an actual scoped tool entry, no selectors/scripts/URLs and no native cloud-sheet exposure',()=>{
 assert.ok(websiteTools({id:'x'},{}).spec.some(x=>x.tool==='browser_inspect'));assert.equal(websiteTools({environmentAccess:{websiteTarget:'https://example.feishu.cn/sheets/shtcExample'}},{}).spec.some(x=>x.tool==='browser_inspect'),false);
 validateBrowserTool('browser_inspect',{ref:'current'});for(const args of [{ref:'x',selector:'body'},{ref:'x',url:'https://other.test'},{ref:'x',js:'return window.token'},{ref:1}])assert.throws(()=>validateBrowserTool('browser_inspect',args));
});
for(const backend of ['isolated','shared'])test(`${backend}: grouped radio status filters expose only current labelled read controls`,async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'status-filter-'));
 const markup='<h1>Requests</h1><section role="search"><div role="radiogroup"><label><input type="radio" name="state" checked>Open (1)</label><label><input type="radio" name="state" onchange="document.getElementById(\'result\').textContent=\'Closed seven records\'">Closed (7)</label><label><input type="radio" disabled>Disabled</label><label><input type="radio" name="api_token">Secret</label></div></section><div class="ant-radio-group"><label><input type="radio" name="counted">Available (1)</label><label><input type="radio" name="counted">Archived (7)</label></div><div role="radiogroup"><label><input type="radio" name="business">Approve</label><label><input type="radio" name="business">Reject</label></div><form><div class="ant-radio-group"><label><input type="radio" name="source">Basic metadata</label><label><input type="radio" name="source" onchange="document.getElementById(\'mode\').textContent=\'Detail search enabled\'">Detail content</label></div><button type="button">开始查询</button></form><form><div class="ant-radio-group"><label><input type="radio">Payment mode</label><label><input type="radio">Credit mode</label></div><button type="button">执行检索</button><button type="button">提交</button></form><section class="search-box"><div><form><button type="button">搜 索</button></form></div><div class="el-radio-group"><label><input type="radio" name="review" checked>待审批</label><label><input type="radio" name="review">已审批</label></div></section><section class="search-box"><form><button type="button">查询</button><button type="button">提交</button></form><div class="el-radio-group"><label><input type="radio" name="write-mode">写入模式</label></div></section><div id="mode"></div><div id="result">Open one record</div><button>Delete</button>';
 const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(markup);});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP status.test 127.0.0.1']})},e={projectId:'requests',tier:'uat',baseUrl:`http://status.test:${server.address().port}/`},job={id:'status-a'};let context,page;
 const b=backend==='isolated'?new WebsiteBrowser(dir,driver):new SharedChromeBrowser(async()=>true,async q=>{if(q.operation==='find')return {tabId:'1',windowId:'1'};return JSON.parse(await page.evaluate(q.script));},async()=>{});
 if(backend==='shared'){context=await driver.launchPersistentContext(dir,{args:[]});page=await context.newPage();await page.goto(e.baseUrl);}
 t.after(async()=>{await b.close();await context?.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 let snap=await b.run(job,e,'connection');const closed=snap.controls.find(c=>c.label==='Closed (7)');assert.ok(closed);assert.equal(closed.type,'read-action');assert.ok(snap.controls.some(c=>c.label==='Archived (7)'));assert.equal(snap.controls.find(c=>c.label==='已审批')?.type,'read-action');assert.equal(snap.controls.some(c=>c.label==='写入模式'),false);assert.equal(snap.controls.some(c=>/^(Disabled|Secret|Delete|Approve|Reject)$/.test(c.label)),false);
 snap=await b.run(job,e,'browser_click',{ref:closed.ref});assert.match(snap.pageText,/Closed seven records/);await assert.rejects(b.run(job,e,'browser_click',{ref:closed.ref}));const detail=snap.controls.find(c=>c.label==='Detail content');assert.ok(detail);assert.ok(!snap.controls.some(c=>/Payment mode|Credit mode/.test(c.label)));snap=await b.run(job,e,'browser_click',{ref:detail.ref});assert.match(snap.pageText,/Detail search enabled/);
});

for(const backend of ['isolated','shared'])test(`${backend}: pointer-labelled read spans preserve card bubbling without granting plain text or mutation actions`,async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'status-filter-'));
 const markup='<h1>History</h1><div style="cursor:pointer" onclick="document.getElementById(\'result\').textContent=\'Verified historical detail\'"><div>Archived node</div><span id="view">查看</span></div><span>查看</span><div style="cursor:pointer"><span>审核</span><span>删除</span><span>查看并保存</span></div><div id="result">No details yet</div>';
 const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(markup);});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP status.test 127.0.0.1']})},e={projectId:'requests',tier:'uat',baseUrl:`http://status.test:${server.address().port}/`},job={id:'status-a'};let context,page;
 const b=backend==='isolated'?new WebsiteBrowser(dir,driver):new SharedChromeBrowser(async()=>true,async q=>{if(q.operation==='find')return {tabId:'1',windowId:'1'};return JSON.parse(await page.evaluate(q.script));},async()=>{});
 if(backend==='shared'){context=await driver.launchPersistentContext(dir,{args:[]});page=await context.newPage();await page.goto(e.baseUrl);}
 t.after(async()=>{await b.close();await context?.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 let snap=await b.run(job,e,'connection');const view=snap.controls.filter(c=>c.label==='查看');assert.equal(view.length,1);assert.equal(view[0].type,'read-action');assert.equal(snap.controls.some(c=>/^(审核|删除|查看并保存)$/.test(c.label)),false);
 snap=await b.run(job,e,'browser_click',{ref:view[0].ref});assert.match(snap.pageText,/Verified historical detail/);await assert.rejects(b.run(job,e,'browser_click',{ref:view[0].ref}));
 if(backend==='isolated')page=b.pages.get(job.id).page;const fresh=snap.controls.find(c=>c.label==='查看');await page.locator('#view').evaluate(el=>el.textContent='删除');await assert.rejects(b.run(job,e,'browser_click',{ref:fresh.ref}));
});
test('isolated browser tracks an in-flight query until response without replay or leaking query parameters',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'pending-query-'));let response,hits=0;
 const server=http.createServer((req,res)=>{if(req.url.startsWith('/api/query')){hits++;response=res;return;}res.setHeader('content-type','text/html;charset=utf-8');res.end('<h1>History</h1><button onclick="fetch(\'/api/query?search=fixture-secret\').then(r=>r.text()).then(t=>document.getElementById(\'r\').textContent=t)">开始查询</button><div id="r">Old rows</div>');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP query.test 127.0.0.1']})},e={projectId:'audit',tier:'uat',baseUrl:`http://query.test:${server.address().port}/`},job={id:'pending-query'};const b=new WebsiteBrowser(dir,driver);
 t.after(async()=>{response?.end('done');await b.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 let snap=await b.run(job,e,'connection');const button=snap.controls.find(c=>c.kind==='query');assert.ok(button);snap=await b.run(job,e,'browser_click',{ref:button.ref});assert.equal(hits,1);assert.equal(snap.action.controlKind,'query');assert.ok(snap.action.requestsObservedDuringAction.some(x=>x.path==='/api/query'));assert.doesNotMatch(JSON.stringify(snap.action),/fixture-secret/);assert.equal(snap.pendingQueries,1);let d=await b.run(job,e,'browser_diagnostics');assert.equal(d.pendingQueries,1);assert.equal(d.pendingReadDetails[0].path,'/api/query');assert.doesNotMatch(JSON.stringify(d),/fixture-secret|token=/);
 const returned=b.pages.get(job.id).page.waitForResponse(r=>r.url().includes('/api/query'));response.end('Verified rows');await returned;snap=await b.run(job,e,'browser_snapshot');assert.equal(snap.pendingQueries,0);assert.match(snap.pageText,/Verified rows/);assert.equal(hits,1);
 snap=await b.run(job,e,'browser_click',{ref:snap.controls.find(c=>c.kind==='query').ref});assert.equal(hits,2);assert.equal(snap.pendingQueries,1);snap=await b.run(job,e,'browser_navigate',{url:e.baseUrl});assert.equal(snap.pendingQueries,0);assert.equal(snap.navigation.documentChanged,true);assert.equal(snap.navigation.supersededPendingReads,1);assert.equal(snap.navigation.serverCancellationConfirmed,false);assert.equal(hits,2);
});

test('visible floating assistant dismissal works without exposing ordinary close-business controls',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'floating-dismiss-'));
 const body='<h1>列表</h1><button type="button" aria-label="关闭后台 AI 助手悬浮入口">同名测试按钮</button>'
  +'<div style="position:fixed;bottom:0;right:0"><button type="button" aria-label="关闭后台 AI 助手悬浮入口" onclick="this.parentElement.remove()">×</button><button type="button">关闭订单</button></div>';
 const server=http.createServer((_,res)=>{res.setHeader('content-type','text/html;charset=utf-8');res.end(body);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP floating.test 127.0.0.1']})};
 const browser=new WebsiteBrowser(dir,driver);
 t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
 const job={id:'floating-ui'},environment={projectId:'orders',tier:'prd',baseUrl:`http://floating.test:${server.address().port}/`};
 const before=await browser.run(job,environment,'connection');
 const dismissals=before.controls.filter(control=>control.kind==='dismiss');
 assert.equal(dismissals.length,1);
 assert.equal(dismissals[0].label,'收起页面悬浮助手');
 assert(!before.controls.some(control=>control.label==='关闭订单'||control.label==='同名测试按钮'));
 const after=await browser.run(job,environment,'browser_click',{ref:dismissals[0].ref});
 assert.match(after.pageText,/列表/);
 assert(!after.controls.some(control=>control.kind==='dismiss'));
});

test('reviewed readonly historical filters expose only local date controls and submit the selected read', async t => {
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'history-filter-'));
 let lastQuery, writes=0;
 const markup=`<h1>Historical execution</h1>
 <input id="historyRange" readonly onclick="document.querySelector('.daterangepicker').hidden=false">
 <input id="unreviewed" readonly>
 <div class="daterangepicker" hidden>
   <ul><li data-range-key="Custom Range" onclick="document.querySelector('#dateFields').hidden=false">自定义</li></ul>
   <div id="dateFields" hidden>
      <input type="text" name="daterangepicker_start"><input type="text" name="daterangepicker_end">
   </div>
   <button class="applyBtn" onclick="document.querySelector('#historyRange').value=[...document.querySelectorAll('#dateFields input')].map(i=>i.value).join(' - ');this.parentElement.hidden=true">确定</button>
   <button class="applyBtn" onclick="fetch('/execute',{method:'POST'})">执行任务</button>
 </div>
 <button onclick="fetch('/pageList',{method:'POST',body:document.querySelector('#historyRange').value}).then(()=>{document.querySelector('#receipt').textContent='Historical query returned'})">搜索</button>
 <p id="receipt"></p>`;
 const server=http.createServer((req,res)=>{
  if(req.url==='/pageList'){let body='';req.on('data',part=>body+=part);req.on('end',()=>{lastQuery=body;res.end('{}');});return;}
  if(req.url==='/execute'){writes++;res.end('unexpected');return;}
  res.setHeader('content-type','text/html;charset=utf-8');res.end(markup);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP historical.test 127.0.0.1']})};
 const browser=new WebsiteBrowser(dir,driver);
 t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
 const environment={projectId:'example',tier:'uat',baseUrl:`http://historical.test:${server.address().port}/`,queries:{investigate:{readNavigationSelectors:['#historyRange']}}};
 const job={id:'date-range',environmentAccess:{queryId:'investigate'}};
 let snapshot=await browser.run(job,environment,'connection');
 async function use(tool,label,args={}) {
  const control=snapshot.controls.find(item=>item.label===label);
  assert.ok(control,JSON.stringify({label,status:snapshot.pageStatus,controls:snapshot.controls.map(c=>c.label)}));
  snapshot=await browser.run(job,environment,tool,{ref:control.ref,...args});
 }
 assert.equal(snapshot.controls.some(c=>c.label==='unreviewed'),false);
 await use('browser_click','historyRange');
 assert.equal(snapshot.controls.some(c=>c.label==='执行任务'),false);
 await use('browser_click','自定义');
 await use('browser_search','开始时间',{text:'2026-10-01 00:00:00'});
 await use('browser_search','结束时间',{text:'2026-10-31 18:00:00'});
 await use('browser_click','确定');
 const range='2026-10-01 00:00:00 - 2026-10-31 18:00:00';
 assert.equal(snapshot.fields.find(f=>f.label==='historyRange').value,range);
 assert.equal(lastQuery,undefined);
 await use('browser_click','搜索');
 assert.equal(lastQuery,range);
 assert.equal(writes,0);
});
