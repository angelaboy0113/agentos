const escape = value => String(value).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));
const paragraph = text => '<p>'+escape(text)+'</p>';
const label = (name,text) => '<p><b>'+escape(name)+'</b>　'+escape(text)+'</p>';
const callout = (pending,content) => '<callout emoji="'+(pending?'⏳':'📌')+'" background-color="'+(pending?'light-yellow':'light-green')+'">'+content+'</callout>';
const oldSourceTimes = /（\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}(?:、\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2})*）$/;
const originTime = '(?:\\d{4}/\\d{1,2}/\\d{1,2} \\d{1,2}:\\d{2}:\\d{2}|转写位置 \\d+ 秒)';
const sourceTimes = new RegExp('（'+originTime+'(?:、'+originTime+')*）$');
const topicName = head => head.replace(/^议题 \d+｜/,'');
const pendingDecision = value => !value.trim() || /^待确认[。！!]?\s*$/.test(value);

function actionTable(rows) {
  const header = ['待办事项','负责人','截止'].map(x=>'<th background-color="light-gray"><p><b>'+x+'</b></p></th>').join('');
  const cells = rows.map(row=>'<tr>'+row.map(text=>'<td>'+paragraph(text)+'</td>').join('')+'</tr>').join('');
  return '<table><colgroup><col width="450"/><col width="104"/><col width="110"/></colgroup><thead><tr>'+header+'</tr></thead><tbody>'+cells+'</tbody></table>';
}

function lineParts(line) {
  const separator = line.indexOf('｜');
  return separator===-1 ? ['',line] : [line.slice(0,separator),line.slice(separator+1)];
}

function quoteBlock(value) {
  const [timing,...parts] = value.split('｜');
  const speaker = parts.length>1 ? parts.shift() : '';
  const quote = parts.join('｜') || timing;
  const time = parts.length ? timing.replace(/^\d{4}\/\d{1,2}\/\d{1,2} /,'') : '';
  const attribution = [speaker,time].filter(Boolean).join(' · ');
  return {
    quote,attribution,
    html:'<blockquote>'+paragraph(quote)+(attribution?'<p><span text-color="gray">'+escape(attribution)+'</span></p>':'')+'</blockquote>',
  };
}

export function meetingMinutesLayout(sections,{includeFigures=false}={}) {
  const overview = sections.find(s=>s.head==='材料来源与覆盖');
  const topics = sections.filter(s=>s.head.startsWith('议题 '));
  const actionLines = sections.find(s=>s.head==='待办')?.lines ?? [];
  const pendingLines = sections.find(s=>s.head==='待确认事项')?.lines ?? [];
  const body = [],lines = [],legacyLines = ['待办清单','还待确认'];
  const heading = text=>{body.push('<h1>'+escape(text)+'</h1>');lines.push(text);};
  const verify = text=>{if(text)lines.push(text);};
  const keep = text=>{verify(text);if(text)legacyLines.push(text);};

  heading('已定事项');
  const decisions = topics.flatMap(topic=>{
    const value = topic.lines.find(line=>line.startsWith('最终决定｜'))?.slice('最终决定｜'.length);
    return value&&!pendingDecision(value) ? [[topicName(topic.head),value]] : [];
  });
  if (!topics.length) for (const section of sections.filter(s=>['会议结论','已确认的业务口径'].includes(s.head))) {
    for (const line of section.lines) {
      legacyLines.push(line.replace(oldSourceTimes,''));
      if(line!=='无')decisions.push(['',line.replace(sourceTimes,'')]);
    }
  }
  if(decisions.length) {
    body.push(callout(false,decisions.map(([name,text])=>name?label(name,text):paragraph(text)).join('')));
    for(const [,text] of decisions)verify(text);
  } else body.push(paragraph('可核实转写中没有明确决定。'));

  heading('行动清单');
  const actions = actionLines.filter(line=>line!=='无').map(line=>line.replace(sourceTimes,''));
  const parseAction = line=>{
    const match=line.match(/^(.*?)｜负责人 (.*?)｜截止 (.*)$/);
    return match ? match.slice(1) : [line,'待确认','待确认'];
  };
  for(const line of actionLines.filter(line=>line!=='无')){
    const previous=line.replace(oldSourceTimes,'');
    const match=previous.match(/^(.*?)｜负责人 (.*?)｜截止 (.*)$/);
    legacyLines.push(...(match?match.slice(1):[previous]));
  }
  if(actions.length) {
    const rows=actions.map(parseAction);
    for(let i=0;i<rows.length;i+=25)body.push(actionTable(rows.slice(i,i+25)));
    for(const cell of rows.flat())verify(cell);
  } else body.push(paragraph('暂无已记录的待办。'));

  heading('仍需确认');
  const unresolved=pendingLines.filter(line=>line!=='无').map(line=>line.replace(sourceTimes,''));
  for(const line of pendingLines.filter(line=>line!=='无'))legacyLines.push(line.replace(oldSourceTimes,''));
  if(unresolved.length) {
    body.push(callout(true,'<ul>'+unresolved.map(text=>'<li>'+escape(text)+'</li>').join('')+'</ul>'));
    for(const line of unresolved)verify(line);
  } else body.push(paragraph('暂无记录。'));

  if(topics.length)heading('议题回顾');
  for(const topic of topics){
    const title=topicName(topic.head);
    body.push('<h2>'+escape(title)+'</h2>');verify(title);
    const parts=topic.lines.map(lineParts);
    const decision=parts.find(([key])=>key==='最终决定')?.[1];
    if(decision!==undefined){
      const pending=pendingDecision(decision);
      body.push(callout(pending,label(pending?'待确认':'决定',decision)));
      keep(decision);
      if(includeFigures)for(const figure of topic.figures??[])body.push(paragraph(figure.caption));
    }
    for(const [key,value] of parts){
      if(key==='最终决定'||key==='原话')continue;
      body.push(key?label(key,value):paragraph(value));keep(value);
    }
    for(const [key,value] of parts){
      if(key!=='原话')continue;
      const quote=quoteBlock(value);
      body.push(quote.html);keep(quote.quote);
      verify(quote.attribution);
    }
  }
  if(overview){
    body.push('<hr/>');heading('资料来源与覆盖');
    for(const line of overview.lines){body.push(paragraph(line));verify(line);}
  }
  return {body:body.join('\n'),lines,legacyLines};
}
