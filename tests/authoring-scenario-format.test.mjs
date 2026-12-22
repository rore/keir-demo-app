import test from 'node:test';
import assert from 'node:assert/strict';
import { openData, taskService } from '../src/data.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { loadHost, TASK_HOOK } from '../src/extension-catalog.mjs';
import { taskEffectScenarioExamples, taskEffectSyntax } from '../src/task-effect-simulation.mjs';
import { admitTaskDraft } from './fixtures/task-authoring.mjs';

const caseIds = ['matching-project', 'other-project', 'other-status', 'missing-task', 'access-denied', 'read-unavailable'];
const title = 'Prepare customer review';
const serialize = cases => cases.map(value => JSON.stringify(value));
const input = state => ({ revisionId: state.draft.id, draftVersion: state.draftVersion });
const rows = (db, tables) => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const nativeTables = ['tasks', 'task_events', 'task_effect_receipts', 'extension_selections', 'extension_approvals'];

function setup(t) {
  const db = openData(':memory:');
  const compiler = createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN });
  const lifecycle = createLifecycle(db, { compiler });
  const native = taskService(db);
  const project = native.createProject('maya', { name: 'Format regression project' });
  const other = native.createProject('maya', { name: 'Other regression project' });
  t.after(() => db.close());
  return { db, lifecycle, project, other };
}

// Adapt the source and independent examples from discovery, never from observed results.
function customerExamples(sourceExample, scenarioExamples, projectId, otherProjectId) {
  const program = JSON.parse(sourceExample);
  program.steps[0].let.literal = projectId;
  program.steps[3].args.title.literal = title;
  const [chosenProject, read, ...later] = program.steps;
  chosenProject.id = 'chosenProject';
  later[0].let.cel = later[0].let.cel.replaceAll('eligibleProject', 'chosenProject');
  later[1].args.projectId.cel = 'chosenProject';
  program.steps = [read, chosenProject, ...later];
  const cases = scenarioExamples.map(text => JSON.parse(text));
  assert.deepEqual(cases.map(value => value.id), caseIds);
  for (const row of cases) {
    for (const call of [...row.stubs, ...row.expect.calls]) {
      if (call.capability === 'tasks.get' && call.response?.kind === 'SUCCESS')
        call.response.value.projectId = call.response.value.projectId === 'project1' ? projectId : otherProjectId;
      if (call.capability === 'tasks.create') { call.args.projectId = projectId; call.args.title = title; }
    }
    const outcome = row.expect.outcome, trace = outcome.trace;
    const readEvents = trace.filter(event => event.step === read.id);
    const projectEvents = trace.filter(event => event.step === 'eligibleProject').map(event => ({ ...event, step: chosenProject.id }));
    const readSucceeded = trace.findIndex(event => event.event === 'CALL_SUCCEEDED' && event.step === read.id);
    outcome.trace = (readSucceeded < 0 ? [trace[0], ...readEvents, trace.at(-1)]
      : [trace[0], ...readEvents, ...projectEvents, ...trace.slice(readSucceeded + 1)]).map((event, sequence) => ({ ...event, sequence }));
    if (outcome.error) {
      outcome.error.path = '/steps/0';
      row.expect.consumption.error.path = '/steps/0';
    }
  }
  return { source: JSON.stringify(program), cases };
}

