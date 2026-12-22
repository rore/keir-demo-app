import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { openData } from '../src/data.mjs';
import { createLifecycle as lifecycleFactory } from '../src/extension-lifecycle.mjs';
import { TASK_HOOK } from '../src/extension-catalog.mjs';
import * as example from '../src/authoring-example.mjs';
import { evidenceSummary } from '../src/authoring-example.mjs';
import { taskCustomizationFixture, compileTaskCustomization } from './fixtures/task-customization.mjs';
import { admitTaskDraft } from './fixtures/task-authoring.mjs';

const taskFixture = taskCustomizationFixture();
let taskArtifact;
before(async () => { taskArtifact = (await compileTaskCustomization()).artifactBytes; });
const lifecycleDatabases = new WeakMap();
function createLifecycle(db, options) {
  const lifecycle = lifecycleFactory(db, options); lifecycleDatabases.set(lifecycle, db); return lifecycle;
}
function taskDraft(db, owner = 'maya') {
  const lifecycle = createLifecycle(db), operationId = 'context-fixture-' + owner;
  const row = db.prepare('SELECT id FROM extensions WHERE owner_id=? AND creation_operation_id=?').get(owner, operationId);
  return row ? { extensionId: row.id, state: lifecycle.state(owner, row.id) } : admitTaskDraft(db, lifecycle, { owner, operationId });
}

test('effect summary preserves UNKNOWN and checked task differences without converting program labels into native creation', () => {
  const proof = { reports: [{ id: 'unknown', label: 'Unknown effect', expected: { outcome: { classification: 'UNCERTAIN' }, createdTasks: [] }, report: {
    status: 'PASS', native: { classification: 'UNCERTAIN', result: { status: 'CREATED' }, sourceSecret: 'private' }, consumption: { status: 'REPORTED' },
    scenario: { task: { id: 'example', title: 'Example task', status: 'COMPLETED', projectId: 'project-a', notes: 'private' } },
    observed: { effect: 'UNKNOWN', createdTasks: null }, mismatches: [], continuation: 'private',
  } }] };
  const summary = evidenceSummary(proof, [JSON.stringify({ id: 'unknown', expect: { consumption: { status: 'REPORTED' } } })]);
  assert.deepEqual(summary.cases[0].actual.observed, { effect: 'UNKNOWN', createdTasks: null });
  assert.deepEqual(summary.cases[0].expected.createdTasks, []);
  assert.equal(summary.cases[0].scenario.task.projectId, 'project-a');
  assert.equal(JSON.stringify(summary).includes('CREATED'), false); assert.equal(JSON.stringify(summary).includes('private'), false);
  const confirmed = structuredClone(proof); confirmed.reports[0].report.observed = { effect: 'CONFIRMED', createdTasks: [{ projectId: 'project-a', title: 'x'.repeat(140), private: 'private' }] };
  const clipped = evidenceSummary(confirmed, []);
  assert.equal(clipped.truncated, true); assert.equal(clipped.cases[0].actual.observed.createdTasks[0].title.length, 128);
  assert.equal(JSON.stringify(clipped).includes('private'), false);
});

function itemId(lifecycle, owner) {
  return taskDraft(lifecycleDatabases.get(lifecycle), owner).extensionId;
}

const input = state => ({ extensionId: state.extension.id, revisionId: state.draft.id, draftVersion: state.draftVersion });

