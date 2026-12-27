import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuthoring, sqliteStore } from '../sdk/index.mjs';

const host = {
  id: 'sample',
  discover: () => ({ snapshot: 'v1', status: 'COMPLETE', entries: [] }),
  isolation: () => ({ operations: [] }),
  semantics: () => null,
};
const packet = {
  instructions: 'Test',
  readHostSemantics: () => ({ entries: [] }),
  prepareCandidateTool: () => ({ name: 'prepare_candidate' }),
};
const session = { actor: 'owner', sessionId: 'browser', authorize() {} };
const input = { version: 0, operationId: 'op', action: 'send', text: 'What can I do?' };
const reply = { calls: [], text: 'No actions available.', usage: { inputTokens: 1, outputTokens: 1 } };

test('only a durable explicit disable permits the native path without a selection', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const app = createAuthoring({ host, store: sqliteStore(db) });
  await assert.rejects(app.selected(), /STALE_CONTEXT/);
  await app.command(session, { version: 0, operationId: 'disable', action: 'disable' });
  assert.equal(await app.selected(), null);
  db.exec('DELETE FROM authoring');
  await assert.rejects(app.selected(), /Missing authoring checkpoint/);
});

for (const mode of ['success', 'reservation failure', 'lost access', 'cancel', 'stale']) {
  test(`SDK SQLite: ${mode} at the provider boundary`, async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const saved = sqliteStore(db), stop = new AbortController();
    let calls = 0, allowed = true;
    const store = { ...saved, async append(next, verify) {
      await new Promise(setImmediate);
      if (mode === 'reservation failure' && next.phase.phase === 'DISPATCH') throw new Error('Write failed');
      return saved.append(next, verify);
    } };
    const provider = { maxMicros: 5, reserveMicros: 5, async complete() {
      calls++;
      const state = saved.read();
      assert.equal(state.phase.phase, 'DISPATCH');
      assert.equal(state.reservedMicros, 5);
      if (mode === 'lost access') allowed = false;
      if (mode === 'cancel') stop.abort();
      if (mode === 'stale') await createAuthoring({ host, store, provider }).command(session,
        { version: state.version, operationId: 'new', action: 'disable' });
      return reply;
    } };
    const app = () => createAuthoring({ host, store, packet, provider });
    const send = app().command({ ...session, signal: stop.signal, authorize() { assert.ok(allowed); } }, input);
    if (mode === 'success') assert.equal((await send).messages.at(-1).text, reply.text);
    else await assert.rejects(send);
    const state = await app().read(session);
    assert.equal(state.messages.length, mode === 'success' ? 2 : 1);
    assert.deepEqual(await app().command(session, input), state);
    await assert.rejects(app().command({ ...session, sessionId: 'other' }, input), /STALE_CONTEXT/);
    if (mode === 'success') await assert.rejects(app().command(session,
      { ...input, version: state.version, operationId: 'next' }), /SPEND_LIMIT/);
    assert.equal(calls, mode === 'reservation failure' ? 0 : 1);
  });
}
