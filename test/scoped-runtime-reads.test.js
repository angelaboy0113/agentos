import test from 'node:test';
import assert from 'node:assert/strict';
import { EnrollmentCredentialService } from '../src/control-plane/enrollment-credentials.js';
import { WebsiteCredentialService } from '../src/control-plane/website-credentials.js';
import { pollEnrollments } from '../src/control-plane/environment-enrollment.js';
import { ContactDirectory } from '../src/control-plane/contact-directory.js';
import { TeamKnowledgeService } from '../src/control-plane/team-knowledge.js';

const history = 'unrelated-history'.repeat(50000);
function fixture() {
  const state = {
    jobs: [{id:'old',status:'completed',projectId:'other',result:{history}}],
    conversations: [{id:'old',status:'sent',senderId:'another',outcome:{history}}],
    questions: {old:{id:'old',projectId:'other',history}},
    cardMessages: {other:{messageId:'other',card:history}},
    environmentEnrollments: {old:{id:'old',status:'failed',projectId:'other',history}},
  };
  const store = {
    read(){ assert.fail('must not copy the complete history'); },
    select(fn) {
      const result = structuredClone(fn(state));
      assert.ok(!JSON.stringify(result ?? null).includes('unrelated-history'));
      return result;
    },
  };
  return { state, context:{ store, config:{dataDir:'no-such-synthetic-directory'}, projects:{ chatProjectMap:{group:'demo'}, projects:{demo:{}} } } };
}

test('ordinary concurrent messages never copy the complete history for login or contact routing', async () => {
  const {context, state} = fixture();
  const event={content:'请看本月报表',agent_profile:'a',chat_id:'group',chat_type:'group',sender_id:'person',message_id:'m'};
  const enrollment = new EnrollmentCredentialService(context);
  const website = new WebsiteCredentialService(context, {load:async()=>({environments:{}})});
  const directory = new ContactDirectory(context);
  const turn={chatId:'group',senderId:'person',projectId:'demo',questionId:'q',profile:'a'};
  state.conversations.push({...turn,id:'match',status:'sent',outcome:{contactQuery:'张',contactCandidates:['sample']}});
  await Promise.all(Array.from({length:12}, async()=>{
    assert.equal(await enrollment.handle(event),null);
    assert.equal(await website.handle(event),null);
    assert.deepEqual(await directory.pending(turn),[{query:'张',candidates:['sample']}]);
  }));
});

test('active enrollment polling detaches pending records, leaving unrelated jobs and past enrollments untouched', async () => {
  const {context,state}=fixture();
  context.config={dataDir:'no-such-synthetic-enrollment-directory'};
  state.environmentEnrollments.open={id:'open',kind:'mysql',status:'login_required',createdAt:new Date().toISOString()};
  await pollEnrollments(context);
  assert.equal(state.environmentEnrollments.open.status,'login_required');
});

test('knowledge recovery selects evidence and the opt-in jobs only', async () => {
  const {context,state}=fixture();
  const captured=[];
  const service=Object.create(TeamKnowledgeService.prototype);
  Object.assign(service,{context,settings:async()=>({enabled:true,teams:[{id:'group',projectId:'demo',enabledFrom:'2026-01-01'}]}),
    store:{open:async()=>{},scopeEntries:()=>[]},capture:job=>captured.push(job.id)});
  state.jobs.push({id:'new',projectId:'demo',createdAt:'2026-06-01'});
  await service.performRecovery();
  assert.deepEqual(captured,['new']);
});
