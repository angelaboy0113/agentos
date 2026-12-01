const escape = value => String(value).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));
const label = (name, text) => '<p><b>'+escape(name)+'</b>　'+escape(text)+'</p>';
const list = rows => '<ul>'+rows.map(item => '<li>'+escape(item)+'</li>').join('')+'</ul>';
const stripSourceTimes = line => line.replace(/（\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}(?:、\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2})*）$/, '');

export function meetingMinutesLayout(sections,{includeFigures=false}={}) {
  const overview = sections.find(s => s.head === '材料来源与覆盖');
  const topics = sections.filter(s => s.head.startsWith('议题 '));
  const actions = (sections.find(s => s.head === '待办')?.lines ?? []).map(stripSourceTimes);
  const unresolved = (sections.find(s => s.head === '待确认事项')?.lines ?? []).map(stripSourceTimes);
  const appendix = [];
  const body = [];
  const evidence = ['待办清单','还待确认'];
  const add = (name, text) => { body.push(label(name,text)); evidence.push(text); };
  if (topics.length) {
    body.push('<h1>先看结论</h1>');
    for (const topic of topics) {
      const title = topic.head.split('｜').at(-1);
      const decision = topic.lines.find(line => line.startsWith('最终决定｜'))?.slice(5);
      if (decision && decision !== '待确认。') add(title, decision);
    }
  } else {
    for (const section of sections.filter(s => ['会议结论','已确认的业务口径'].includes(s.head))) {
      body.push('<h1>'+escape(section.head)+'</h1>',list(section.lines.map(stripSourceTimes)));
      evidence.push(...section.lines.map(stripSourceTimes));
    }
  }
  body.push('<h1>待办清单</h1>');
  const actionRows = actions.map(line => line.match(/^(.*?)｜负责人 (.*?)｜截止 (.*)$/));
  if (actionRows.length && actionRows.every(Boolean)) {
    const tableHead = ['事项','负责人','截止'].map(x=>'<th background-color="light-gray"><p><b>'+x+'</b></p></th>').join('');
    const cells = actionRows.map(row=>'<tr>'+row.slice(1).map(x=>'<td><p>'+escape(x)+'</p></td>').join('')+'</tr>').join('');
    body.push('<table><colgroup><col width="490"/><col width="115"/><col width="115"/></colgroup><thead><tr>'+tableHead+'</tr></thead><tbody>'+cells+'</tbody></table>');
    evidence.push(...actionRows.flatMap(row=>row.slice(1)));
  } else {
    body.push(list(actions.length ? actions : ['无']));
    evidence.push(...actions);
  }
  if (topics.length) body.push('<h1>分议题记录</h1>');
  for (const topic of topics) {
    const title = topic.head.split('｜').at(-1);
    body.push('<h2>'+escape(title)+'</h2>');
    const quotes = [];
    for (const line of topic.lines) {
      const [key,...parts] = line.split('｜');
      const value = parts.join('｜');
      if (key === '原话') {
        const reference = parts.shift().replace(/^\d{4}\/\d{1,2}\/\d{1,2} /,'');
        quotes.push('<blockquote>'+label(reference,parts.join('｜'))+'</blockquote>');
        evidence.push(parts.join('｜'));
      } else if (key === '最终决定') {
        const pending = value === '待确认。';
        body.push('<callout emoji="'+(pending?'🟡':'📌')+'" background-color="'+(pending?'light-yellow':'light-blue')+'">'+label(key,value)+'</callout>');
        evidence.push(value);
        if (includeFigures) for (const figure of topic.figures ?? []) body.push('<p>'+escape(figure.caption)+'</p>');
      } else add(key,value);
    }
    if (quotes.length) appendix.push('<h2>'+escape(title)+'</h2>',...quotes);
  }
  body.push('<h1>还待确认</h1>',list(unresolved.length ? unresolved : ['无']));
  evidence.push(...unresolved);
  if (appendix.length) body.push('<hr/>','<h1>附录｜关键决定原话</h1>',...appendix);
  if (overview) body.push('<h1>材料与覆盖范围</h1>',...overview.lines.map(line=>'<p>'+escape(line)+'</p>'));
  return {body:body.join('\n'),lines:evidence};
}
