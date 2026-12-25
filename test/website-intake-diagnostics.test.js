import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWebsiteCredentialMessage as parse, WebsiteCredentialService } from '../src/control-plane/website-credentials.js';
import { EnrollmentCredentialService } from '../src/control-plane/enrollment-credentials.js';

const reports = [
  '去测试环境看看，账号 权限接口 001 管理员 ✅ 200 ❌ 500 002 客户 ✅ 200 ❌ 500 报错接口：https://portal.example/api/user/permission 返回系统内部错误！前端清空 Token，这不是密码问题，帮忙定位。',
  '账号：001 登录成功，但 /api/roles 返回 503，已排除密码错误。',
  '网页登录成功后却跳回登录页，怀疑是权限接口失败，跟密码有关系吗？',
  '用户反馈账号登录报错，密码校验正常，下一步检查菜单。',
  '账号和密码都没变，网页一直跳回登录页',
  'POST /api/auth/permission HTTP 500',
  'GET /user/password/reset',
  '请排查 https://sales.example/api/user/profile 页面错误，跟密码无关。',
  'username and password are correct but GET /api/profile failed with HTTP 502',
  '账号信息在 /v1/userInfo，密码重置页面报错',
  '账号登录成功，权限接口 500，排除密码错误',
  '网页登录 500，浏览器提示系统内部错误',
  '两个账号的密码都能登录',
  '登录网站一直闪退',
  '账号密码没问题',
  '账号和密码正确，但不显示菜单',
  '账号密码都是正确的',
  '他认为密码是正确的，但登录失败',
  '账号：001，密码校验正常，权限查询一直报错',
  '网页上看账号密码是否正确，检查一下登录页',
  '登录需要密码吗？',
  '你知道这个账号的密码是多少吗？',
  '登录密码是什么？',
  '账号密码是多少',
  '账号密码是什么',
  '密码是不是过期了？',
  '用户名和密码是什么关系？',
  '请问这个账号的密码应该怎么设置？',
  '账号和密码是否有问题',
  '账号密码是否过期了',
  '账号密码都是对的',
  '账号密码是对的，登录成功，初始化失败',
  '用户名 密码 登录结果 权限结果',
  '账号登录失败，密码输入没错',
  '账号登录不了，密码已确认是对的，帮忙看一下',
  '账号：001 密码已验证，/api/permission 500',
  '密码 不是原因，登录成功后获取菜单报错',
  '账号登录正常但密码认证后的权限接口失败',
  '该账号的密码是需要重置吗？',
  'account and password are ok but loading menu failed',
  'SIT 500',
];

test('plain login incidents and rich diagnostic posts reach the investigation, also on a waiting topic',()=>{
  for (const text of reports) for (const allowLoose of [false,true])
    assert.equal(parse(text,{allowLoose}),null,text);
});

function intake(kind){
  const site={kind:'website',baseUrl:'https://portal.example/',credentialRef:'demo',ownerOpenIdsByProfile:{demo:['owner']}};
  const state={questions:{q:{messageId:'root',profile:'demo',projectId:'demo',chatId:'group'}},
    jobs:kind==='web'?[{id:'job',status:'awaiting_clarification',originProfile:'demo',chatId:'group',questionId:'q',
      result:{browserLoginRequired:true},environmentAccess:{kind:'website',environmentId:'site'}}]:[],
    environmentEnrollments:kind==='enroll'?{e:{id:'e',kind:'nacos',projectId:'demo',questionId:'q',chatId:'group',profile:'demo',status:'login_required',url:'https://portal.example/'}}:{}};
  const calls=[],replies=[];
  const context={projects:{chatProfileProjectMap:{group:{demo:'demo'}},projects:{demo:{}},ownerOpenIdsByProfile:{demo:['owner']}},
    store:{read:async()=>structuredClone(state),transact:async f=>f(state)},feishu:{reply:async(_,text)=>replies.push(text)},
    websiteBrowser:{submitCredentials:async()=>{calls.push('submit');return {authenticated:true};}}};
  const adapters={save:async()=>calls.push('save'),load:async()=>({environments:{site}})};
  const web=new WebsiteCredentialService(context,adapters),enroll=new EnrollmentCredentialService(context,adapters);
  async function send(content){
    const event={message_id:'m',sender_id:'owner',agent_profile:'demo',chat_type:'group',chat_id:'group',root_id:'root',content:'@_user_1 '+content,mentions:[{key:'@_user_1'}]};
    return await enroll.handle(event)??await web.handle(event);
  }
  return {send,calls,replies,state};
}
test('an incident must not trigger a credential reply, Keychain update or auth POST for either consumer',async()=>{
  for(const kind of ['web','enroll','none']){
    const f=intake(kind);
    for(const text of reports)assert.equal(await f.send(text),null,text);
    assert.deepEqual([f.calls,f.replies],[[],[]]);
  }
});
test('credential assignments in mixed diagnostics are consumed privately but never saved as prose',async()=>{
  for(const content of [
    '账号：demo 密码：synthetic-only! 登录成功，权限接口 500，怎么查？',
    '登录报错 POST /api/permission 502，密码=synthetic-only!',
    '账号 登录成功 权限返回 500 密码 synthetic-only!',
    'username=demo password=synthetic-only! HTTP 500 after login',
    '网页登录报错，密码：synthetic-only!，请排查',
    '账号 demo 密码 synthetic-only! 密码已正确',
    '密码=synthetic-only!',
    '登录接口报错，账号密码都是synthetic-only!',
    '问下这个账号的密码是synthetic-only!，可以帮忙排查吗？',
  ])for(const kind of ['web','enroll','none']){
    const f=intake(kind);
    assert.equal((await f.send(content))?.credentialMessage,true,content);
    assert.deepEqual(f.calls,[]);
    assert.doesNotMatch(JSON.stringify([f.replies,f.state]),/synthetic-only/);
  }
});
test('explicit and unambiguous topic submissions stay private, including punctuation and diagnostic-looking secret values',()=>{
  for(const content of ['账号：demo 密码：synthetic-only?','账号demo 密码synthetic-only?', 'username:demo password:synthetic-only?', '账号 demo 密码 synthetic-only?', 'demo / synthetic-only?']){
    const parsed=parse(content,{allowLoose:true});
    assert.equal(parsed?.username,'demo');assert.equal(parsed?.password,'synthetic-only?');assert.ok(!parsed.invalid);
  }
  for(const secret of ['500','HTTP500!', 'error.test?', 'incorrect', 'reset','密码错误','failed'])
    assert.equal(parse('账号：demo 密码：'+secret)?.password,secret);
  for(const secret of ['HTTP500','failed','reset!','error.','invalid']){
    assert.equal(parse('demo / '+secret,{allowLoose:true})?.password,secret);
    assert.equal(parse('账号 demo 密码 '+secret)?.password,secret);
  }
  assert.equal(parse('demo / synthetic-only! with a space',{allowLoose:true})?.invalid,true);
});

test('compact credentials with non-Latin values are always kept out of normal conversation',async()=>{
  for(const content of ['账号示例甲 密码测试口令','用户名demo密码中文口令','账号：演示人 密码中文口令','账号示例甲 密码中文口令，登录失败']){
    for(const kind of ['web','enroll','none']){
      const f=intake(kind);
      assert.equal((await f.send(content))?.credentialMessage,true);
      assert.doesNotMatch(JSON.stringify([f.state,f.replies]),/口令|示例甲/);
      if(content.includes('登录失败'))assert.deepEqual(f.calls,[]);
    }
  }
});