test('actual compiled task source retains independent expectations, exact proof and separate approval and activation', async t => {
  const db = openData(':memory:');
  const lifecycle = createLifecycle(db, { compiler: { compile: async () => ({ artifact: taskArtifact, diagnostics: [] }) } });
  t.after(() => db.close());
  const example = taskFixture, extensionId = itemId(lifecycle, 'maya'), initial = lifecycle.state('maya', extensionId), selection = initial.selection;
  const native = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  let state = await lifecycle.compile('maya', { extensionId, hookId: TASK_HOOK, source: example.source, draftVersion: initial.draftVersion }, () => true);
  const wrongConsumption = JSON.parse(example.cases[0]); wrongConsumption.expect.consumption = { status: 'NOT_REPORTED', code: 'OUTCOME_INVALID' };
  await assert.rejects(lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: [JSON.stringify(wrongConsumption)] }, () => true),
    error => error.status === 400 && error.diagnostics[0].code === 'INVALID_SCENARIO');
  assert.equal(lifecycle.state('maya', extensionId).draftVersion, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM extension_evidence').get().n, 0);
  const wrong = JSON.parse(example.cases[0]);
  wrong.expect.outcome.result.status = 'NO_OP';
  wrong.expect.consumption.result.status = 'NO_OP';
  const wrongCase = JSON.stringify(wrong);
  state = await lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: [wrongCase, ...example.cases.slice(1)] }, () => true);
  const wrongSuite = lifecycle.source('maya', state.draft.id, extensionId).cases;
  assert.deepEqual(wrongSuite, [wrongCase, ...example.cases.slice(1)]);
  state = await lifecycle.simulate('maya', input(state), () => true);
  const mismatchProof = lifecycle.evidence('maya', state.evidence.id, extensionId), mismatch = evidenceSummary(mismatchProof, wrongSuite).cases[0];
  assert.equal(mismatchProof.passed, false); assert.equal(mismatch.status, 'FAIL');
  assert.equal(mismatchProof.reports[0].expected.outcome.result.status, 'NO_OP');
  assert.equal(mismatchProof.reports[0].report.native.result.status, 'CREATED');
  assert.deepEqual(mismatch.actual.observed, { effect: 'CONFIRMED', createdTasks: [{ id: 'task2', projectId: example.metadata.projectId,
    projectName: 'Example project', title: example.metadata.title, tags: [] }], updatedTasks: [] });
  await assert.rejects(Promise.resolve().then(() => lifecycle.approve('maya', { extensionId, ...input(state), evidenceId: state.evidence.id }, () => true)), { status: 409 });
  state = await lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: example.cases }, () => true);
  assert.deepEqual(lifecycle.source('maya', state.draft.id, extensionId).cases, example.cases);
  state = await lifecycle.simulate('maya', input(state), () => true);
  const payload = db.prepare('SELECT payload FROM extension_evidence WHERE id=?').get(state.evidence.id).payload;
  const evidence = lifecycle.evidence('maya', state.evidence.id, extensionId);
  assert.equal(evidence.passed, true);
  assert.deepEqual(evidence.reports.map(row => row.report.status), Array(example.cases.length).fill('PASS'));
  assert.deepEqual(evidence.reports.map(row => row.report.native), example.cases.map(text => JSON.parse(text).expect.outcome));
  assert.deepEqual(evidence.reports.map(row => row.report.consumption), example.cases.map(text => JSON.parse(text).expect.consumption));
  assert.deepEqual(evidenceSummary(evidence, example.cases).cases.slice(0, 2).map(row => row.actual.observed.effect), ['CONFIRMED', 'NONE']);
  assert.equal(db.prepare('SELECT payload FROM extension_evidence WHERE id=?').get(state.evidence.id).payload, payload, 'reading and projecting do not rewrite immutable evidence');
  state = lifecycle.approve('maya', { extensionId, ...input(state), evidenceId: state.evidence.id }, () => true);
  assert.deepEqual(state.selection, selection, 'approval does not activate or select');
  await assert.rejects(lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: example.cases, draftVersion: state.draftVersion - 1 }, () => true), { status: 409 });
  state = lifecycle.activate('maya', { extensionId, ...input(state), generation: state.selection.generation, evidenceId: state.approvedEvidenceId }, () => true);
  assert.equal(state.selection.revision.id, state.draft.id); assert.equal(state.selection.generation, selection.generation + 1);
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY id').all(), native, 'checking, approval and activation create no native task');
});

test('proof summaries clip case count, labels and mismatch details', () => {
  const clipped = evidenceSummary({ reports: Array.from({ length: 9 }, (_, index) => ({ id: 'case-' + index, label: 'x'.repeat(140), expected: {},
    report: { status: 'PASS', native: {}, consumption: {}, mismatches: Array.from({ length: 9 }, () => ({ code: 'MISMATCH' })) } })) },
    Array.from({ length: 9 }, (_, index) => JSON.stringify({ id: 'case-' + index })));
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.cases.length, 8);
  assert.equal(clipped.cases[0].label.length, 128);
  assert.equal(clipped.cases[0].mismatches.length, 8);
});
