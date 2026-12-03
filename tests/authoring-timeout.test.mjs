import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { openData, taskService } from '../src/data.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { tideGaugeOffer } from './fixtures/team-sequence-issuer.mjs';

test('Team timeout discards a late tool reply and saved-work recovery does not dispatch', async t => {
  const db = openData(':memory:'), lifecycle = createLifecycle(db), capability = createTeamCapability(db);
  const { id } = taskService(db).createProject('maya', { name: 'Synthetic timeout', mode: 'TEAM' });
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    OPENAI_API_KEY: 'offline', KEIR_AI_MAX_USD: '20' });
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const started = Promise.withResolvers();
  let calls = 0, cleanup = 0, compiled = 0;
  const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
    sharedCompletionCompiler: { compile() { compiled++; assert.fail('No compiler call is expected'); } },
    fetchImpl(_, { signal }) {
      calls++;
      return new Promise(resolve => {
        signal.addEventListener('abort', () => resolve(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({
              status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
              output: [{ type: 'function_call', call_id: 'late', name: 'offer_proposal',
                arguments: JSON.stringify(tideGaugeOffer(id, false, true)) }],
            })));
          },
          cancel() { cleanup++; },
        }), { headers: { 'content-type': 'application/json' } })), { once: true });
        started.resolve();
      });
    } });
  t.after(async () => { await service.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion, lease = { sessionId: 'offline-timeout', current: () => true };
  const target = `TEAM:${id}`, operationId = randomUUID();
  const sent = await api.turn('maya', target, { operationId, text: 'Check an equipment loan.',
    expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
  assert.equal(sent.conversation.status, 'RUNNING');
  await started.promise;
  deadline.abort();
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[60_000]]);
  const { conversation } = await api.wait('maya', target, lease, sent.conversation.id);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.code, 'PROVIDER_TIMEOUT');
  assert.equal(conversation.offer, null);
  const dispatches = db.prepare(`SELECT kind,outcome,reserved_micros,estimated_micros FROM authoring_dispatches
    WHERE run_id=?`).all(conversation.runId).map(row => ({ ...row }));
  assert.deepEqual(dispatches, [{ kind: 'provider', outcome: 'UNKNOWN',
    reserved_micros: config.reserveMicros, estimated_micros: null }]);
  assert.deepEqual(service.allowance(), { estimatedMicros: 0, heldMicros: config.reserveMicros });
  const recovered = api.recoverDiscussion('maya', target, lease, operationId);
  assert.equal(recovered.conversation.runId, conversation.runId);
  assert.equal(recovered.conversation.offer, null);
  assert.doesNotMatch(JSON.stringify(recovered), /Verify the tide gauge/);
  assert.equal(capability.state('maya', id).draftVersion, 0);
  assert.equal(capability.state('maya', id).selection.revisionId, null);
  assert.equal(calls, 1);
  assert.equal(compiled, 0);
  assert.equal(cleanup, 1);
});
