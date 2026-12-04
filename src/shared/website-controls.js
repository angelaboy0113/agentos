// Fixed DOM adapter shared by all applications; no model-supplied selectors or scripts.
export const websiteControls='label:has(input[type="radio"]),.el-collapse-item__header,.ant-collapse-header,div[aria-expanded],i[aria-expanded],div,span,i,.ant-card-hoverable,.ant-table-row-expand-icon,.el-table__expand-icon,a,[role="link"],button,textarea,select,[role="button"],input:not([type="password"]):not([type="hidden"]),[role="menuitem"],[role="treeitem"],[role="tab"],[role="option"],[role="gridcell"],[role="combobox"],[role="checkbox"],[role="radio"],[aria-haspopup],.el-date-editor,.ant-picker,.ant-calendar-picker,.daterangepicker li[data-range-key],.ant-calendar-date,.ant-calendar-prev-month-btn,.ant-calendar-next-month-btn,.ant-calendar-prev-year-btn,.ant-calendar-next-year-btn,.ant-calendar-ok-btn,.el-submenu__title,.ant-menu-submenu-title,.el-select-dropdown__item,.ant-select-item-option,.el-date-picker td.available,.el-date-range-picker td.available,.el-month-table td,.el-year-table td,.ant-picker-cell-in-view:not(.ant-picker-cell-disabled),.el-pagination li,.ant-pagination-item,span,tr[data-row-key],[role="row"][data-row-key]';
export function controlMetadataBatch({elements,options,limit=Infinity}={elements:null}){
 function metadata(el,{readNavigationSelectors=[],dialogOpeners=[],dialogPreview=false,hoverTooltip=null,bindLink=false}={}){
 const visible=el.isConnected&&!!el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden'&&getComputedStyle(el).display!=='none';
 if(el.matches('[role="tooltip"]'))return {visible,type:null};
 if(!visible||el.disabled||el.getAttribute('aria-disabled')==='true'||el.matches('.disabled,.is-disabled,.ant-picker-cell-disabled,.ant-calendar-disabled-cell')||el.closest('.ant-calendar-disabled-cell,.ant-picker-cell-disabled')||el.closest('[contenteditable="true"],[data-sensitive],[data-agentos-secret]'))return {visible:false};
 const tag=el.tagName.toLowerCase(),calendar=el.closest('.el-picker-panel,.ant-picker-panel,.ant-calendar-picker-container,.ant-calendar,[role="grid"]'),option=el.matches('[role="option"],.el-select-dropdown__item,.ant-select-item-option'),pagination=el.closest('.el-pagination,.ant-pagination,[role="navigation"][aria-label*="pag" i]');
 const row=el.matches('tr[data-row-key],[role="row"][data-row-key]');
 const reviewedNavigation=readNavigationSelectors.some(selector=>el.matches(selector));
 const primaryLabel=reviewedNavigation?(el.getAttribute('aria-label')||el.getAttribute('title')||el.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > p')?.innerText):null;
 const title=el.matches('[role="menuitem"],[role="treeitem"]')?el.querySelector(':scope > .el-submenu__title,:scope > .ant-menu-submenu-title'):null;
 let label=(primaryLabel||(title??el).innerText||el.getAttribute('placeholder')||el.getAttribute('aria-label')||el.getAttribute('title')||el.getAttribute('name')||el.id||'').trim().slice(0,100);
 // Icon-only links are inspectable, never clickable until their own visible
 // accessibility tooltip supplies an action label. Do not borrow another icon's tooltip.
 if(tag==='a'&&!(primaryLabel||(title??el).innerText||el.getAttribute('aria-label')||el.getAttribute('title')||'').trim()){
  label='';
  const described=[el,...el.querySelectorAll('[aria-describedby]')].flatMap(n=>(n.getAttribute('aria-describedby')||'').split(/\s+/)).filter(Boolean);
  if(hoverTooltip?.element===el&&hoverTooltip.tooltip?.isConnected&&hoverTooltip.tooltip.getAttribute('role')==='tooltip'&&hoverTooltip.tooltip.getClientRects().length&&getComputedStyle(hoverTooltip.tooltip).visibility!=='hidden'&&hoverTooltip.tooltip.innerText.trim()===hoverTooltip.label)label=hoverTooltip.label;
  label=label||described.map(id=>document.getElementById(id)).filter(n=>n?.getAttribute('role')==='tooltip'&&n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden').map(n=>n.innerText.trim()).join(' ').slice(0,100);
  if(!label&&el.querySelector('svg,img,[class*="icon"]'))return {visible:true,label:'悬停识别图标操作'+(el.closest('tr,[role="row"]')?'：'+el.closest('tr,[role="row"]').innerText.trim().slice(0,60):''),type:'inspect',kind:'label-trigger',blocked:false};
 }
 if(/^(?:搜\s*索|查\s*询|重\s*置)$/.test(label))label=label.replace(/\s/g,'');
 // A hover-only menu reference does not authorize clicking an unlabeled icon.
 // Its visible options are independently classified after opening the menu.
 if(el.matches('.el-dropdown,.ant-dropdown-trigger,[aria-haspopup="menu"]'))return {visible:true,label:label||'悬停展开菜单',type:'inspect',kind:'menu-trigger',blocked:false};
 const localExpansion=/^(?:展开|收起)(?:全部|筛选|筛选条件|更多)?(?:\s*[（(](?:还有|共)?\s*\d+\s*(?:项|个)?[）)])?\s*[⌄⌃▾▴▼▲∨∧]?$/.test(label)||/^(?:expand|collapse)(?: all| filters)?(?:\s*\(\d+\))?$/i.test(label);
 const customContainer=['div','i'].includes(tag)&&!el.matches('[role],.el-submenu__title,.ant-menu-submenu-title,.ant-card-hoverable,.el-date-editor,.ant-picker,.ant-calendar-picker');
 const localInteractive=el.matches('button,[role=button],[aria-expanded]')||el.hasAttribute('onclick')||getComputedStyle(el).cursor==='pointer';
 // Never turn a container/ordinary paragraph into an action because its descendants contain a label.
 if(customContainer&&!reviewedNavigation&&!(el.matches('.ant-table-row-expand-icon,.el-table__expand-icon')||panelCandidate(el)||localExpansion&&localInteractive&&el.querySelectorAll('button,a,input,select,[role=button]').length===0))return {visible:true,label,type:null};
 function panelCandidate(node){return node.matches('.el-collapse-item__header,.ant-collapse-header');}
 // Status filters often expose their text on a label around a styled radio.
 // Select only a visible, enabled, labelled radio in an explicit radio group;
 // the independent request policy still denies business writes on change.
 const radioGroup=el.closest('[role="radiogroup"],[role="tablist"],.ant-radio-group,.el-radio-group,.t-radio-group');
 const radio=tag==='label'&&el.querySelectorAll('input[type="radio"]').length===1?el.querySelector('input[type="radio"]'):tag==='input'&&el.type==='radio'?el:null;
 const countedChoices=radioGroup&&[...radioGroup.querySelectorAll('label')].filter(n=>n.getClientRects().length);
 const searchBox=radioGroup?.closest('.search-box');
 const siblingForms=searchBox?[...searchBox.querySelectorAll('form')].filter(form=>form.getClientRects().length):[];
 const radioForm=radioGroup?.closest('form,.ant-form,.el-form')??(siblingForms.length===1?siblingForms[0]:null);
 const formButtons=radioForm?[...radioForm.querySelectorAll('button,[role=button]')].filter(n=>n.getClientRects().length).map(n=>n.innerText.trim().replace(/^(搜|查|重)\s+(索|询|置)$/,'$1$2')):[];
 const searchRadioForm=formButtons.some(t=>/^(?:(?:开始|执行)?(?:查询|搜索|检索)(?:\s*[\/／]\s*分析)?|(?:run|start|execute) (?:query|search)|search|query)$/i.test(t))&&!formButtons.some(t=>/保存|提交|审批|支付|删除|修改|创建|发布|save|submit|approve|delete|create|publish/i.test(t));
 const queryRadio=radioGroup&&(radioGroup.closest('[role=search]')||searchRadioForm||countedChoices.length>=2&&countedChoices.every(n=>/[（(]\s*\d+\s*[）)]\s*$/.test(n.innerText.trim())));
 if(radioGroup&&radio){
  if(!queryRadio)return {visible:true,label,type:null};
  const owner=radio.closest('label'),text=(owner?.innerText||radio.getAttribute('aria-label')||'').trim();
  if(!text||radio.disabled||radio.getAttribute('aria-disabled')==='true'||/password|secret|token|credential|密码|令牌|密钥/i.test([text,radio.name,radio.id].join(' ')))return {visible:true,label:text.slice(0,100),type:null};
  if(tag==='input'&&owner&&owner!==el)return {visible:true,label:text,type:null};
  return {visible:true,label:text.slice(0,100),type:'read-action',kind:'query-toggle',blocked:false};
 }
 const fieldGroup=el.closest('.el-form-item,.ant-form-item,[role="group"],label')??el.closest('.el-col,.ant-col');
 const singleField=fieldGroup&&[...fieldGroup.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(x=>x.getClientRects().length).length===1;
 const localLabel=singleField?fieldGroup.innerText?.trim():'';
 const fieldLabel=fieldGroup?.querySelector('.el-form-item__label,.ant-form-item-label,label')?.innerText?.trim()||(localLabel&&localLabel.length<=100?localLabel:'');
 if(['input','textarea'].includes(tag)&&fieldLabel)label=fieldLabel+' / '+label;
 const expansion=el.matches('.ant-table-row-expand-icon,.el-table__expand-icon');
 if(expansion)label=(el.classList.contains('ant-table-row-expanded')||el.classList.contains('el-table__expand-icon--expanded')||el.getAttribute('aria-expanded')==='true'?'收起':'展开')+'行详情：'+(el.closest('tr,[role="row"]')?.innerText??'').trim().slice(0,70);
 const panel=el.matches('.el-collapse-item__header,.ant-collapse-header');
 if(panel)label=(el.classList.contains('is-active')||el.getAttribute('aria-expanded')==='true'?'收起':'展开')+(el.closest('form,.el-form,.ant-form')?'筛选：':'面板：')+label;
 const dismiss=!!el.closest('dialog,[role="dialog"],.el-dialog,.el-drawer,.ant-modal,.ant-drawer')&&(el.matches('.el-dialog__headerbtn,.el-drawer__close-btn,.ant-modal-close,.ant-drawer-close,[aria-label="Close" i],[aria-label="关闭"]')||/^(关闭|取消|返回|close|cancel|back)$/i.test(label));
 if(dialogPreview&&!dismiss&&el.closest('dialog,[role="dialog"],.el-dialog,.ant-modal'))return {visible:true,label,type:null,blocked:true};
 const floatingDismiss=el.matches('button[type="button"],[role="button"]')
  && /^(?:关闭\s*(?:后台\s*)?(?:AI\s*)?助手(?:悬浮入口|悬浮窗|浮层)|close (?:the )?floating (?:AI )?assistant)$/i.test(el.getAttribute('aria-label')?.trim()??'')
  && [el.parentElement,el.parentElement?.parentElement].some(parent=>parent&&getComputedStyle(parent).position==='fixed');
 const localRangeApply=el.matches('button,[role="button"]')&&/^(?:应用(?:日期|时间)范围|apply (?:date|time) range)$/i.test(label)&&!!el.closest('[role="dialog"],dialog,.el-dialog,.ant-modal')?.querySelector('input[type="date"],input[type="datetime-local"],input[aria-label*="时间"],input[aria-label*="日期"],input[aria-label*="date" i],input[aria-label*="time" i]');
 const dateRange=el.closest('.daterangepicker');
 const rangeField=dateRange&&tag==='input'&&el.type==='text'&&!el.readOnly&&
  (el.name==='daterangepicker_start'?'开始时间':el.name==='daterangepicker_end'?'结束时间':null);
 const rangeCustom=dateRange&&el.matches('li[data-range-key]')&&/^(?:自定义(?:范围)?|custom range)$/i.test(label);
 const rangeApply=dateRange&&el.matches('button.applyBtn')&&!el.form&&
  /^(?:确定|应用|apply|ok)$/i.test(label)&&!!dateRange.querySelector('input[name="daterangepicker_start"]')&&
  !!dateRange.querySelector('input[name="daterangepicker_end"]');
 if(rangeField)label=rangeField;
 const picker=el.matches('.el-date-editor,.ant-picker,.ant-calendar-picker')||el.matches('input[readonly]')&&
  (!!el.closest('.el-date-editor,.ant-picker,.ant-calendar-picker,.el-select,[role="combobox"]')||reviewedNavigation&&el.type==='text');
 if(el.matches('.el-date-editor,.ant-picker,.ant-calendar-picker')&&el.querySelector('input:not([disabled])'))return {visible:true,label,type:null};
 if(el.matches('.el-date-editor,.ant-picker,.ant-calendar-picker'))label=fieldLabel||el.getAttribute('aria-label')||'日期范围选择';
 if(dismiss)label='关闭当前弹窗';
 if(floatingDismiss)label='收起页面悬浮助手';
 if(calendar&&!label){const c=String(el.className);label=/d-arrow-left|prev-year|super-prev/.test(c)?'上一年':/d-arrow-right|next-year|super-next/.test(c)?'下一年':/arrow-left|prev-month|prev-btn/.test(c)?'上个月':/arrow-right|next-month|next-btn/.test(c)?'下个月':'';}
 if(calendar&&el.matches('td,[role="gridcell"]')){const header=el.closest('.el-date-range-picker__content')?.querySelector('.el-date-range-picker__header')??calendar.querySelector('.el-date-picker__header,.ant-picker-header-view,.ant-calendar-header');label='日期选择：'+(el.getAttribute('title')||el.closest('td')?.getAttribute('title')||(header?.innerText??'').trim())+' '+label;}
 if(pagination&&!label)label=tag==='input'?'前往页码':el.matches('.btn-next,.ant-pagination-next')?'下一页':el.matches('.btn-prev,.ant-pagination-prev')?'上一页':'';
 if(reviewedNavigation&&/^\d+$/.test(label)){
  const cell=el.closest('td,[role="gridcell"]'),month=el.closest('.el-calendar')?.querySelector('.el-calendar__title')?.innerText?.trim();
  const date=cell?.getAttribute('data-date')||cell?.getAttribute('aria-label')||cell?.getAttribute('title')
    ||cell?.querySelector('.el-calendar-day > p')?.innerText?.trim();
  if(date)label=[month,date,'查看 '+label+' 条'].filter(Boolean).join(' · ').slice(0,100);
 }
 if(!label)return {visible:true,label,type:null};
 const mutation=/立即执行|执行一次|单次执行|立即运行|运行一次|重放|重发|重新发送|试运行|测试接口|接口测试|新增|创建|保存|修改|编辑|删除|启动|停止|触发|重跑|终止|发布|启用|禁用|提交|支付|注销|退出|作废|驳回|撤回|取消订单|关闭订单|确认收货|\b(add|create|save|update|edit|delete|remove|start|stop|trigger|execute|run|restart|reset|kill|publish|enable|disable|submit|approve|pay|logout|cancel|resend|replay)\b/i;
 const querySubmit=/^(?:(?:开始|执行)?(?:查询|搜索|检索)(?:\s*[\/／]\s*分析)?|(?:run|start|execute) (?:query|search))$/i.test(label);
 const stepButton=el.matches('button,[role="button"]')&&!(el.form&&el.type==='submit')&&/^(?:下一步|上一步|next step|previous step)$/i.test(label);
 const stepDialog=stepButton?el.closest('dialog,[role="dialog"],.el-dialog,.el-drawer,.ant-modal,.ant-drawer'):null;
 const titleId=stepDialog?.getAttribute('aria-labelledby');
 const labelledTitle=titleId&&document.getElementById(titleId);
 const stepTitle=stepDialog&&(stepDialog.getAttribute('aria-label')||
  (labelledTitle&&stepDialog.contains(labelledTitle)?labelledTitle.innerText:'')||
  stepDialog.querySelector(':scope > .el-dialog__header .el-dialog__title,:scope > .el-drawer__header > span,:scope > .ant-modal-content .ant-modal-title,:scope > .ant-drawer-header .ant-drawer-title,:scope > header > :is(h1,h2,h3)')?.innerText||'');
 const readStep=stepDialog&&/^(?:查看|浏览|预览|详情|view\b|preview\b|details\b)/i.test(stepTitle.trim())
  && ![...stepDialog.querySelectorAll('button,[role="button"]')].some(button=>
   button.getClientRects().length&&getComputedStyle(button).visibility==='visible'&&
   mutation.test((button.innerText||button.getAttribute('aria-label')||'').trim())&&
   !/^(?:取消|cancel)$/i.test((button.innerText||button.getAttribute('aria-label')||'').trim()));
 const dialogOpener=el.matches('button,[role="button"]')&&!el.closest('dialog,[role="dialog"],.el-dialog,.ant-modal')
  &&dialogOpeners.some(rule=>label===rule.label&&el.matches(rule.selector));
 const navigation=readStep||reviewedNavigation||el.matches('.ant-card-hoverable,[role="link"],[role="menuitem"],[role="treeitem"],[role="tab"],.el-submenu__title,.ant-menu-submenu-title');
 let type=null,kind=row?'row':'action';
 if(['input','textarea'].includes(tag)){
  const identity=[label,el.name,el.id,el.placeholder,el.getAttribute('aria-label')].join(' ');
  if(/password|passwd|secret|token|credential|authorization|api.?key|app.?key|密码|令牌|密钥/i.test(identity))return {visible:true,label,type:null};
  const queryScope=el.closest('form,[role=search],.el-form,.ant-form,[role=group]');
  const queryTextArea=tag==='textarea'&&!el.readOnly&&/搜索条件|查询条件|过滤条件|筛选条件|search|query|filter/i.test(label)&&queryScope&&[...queryScope.querySelectorAll('button,[role=button]')].some(b=>b.getClientRects().length&&/^(?:(?:开始|执行)?(?:查询|搜索|检索)(?:\s*[\/／]\s*分析)?|(?:run|start|execute) (?:query|search))$/i.test(b.innerText.trim()));
  if(queryTextArea){type='search';kind='field';}
  else if(picker||localRangeApply){type='read-action';kind='picker';}
  else if(rangeField){type='search';kind='field';}
  else if(tag==='input'&&!el.readOnly&&/^(text|search|date|datetime-local|number|month|week|time|tel)$/.test(el.type)){type='search';kind='field';}
 }else if(tag==='select'){type='select';kind='field';}
 else if(picker||localRangeApply||rangeCustom||rangeApply){type='read-action';kind='picker';}
 else if(expansion){type='read-action';kind='expansion';}
 else if(panel){type='read-action';kind='panel';}
 else if(dismiss||floatingDismiss){type='read-action';kind='dismiss';}
 else if(dialogOpener){type='read-action';kind='dialog-opener';}
 else if(option||calendar&&el.matches('button,td,[role="gridcell"]')||pagination){type='read-action';kind=option?'option':calendar?'calendar':'pagination';}
 else if(navigation){type='read-action';kind='navigation';}
 else if(querySubmit&&el.matches('button,[role=button]')){type='read-action';kind='query';}
 else if(tag==='a'||row||el.matches('[role="combobox"],[aria-haspopup="listbox"],[aria-haspopup="dialog"]')){type='read-action';}
 else if(localExpansion){type='read-action';kind='expansion-toggle';}
 else if(/^(?:更多|更多筛选|高级筛选|高级搜索|展开筛选|收起筛选|重置|查询|搜索|查看|详情|刷新|展开|收起|确定|返回|下一页|上一页|search|query|view|detail|refresh|next|previous|more|reset)$/i.test(label)||/查看|详情|日志/.test(label)){type='read-action';}
 // Suppress duplicate text children, but preserve the element's own semantic
 // role or an operator-reviewed navigation selector. A span can itself be the
 // accessible button; closest() includes that element, not only its parent.
 const plainReadTrigger=tag==='span'&&/^(?:查看|详情|view|details)$/i.test(label)&&localInteractive;
 if(plainReadTrigger&&type==='read-action')kind='detail-trigger';
 if(tag==='span'&&!plainReadTrigger&&!picker&&!calendar&&!option&&!expansion&&!panel&&!reviewedNavigation&&!(el.matches('[role="button"],[role="link"],[role="menuitem"],[role="tab"]'))&&(el.closest('button,a,[role="button"],[role="menuitem"],.el-select-dropdown__item')||!localExpansion&&!(/^(更多|更多筛选|高级筛选|高级搜索|展开筛选|收起筛选|返回)$/).test(label)))type=null;
 if(title||el.matches('[role="tab"]')&&[...el.querySelectorAll('button,[role="button"]')].some(child=>child.innerText?.trim()===label))type=null;
 // Fields, options and date cells change local query state; server writes remain independently blocked.
 const blocked=!['field','option','calendar','pagination','picker','dismiss','panel','expansion','row','query'].includes(kind)&&(mutation.test(label)||(!navigation&&/审批/.test(label)));
 if(blocked)type=null;
 const anchor=bindLink?el.closest('a[href]'):null;
 return {visible:true,label:row?'行详情：'+label:label,type,kind,blocked,...(bindLink?{linkHref:anchor?.href??null}:{}),...(type==='select'?{options:[...el.options].slice(0,100).map(x=>({value:x.value,label:x.textContent}))}:{})};
}
 if(elements===null)return metadata;
 let count=0;return elements.map(el=>{if(count>=limit)return null;const value=metadata(el,options);if(value?.type&&!value.blocked)count++;return value;});
}
export const controlMetadata=controlMetadataBatch();

export function websiteFields({secretSelector,full=false}){
 const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
 return [...document.querySelectorAll('input,textarea,select,[role="switch"],[role="checkbox"],[role="radio"]')].filter(e=>visible(e)&&!e.matches(secretSelector)&&!e.closest('[data-sensitive],[data-agentos-secret]')).slice(0,full?undefined:101).map(e=>{
  const group=e.closest('.el-form-item,.ant-form-item,label,[role="group"]')??e.closest('.el-col,.ant-col');
  const labels=[...group?.querySelectorAll('label,.el-form-item__label,.ant-form-item-label,span')??[]].filter(n=>n!==e&&/[:：]$/.test(n.innerText?.trim()??''));
  const local=group&&[...group.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(visible).length===1?group.innerText?.trim():'';
  const label=(e.getAttribute('aria-label')||labels[0]?.innerText||e.labels?.[0]?.innerText||(local&&local.length<=100?local:'')||e.placeholder||e.name||e.id||'字段').trim().slice(0,100);
  if(/password|passwd|secret|token|credential|authorization|api.?key|app.?key|密码|令牌|密钥/i.test([label,e.name,e.id,e.placeholder].join(' ')))return {label,value:'[已隐藏]',readOnly:true,disabled:!!e.disabled};
  const checkable=e.matches('input[type=checkbox],input[type=radio],[role=switch],[role=checkbox],[role=radio]');
  const selected=checkable?(e.matches('input')?(e.indeterminate?'mixed':e.checked):e.getAttribute('aria-checked')):undefined;
  let context='',selectedLabel='';
  if(checkable){
   const component=e.closest('[role=switch],.el-switch,.ant-switch,.el-radio,.ant-radio-wrapper,.el-checkbox,.ant-checkbox-wrapper')??e;
   selectedLabel=[...component.querySelectorAll('.el-switch__label.is-active,.ant-switch-inner,.el-radio__label,.ant-radio-wrapper > span:not(.ant-radio),.el-checkbox__label')].filter(visible).map(n=>n.innerText.trim()).filter(Boolean).join(' ').slice(0,160);
   for(let node=component.parentElement,depth=0;node&&depth<7;node=node.parentElement,depth++){
    const roots=new Set([...node.querySelectorAll('input[type=checkbox],input[type=radio],[role=switch],[role=checkbox],[role=radio]')].map(x=>x.closest('[role=switch],.el-switch,.ant-switch,.el-radio,.ant-radio-wrapper,.el-checkbox,.ant-checkbox-wrapper')??x));
    if(roots.size>1)break;
    const title=[...node.querySelectorAll('legend,h1,h2,h3,h4,.el-card__header,.ant-card-head-title,.title,[title]')].find(n=>visible(n)&&!component.contains(n)&&!n.closest('[data-sensitive],[data-agentos-secret]')&&n.innerText?.trim()&&n.innerText.trim().length<=160);
    if(title){context=title.innerText.trim();break;}
   }
  }
  return {label,...(context?{context}:{}),...(selectedLabel?{selectedLabel}:{}),...(checkable?{checked:selected===true||selected==='true'?true:selected===false||selected==='false'?false:selected==='mixed'?'mixed':null}:{}),value:String(e.tagName==='SELECT'?e.selectedOptions[0]?.textContent??e.value:e.value).slice(0,full?undefined:500),readOnly:!!e.readOnly,disabled:!!e.disabled};
 });
}

// Maintainer-reviewed single component selectors only, never model selectors or JS.
export function validateWebsiteNavigationSelectors(value){
 if(!Array.isArray(value)||value.length>32||value.some(s=>typeof s!=='string'||s.length>200||! /^(?:[.#][A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*)(?: (?:[.#][A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*)){0,3}$/.test(s)||/password|secret|token|credential/i.test(s)))throw new Error('只读导航控件必须为审核后的固定class/id选择器');
 return value;
}

export function validateWebsiteDialogOpeners(value){
 if(!Array.isArray(value)||value.length>16)throw Error('只读弹窗须登记固定页面、控件选择器及标签');
 for(const rule of value){
  if(!rule||Object.keys(rule).sort().join(',')!=='label,route,selector'
    ||typeof rule.route!=='string'||!/^\/[\w./-]*(?:#\/[\w./-]+)?$/.test(rule.route)||rule.route.includes('..')
    ||typeof rule.label!=='string'||!rule.label.trim()||rule.label.length>60||/[\r\n]/.test(rule.label))throw Error('只读弹窗入口定义无效');
  validateWebsiteNavigationSelectors([rule.selector]);
 }
 return value;
}

export function websiteDialogOpeners(url,rules=[]){
 const u=new URL(url);
 const route=u.pathname+(u.hash.startsWith('#/')?u.hash.split('?')[0]:'');
 return rules.filter(rule=>rule.route===route);
}
