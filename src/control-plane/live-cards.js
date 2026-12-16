import { needsPrdAnswer, prdFormVersion, prdDelivered } from '../shared/prd-workspace.js';
import {jobTerminalMention,prdClarificationMention} from './requester-mention.js';
import {isDeepStrictEqual} from 'node:util';
import{deliveryHeld,deliveryFailure,deliveryFingerprint}from'../shared/delivery-retry.js';
import {withdrawnCardInert} from '../shared/withdrawn-delivery.js';
import {fitNativeCardTables} from './card-markdown-tables.js';
import {stateView} from '../shared/state-view.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resultPages,fitResultCard } from './result-presentation.js';
import { cardLocation, readMissingLocation, receiptLocation, stableCardId, withCardLocation } from './card-message-location.js';

const chatIdOf=value=>{if(!value||typeof value!=='object')return null;if(typeof value.chat_id==='string')return value.chat_id;for(const child of Object.values(value)){const id=chatIdOf(child);if(id)return id;}return null;};

export function messageIdOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.message_id === 'string') return value.message_id;
  for (const child of Object.values(value)) { const id = messageIdOf(child); if (id) return id; }
  return null;
}

function sameBrowserLoginRecipient(previous,next){
 if(previous?.kind!=='browser_login'||next?.kind!=='browser_login')return false;
 if(previous.replyTo!==next.replyTo||previous.profile!==next.profile||previous.replyInThread!==next.replyInThread)return false;
 const mentions=text=>[...new Set(String(text??'').match(/<at user_id="ou_[A-Za-z0-9]+"><\/at>/g)??[])].sort();
 const ids=mentions(previous.text);
 return ids.length>0&&JSON.stringify(ids)===JSON.stringify(mentions(next.text));
}

// Durable delivery outbox: a failed update NEVER reruns Codex or creates another task.
const prdMention = notice => ['prd_delivery','prd_preview'].includes(notice?.kind)
  || (notice?.kind === 'clarification' && notice.requestKey?.startsWith('prd:'));

// A preview alerts maintainers, but the form belongs to the original requester.
// Permit exactly the current form's notice, never an arbitrary change of recipient.
function previewToPrdForm(state,key,previous,next){
  if(!key.startsWith('question:')||previous?.kind!=='prd_preview'||next?.kind!=='clarification')return false;
  const q=state.questions?.[key.slice(9)];
  if(!q?.prd || q.archivedAt || q.prd.intake || !q.prd.previewDelivery?.sentAt
    || previous.profile!==q.profile || previous.replyTo!==q.messageId || !!previous.replyInThread!==!!q.replyInThread
    || previous.requestKey!=='preview:'+q.prd.previewDelivery.revision)return false;
  const job=state.jobs?.findLast(j=>j.questionId===q.id);
  if(!needsPrdAnswer(job)||prdDelivered(q,job)||job.prd.revision!==q.prd.previewDelivery.revision
    ||job.senderId!==q.senderId||job.projectId!==q.projectId||job.originProfile!==q.profile)return false;
  return isDeepStrictEqual(next,prdClarificationMention(q,job,prdFormVersion(q,job)));
}

