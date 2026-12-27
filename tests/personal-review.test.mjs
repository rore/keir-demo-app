import assert from 'node:assert/strict';
import test from 'node:test';
import model from '../extensions/personal-review/dcm.json' with { type: 'json' };
import { evaluatePersonalReview } from '../src/personal-review.mjs';

const sections = [{ id: 'tags', label: 'Missing tags' }, { id: 'due', label: 'Missing due date' }];
const task = (id, title, fields = {}) => ({
  id, title, projectName: 'Work', projectId: 'work', tags: [], status: 'open', priority: 'normal', hasDueDate: false, ...fields,
});
const snapshot = { truncated: false, tasks: [
  task('b', 'Send proposal'), task('a', 'Send proposal'), task('due', 'Review proposals', { tags: ['work'] }),
  task('hidden', 'Done', { status: 'completed' }), task('failed', 'Invalid result'), task('expired', 'Could not finish'),
  task('unscanned', 'Not yet reached'),
] };

test('the read-only host groups once in reviewed order and never counts failure or expiry as hidden', async () => {
  let time = 1;
  const deadline = { clock: { nowMs: () => time }, expiresAtMs: 10 };
  const calls = [];
  const result = await evaluatePersonalReview({ snapshot, sections, deadline, authorize: () => {}, evaluate: async (id, facts, bound) => {
    calls.push(id);
    assert.equal(bound, deadline);
    assert.deepEqual(Object.keys(facts).sort(), Object.keys(model.types.TaskReviewInput.fields).sort());
    if (facts.status === 'COMPLETED') return { visible: false };
    if (id === 'failed') return { visible: true, sectionId: 'not-reviewed', reason: 'No tags' };
    if (id === 'expired') time = deadline.expiresAtMs;
    return facts.tags.length ? { visible: true, sectionId: 'due', reason: 'No due date' }
      : { visible: true, sectionId: 'tags', reason: 'No tags' };
  } });
  assert.deepEqual(calls, ['b', 'a', 'due', 'hidden', 'failed', 'expired']);
  assert.deepEqual(result, { scanned: 6, shown: 3, hidden: 1, failed: 2, truncated: true, sections: [
    { ...sections[0], tasks: ['a', 'b'].map(id => ({ id, title: 'Send proposal', projectName: 'Work', reason: 'No tags' })) },
    { ...sections[1], tasks: [{ id: 'due', title: 'Review proposals', projectName: 'Work', reason: 'No due date' }] },
  ] });
});

test('an expired authorization or cancelled request cannot disclose even a partial review', async () => {
  for (const cancelled of [false, true]) {
    let valid = true;
    const controller = new AbortController(), noLongerAllowed = new Error('Read is no longer authorized');
    const oneTask = { ...snapshot, tasks: snapshot.tasks.slice(0, 1) };
    await assert.rejects(evaluatePersonalReview({ snapshot: oneTask, sections,
      deadline: { clock: { nowMs: () => 0 }, expiresAtMs: 10 }, signal: controller.signal,
      authorize: () => { if (!valid) throw noLongerAllowed; },
      evaluate: async () => {
        if (cancelled) controller.abort(noLongerAllowed);
        else valid = false;
        return { visible: true, sectionId: 'tags', reason: 'No tags' };
      },
    }), noLongerAllowed);
  }
});
