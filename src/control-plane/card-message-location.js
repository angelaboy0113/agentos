import { fitResultCard } from './result-presentation.js';

// Only opaque Feishu identifiers. Never interpret task IDs, answer text, user
// input, or a model's own threadId as message metadata.
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value) ? value : undefined;
const message = value => valid(/^om_[a-zA-Z0-9_-]{1,128}$/, value);
const thread = value => valid(/^omt_[a-zA-Z0-9_-]{1,128}$/, value);
const chat = value => valid(/^oc_[a-zA-Z0-9_-]{1,128}$/, value);

export function feishuLocationFields(event) {
  const feishuThreadId = thread(event?.thread_id), feishuRootId = message(event?.root_id);
  return { ...(feishuThreadId && {feishuThreadId}), ...(feishuRootId && {feishuRootId}) };
}

// Resolve the immutable original question separately from this round's turn.
// Private follow-ups routed back from a DM are not part of the group thread.
export function cardLocation(state, key, entry) {
  if (entry?.card?.schema !== '2.0' || !Array.isArray(entry.card.body?.elements)) return;
  const d = entry.destination;
  const source = key.startsWith('directory-owner:') && d.visibility === 'requester' && d.contactChannel
    ? d.sourceKey : key;
  const [kind, id] = (source ?? '').split(':');
  const question = kind === 'question' && state.questions?.[id];
  const job = kind === 'job' && state.jobs?.find(j => j.id === id);
  const record = question || job || (kind === 'chat' && state.conversations?.find(t => t.id === id));
  if (!record || !d.profile || record.withdrawnAt || record.sourceChatId
    || (record.visibility === 'requester') !== (d.visibility === 'requester')) return;
  const profile = job ? (d.visibility === 'requester' ? job.originProfile ?? job.agentProfile : job.agentProfile) : record.profile;
  const chatId = chat(record.chatId);
  if (profile !== d.profile || !chatId || (d.chatId && d.chatId !== chatId)) return;
  const visibleTurn = t => t.questionId === question.id && t.profile === profile && t.projectId === question.projectId
    && t.chatId === chatId && t.chatType === 'group' && !t.sourceChatId
    && (t.visibility === 'requester') === (record.visibility === 'requester');
  // Some older questions advanced their root turn while the delivery target
  // stayed frozen. Recover that anchor only from the exact same question.
  let anchor = record;
  if (question && d.replyTo && d.replyTo !== record.messageId) {
    anchor = state.conversations?.find(t => t.messageId === d.replyTo && visibleTurn(t));
    if (!anchor) return;
  }
  const sameOrigin = !job || !job.originProfile || job.originProfile === profile;
  const sourceId = job ? (sameOrigin && (message(job.originMessageId) || message(job.replyToMessageId) || message(job.sourceMessageId))) || undefined
    : message(anchor.messageId);
  if (d.replyTo && d.replyTo !== sourceId) return;
  if (!sourceId && !job) return;

  const direct = (record.chatType ?? record.originChatType) === 'p2p';
  const cached = entry.locationReceipt;
  const bound = cached?.chatId === chatId && cached.profile === profile && cached.sourceId === sourceId ? cached : null;
  const threadId = !direct && (thread(anchor.feishuThreadId) || thread(bound?.threadId));
  const rootId = !direct && (message(anchor.feishuRootId) || message(bound?.rootId) || message(anchor.threadRootId));
  const turnId = question && (entry.questionRound?.turnId ?? d.sourceTurnId ?? question.latestTurnId);
  const turn = turnId && (turnId !== question.rootTurnId || anchor !== record) && state.conversations?.find(t => t.id === turnId);
  const latestId = turn && visibleTurn(turn)
    && (!threadId || !turn.feishuThreadId || threadId === turn.feishuThreadId) && message(turn.messageId);
  return {chatId,profile,sourceId,direct,threadId,rootId,latestId,topic:!direct && !!(threadId || d.replyInThread || record.replyInThread)};
}

// The response to an in-thread POST and a read of the original message are
// trusted only for the exact scope. A private delivery receipt describes the
// recipient's DM, never the original group.
export function receiptLocation(loc, row, expectedId) {
  if (!loc || loc.direct || !message(expectedId) || row?.message_id !== expectedId
    || row.chat_id !== loc.chatId || row.deleted || !thread(row.thread_id)
    || (loc.threadId && loc.threadId !== row.thread_id)) return;
  const rootId = message(row.root_id) || loc.rootId;
  return {profile:loc.profile, chatId:loc.chatId, sourceId:loc.sourceId, threadId:row.thread_id, ...(rootId && {rootId})};
}

export async function readMissingLocation(client, loc, replyId) {
  // A reply may be readable even when the originating message has no
  // thread_id. Never accept a different parent, group or private reply.
  for (const id of [loc.sourceId, message(replyId)].filter(Boolean)) {
    try {
      const row = await client.getMessage(id, {profile:loc.profile,timeoutMs:2500});
      if (id !== loc.sourceId && row?.parent_id !== loc.sourceId) continue;
      const verified = receiptLocation(loc,row,id);
      if (verified) return verified;
    } catch { /* The original answer can still be delivered. */ }
  }
}

const code = value => '\x60' + value + '\x60';
function locationText(loc, cardId) {
  const lines = ['**消息定位**', (loc.direct ? '会话 ID' : '群 ID') + '（chat_id） ' + code(loc.chatId)];
  if (!loc.direct) lines.push('话题 ID（thread_id） ' + (loc.threadId ? code(loc.threadId) : loc.topic ? '飞书暂未返回' : '非话题消息'));
  if (loc.rootId && loc.rootId !== loc.sourceId) lines.push('根消息 ID（root_id） ' + code(loc.rootId));
  if (loc.sourceId) lines.push('提问消息 ID（message_id） ' + code(loc.sourceId));
  if (loc.latestId && loc.latestId !== loc.sourceId) lines.push('本轮补充消息 ID（turn_message_id） ' + code(loc.latestId));
  if (message(cardId)) lines.push('卡片消息 ID（card_message_id） ' + code(cardId));
  return lines.join('\n');
}

// Wire-only decoration preserves the canonical outbox, content hashes,
// callback authorization, page versions and every business result verbatim.
export function withCardLocation(card, loc, cardId) {
  if (!loc) return card;
  const elements = [...card.body.elements];
  const block = {tag:'markdown',element_id:'message_location',text_size:'normal',content:locationText(loc,cardId)};
  const i = elements.findIndex(e => e.tag === 'collapsible_panel' && ['result_details','message_details'].includes(e.element_id));
  if (i < 0) {
    elements.push({tag:'collapsible_panel',element_id:'message_details',expanded:false,padding:'12px',
      header:{title:{tag:'plain_text',content:'查看消息定位'}},elements:[block]});
  } else {
    const panel = elements[i];
    elements[i] = {...panel,elements:[block,...panel.elements.filter(e=>e.element_id !== 'message_location')]};
  }
  const fitted = fitResultCard({...card,body:{...card.body,elements}});
  // If a card with no pageable result is already at the hard transport limit,
  // the original action/form takes precedence over optional metadata.
  return Buffer.byteLength(JSON.stringify(fitted)) <= 28_000 ? fitted : card;
}

export const stableCardId = message;