export class LiveCards {
  constructor(store, feishu, { intervalMs = 3000, authorizeDestination } = {}) {
    this.authorizeDestination=authorizeDestination;
    this.store = store; this.feishu = feishu; this.intervalMs = intervalMs;
    this.workers = new Map(); this.closed = false;
    this.enabled = typeof feishu.replyCard === 'function' && typeof feishu.updateCard === 'function' && feishu.enabled !== false;
  }
  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => this.retry().catch(() => {}), 1000); this.timer.unref();
  }
  async stop() { this.closed = true; clearInterval(this.timer); await Promise.allSettled(this.workers.values()); }
  async upsert(key, card, destination, { terminal = false, immediate = false, resultText = '', terminalMention = null, generation = 0, guard, publicCompletionMention = false, deliveryToken, questionRound, forceRevision = false } = {}) {
    if(destination.visibility==='requester'&&(!destination.chatId||!/^ou_[A-Za-z0-9]+$/.test(destination.openId??'')))throw new Error('Private card destination invalid');
    if(publicCompletionMention&&!(terminal&&terminalMention?.kind==='directory_completion'&&destination.visibility==='requester'&&destination.strictGroup&&destination.contactChannel&&destination.openId===destination.contactChannel.requesterId))throw new Error('Public completion reminder requires the dedicated requester result');
    if(destination.visibility==='requester'&&card.body?.elements){
      card=structuredClone(card);
      card.body.elements.push({tag:'markdown',text_size:'notation',content:destination.contactChannel?'查人专用群：结果仅提问者和当前群主可见，群内原提问仍可见。':'私有交付：普通群仅你可见；话题群转机器人私聊。附件若有将通过私聊发送。你发在群里的原提问仍是群消息。'});
      const rewrite=node=>{if(!node||typeof node!=='object')return;for(const [k,v] of Object.entries(node)){if(typeof v==='string')node[k]=v.replace('结果将在本群卡片显示','结果仅向提问者交付');else rewrite(v);}};rewrite(card);
    }
    card=fitResultCard(card);
    if (Buffer.byteLength(JSON.stringify(card)) > 28_000) throw new Error('Card exceeds safe message limit');
    let withdrawn=false;
    await this.store.transact((state) => {
      // Recall is final for this question identity, including late terminal views
      // and startup re-rendering. Preserve the exact bound payload/receipt.
      if(key.startsWith('question:')&&state.questions?.[key.slice(9)]?.withdrawnAt){withdrawn=true;return;}
      guard?.(state);
      state.cardMessages ??= {};
      let existing = state.cardMessages[key];
      if (key.startsWith('question:') && state.questions?.[key.slice(9)]?.prd
        && existing?.terminalMention && !prdMention(existing.terminalMention)) {
        const alreadyDelivered = terminalMention?.kind === 'prd_delivery'
          && existing.mentionDelivered && existing.terminalMention.text === terminalMention.text;
        existing = {...existing, terminalMention: alreadyDelivered ? terminalMention : null, mentionDelivered: Boolean(alreadyDelivered)};
      }
      // A resolved/manual wait can become automatic recovery before dispatch.
      // Do not keep an obsolete waiting mention when the latest view needs none.
      if(['browser_login','clarification','environment_approval'].includes(existing?.terminalMention?.kind)&&!terminalMention)existing={...existing,terminalMention:null,mentionDelivered:false};
      if (generation && (!key.startsWith('question:') || !Number.isSafeInteger(generation) || generation < 1)) throw new Error('Invalid card generation');
      if ((existing?.generation ?? 0) > generation) return;
      if (existing && JSON.stringify(existing.destination) !== JSON.stringify(destination)) throw new Error('Card identity cannot change');
      const reopening = generation > (existing?.generation ?? 0);
      if (deliveryToken && existing?.deliveryToken === deliveryToken && existing.terminal && terminal && !reopening) return;
      if (existing?.terminal && !terminal && !reopening) return; // Late progress cannot overwrite a conclusion.
      const replacingWaitingMention = !reopening && (terminal || terminalMention?.kind==='prd_preview') && ['browser_login', 'environment_approval', 'environment_setup_missing','clarification','prd_preview'].includes(existing?.terminalMention?.kind)
        && terminalMention && (previewToPrdForm(state,key,existing.terminalMention,terminalMention)||!terminalMention.kind||terminalMention.kind==='prd_delivery'||terminalMention.kind==='prd_preview'&&existing.terminalMention.kind!=='prd_preview'||existing.terminalMention.kind==='clarification'&&terminalMention.kind==='clarification'&&existing.terminalMention.requestKey!==terminalMention.requestKey);
      const refreshLoginNotice=!reopening&&sameBrowserLoginRecipient(existing?.terminalMention,terminalMention);
      if (!reopening && !replacingWaitingMention && !refreshLoginNotice && existing?.terminalMention && terminalMention
        && JSON.stringify(existing.terminalMention) !== JSON.stringify(terminalMention)) throw new Error('Requester mention identity cannot change');
      const proposed = { ...existing, destination, card, terminal, generation, overflow: [],
        ...(questionRound?{questionRound:structuredClone(questionRound)}:{}),
        deliveryToken: deliveryToken ?? (!reopening ? existing?.deliveryToken : undefined),
        mentionDelivered: reopening || replacingWaitingMention ? false : existing?.mentionDelivered,
        publicCompletionMention: publicCompletionMention || (!reopening && existing?.publicCompletionMention) || false,
        terminalMention: destination.visibility==='requester'&&!publicCompletionMention?null:(replacingWaitingMention || refreshLoginNotice&&!existing.mentionDelivered) ? terminalMention : (reopening ? null : existing?.terminalMention) ?? (terminal || ['browser_login','environment_approval','environment_setup_missing','clarification','prd_preview'].includes(terminalMention?.kind) ? terminalMention : null),
        detailPages: resultPages(resultText),
        revision: (existing?.revision ?? 0) + 1, updatedAt: new Date().toISOString() };
      // A startup repair/duplicate progress must not create a new outbox revision
      // when payload, identity, details and notification semantics are identical.
      const prior=state.cardMessages[key];
      if(!forceRevision&&prior&&Object.keys(proposed).every(k=>['revision','updatedAt'].includes(k)||JSON.stringify(proposed[k])===JSON.stringify(prior[k])))return;
      state.cardMessages[key]=proposed;
    });
    if(withdrawn)return;
    if (immediate) return this.flush(key, true);
    this.flush(key).catch(() => {});
  }
  async retry() {
    if (this.closed) return;
    if(this.retrying)return this.retrying;
    const work=(async()=>{
      const keys=await stateView(this.store,s=>Object.entries(s.cardMessages??{}).filter(([key,v])=>!deliveryHeld('cardMessages',v)&&!withdrawnCardInert(s,key,v)&&v.error!=='原消息已撤回，停止更新'&&(v.retiredMessageIds?.length||Object.values(v.prdReminders??{}).some(r=>r.submitted&&r.messageId&&!r.recalledAt&&!deliveryHeld('prdReminder',r)&&Date.now()>=(r.retryAt??0))||v.revision!==v.deliveredRevision||(v.terminalMention&&!v.mentionDelivered))&&Date.now()>=(v.retryAt??0)).map(([key])=>key));
      if(this.afterRetry)this.afterRetry().catch(()=>{});
      for(const key of keys)this.flush(key).catch(()=>{});
    })();this.retrying=work;try{await work;}finally{this.retrying=null;}
  }
  async flush(key, force = false) {
    if (this.closed) return;
    if (this.workers.has(key)) {
      await this.workers.get(key);
      return force ? this.flush(key, true) : undefined;
    }
    const worker = this.deliver(key, force);
    this.workers.set(key, worker);
    try { return await worker; } finally { if (this.workers.get(key) === worker) this.workers.delete(key); }
  }
  async cleanupPrivate(key){
    const entry=await stateView(this.store,s=>s.cardMessages?.[key]);
    if(entry?.destination.visibility!=='requester')return;
    for(const id of entry.retiredMessageIds??[]){
      try{await this.feishu.deletePrivateCard(id,{profile:entry.destination.profile});
        await this.store.transact(s=>{const e=s.cardMessages[key];e.retiredMessageIds=(e.retiredMessageIds??[]).filter(x=>x!==id);});
      }catch{return;} // Retain cleanup outbox. Never publish or rerun the business task.
    }
  }
  async recallPrdReminder(key) {
    const entry = await stateView(this.store, s => s.cardMessages?.[key]);
    for (const [requestKey, reminder] of Object.entries(entry?.prdReminders ?? {})) {
      if (!reminder.submitted || !/^om_[A-Za-z0-9]+$/.test(reminder.messageId ?? '') || reminder.recalledAt
        || deliveryHeld('prdReminder',reminder) || Date.now() < (reminder.retryAt??0)
        || reminder.messageId === entry.messageId || reminder.messageId === entry.destination.replyTo) continue;
      try {
        await this.feishu.recallMessage(reminder.messageId, { profile: entry.destination.profile });
      } catch (error) {
        // A previously completed recall is idempotent across crash recovery.
        if (!/\b230011\b|message was withdrawn/i.test(String(error.message))) {
          await this.store.transact(state => {
            const current = state.cardMessages[key]?.prdReminders?.[requestKey];
            if (current?.messageId !== reminder.messageId) return;
            if (deliveryFailure('prdReminder',current,reminder,error)) {
              current.retryAt = Date.now() + Math.min(15*60_000, 1000*2**current.deliveryRetry.attempts);
            }
          });
          continue;
        }
      }
      await this.store.transact(state => {
        const current = state.cardMessages[key]?.prdReminders?.[requestKey];
        if (current?.messageId === reminder.messageId) current.recalledAt = new Date().toISOString();
      });
    }
  }

  async deliver(key, force) {
    await this.cleanupPrivate(key);
    if (key.startsWith('question:')) await this.recallPrdReminder(key);
    let {entry, location} = await stateView(this.store, s => {
      const entry = s.cardMessages?.[key];
      return withdrawnCardInert(s,key,entry) ? {} : {entry, location:cardLocation(s,key,entry)};
    });
    if(deliveryHeld('cardMessages',entry))return entry.messageId;
    if (entry?.error==='原消息已撤回，停止更新') return entry.messageId;
    if (!entry || (entry.revision === entry.deliveredRevision && (!entry.terminalMention || entry.mentionDelivered))) return entry?.messageId;
    // A local maintenance hold prevents external edits while operator approval is pending.
    if (entry.messageId) {
      try {
        const heldIds = JSON.parse(await readFile(path.join(path.dirname(this.store.file), 'card-updates.paused'), 'utf8'));
        if (heldIds.includes(entry.messageId)) return entry.messageId;
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!force && (Date.now() < (entry.retryAt ?? 0) || (!entry.terminal && Date.now() - (entry.sentAt ?? 0) < this.intervalMs))) return;
    try {
      // Upgrade a restored/retrying outbox independently of business execution.
      const fitted=fitResultCard(entry.card);
      if(JSON.stringify(fitted)!==JSON.stringify(entry.card)){
        const repaired=await this.store.transact(state=>{
          const current=state.cardMessages?.[key];
          if(!current||current.revision!==entry.revision||current.generation!==entry.generation)return null;
          current.card=fitted;current.revision++;current.retryAt=0;
          current.deliveryRepair={kind:'card_layout',at:new Date().toISOString()};
          return structuredClone(current);
        });
        if(!repaired)return;
        entry=repaired;
      }
      await this.authorizeDestination?.(entry.destination,entry);
      const options = { strictGroup:entry.destination.strictGroup, replyInThread: entry.destination.replyInThread, profile: entry.destination.profile, idempotencyKey: `aos-card-${createHash('sha256').update(key).digest('hex').slice(0, 32)}` };
      let messageId = entry.messageId;
      const privateCard=entry.destination.visibility==='requester';
      let privateDeliveryKind=entry.privateDeliveryKind,privateDeliveryChatId=entry.privateDeliveryChatId;
      // A native ephemeral card is replaced on each update. Its previous
      // receipt must never appear on the replacement, even in a private view.
      const editable = !privateCard || privateDeliveryKind === 'dm';
      let locationReceipt;
      const lookup = location?.topic && !location.threadId && location.sourceId && this.feishu.getMessage
        && (messageId || privateCard) && entry.revision !== entry.deliveredRevision && Date.now() >= (entry.locationLookupAfter ?? 0);
      if (lookup) {
        locationReceipt = await readMissingLocation(this.feishu, location, !privateCard && entry.destination.replyTo ? messageId : null);
        // The source may have been recalled or superseded during the read.
        const valid = await stateView(this.store,s=>{
          const current=s.cardMessages?.[key];
          return current?.revision===entry.revision && current.messageId===entry.messageId
            && current.error!=='原消息已撤回，停止更新' && !withdrawnCardInert(s,key,current) && !deliveryHeld('cardMessages',current)
            && !(key.startsWith('question:') && s.questions?.[key.slice(9)]?.withdrawnAt);
        });
        if (!valid) return messageId;
        if (locationReceipt) location = {...location,...locationReceipt};
      }
      const wire = withCardLocation(entry.card, location, editable ? messageId : undefined);
      if(privateCard){
       if(entry.revision!==entry.deliveredRevision){
        if(typeof this.feishu.sendPrivateCard!=='function'||typeof this.feishu.deletePrivateCard!=='function')throw new Error('Private card transport unavailable');
        if(privateDeliveryKind==='dm'&&messageId){await this.feishu.updateCard(messageId,wire,options);}
        else {const result=await this.feishu.sendPrivateCard(entry.destination.chatId,entry.destination.openId,wire,options);
          messageId=messageIdOf(result);if(!messageId)throw new Error('Private card returned no message ID');privateDeliveryKind=result.private_delivery_kind??'ephemeral';privateDeliveryChatId=privateDeliveryKind==='dm'?chatIdOf(result):null;}
       }
      }
      else if (messageId) {
        if (entry.revision !== entry.deliveredRevision) await this.feishu.updateCard(messageId, wire, options);
      }
      else {
        const result = entry.destination.replyTo
          ? await this.feishu.replyCard(entry.destination.replyTo, wire, options)
          : await this.feishu.sendCard(entry.destination.chatId, wire, options);
        messageId = messageIdOf(result);
        if (!messageId) throw new Error('Card send returned no message ID');
        if (entry.destination.replyTo) locationReceipt = receiptLocation(location,result.data ?? result,messageId);
      }
      // Record the actual ID before any extra I/O. A first POST leaves one
      // recoverable PATCH in the same outbox. A newer view can absorb it.
      const fillId = !entry.messageId && stableCardId(messageId) && location && (!privateCard || privateDeliveryKind === 'dm')
        && withCardLocation(entry.card,location,messageId) !== entry.card;
      let noticeRevision = entry.revision;
      await this.store.transact((state) => {
        if(privateCard&&entry.messageId&&entry.messageId!==messageId){state.cardMessages[key].retiredMessageIds=[...new Set([...(state.cardMessages[key].retiredMessageIds??[]),entry.messageId])];}
        Object.assign(state.cardMessages[key], { messageId, ...(privateCard?{privateDeliveryKind,privateDeliveryChatId}:{}), deliveredRevision: entry.revision,
          sentAt: Date.now(), failures: 0, retryAt: 0 });
        const current = state.cardMessages[key];
        if (locationReceipt) {
          current.locationReceipt = locationReceipt;
          delete current.locationLookupAfter;
        } else if (lookup) {
          // A denied read must not slow every progress update or cause polling.
          current.locationLookupAfter = Date.now() + 60_000;
        }
        if (current.revision === entry.revision) {
          delete current.error;
          if (fillId) noticeRevision = ++current.revision;
        }
      });
      if(privateCard)await this.cleanupPrivate(key);
      const {latest,questionReady,suppressPrdNotice}=await stateView(this.store,fresh=>{
       const question=key.startsWith('question:')?fresh.questions?.[key.slice(9)]:null;
       return {latest:fresh.cardMessages[key],suppressPrdNotice: Boolean(question?.prd && entry.terminalMention && !prdMention(entry.terminalMention)),questionReady:!question||(question.generation<=entry.generation
        &&!fresh.conversations.some(t=>t.questionId===question.id&&['queued','thinking','decided'].includes(t.status))
        &&!fresh.jobs.some(j=>j.questionId===question.id&&['queued','running','cancelling','awaiting_approval',...(['browser_login','clarification'].includes(entry.terminalMention?.kind)?[]:['awaiting_clarification']),...(entry.terminalMention?.kind==='environment_approval'?[]:['awaiting_environment_approval'])].includes(j.status)))};
      });
      if (suppressPrdNotice && !entry.mentionDelivered) await this.store.transact(state => {
        const current=state.cardMessages[key];
        if (current?.revision===noticeRevision) current.terminalMention=null;
      });
      if (!suppressPrdNotice && (!privateCard || entry.publicCompletionMention) && entry.terminalMention && !entry.mentionDelivered && latest.revision === noticeRevision && (questionReady || entry.terminalMention.kind==='prd_preview') && (entry.terminalMention.kind!=='clarification'||await stateView(this.store,s=>{const jobs=(s.jobs??[]).filter(j=>key.startsWith('question:')?j.questionId===key.slice(9):j.id===entry.terminalMention.jobId),j=jobs.at(-1);const m=entry.terminalMention,q=key.startsWith('question:')?s.questions?.[key.slice(9)]:null;if(m.requestKey?.startsWith('prd:')){const version=q?.prd?.intake?.version??(q?.prd&&needsPrdAnswer(j)?String(q.generation):null);return (j?.id??null)===m.jobId&&version!==null&&m.requestKey==='prd:'+version&&!s.cardMessages[key]?.prdReminders?.[m.requestKey]?.submitted;}return j?.id===m.jobId&&jobTerminalMention(j)?.requestKey===m.requestKey;}))) {
        if(entry.publicCompletionMention)await this.authorizeDestination?.(entry.destination,entry);
        const notice = await this.feishu.reply(entry.terminalMention.replyTo, entry.terminalMention.text, {
          profile: entry.terminalMention.profile, replyInThread: entry.terminalMention.replyInThread ?? entry.destination.replyInThread,
          idempotencyKey: `aos-mention-${createHash('sha256').update(['clarification','prd_preview'].includes(entry.terminalMention.kind)?`${key}:${entry.generation}:${entry.terminalMention.kind}:${entry.terminalMention.requestKey}`:entry.generation ? `${key}:${entry.generation}` : key).digest('hex').slice(0, 32)}`,
        });
        await this.store.transact((state) => {
          const current = state.cardMessages[key], requestKey = entry.terminalMention.requestKey;
          const messageId = messageIdOf(notice);
          if (requestKey?.startsWith('prd:') && messageId && messageId !== entry.terminalMention.replyTo) {
            current.prdReminders ??= {};
            current.prdReminders[requestKey] = { ...current.prdReminders[requestKey], messageId };
          }
          if (current.generation === entry.generation) Object.assign(state.cardMessages[key], { mentionDelivered: true, failures: 0, retryAt: 0 });
        });
        if (entry.terminalMention.requestKey?.startsWith('prd:')) await this.recallPrdReminder(key);
      }
      // Long reports stay in the same card. Never resume legacy plaintext overflow on restart.
      await this.store.transact(s=>{const c=s.cardMessages[key];if(c&&deliveryFingerprint('cardMessages',c)===deliveryFingerprint('cardMessages',entry))delete c.deliveryRetry;});
      if (fillId && !this.closed) {
        // Re-read the latest view, holds, withdrawal and authorization. Never
        // replay the POST or report failure of a successfully delivered reply.
        try { await this.deliver(key,true); } catch { /* PATCH retry is durable. */ }
      }
      return messageId;
    } catch (error) {
      const withdrawn = /(?:\b230011\b|message was withdrawn)/i.test(String(error?.message ?? error));
      await this.store.transact((state) => {
        const current = state.cardMessages[key];
        if(!current||deliveryFingerprint('cardMessages',current)!==deliveryFingerprint('cardMessages',entry))return;
        if(withdrawnCardInert(state,key,current)){current.error='原消息已撤回，停止更新';current.retryAt=0;return;}
        if (withdrawn) Object.assign(current, { deliveredRevision: current.revision, failures: 0, retryAt: 0, error: '原消息已撤回，停止更新' });
        else {
          current.failures = (current.failures ?? 0) + 1;
          current.retryAt = Date.now() + Math.min(60_000, current.failures * 5000);
          current.error = '消息投递失败，等待重试'; // Never persist raw CLI credentials in public status.
          deliveryFailure('cardMessages',current,entry,error);
          // Deterministic platform layout rejection needs a new representation,
          // not unlimited retries of the identical rejected card.
          if(/(?:\b11310\b|card table number over limit)/i.test(String(error?.message ?? error))
            &&current.revision===entry.revision&&current.generation===entry.generation){
            const fallback=fitResultCard(fitNativeCardTables(current.card,0));
            if(JSON.stringify(fallback)!==JSON.stringify(current.card)){
              current.card=fallback;current.revision++;current.retryAt=0;
              current.deliveryRepair={kind:'card_table_limit',at:new Date().toISOString()};
            }
          }
        }
      });
      if (withdrawn) return entry.messageId;
      throw error;
    }
  }
}
