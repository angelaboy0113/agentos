import { writeFile, rm, readFile, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Document, Packer, Paragraph, HeadingLevel } from 'docx';
import { larkIdempotencyKey, runLarkCli } from './lark-cli.js';
import { meetingMinutesLayout } from './meeting-minutes-layout.js';

export const meetingError = code => Object.assign(new Error(code), { meetingCode: code });
const normalized = text => String(text ?? '').replace(/\s+/g, '');
const paragraph = block => block?.text?.elements?.map(e => e.text_run?.content ?? '').join('').trim();
const validId = /^[a-zA-Z0-9_-]{6,150}$/;
const digest = buffer => createHash('sha256').update(buffer).digest('hex');
function screenshotFilename(session,id) {
  if (!/^mtg-[a-f0-9]{16}$/.test(session.id) || !/^[a-f0-9]{16}$/.test(id)) throw meetingError('meeting_screenshot_unverified');
  return session.id+'-'+id+'.jpg';
}

// The create API has no client idempotency key. Only a definite rejection
// permits another POST. Timeouts and unreadable replies can hide a created doc.
function meetingDocumentCreateError(error) {
  const match = /^lark-cli exited \d+: (\{[\s\S]*\})\s*$/.exec(error?.message ?? '');
  let failure;
  try { failure = JSON.parse(match?.[1]).error; } catch {}
  const code = Number.isInteger(failure?.code) ? failure.code : undefined;
  const logId = /^[A-Za-z0-9]{12,80}$/.test(failure?.log_id ?? '') ? failure.log_id : undefined;
  const rejected = code !== undefined && (
    failure.type === 'authorization' || failure.type === 'rate_limit'
    || ['invalid_parameters','rate_limit','rate_limited','too_many_requests','app_scope_not_applied'].includes(failure.subtype)
    || code === 99991400
  );
  return Object.assign(meetingError(rejected ? 'document_creation_rejected' : 'document_creation_unverified'),
    {rejected, diagnostic:{code,logId}});
}

