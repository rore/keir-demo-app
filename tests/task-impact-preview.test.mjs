import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { openData, taskService } from '../src/data.mjs';
import { openStudio } from './fixtures/scoped-studio.mjs';

test('selected Personal tasks preview exact native tag changes without writes or provider work', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected outbound request'); });
  const db = openData(':memory:');
  const { app, login } = await openStudio(db, { authoring: {
    fetchImpl() { assert.fail('Preview contacted the provider'); },
  } });
  t.after(async () => { await app.close(); db.close(); });
  const tasks = taskService(db);
  const project = tasks.createProject('maya', { name: 'Preview work' }).id;
  const create = (title, tags = []) => tasks.createTask('maya', { projectId: project, title, tags }, { operationId: randomUUID() });
  const changed = await create('Send proposal');
  const present = await create('Proposal sent', ['evidence']);
  const outside = await create('Review proposals');
  const full = await create('Proposal archive', Array.from({ length: 8 }, (_, index) => `tag-${index}`));
  const large = await create('Proposal ' + '測'.repeat(100));
  const maya = await login('maya');
  const sam = await login('sam');
  const url = '/api/task-impact/preview';
  const criteria = { tag: ' Evidence ', terms: ['proposal'], mode: 'WHOLE_WORD', ignoreCase: true };
  const input = { kind: 'MANUAL', taskIds: [changed.id, present.id, outside.id, changed.id], criteria };
  const read = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const before = read();
  const writes = db.prepare('SELECT total_changes() AS count');
  const count = writes.get().count;
  const response = await maya(url, input);
  assert.equal(response.statusCode, 200, response.body);
  const report = response.json();
  assert.equal(report.confirmable, true);
  assert.deepEqual(report.rows.map(({ id, state, before, after }) => ({ id, state, before, after })), [
    { id: changed.id, state: 'CHANGE', before: [], after: ['evidence'] },
    { id: present.id, state: 'UNCHANGED', before: ['evidence'], after: ['evidence'] },
    { id: outside.id, state: 'EXCLUDED', before: [], after: [] },
  ]);
  const unavailable = await maya(url, { ...input, taskIds: [full.id, large.id] });
  assert.equal(unavailable.statusCode, 200, unavailable.body);
  assert.deepEqual(unavailable.json().rows.map(({ state }) => state), ['INVALID', 'FAILED']);
  assert.equal(unavailable.json().confirmable, false);
  assert.equal((await sam(url, input)).statusCode, 404);
  assert.equal((await maya(url, { ...input, taskIds: Array(101).fill(changed.id) })).statusCode, 400);
  assert.equal((await maya(url, { kind: 'HYPOTHETICAL_IMPORT' })).statusCode, 422);
  assert.deepEqual(read(), before);
  assert.equal(writes.get().count, count);
  assert.equal(outbound.mock.callCount(), 0);
});
