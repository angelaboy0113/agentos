import {currentUserQuestion} from './user-request-scope.js';
// Unknown, amount, breakdown, ranking and explicit file requests retain intake.
export function countAnswerOnly(job){
 const text=String(currentUserQuestion(job));
 if(!text||/(?:导出|下载|清单|明细|逐[条店户人项]|每[个家位月日天周]|排名|排行|趋势|分别列|按.{0,12}(?:分组|汇总|统计)|金额|费用|余额|销售额|预算|制作|生成|文件|附件|报表|表格|excel|csv|xlsx|ppt|word|html|h5|pdf|json|zip|export|download|breakdown|ranking)/i.test(text))return false;
 return /(?:多少[家个人条项]?|几[家个人条项]|数量|总数|门店数|客户数|人数|how many|count of)/i.test(text);
}
// An existence lookup for a specific record asks for details only if found.
// An explicit file request still requires the user's requested format.
function conditionalRecordLookup(text){
 return !/(?:导出|下载|附件|文件|报表|表格|Excel|CSV|XLSX|export|download|file)/i.test(text)
  && /(?:单据|订单|工单|运单|发票|记录编号|单号)(?:编号|号)?[：:\s“「"]*(?:[A-Z]{1,6}[-_]?)?\d{5,}(?:[-_]\d+)*\b|\b(?:[A-Z]{1,6}[-_]?)?\d{5,}(?:[-_]\d+)*\b[”」"\s]*(?:这个|这张|这笔|这条|号)?(?:单据|订单|工单|运单|发票|记录)/i.test(text)
  && /(?:是否(?:能|可以)?(?:找到|查到|存在)|有(?:没有|无)|能否(?:找到|查到))/.test(text)
  && /(?:如果有|如有|若有|有的话|如果查到|如查到)[^。！？]{0,30}(?:列出|展示|给出|告诉|提供)/.test(text);
}
export function requiresTabularFile(job){
 return job.tabularDelivery===true&&!countAnswerOnly(job)&&!conditionalRecordLookup(String(currentUserQuestion(job)));
}