test('real task scenario admission rejects malformed read-error formats without changing saved authority or independent expectations', async t => {
  const { db, lifecycle, project, other } = setup(t);
  const host = loadHost(TASK_HOOK), example = { source: taskEffectSyntax(host), cases: taskEffectScenarioExamples(host) };
  const desired = customerExamples(example.source, example.cases, project.id, other.id);
  const { extensionId } = admitTaskDraft(db, lifecycle, { name: 'Scenario format regression' });
  let state = await lifecycle.compile('maya', { extensionId, hookId: TASK_HOOK, source: desired.source, draftVersion: 0 }, () => {});
  const before = rows(db, [...nativeTables, 'extension_revisions', 'extension_authored', 'extension_evidence']);
  const compiled = lifecycle.source('maya', state.draft.id, extensionId);
  assert.equal(JSON.parse(compiled.source).steps[0].call, 'tasks.get');
  assert.equal(JSON.parse(compiled.source).steps[1].id, 'chosenProject');
  assert.equal(desired.cases[3].expect.outcome.error.path, '/steps/0');
  const malformed = [
    [0, cases => { delete cases[0].expect.outcome.trace; }],
    [3, cases => { cases[3].stubs[0].response = { kind: 'ERROR', error: 'TASK_NOT_FOUND' }; }],
    [3, cases => { cases[3].expect.outcome.error = { code: 'TASK_NOT_FOUND' }; }],
    [3, cases => { cases[3].expect.outcome.classification = 'FAILED'; delete cases[3].expect.outcome.error; }],
    [3, cases => { cases[3].expect.outcome.trace.find(event => event.event === 'CALL_DISPATCHED').event = 'CALL_FAILED'; }],
  ];
  for (const [index, corrupt] of malformed) {
    const cases = structuredClone(desired.cases); corrupt(cases);
    await assert.rejects(lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: serialize(cases) }, () => {}), failure => {
      assert.equal(failure.status, 400);
      assert.deepEqual(failure.diagnostics, [{ code: 'INVALID_SCENARIO', path: `/cases/${index}` }]);
      return true;
    });
    assert.deepEqual(lifecycle.state('maya', extensionId), state);
    assert.deepEqual(lifecycle.source('maya', state.draft.id, extensionId), compiled);
    assert.deepEqual(rows(db, Object.keys(before)), before);
  }
  state = await lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: serialize(desired.cases) }, () => {});
  const savedReviewInput = { extensionId, ...input(state), suiteDigest: state.suiteDigest };
  assert.equal(lifecycle.currentReviewEvidence('maya', savedReviewInput), null);
  state = await lifecycle.simulate('maya', { extensionId, ...input(state) }, () => {});
  const passed = lifecycle.evidence('maya', state.evidence.id, extensionId);
  assert.equal(passed.passed, true);
  assert.deepEqual(lifecycle.currentReviewEvidence('maya', savedReviewInput), passed);
  assert.throws(() => lifecycle.currentReviewEvidence('leo', savedReviewInput), { status: 404 });
  assert.equal(lifecycle.currentReviewEvidence('maya', { ...savedReviewInput, suiteDigest: 'sha256:' + '1'.repeat(64) }), null);
  db.prepare(`INSERT INTO extension_evidence(id,owner_id,revision_id,identity,suite_identity,payload,passed)
    SELECT 'mismatched-latest',owner_id,revision_id,identity,?,payload,passed FROM extension_evidence WHERE id=?`)
    .run('sha256:' + '2'.repeat(64), passed.id);
  assert.equal(lifecycle.currentReviewEvidence('maya', savedReviewInput), null);
  db.prepare("DELETE FROM extension_evidence WHERE id='mismatched-latest'").run();
  assert.deepEqual(passed.reports.map(value => value.id), caseIds);
  assert.ok(passed.reports.every(value => value.report.status === 'PASS'));
  assert.deepEqual(rows(db, nativeTables), Object.fromEntries(nativeTables.map(table => [table, before[table]])));

  const independent = structuredClone(desired.cases);
  independent[0].expect.outcome.result.status = 'NO_OP';
  independent[0].expect.consumption.result.status = 'NO_OP';
  const originalExpectations = serialize(independent);
  state = await lifecycle.proposeScenarios('maya', { extensionId, ...input(state), cases: originalExpectations }, () => {});
  assert.throws(() => lifecycle.currentReviewEvidence('maya', savedReviewInput), { status: 409 });
  const revisedReviewInput = { extensionId, ...input(state), suiteDigest: state.suiteDigest };
  assert.equal(lifecycle.currentReviewEvidence('maya', revisedReviewInput), null);
  state = await lifecycle.simulate('maya', { extensionId, ...input(state) }, () => {});
  const mismatch = lifecycle.evidence('maya', state.evidence.id, extensionId);
  assert.equal(mismatch.passed, false);
  assert.deepEqual(lifecycle.currentReviewEvidence('maya', revisedReviewInput), mismatch);
  assert.equal(mismatch.reports[0].report.status, 'FAIL');
  assert.equal(mismatch.reports[0].expected.outcome.result.status, 'NO_OP');
  assert.equal(mismatch.reports[0].report.native.result.status, 'CREATED');
  assert.equal(mismatch.reports[0].report.observed.effect, 'CONFIRMED');
  assert.ok(mismatch.reports[0].report.mismatches.length > 0);
  assert.deepEqual(lifecycle.source('maya', state.draft.id, extensionId).cases, originalExpectations);
  assert.throws(() => lifecycle.approve('maya', { extensionId, ...input(state), evidenceId: state.evidence.id }, () => {}), { status: 409 });
  assert.deepEqual(rows(db, nativeTables), Object.fromEntries(nativeTables.map(table => [table, before[table]])));
});

