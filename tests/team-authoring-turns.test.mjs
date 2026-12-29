import test from 'node:test';
import assert from 'node:assert/strict';
import { openData } from '../src/data.mjs';
import { createScopedAuthoringTurns } from '../src/team-authoring-turns.mjs';
import { estimateAuthoringMicros } from '../src/authoring-config.mjs';
import { digest, json } from '../src/extension-catalog.mjs';

test('Studio history stays within 64 KiB for combined presentation and examples', t => {
  const db = openData(':memory:');
  t.after(() => db.close());
  const definitionId = 'history-test', targetKey = 'TEAM:history', id = 'discussion';
  db.prepare(`INSERT INTO authoring_conversations
    (id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
    VALUES (?,'maya','new',1,'run','REVIEW_AVAILABLE',0,0,?,'[]','{}',0)`)
    .run(id, JSON.stringify({ definitionId, targetKey }));
  const insert = db.prepare('INSERT INTO authoring_messages VALUES (?,\'maya\',?,?,?)');
  const offer = { text: 'a'.repeat(32700) };
  const messages = [{ id: 'question', role: 'user' }, { id: 'run-assistant', role: 'assistant', offer },
    { id: 'run-confirm', role: 'host', receipt: { status: 'CHECK_FAILED', offerDigest: digest(json(offer)) } }];
  for (const [i, item] of messages.entries()) insert.run(id, i + 1, item.id, JSON.stringify(item));
  const turns = createScopedAuthoringTurns({ db, access() {}, shared: {
    definitionId, allowsDiscussions: () => true, message(_actor, _key, item, receipt) {
      return { ...item, ...(item.offer && {
        orderedExamples: [{ text: 'é'.repeat(16400) }], offerCheck: { status: receipt.status, eligible: false },
      }) };
    },
  } });
  const page = turns.older('maya', targetKey, 3, {}, id);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 65536);
  assert.equal(page.before, 2);
  assert.deepEqual(page.messages.map(({ sequence, offerCheck, orderedExamplesOmitted, orderedExamples }) =>
    ({ sequence, offerCheck, orderedExamplesOmitted, orderedExamples })), [
    { sequence: 2, offerCheck: { status: 'CHECK_FAILED', eligible: false }, orderedExamplesOmitted: true, orderedExamples: undefined },
  ]);
  assert.deepEqual(turns.older('maya', targetKey, page.before, {}, id).messages.map(message => message.id), ['question']);
});

test('usage estimates price observed tokens without inventing cache discounts', () => {
  assert.equal(estimateAuthoringMicros('openai', { input_tokens: 100, output_tokens: 10 }), 370);
  assert.equal(estimateAuthoringMicros('openai', { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 101 } }), null);
  assert.equal(estimateAuthoringMicros('anthropic', { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20,
    cache_creation_input_tokens: 30, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 } }), 20);
  assert.equal(estimateAuthoringMicros('anthropic', { input_tokens: 100_000, output_tokens: 10, cache_read_input_tokens: 1 }), 50_026);
  assert.equal(estimateAuthoringMicros('anthropic', { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: -1 }), null);
});
