import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceSummary } from '../src/authoring-example.mjs';

test('assistant evidence keeps write types, exact dates and Boolean lookup criteria separate', () => {
  const occurredAt = '2026-03-07T12:34:56.789Z', dueAt = '2026-03-14T12:34:56.789Z';
  const task = { id: 'example', title: 'Quote', priority: 'normal', tags: ['client'] };
  const updatedTasks = [{ id: task.id, dueAt }];
  const criterion = { projectId: 'reviews', title: 'Follow-up', matches: false };
  const summary = evidenceSummary({ reports: [{ id: 'update-example', expected: { createdTasks: [], updatedTasks },
    report: { status: 'PASS', mismatches: [], observed: { effect: 'CONFIRMED', createdTasks: [], updatedTasks },
      scenario: { occurredAt, task, openMatches: [{ ...criterion, id: 'not-evidence' }] } },
  }] }, ['{"id":"update-example"}']);
  const [example] = summary.cases;
  assert.deepEqual(example.actual.observed, { effect: 'CONFIRMED', createdTasks: [], updatedTasks });
  assert.deepEqual(example.expected.updatedTasks, updatedTasks);
  assert.deepEqual(example.scenario, { occurredAt, task, openMatches: [criterion] });
  assert.equal(summary.truncated, false);
});

test('assistant evidence preserves independent decision expectations and the closed proposal without claiming a saved task', () => {
  const allow = { status: 'ALLOWED', result: { decision: 'ALLOW', message: '' } };
  const deny = { status: 'DENIED', result: { decision: 'DENY', message: '<b>Add a due date</b>', private: 'hidden' } };
  const proposal = { projectId: 'project1', priority: 'high', tags: ['client'], hasNotes: false, hasDueDate: false };
  const proof = { reports: [
    { id: 'mismatch', expected: { outcome: { classification: 'COMPLETED' }, consumption: allow }, report: {
      status: 'FAIL', native: { classification: 'COMPLETED', result: deny.result }, consumption: deny,
      scenario: { proposal: { ...proposal, title: 'hidden', notes: 'hidden' } }, mismatches: [{ stage: 'CONSUMPTION', code: 'MISMATCH' }],
    } },
    { id: 'blocked', expected: { outcome: { classification: 'FAILED' }, consumption: { status: 'BLOCKED' } }, report: {
      status: 'PASS', native: { classification: 'BUSINESS_REJECTION', result: allow.result }, consumption: { status: 'BLOCKED' },
      scenario: { proposal }, mismatches: [],
    } },
  ] };
  const summary = evidenceSummary(proof, []), [mismatch, blocked] = summary.cases;
  assert.deepEqual(mismatch.expected.consumption, allow);
  assert.deepEqual(mismatch.actual.consumption, { status: 'DENIED', result: { decision: 'DENY', message: '<b>Add a due date</b>' } });
  assert.deepEqual(mismatch.scenario, { proposal });
  assert.deepEqual(blocked.actual.consumption, { status: 'BLOCKED' });
  assert.deepEqual(blocked.actual.native, { classification: 'BUSINESS_REJECTION' });
  assert.equal(Object.hasOwn(mismatch.actual, 'observed'), false);
  assert.equal(Object.hasOwn(mismatch.expected, 'createdTasks'), false);
  assert.equal(JSON.stringify(summary).includes('hidden'), false);
  assert.equal(summary.truncated, false);
  const clipped = structuredClone(proof);
  clipped.reports[0].report.consumption.result.message = 'x'.repeat(140);
  const bounded = evidenceSummary(clipped, []);
  assert.equal(bounded.cases[0].actual.consumption.result.message.length, 128);
  assert.equal(bounded.truncated, true);
});
