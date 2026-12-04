import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {WebsiteBrowser} from '../src/control-plane/website-browser.js';
import {validateToolQuery} from '../src/shared/environment-tool-policy.js';
import {screenshotSecretSelector,waitForCaptureReady} from '../src/shared/website-capture.js';

test('capture waits for delayed API and rendered readonly values, keeps business fields and masks only secrets',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'capture-readiness-'));
 const server=http.createServer((req,res)=>{if(req.url==='/query'){setTimeout(()=>{res.setHeader('content-type','application/json');res.end('{"name":"测试经销商","amount":"1199.00"}');},700);return;}res.setHeader('content-type','text/html; charset=utf-8');res.end('<h1>订单详情</h1><header><span class="account-name">Synthetic account</span><button class="status-action">查看订单</button></header><div id="loading" role="progressbar">加载中</div><input readonly id="customer"><input disabled id="amount"><input name="access_token" value="synthetic-token"><div data-sensitive>synthetic-explicit-secret</div><script>fetch("/query").then(r=>r.json()).then(data=>{document.querySelector("#customer").value=data.name;setTimeout(()=>{document.querySelector("#amount").value=data.amount;document.querySelector("#loading").remove()},150)})</script>');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP capture-fixture.test 127.0.0.1']})};
 const browser=new WebsiteBrowser(dir,driver);t.after(async()=>{await browser.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 const job={id:'capture-job',environmentAccess:{queryId:'investigate'}},e={projectId:'different-project',tier:'uat',kind:'website',queries:{investigate:{mode:'investigate',reviewed:true,browser:true,parameters:[{name:'purpose',type:'string'}],screenshotMaskSelectors:['.account-name']}},baseUrl:`http://capture-fixture.test:${server.address().port}/`};await browser.run(job,e,'connection');const state=browser.pages.get(job.id),page=state.page;
 let options;const original=page.screenshot.bind(page);page.screenshot=async args=>{options=args;assert.equal(state.pendingReads.size,0);assert.equal(await page.locator('#customer').inputValue(),'测试经销商');assert.equal(await page.locator('#amount').inputValue(),'1199.00');return original(args);};
 const result=await browser.run(job,e,'browser_screenshot');assert.equal(result.screenshot.readiness.status,'ready');assert.ok(result.screenshot.readiness.waitedMs>=500);assert.equal(options.maskColor,'#6b7280');assert.equal(await page.locator('#customer').evaluate((el,selector)=>el.matches(selector),screenshotSecretSelector),false);assert.equal(await page.locator('#amount').evaluate((el,selector)=>el.matches(selector),screenshotSecretSelector),false);assert.equal(await options.mask[0].count(),3);assert.equal(await options.mask[0].evaluateAll(nodes=>nodes.some(node=>node.matches('.status-action'))),false);assert.doesNotMatch(JSON.stringify(result),/synthetic-token|synthetic-explicit-secret/);
 const review=e.queries.investigate;
 assert.doesNotThrow(()=>validateToolQuery(e,review));
 assert.throws(()=>validateToolQuery(e,{...review,screenshotMaskSelectors:['body']}));
 assert.throws(()=>validateToolQuery(e,{...review,reviewed:false}));
 job.prd={auto:true};
 const prd=await browser.run(job,e,'browser_screenshot',{url:e.baseUrl,targetText:'订单详情',scope:'page'});
 assert.ok(prd.designReference);
 assert.equal(await options.mask[0].count(),3);
 assert.doesNotMatch(JSON.stringify(prd.designLayout),/Synthetic account/);
 // A visible password is a credential field; login forms still cannot be captured.
 await page.evaluate(()=>{const x=document.createElement('input');x.type='password';document.body.append(x);});assert.equal((await browser.run(job,e,'browser_screenshot')).loginRequired,true);
});

test('capture gate reports ongoing requests, spinners and blank pages without claiming completion',async()=>{
 const pending={page:{evaluate:async()=>({loading:false,blank:false,documentReady:true,signature:'same'}),waitForTimeout:ms=>new Promise(r=>setTimeout(r,ms))},pendingReads:new Set(['request']),lastReadActivity:Date.now()};
 let result=await waitForCaptureReady(pending,{timeoutMs:30,quietMs:5,sampleMs:5});assert.equal(result.status,'loading_timeout');assert.equal(result.pendingRequests,1);
 pending.pendingReads.clear();pending.page.evaluate=async()=>({loading:true,blank:false,documentReady:true,signature:'same'});result=await waitForCaptureReady(pending,{timeoutMs:30,quietMs:5,sampleMs:5});assert.equal(result.loadingIndicator,true);assert.equal(result.status,'loading_timeout');
 pending.page.evaluate=async()=>({loading:false,blank:true,documentReady:true,signature:'same'});assert.equal((await waitForCaptureReady(pending,{timeoutMs:30,quietMs:5,sampleMs:5})).status,'blank_timeout');
});

test('page readiness distinguishes determinate business metrics from real loading in the selected frame', async t => {
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<div aria-busy="true">Outside the selected workspace</div><iframe></iframe>');
  const frame=page.frames().at(-1);
  await frame.setContent('<h1>库存匹配率</h1><div role="progressbar" aria-valuenow="72">72%</div><progress value="72" max="100"></progress>');
  const state={page,pendingReads:new Set()};
  const options={target:frame,quietMs:5,sampleMs:5,timeoutMs:150};
  assert.equal((await waitForCaptureReady(state,options)).status,'ready');
  await frame.locator('[role="progressbar"]').evaluate(el=>el.removeAttribute('aria-valuenow'));
  const waiting=await waitForCaptureReady(state,options);
  assert.equal(waiting.status,'loading_timeout');
  assert.equal(waiting.loadingIndicator,true);
  assert.equal(waiting.documentReady,true);
});

test('PRD captures a real browser PNG only for the confirmed visible target',async t=>{
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'prd-capture-'));
 const server=http.createServer((req,res)=>{
  res.setHeader('content-type','text/html; charset=utf-8');
  res.end(req.url==='/detail/pane'?'<main><h1>内嵌订单明细</h1><p>参考示意</p></main>':
   '<main style="background:#b34737;padding:30px"><h1>订单详情</h1><h2 hidden>首页</h2><p>本页模拟测试数据</p><button>查看</button><iframe src="/detail/pane"></iframe></main>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const driver={launchPersistentContext:(d,o)=>chromium.launchPersistentContext(d,{...o,headless:true,args:[...o.args,'--no-proxy-server','--host-resolver-rules=MAP prd-capture.test 127.0.0.1']})};
 const browser=new WebsiteBrowser(dir,driver);
 t.after(async()=>{await browser.close();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 const baseUrl=`http://prd-capture.test:${server.address().port}/detail`,environment={projectId:'orders',tier:'uat',baseUrl};
 const job={id:'prd-capture-job',projectId:'orders',sourceEnvironment:'sit',prd:{auto:true,revision:1}};
 await browser.run(job,environment,'browser_open');
 await assert.rejects(browser.run(job,environment,'browser_screenshot',{}),{code:'BROWSER_ARGUMENTS'});
 await assert.rejects(browser.run(job,environment,'browser_screenshot',{url:baseUrl,targetText:'首页'}),{code:'BROWSER_CONTENT_CHANGED'});
 const captured=await browser.run(job,environment,'browser_screenshot',{url:baseUrl,targetText:'订单详情'});
 assert.equal(captured.designReference.pageUrl,baseUrl);
 assert.ok(captured.designReference.bytes>100);
 assert.equal(captured.screenshot,undefined);
  const page=browser.pages.get(job.id).page;
  await page.locator('main').evaluate(main=>main.insertAdjacentHTML('beforeend',
    '<div class="el-message el-message--error" role="alert" style="position:fixed;top:20px;left:100px">请求超时</div>'));
  const blocked=await browser.run(job,environment,'browser_screenshot',{url:baseUrl,targetText:'订单详情',scope:'page'});
  assert.equal(blocked.pageStatus,'business_error_overlay');
  assert.equal(blocked.designReference,undefined);
  const feedback=await browser.run(job,environment,'browser_screenshot',{url:baseUrl,targetText:'请求超时'});
  assert.equal(feedback.designReference.captureScope,'feedback');
  await page.locator('.el-message--error').evaluate(element=>element.remove());
 const frames=await browser.run(job,environment,'browser_frames');
 const pane=frames.frames.find(frame=>frame.url===baseUrl+'/pane');
 await browser.run(job,environment,'browser_frame',{ref:pane.ref});
 const framed=await browser.run(job,environment,'browser_screenshot',{url:pane.url,targetText:'内嵌订单明细'});
 assert.equal(framed.designReference.pageUrl,pane.url);
 assert.ok(framed.designReference.bytes>100);
});

test('PRD capture scrolls an exact visible section into an inner container without navigating', async t => {
 const driver=await chromium.launch({headless:true});
 t.after(()=>driver.close());
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'prd-nested-scroll-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const page=await driver.newPage({viewport:{width:720,height:440}});
 const browser=new WebsiteBrowser(dir);
 browser.loginStatus=async()=>({loginRequired:false});
 const job={id:'prd-nested-scroll',prd:{auto:true,inlinePrototypes:true}};
 const url='https://example.test/detail?customerId=3';
 await page.route(url,route=>route.fulfill({contentType:'text/html;charset=utf-8',body:`
   <div id="pane" style="height:350px;overflow:auto;border:1px solid">
     <div style="height:900px">业务信息</div>
     <div style="padding:8px"><h2>授权信息</h2><form><input readonly value="有效记录"><button type="button">查看</button></form></div>
   </div>`}));
 await page.goto(url);
 const actual=await browser.screenshot({page,job},{url:'https://example.test/detail',targetText:'授权信息',scope:'region'});
 assert.equal(actual.designReference.captureScope,'region');
 assert.equal(actual.designReference.pageUrl,'https://example.test/detail');
 assert.equal(page.url(),url);
 assert.equal(await page.evaluate(()=>scrollY),0);
 assert(await page.locator('#pane').evaluate(el=>el.scrollTop>0));
 assert(actual.designLayout.actionRegions.length>0);
});

test('PRD list captures require actual rows and preserve visible cells and controls', async t => {
 const driver=await chromium.launch({headless:true});
 t.after(()=>driver.close());
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'prd-list-evidence-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const page=await driver.newPage({viewport:{width:800,height:450}});
 const browser=new WebsiteBrowser(dir);
 browser.loginStatus=async()=>({loginRequired:false});
 browser.snapshot=async()=>({controls:[]});
 const job={id:'prd-list',prd:{auto:true,inlinePrototypes:true}};
 const url='https://example.test/activity';
 const capture=(args={})=>browser.screenshot({page,job},{url,targetText:'活动查询',...args});
 const html=(cells)=>`<h1>活动查询</h1><input aria-label="活动编号"><button>查询</button>
 <div class="ant-table">
 <table style="width:100%;table-layout:fixed"><thead><tr><th>活动编号</th><th>客户名称</th><th>活动状态</th></tr></thead></table>
 <table style="width:100%;table-layout:fixed"><tbody>${cells}</tbody></table></div>`;
 const empty='<tr class="ant-table-placeholder"><td colspan="3">没有数据</td></tr>';
 await page.route(url,route=>route.fulfill({contentType:'text/html;charset=utf-8',body:html(empty)}));
 await page.goto(url);
 const initial=await capture();
 assert.equal(initial.pageStatus,'list_requires_rows');
 assert.equal(initial.designReference,undefined);
 assert.equal((await capture({emptyState:true})).designReference.tableCapture.visibleRows,0);
 await page.locator('tbody').evaluate(box=>{
  box.innerHTML='<tr><td>PRD-PRIVATE-A</td><td>PRIVATE CUSTOMER A</td><td><span style="color:red;background:#fee">审批中</span></td></tr>';
 });
 const populated=await capture();
 assert.deepEqual(populated.designReference.tableCapture,{tables:1,visibleRows:1,sampleFields:0,preservedStates:1});
 assert.deepEqual(populated.designLayout.samples.map(x=>x.text),[]);
 assert(populated.designLayout.controls.some(c=>c.text==='审批中'&&c.color==='rgb(255, 0, 0)'));
 assert.doesNotMatch(JSON.stringify(populated),/PRD-PRIVATE-A|PRIVATE CUSTOMER A/);
 await page.locator('td').nth(0).evaluate(cell=>{cell.textContent='PRD-PRIVATE-B';});
 await page.locator('td').nth(1).evaluate(cell=>{cell.textContent='PRIVATE CUSTOMER B';});
 assert.notEqual((await capture()).designReference.sha256,populated.designReference.sha256);
 await page.locator('.ant-table').evaluate(async grid=>{
  const icon='<svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="red"/></svg>';
  const canvas=document.createElement('canvas');
  canvas.width=16;canvas.height=16;
  canvas.getContext('2d').fillRect(0,0,16,16);
  const raster='<img width="15" height="15" src="'+canvas.toDataURL()+'">';
  grid.querySelector('thead tr').insertAdjacentHTML('beforeend','<th>操作</th>');
  grid.querySelector('tbody tr').insertAdjacentHTML('beforeend','<td><button>'+icon+raster+'<span>查看详情</span></button>'+raster+'</td>');
  grid.querySelector('tbody td').insertAdjacentHTML('beforeend',icon+raster);
  await Promise.all([...grid.querySelectorAll('img')].map(img=>img.decode()));
 });
 const withActions=await capture();
 assert.ok(withActions.designLayout.controls.some(c=>c.text==='查看详情'));
 assert.equal(withActions.designLayout.assets.length,2);
 assert.equal(await page.locator('td').evaluateAll(cells=>cells.some(cell=>cell.getAttributeNames().some(name=>name.includes('agentos-label')))),false);
 await page.locator('th').nth(2).evaluate(heading=>{heading.textContent='活跃度';});
 await page.locator('tbody td').nth(2).evaluate(cell=>{cell.firstElementChild.textContent='非活跃';});
 await page.locator('h1').evaluate(heading=>{
  heading.insertAdjacentHTML('beforebegin','<aside><button>门店主数据</button><button>店效执行数据</button><button>杨某客户</button></aside>');
  heading.insertAdjacentHTML('afterend','<input placeholder="搜索门店/经销商/编码/人员姓名（支持拼音全拼、首字母）"><button><span>99价值链：全部</span></button><button><span>有无导购：全部</span></button><div id="pages"><button>上一页</button><div>762 / 935</div><button>下一页</button></div>');
 });
 const chrome=await capture();
 for(const text of ['门店主数据','店效执行数据','99价值链：全部','有无导购：全部','上一页','下一页','非活跃','查看详情'])
  assert(chrome.designLayout.controls.some(control=>control.text===text),text);
 assert.equal(chrome.designLayout.placeholders.length,1);
 assert.deepEqual(chrome.designLayout.samples,[]);
 assert.doesNotMatch(JSON.stringify(chrome.designLayout),/杨某客户|762 \/ 935/);
 assert.equal(chrome.designReference.visualPolicy,'live-page-layout-v8');
});


test('PRD selects a complete dialog or feedback region, preserving static copy and local coordinates', async t => {
 const driver=await chromium.launch({headless:true});
 t.after(()=>driver.close());
 const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'prd-focused-evidence-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const page=await driver.newPage({viewport:{width:800,height:450}});
 const browser=new WebsiteBrowser(dir);
 browser.loginStatus=async()=>({loginRequired:false});
 const job={id:'prd-local',prd:{auto:true,inlinePrototypes:true}};
 const url='https://example.test/import';
 await page.route(url,route=>route.fulfill({contentType:'text/html;charset=utf-8',body:`
   <h1>费用上账</h1><aside>系统管理</aside>
   <div role="dialog" style="position:fixed;left:152px;top:70px;width:430px;height:260px;background:white;border:1px solid gray">
     <h2>批量调整</h2>
     <div class="ant-upload"><p>将文件拖到此处，或</p><a>点击上传</a><p>仅允许导入.xls,.xlsx格式文件。</p></div>
     <button>取消</button><button>确定</button><div data-sensitive>hidden-business-value</div>
   </div><div role="status" style="position:fixed;left:610px;top:40px;background:#cfc;padding:8px">导入成功</div>
   <section style="width:400px"><h2>申请材料</h2><label for="dealer">经销商简称</label><span><input id="dealer" value="private-dealer-name" readonly></span><button>上传</button></section>
 `}));
 await page.goto(url);
 const capture=(targetText,scope)=>browser.screenshot({page,job},{url,targetText,...(scope?{scope}:{})});
 const modal=await capture('点击上传');
 assert.equal(modal.designReference.captureScope,'dialog');
 assert.equal(modal.designLayout.viewportWidth,456);
 assert.equal(modal.designLayout.viewportHeight,286);
 for(const copy of ['批量调整','将文件拖到此处，或','点击上传','仅允许导入.xls,.xlsx格式文件。','取消','确定'])
  assert(modal.designLayout.controls.some(control=>control.text===copy),copy);
 assert(!modal.designLayout.controls.some(control=>control.text==='系统管理'));
 assert.equal(modal.designLayout.actionRegions.length,2);
 assert(modal.designLayout.actionRegions.every(box=>box.x+box.width<=1&&box.y+box.height<=1));
 const {readFile}=await import('node:fs/promises');
 const png=await readFile(path.join(dir,'website-evidence',job.id,modal.designReference.name));
 assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[456,286]);
 assert.equal(modal.designReference.frameRegions.length,4);
 assert(!JSON.stringify(modal).includes('hidden-business-value'));
 assert.equal((await capture('导入成功')).designReference.captureScope,'feedback');
 const section=await capture('申请材料','region');
 assert.equal(section.designReference.captureScope,'region');
 assert.deepEqual(section.designLayout.samples,[]);
 assert(!JSON.stringify(section).includes('private-dealer-name'));
 assert.equal((await capture('批量调整','page')).designLayout.viewportWidth,800);
 assert.equal((await capture('费用上账')).designReference.captureScope,'page');
 await page.getByRole('dialog').evaluate(el=>{el.style.top='400px';});
 await assert.rejects(capture('批量调整'),{code:'BROWSER_CONTENT_CHANGED'});
});
