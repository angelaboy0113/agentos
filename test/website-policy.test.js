import test from 'node:test';import assert from 'node:assert/strict';import{websiteRequestAllowed,validateWebsiteReadEndpoints,websiteNavigationTarget}from'../src/shared/website-policy.js';

 test('reviewed GET time filters do not become start actions or accept mutation values',()=>{const b='https://example.test',ep=[{method:'GET',path:'/api/logs/pods',reviewed:true,queryParameterTypes:{start:'isoTimestamp',end:'isoTimestamp'}}];validateWebsiteReadEndpoints(ep);const r=(q,method='GET')=>websiteRequestAllowed(b,{url:b+'/api/logs/pods?'+q,method,resourceType:'fetch'},false,ep);assert.equal(r('start=2026-11-17T14:15:04.754Z&end=2026-11-17T14:30:04.755Z'),true);for(const q of ['start=true','start=execute','start=2026-02-30T00:00:00Z','start=2026-11-17T00:00:00','start=2026-11-17T00:00:00Z&start=run','start=2026-11-17T00:00:00Z&action=delete'])assert.equal(r(q),false,q);assert.equal(r('start=2026-11-17T00:00:00Z','POST'),false);assert.equal(websiteRequestAllowed(b,{url:b+'/api/logs/pods?start=2026-11-17T00:00:00Z',method:'GET',resourceType:'fetch'},false,[]),false);assert.throws(()=>validateWebsiteReadEndpoints([{...ep[0],queryParameterTypes:{action:'isoTimestamp'}}]));assert.throws(()=>validateWebsiteReadEndpoints([{...ep[0],queryParameterTypes:{start:'anything'}}]));});

test('read time navigation uses the same reviewed schema and preserves other filters',()=>{const b='https://example.test/logs',ep=[{method:'GET',path:'/logs',reviewed:true,queryParameterTypes:{start:'isoTimestamp',end:'isoTimestamp'}}],u=b+'?start=2026-11-16T00%3A00%3A00.000Z&end=2026-11-17T00%3A00%3A00.000Z&service_id=sample';assert.equal(websiteNavigationTarget(u,b,ep),u);assert.throws(()=>websiteNavigationTarget(u,b));for(const x of [u.replace('/logs?','/save?'),u.replace('start=2026-11-16T00%3A00%3A00.000Z','start=execute'),u+'&token=secret'])assert.throws(()=>websiteNavigationTarget(x,b,ep));});

test('reviewed edit-named view only accepts same-origin GET document navigation', () => {
 const base = 'https://example.test/';
 const path = '/catalog/locations/edit';
 const rule = {method:'GET',path,reviewed:true,documentOnly:true};
 validateWebsiteReadEndpoints([rule]);
 const url = new URL(path + '?id=123&displayName=Sample',base).href;
 assert.throws(() => websiteNavigationTarget(url,base));
 assert.equal(websiteNavigationTarget(url,base,[rule]),url);
 assert.equal(websiteNavigationTarget(base+'#'+path+'?id=123',base,[rule]),base+'#'+path+'?id=123');
 for (const [method,resourceType] of [['GET','fetch'],['GET','xhr'],['POST','document']]) {
  assert.equal(websiteRequestAllowed(base,{url,method,resourceType},false,[rule]),false);
 }
 for (const target of [url+'&action=view',url+'&token=secret',url.replace('/locations/','/orders/'),url.replace('example.test','elsewhere.test')]) {
  assert.throws(() => websiteNavigationTarget(target,base,[rule]));
 }
 for (const other of [{...rule,path:'/catalog/delete/edit'},{...rule,method:'POST'},{...rule,path:'/catalog/{integerId}/edit'}]) {
  assert.throws(() => validateWebsiteReadEndpoints([other]));
 }
});

test('status POST cannot toggle a resource during read-only preview',()=>{
 const base='https://example.test',path='/settings/status',reviewed=[{path,method:'POST',reviewed:true}];
 const post=(body,url=base+path,rules=[])=>websiteRequestAllowed(base,{url,method:'POST',resourceType:'xhr',body},false,rules);
 for(const body of ['{"id":"1","expectedRevision":2,"enabled":false}','{"enabled":true,"id":2}','id=1&enabled=false']){
  assert.equal(post(body),false);
  assert.equal(post(body,base+path,reviewed),false);
 }
 assert.equal(post('{}',base+path+'?id=1&enabled=true'),false);
 assert.equal(post('{"id":"1"}'),true);
 assert.equal(post('{"enabled":true}',base+'/settings/list'),true);
});