export function createMeetingTransport(context, settings, run = runLarkCli) {
  const profile = settings.profile;
  const options = {profile, cliEntry:context.config.feishu.cliEntry};
  const call = (args, extra) => run([...args, '--as', 'bot', '--json'], {...options, ...extra});
  const api = async (method, route, params, body) => (await call(['api', method, route,
    ...(params ? ['--params', JSON.stringify(params)] : []), ...(body ? ['--data', JSON.stringify(body)] : [])])).data;
  const drive = async (operation, token, extra = []) => (await call(['drive', operation, '--token', token, '--type', 'docx', ...extra])).data;
  const waitForMeeting = error => /\b(?:121003|121027)\b/.test(error.message);
  const notices = new Map([['121003','waiting_admission'],['121027','waiting_ai_summary']]);

  async function details(id) {
    const data = await api('GET', '/open-apis/vc/v1/meetings/'+id, {with_participants:true, user_id_type:'open_id'});
    if (data?.meeting?.id !== id) throw meetingError('meeting_details_unavailable');
    return data.meeting;
  }

  async function documentMembers(token) {
    const permissions = (await drive('+permission-get-setting', token))?.permission_public;
    if (permissions?.link_share_entity !== 'closed' || permissions?.external_access_entity !== 'closed') {
      throw meetingError('document_acl_unverified');
    }
    const data = await drive('+member-list', token);
    if (!Array.isArray(data?.items) || data.has_more) throw meetingError('document_acl_unverified');
    return data.items;
  }

  async function ensureAudience(session, token, audience) {
    const members = await documentMembers(token);
    const allowed = members.every(item => item.member_type === 'appid' && item.member_id === session.appId
      || item.member_type === audience.type && item.member_id === audience.id);
    if (!allowed) throw meetingError('document_acl_unverified');
    return members.some(item => item.member_type === audience.type && item.member_id === audience.id
      && ['edit', 'full_access', audience.perm].includes(item.perm));
  }

  async function readBody(token) {
    return (await api('GET', '/open-apis/docx/v1/documents/'+token+'/raw_content'))?.content ?? '';
  }

  async function children(token) {
    const items = [],seen = new Set();
    let cursor;
    do {
      const page = await api('GET','/open-apis/docx/v1/documents/'+token+'/blocks/'+token+'/children',
        {page_size:100,...(cursor ? {page_token:cursor} : {})});
      if (!Array.isArray(page?.items) || (page.has_more && (!page.page_token || seen.has(page.page_token)))) {
        throw meetingError('meeting_figure_readback_failed');
      }
      items.push(...page.items);
      cursor = page.has_more ? page.page_token : null;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }

  async function insertFigures(session,token,figures) {
    const cwd = path.join(context.config.dataDir,'meeting-sessions');
    const placed = [];
    for (const figure of figures) {
      const file = screenshotFilename(session,figure.id);
      if (digest(await readFile(path.join(cwd,file))) !== figure.sha256) throw meetingError('meeting_screenshot_unverified');
      const before = await children(token);
      const anchors = before.filter(block => paragraph(block) === figure.caption);
      if (anchors.length !== 1 || !validId.test(anchors[0].block_id)) throw meetingError('meeting_figure_anchor_failed');
      const anchor = anchors[0].block_id;
      await call(['docs','+media-insert','--doc',token,'--file',file,'--type','image'],{cwd});
      const old = new Set(before.map(block => block.block_id));
      const added = (await children(token)).filter(block => !old.has(block.block_id) && block.block_type === 27 && block.image?.token);
      if (added.length !== 1 || !validId.test(added[0].block_id)) throw meetingError('meeting_figure_readback_failed');
      await call(['docs','+update','--doc',token,'--command','block_move_after','--block-id',anchor,'--src-block-ids',added[0].block_id]);
      placed.push({anchor,token:added[0].image.token,caption:figure.caption});
    }
    return placed;
  }

  async function verifyFigures(token,figures) {
    const blocks = await children(token);
    return figures.every(figure => {
      const index = blocks.findIndex(block => block.block_id === figure.anchor);
      return index >= 0 && paragraph(blocks[index]) === figure.caption
        && blocks[index+1]?.block_type === 27 && blocks[index+1]?.image?.token === figure.token;
    });
  }

  return {
    async lookup(number, sender, now) {
      const end = Math.floor(now / 1000);
      const data = await api('GET', '/open-apis/vc/v1/meetings/list_by_no', {
        meeting_no:number, start_time:String(end - 90*24*60*60 + 1), end_time:String(end), page_size:100,
      });
      if (!Array.isArray(data?.meeting_briefs) || data.has_more) throw meetingError('meeting_lookup_unavailable');
      // Feishu's meeting-number lists can omit status, even for ongoing meetings.
      const running = [];
      const candidates = data.meeting_briefs.filter(item => item.meeting_no === number);
      for (const id of new Set(candidates.map(item => item.id))) {
        if (!/^\d+$/.test(id ?? '')) throw meetingError('meeting_lookup_unavailable');
        const meeting = await details(id);
        if (meeting.meeting_no === number && meeting.status === 2) running.push(meeting);
      }
      if (running.length === 0) return null;
      if (running.length !== 1) throw meetingError('meeting_lookup_unavailable');
      const [meeting] = running;
      if (!(meeting.participants ?? []).some(item => item.id === sender && item.user_type === 1
        && item.status === 2 && item.is_external === false)) throw meetingError('meeting_requester_unverified');
      return meeting;
    },
    details,
    async screenshot(session,id,directory) {
      const filename = screenshotFilename(session,id), file = path.join(directory,filename);
      try {
        const result = await call(['vc','+meeting-screenshot','--meeting-id',session.meetingId,
          '--output',filename],{cwd:directory,timeoutMs:15_000});
        await chmod(file,0o600);
        const bytes = await readFile(file);
        const sha256 = digest(bytes);
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.length !== result.data?.size_bytes
          || sha256 !== result.data.sha256) throw meetingError('meeting_screenshot_unverified');
        return sha256;
      } catch (error) {
        await rm(file,{force:true});
        throw error;
      }
    },
    async join(session) {
      try {
        const response = await call(['vc', '+meeting-join', '--meeting-number', session.number]);
        const meeting = response.data?.meeting;
        if (!meeting?.id) throw meetingError('meeting_join_unverified');
        if (meeting.id !== session.meetingId || meeting.meeting_no !== session.number) {
          if (/^\d+$/.test(meeting.id)) {
            await call(['vc', '+meeting-leave', '--meeting-id', meeting.id]).catch(() => {});
          }
          throw meetingError('meeting_identity_changed');
        }
      } catch (error) {
        if (!waitForMeeting(error)) throw error;
        throw meetingError(notices.get(error.message.match(/\b(?:121003|121027)\b/)[0]));
      }
    },
    async events(session, window) {
      const result = await call(['vc', '+meeting-events', '--meeting-id', session.meetingId, '--page-size', '100',
        '--start', new Date(window.start).toISOString(), '--end', new Date(window.end).toISOString(),
        ...(window.cursor ? ['--page-token', window.cursor] : [])]);
      return result.data;
    },
    async reply(messageId, body) {
      return context.feishu.reply(messageId, body, {profile, replyInThread:true});
    },
    async direct(session, message, key, recipient = session.senderId) {
      const sent = await context.feishu.sendCheckinMessage({profile, receiveId:recipient,
        receiveIdType:'open_id', type:'text', content:{text:message}, uuid:larkIdempotencyKey(session.id+'-'+key)});
      const id = sent?.data?.message_id ?? sent?.message_id;
      if (!id) throw meetingError('meeting_dm_unverified');
      return id;
    },
    async shareMinutes(session, token, recipients) {
      const allowed = new Set([session.senderId,...recipients]);
      const checked = async () => {
        const members = await documentMembers(token);
        if (!members.every(m => (m.member_type === 'appid' && m.member_id === session.appId)
          || (m.member_type === 'openid' && allowed.has(m.member_id)))) throw meetingError('document_acl_unverified');
        return new Set(members.filter(m => m.member_type === 'openid' && ['view','edit','full_access'].includes(m.perm))
          .map(m => m.member_id));
      };
      const existing = await checked();
      for (const recipient of recipients) {
        if (existing.has(recipient)) continue;
        try {
          await drive('+member-add', token, ['--member-id',recipient,'--member-type','openid','--perm','view','--yes']);
        } catch {
          // Read back every recipient before sending, even when the grant response was lost.
        }
      }
      return checked();
    },
    async sendFile(session, title, sections, directory, kind = 'minutes') {
      const filename = session.id+(kind === 'preview' ? '-会议初稿预览.docx' : '-会议纪要.docx');
      const document = new Document({sections:[{children:[
        new Paragraph({text:title, heading:HeadingLevel.TITLE}),
        ...sections.flatMap(({head, lines}) => [
          new Paragraph({text:head, heading:HeadingLevel.HEADING_1}),
          ...lines.map(text => new Paragraph({text})),
        ]),
      ]}]});
      const file = directory+'/'+filename;
      await writeFile(file, await Packer.toBuffer(document), {mode:0o600});
      try {
        const sent = await context.feishu.replyFile(session.messageId, file, {profile, privateRecipient:session.senderId,
          idempotencyKey:session.id+'-'+kind+'-file', privateStaging:true});
        if (!(sent?.data?.message_id ?? sent?.message_id)) throw meetingError('meeting_file_unverified');
      } finally {
        await rm(file, {force:true});
      }
    },
    async document(session, title, sections, audience, state, save, {styled = false} = {}) {
      const legacyCheckpoint = styled && !state.layoutVersion && Boolean(state.token);
      const figures = styled ? sections.flatMap(section => section.figures ?? []) : [];
      const layout = styled ? meetingMinutesLayout(sections) : null;
      const lines = layout?.lines ?? sections.flatMap(section => [section.head, ...section.lines]);
      const xmlEscape = str => str.replace(/[<>&]/g, char => ({'<':'&lt;', '>':'&gt;', '&':'&amp;'})[char]);
      const body = layout?.body ?? sections.map(({head, lines}) => '<h1>'+xmlEscape(head)+'</h1>\n'
        +lines.map(line => '<p>'+xmlEscape(line)+'</p>').join('\n')).join('\n');
      if (!state.token) {
        if (state.creating) throw meetingError('document_creation_unverified');
        state.creating = true;
        if (styled) state.layoutVersion = 2;
        await save();
        let result;
        try {
          result = await api('POST', '/open-apis/docx/v1/documents', null, {title});
        } catch (error) {
          const failure = meetingDocumentCreateError(error);
          state.createFailure = {reason:failure.meetingCode, ...failure.diagnostic};
          if (failure.rejected) delete state.creating;
          await save();
          throw failure;
        }
        const token = result?.document?.document_id;
        if (!/^[A-Za-z0-9]+$/.test(token ?? '')) {
          state.createFailure = {reason:'document_creation_unverified'};
          await save();
          throw meetingError('document_creation_unverified');
        }
        state.token = token;
        delete state.creating;
        await save();
      }
      const {token} = state;
      let granted = await ensureAudience(session, token, audience);
      const verified = async () => {
        const content = normalized(await readBody(token));
        if (lines.every(line => content.includes(normalized(line)))) return true;
        return Boolean(legacyCheckpoint && (granted || state.figureDelivery?.status === 'verified')
          && layout.legacyLines.every(line => content.includes(normalized(line))));
      };
      if (!granted && figures.length && !state.figureDelivery) {
        const overwrite = content => call(['docs','+update','--doc',token,'--command','overwrite',
          '--doc-format','xml','--content','-'],{input:content,timeoutMs:90_000});
        try {
          await overwrite(meetingMinutesLayout(sections,{includeFigures:true}).body);
          const placed = await insertFigures(session,token,figures);
          if (!await verifyFigures(token,placed) || !await verified()) throw meetingError('meeting_figure_readback_failed');
          state.figureDelivery = {status:'verified',placed};
        } catch {
          await overwrite(body);
          if (!await verified() || (await children(token)).some(block => block.block_type === 27)) {
            throw meetingError('meeting_figure_fallback_unverified');
          }
          state.figureDelivery = {status:'omitted'};
        }
        await save();
      }
      if (!await verified()) {
        if (granted || state.figureDelivery?.status === 'verified') throw meetingError('shared_document_readback_changed');
        await call(['docs', '+update', '--doc', token, '--command', 'overwrite', '--doc-format', 'xml', '--content', '-'],
          {input:body, timeoutMs:90_000});
        if (!await verified()) throw meetingError('document_content_unverified');
      }
      if (state.figureDelivery?.status === 'verified' && !await verifyFigures(token,state.figureDelivery.placed)) {
        throw meetingError('meeting_figure_readback_failed');
      }
      if (!granted) {
        if (styled && !legacyCheckpoint) state.layoutVersion = 2;
        await drive('+member-add', token, ['--member-id', audience.id, '--member-type', audience.type,
          '--perm', audience.perm, '--yes']);
        granted = await ensureAudience(session, token, audience);
      }
      if (!granted) throw meetingError('document_acl_unverified');
      return new URL('/docx/'+token, settings.documentOrigin).href;
    },
  };
}
