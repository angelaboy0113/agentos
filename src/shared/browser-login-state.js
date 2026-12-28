// Fixed DOM probe: returns categories only, never account/password/token values or server text.
export function browserLoginState(target, policy){
 const document=target?.querySelectorAll?target:globalThis.document,location=document.location;
 const privateEntry=policy??(target?.baseUrl?target:null);
 const visible=e=>!!e?.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
 const passwords=[...document.querySelectorAll('input[type="password"]')].filter(visible);
 const authPath=/\/(?:login|signin|sign-in|authenticate|auth|captcha|verify)(?:[/?#]|$)/i.test(location.pathname+location.hash);
 const text=document.body?.innerText?.trim()??'';
 const challenge=[...document.querySelectorAll('input,img,canvas,[role=dialog],[aria-modal=true],.ant-modal,.el-dialog')].filter(visible).some(e=>/验证码|短信码|扫码|captcha|verification code|QR code/i.test([e.getAttribute('placeholder'),e.getAttribute('aria-label'),e.getAttribute('alt'),e.getAttribute('title'),e.matches('[role=dialog],[aria-modal=true],.ant-modal,.el-dialog')?e.innerText:''].filter(Boolean).join(' ')));
 const passwordChange=passwords.length>1&&/新密码|确认密码|new password|confirm password/i.test(text);
 const error=[...document.querySelectorAll('[role=alert],.el-message--error,.ant-message-error,.el-form-item__error')].filter(visible).some(e=>/错误|失败|不正确|无效|锁定|拒绝|必填|不能为空|error|fail|invalid|incorrect|locked|denied|required/i.test(e.innerText??''));
 const loading=!text||/^(?:加载中[.。…]*|正在加载[.。…]*|loading[.。…]*)$/i.test(text);
 // Private sites can conceal an unauthenticated resource as 404. A login link
 // alone on a public homepage is not evidence of an expired session.
 const denied=/页面不存在.{0,20}(?:访问权限|无权限)|请先登录|登录后.{0,12}(?:查看|访问)|sign in to (?:view|access)/i.test(text);
 const loginControl=[...document.querySelectorAll('a,button,[role=button],span')].filter(visible).some(e=>/^(?:微信登录|扫码登录|登\s*录|sign in|log in)$/i.test((e.innerText||e.getAttribute('aria-label')||'').trim()));
 const privateLoginRequired=Boolean(privateEntry?.markers?.length&&(()=>{
  const base=new URL(privateEntry.baseUrl),prefix=base.pathname.replace(/\/$/,'');
  if(location.origin!==base.origin||!(location.pathname===prefix||location.pathname.startsWith(prefix+'/')))return false;
  const visibleLines=text.split(/\n/).map(line=>line.trim());
  return (denied||privateEntry.markers.every(marker=>visibleLines.includes(marker.trim())))
    &&[...document.querySelectorAll('a,button,[role=button],span,div')].some(e=>visible(e)&&
      (e.innerText||e.getAttribute('aria-label')||'').trim()===privateEntry.loginLabel);
 })());
 const interactivePrompt=loginControl&&/欢迎登录|扫码登录|请使用.{0,20}微信.{0,20}扫码验证/.test(text);
 const qrInstructions=/扫码登录|请使用.{0,30}扫码|scan.{0,20}(?:QR|code)/i.test(text);
 const expiryPattern=/二维码.{0,8}(?:失效|过期)|(?:^|\n)\s*(?:刷新二维码|Refresh QR code)\s*(?:\n|$)|QR code.{0,15}expired/i;
 const scanPattern=/(?:^|\n)\s*(?:扫码成功|已扫码|已扫描|请在手机(?:上|端)?(?:点击)?确认|请在(?:手机)?飞书(?:上|客户端)?确认|QR code scanned|confirm (?:on|in) (?:your )?(?:mobile|phone))[^\n]{0,48}(?:\n|$)/i;
 // Some login screens permanently render the scan-success label at opacity
 // zero and only fade it in after scanning. innerText alone includes that label.
 const visiblePrompt=pattern=>{
  if(!pattern.test(text))return false;
  if(!document.createTreeWalker||!document.body)return true;
  const walk=document.createTreeWalker(document.body,4); // SHOW_TEXT
  let line='',block;
  for(let node=walk.nextNode();node;node=walk.nextNode()){
   if(!node.textContent.trim())continue;
   const el=node.parentElement;
   if(!el||!visible(el))continue;
   if(el.checkVisibility&&!el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))continue;
   let hidden=false;
   for(let a=el;a;a=a.parentElement)if(getComputedStyle(a).opacity==='0'){hidden=true;break;}
   if(hidden)continue;
   if(pattern.test(node.textContent.trim()))return true;
   // A prompt may span styled inline elements within a single line.
   let parent=el;
   while(parent.parentElement&&getComputedStyle(parent).display==='inline')parent=parent.parentElement;
   line=(parent===block?line:'')+node.textContent;
   block=parent;
   if(pattern.test(line.trim()))return true;
  }
  return false;
 };
 const expired=visiblePrompt(expiryPattern),scanned=visiblePrompt(scanPattern);
 if(target?.qrFrameOnly===true)return {expired,scanned};
 const verification=challenge||!passwords.length&&(interactivePrompt&&/扫码/.test(text)||authPath&&(qrInstructions||scanned||expired));
 const loginRequired=!!(passwords.length||authPath||passwordChange||verification||denied&&loginControl||interactivePrompt||privateLoginRequired);
 const accessDenied=!loginRequired&&(
  /(?:^|\/)error\/(?:no-access|access-denied|forbidden|unauthorized)(?:[/?#]|$)/i.test(location.pathname+location.hash)||
  /^(?:(?:当前)?您暂无权限[，,\s]*请联系管理员(?:配置)?[。！!\s]*|(?:403[\s:：-]*)?(?:access denied|forbidden|permission denied)[.!\s]*)$/i.test(text)
 );
 const loginState=accessDenied?'access_denied':passwordChange?'password_change_required':verification?'verification_required':loginRequired?(error?'rejected':'login_required'):loading?'loading':'ready';
 const verificationImageReady=verification&&[...document.querySelectorAll('img')].filter(visible).some(e=>e.complete&&e.naturalWidth>0&&/qrcode|qrconnect|^data:image\//i.test(e.getAttribute('src')??''));
 const verificationFramePresent=verification&&[...document.querySelectorAll('iframe')].filter(visible).some(e=>/qrconnect|qrcode/i.test(e.getAttribute('src')??''));
 return {loginState,loginRequired,...(privateLoginRequired?{privateLoginRequired:true}:{}),credentialFormVisible:passwords.length>0,verificationRequired:verification,verificationImageReady,verificationFramePresent,...(verification&&scanned?{verificationScanned:true}:{}),verificationExpired:verification&&expired,passwordChangeRequired:passwordChange,credentialRejected:loginState==='rejected',pageReady:loginState==='ready'};
}
// Examine allowlisted response fields transiently; raw payloads and text never leave this function.
export function authResponseState(status,payload){
 if(status===429)return {loginState:'rate_limited',rateLimited:true,code:'AUTH_RATE_LIMITED'};
 if(status>=500)return {loginState:'service_error',serviceUnavailable:true,code:'AUTH_SERVICE_UNAVAILABLE'};
 if(status>=400&&![401,403].includes(status))return {loginState:'request_error',requestFailed:true,code:'AUTH_REQUEST_FAILED'};
 if(status>=400)return {loginState:'rejected',credentialRejected:true,code:'AUTH_HTTP_REJECTED'};
 let rejected=false,verification=false,passwordChange=false;
 function inspect(v,depth=0){if(!v||typeof v!=='object'||depth>4)return;
  if(v.success===false||v.ok===false)rejected=true;
  for(const key of ['code','resCode','status','RETURN_CODE'])if(typeof v[key]==='string'&&/^(?:error|fail|invalid|unauthorized|forbidden|E[0-9])/i.test(v[key]))rejected=true;
  for(const key of ['message','msg','error','RETURN_DESC'])if(typeof v[key]==='string'){
   if(/密码.*(?:错误|不正确)|账号.*(?:锁定|不存在)|invalid credentials|incorrect password|account locked/i.test(v[key]))rejected=true;
   if(/验证码|短信验证|captcha|verification code/i.test(v[key]))verification=true;
   if(/修改密码|重置密码|change password|reset password/i.test(v[key]))passwordChange=true;
  }
  if(v.forceChangePassword===true||v.checkPasswordRule===true)passwordChange=true;
  for(const key of ['data','result','RESPONSE','RETURN_DATA','obj'])inspect(v[key],depth+1);
 }
 inspect(payload);
 return passwordChange?{loginState:'password_change_required',passwordChangeRequired:true}:verification?{loginState:'verification_required',verificationRequired:true}:rejected?{loginState:'rejected',credentialRejected:true,code:'AUTH_REJECTED'}:null;
}
