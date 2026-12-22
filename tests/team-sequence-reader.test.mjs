import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCompiler } from '../src/compiler.mjs';
import { digest } from '../src/extension-catalog.mjs';
import { observeNativeTeamBusinessCase } from '../src/shared-completion.mjs';
import { COMPLETED_UPDATE_CHECK, COMPLETION_GATE_CHECK, CREATED_CHECK, CREATED_UPDATE_CHECK, GUARD_CHECK, sharedHost, TAG_CHECK } from '../src/shared-completion-contract.mjs';
import { bundleProofMatches, checkTaskBundle, compileTaskBundle, COMPOSED_MANIFEST, TEAM_GATE_MANIFEST, TRIGGER_DUE_CHECK } from '../src/shared-task-bundle.mjs';
import { TEAM_SEQUENCE_CHECK } from '../src/team-sequence-proof.mjs';
import { TEAM_BUSINESS_CHECK, TEAM_CORE_BUSINESS_CHECK, businessSequenceMatches, compareTeamMiniApp, freezeMiniAppCases } from '../src/team-business-proof.mjs';
import { authoredTaskBundle, sourceUpdateOffer, teamGateOffer } from './fixtures/shared-task-bundle.mjs';

const roles = { admin: 'maya', creator: 'sam', reviewer: 'leo' };
const completeMessage = 'Finish the linked check before completing this task.';
const happenedAt = '2026-05-10T12:00:00.417Z';
const models = Object.fromEntries(Object.entries({ TaskBeforeComplete: COMPLETION_GATE_CHECK, TaskCreated: CREATED_CHECK,
  TaskBeforeCreate: GUARD_CHECK, TaskCompleted: TAG_CHECK }).map(([hook, harness]) => {
  const { dcmBytes, pins } = sharedHost('TEAM', harness);
  return [hook, { ...JSON.parse(dcmBytes), fingerprint: pins.modelDigest }];
}));

function orderedOffer(project, mutant = false) {
  const offer = teamGateOffer(project, models, true, ' for dispatch');
  offer.cases.TaskCreated[1].priority = 'high';
  const gate = JSON.parse(offer.bindings.TaskBeforeComplete);
  gate.steps.find(step => step.id === 'hold').let.cel =
    `${mutant ? '' : 'input.priority == "high" && '}checkTask.status == "OPEN"`;
  offer.bindings.TaskBeforeComplete = JSON.stringify(gate);
  const base = offer.cases.TaskBeforeComplete[0];
  const allow = { decision: 'ALLOW', message: '' };
  offer.cases.TaskBeforeComplete = [
    { ...base, id: 'high-open', priority: 'high', linkedStatus: 'OPEN', expect: { decision: 'DENY', message: completeMessage } },
    { ...base, id: 'normal-open', priority: 'normal', linkedStatus: 'OPEN', expect: allow },
    { ...base, id: 'high-completed', priority: 'high', linkedStatus: 'COMPLETED', expect: allow },
    { ...base, id: 'high-missing', priority: 'high', linkedStatus: 'MISSING', expect: allow },
  ];
  return offer;
}

const create = (ref, title, facts) => ({ op: 'create', actor: 'creator', ref, title, occurredAt: happenedAt,
  ...facts, expect: { status: 'open' } });
const dispatch = (ref, childTitle) => ({ op: 'dispatch', ref,
  expect: childTitle ? { outcome: 'COMPLETED', children: 1, receipt: 'CONFIRMED', reportStatus: 'CREATED', childTitle, childAssigneeId: 'leo' }
    : { outcome: 'COMPLETED', children: 0, receipt: 'NONE', reportStatus: 'NO_OP' } });
const complete = (ref, statusCode, actor = 'admin', message) => ({ op: 'complete', ref, actor, expect: { statusCode,
  status: statusCode === 200 ? 'completed' : 'open', decision: statusCode === 200 ? 'ALLOW' : statusCode === 422 ? 'DENY' : 'BLOCKED',
  ...(message && { message }) } });
const orderedCheck = (id, actions, hookCheck = 'daymark.shared-task-bundle-check/3') => ({ hookCheck, cases: [{
  id, name: id, fault: 'NONE', initialTasks: [],
  actors: Object.entries(roles).map(([id, userId]) => ({ id, userId, role: id === 'admin' ? 'ADMIN' : 'MEMBER' })), actions,
}] });
const priorityCheck = () => {
  const title = 'Check receipt for dispatch', tags = ['receipt', 'urgent'];
  return orderedCheck('priority-check', [
    create('absent', 'Near miss', { priority: 'high', tags: ['receipts'] }),
    complete('absent', 503), dispatch('absent'), complete('absent', 200),
    create('high', title, { priority: 'high', tags }), dispatch('high', title),
    complete('high', 403, 'reviewer'), complete('high.child', 403, 'creator'), complete('high', 422, 'admin', completeMessage),
    create('decoy', title), dispatch('decoy'), complete('decoy', 200, 'creator'),
    complete('high', 422, 'admin', completeMessage), complete('high.child', 200, 'reviewer'), complete('high', 200),
    create('normal', title, { tags }), dispatch('normal', title), complete('normal', 200),
  ]);
};

function custodyOffer(project) {
  const title = 'Audit the custody record', tags = ['custody'], dueAt = '2026-05-11T00:00:00.000Z';
  const message = 'Finish the custody audit or add a due date.';
  const offer = teamGateOffer(project, models, true);
  const after = JSON.parse(offer.bindings.TaskCreated);
  after.steps.find(step => step.id === 'matches').let.cel = 'source.status == "OPEN" && "custody" in source.tags';
  after.steps.at(-1).args.title.literal = title;
  offer.bindings.TaskCreated = JSON.stringify(after);
  const gate = JSON.parse(offer.bindings.TaskBeforeComplete);
  gate.steps.find(step => step.id === 'hold').let.cel = '!input.hasDueDate && checkTask.status == "OPEN"';
  gate.return.record.message.cel = `hold ? ${JSON.stringify(message)} : ""`;
  offer.bindings.TaskBeforeComplete = JSON.stringify(gate);
  const [base, miss] = offer.cases.TaskCreated;
  const hit = { ...base, title: 'Seal the custody packet', tags, expect: { ...base.expect, title } };
  offer.cases.TaskCreated = [hit, { ...hit, id: 'dated', sourceDueAt: dueAt }, { ...miss, tags: ['custodies'] }];
  const facts = { ...offer.cases.TaskBeforeComplete[0], title: hit.title, tags, priority: 'normal' };
  const allow = { decision: 'ALLOW', message: '' };
  offer.cases.TaskBeforeComplete = [
    { ...facts, id: 'undated-open', linkedStatus: 'OPEN', expect: { decision: 'DENY', message } },
    { ...facts, id: 'dated-open', linkedStatus: 'OPEN', hasDueDate: true, expect: allow },
    { ...facts, id: 'undated-complete', linkedStatus: 'COMPLETED', expect: allow },
    { ...facts, id: 'undated-miss', linkedStatus: 'MISSING', expect: allow },
  ];
  const sequence = orderedCheck('custody-check', [
    create('dated', hit.title, { tags, dueAt }), dispatch('dated', title), complete('dated', 200),
    create('undated', hit.title, { tags }), dispatch('undated', title), complete('undated', 422, 'admin', message),
    complete('undated.child', 200, 'reviewer'), complete('undated', 200),
  ], TRIGGER_DUE_CHECK);
  sequence.cases.push({ ...sequence.cases[0], id: 'custody-near-miss', name: 'Custody tag near miss', actions: [
    create('near-miss', 'File another packet', { tags: ['custodies'] }), dispatch('near-miss'), complete('near-miss', 200),
  ] });
  gate.steps.find(step => step.id === 'hold').let.cel = 'checkTask.status == "OPEN"';
  return { offer, sequence, mutant: { ...offer, bindings: { ...offer.bindings, TaskBeforeComplete: JSON.stringify(gate) } } };
}

function executionLease() {
  const now = () => Math.floor(performance.now()), expires = now() + 10000;
  return { now, remaining: () => expires - now(), signal: AbortSignal.timeout(10000) };
}

test('the same Team reader checks a different due-date sequence and binds its per-hook proof policy', async t => {
  const compiler = createCompiler(), project = randomUUID();
  const { offer, sequence, mutant } = custodyOffer(project);
  const compile = (candidate, plan = sequence) => compileTaskBundle(compiler, 'TEAM', project, candidate, () => {}, undefined,
    TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, plan);
  const bundle = await compile(offer), wrong = await compile(mutant);
  assert.equal(bundle.sequence.hookCheck, TRIGGER_DUE_CHECK);
  assert.equal(bundle.manifest.caseDigest, wrong.manifest.caseDigest);
  assert.equal(bundle.manifest.sequenceDigest, wrong.manifest.sequenceDigest);
  assert.equal(bundle.manifest.hooks.TaskCreated.artifactDigest, wrong.manifest.hooks.TaskCreated.artifactDigest);
  const run = candidate => checkTaskBundle(candidate, randomUUID(), 'maya', Object.values(roles), () => {}, executionLease());
  const report = await run(bundle), negative = await run(wrong);
  assert.equal(report.eligible, true, JSON.stringify(report));
  assert.equal(report.sequence.rows.length, 11);
  assert.equal(bundle.sequence.cases[1].name, 'Custody tag near miss');
  assert.deepEqual(report.sequence.rows.slice(-3).map(row => row.scenario), Array(3).fill('custody-near-miss'));
  const disconnected = structuredClone(sequence);
  disconnected.cases[0].actions.pop(); // The ALLOW for a different parent cannot close this witness.
  await assert.rejects(compile(offer, disconnected), { status: 503 });
  const crossed = structuredClone(sequence);
  crossed.cases[1].actions[2].ref = 'undated';
  await assert.rejects(compile(offer, crossed), { status: 503 });
  assert.equal(negative.sequence.passed, false);
  assert.equal(negative.eligible, false);
  assert.equal(negative.sequence.rows.length, 3);
  assert.equal(negative.sequence.rows[2].observed.statusCode, 422);
  assert.equal(report.sequence.rows[2].observed.statusCode, 200);
  t.diagnostic('Separate 11-step custody sequence passed with the /8 per-hook policy; removing the due predicate denied the dated/open row.');
});

test('ordered checks retain an extra completion hook and verify its native effects', async t => {
  const compiler = createCompiler(), project = randomUUID();
  const offer = orderedOffer(project), extra = authoredTaskBundle(project, models);
  offer.bindings.TaskBeforeCreate = extra.bindings.TaskBeforeCreate;
  offer.cases.TaskBeforeCreate = extra.cases.TaskBeforeCreate;
  offer.bindings.TaskCompleted = extra.bindings.TaskCompleted;
  offer.cases.TaskCompleted = extra.cases.TaskCompleted;
  const sequence = priorityCheck();
  sequence.hookCheck = TRIGGER_DUE_CHECK;
  for (const action of sequence.cases[0].actions)
    if (action.op === 'create') action.notes = 'Intake noted.';
  sequence.cases[0].actions.unshift({ ...create('guarded', 'No intake notes'), expect: { status: 'not-created', statusCode: 422 } });
  sequence.cases[0].actions = sequence.cases[0].actions.flatMap(action => action.op === 'complete'
      && action.expect.statusCode === 200 && !action.ref.endsWith('.child')
    ? [action, { ...dispatch(action.ref, ['high', 'normal'].includes(action.ref) ? 'Archive receipt' : undefined),
      hook: 'TaskCompleted',
      ...(['high', 'normal'].includes(action.ref) && { expect: { ...dispatch(action.ref, 'Archive receipt').expect, childAssigneeId: '' } }) }]
    : [action]);
  const revisionId = randomUUID();
  const compile = plan => compileTaskBundle(compiler, 'TEAM', project, offer, () => {}, undefined,
    TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, plan);
  const bundle = await compile(sequence);
  const report = await checkTaskBundle(bundle, revisionId, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(report.eligible, true, JSON.stringify(report));
  assert.equal(bundle.sequence.hookCheck, TRIGGER_DUE_CHECK);
  const completion = report.sequence.rows.filter(row => row.dispatchEvent);
  assert.deepEqual(completion.map(row => row.observed.reportStatus), ['NO_OP', 'NO_OP', 'CREATED', 'CREATED']);
  assert.ok(completion.every(row => row.artifactDigest === bundle.manifest.hooks.TaskCompleted.artifactDigest));
  const borrowed = structuredClone(report);
  const effects = borrowed.sequence.rows.filter(row => row.dispatchEvent && row.receipt);
  effects[0].receipt = effects[1].receipt;
  assert.equal(bundleProofMatches(bundle, revisionId, borrowed), false);
  const missing = structuredClone(sequence);
  missing.cases[0].actions.pop();
  await assert.rejects(compile(missing), { status: 503 });
  const childDispatch = structuredClone(sequence);
  const childActions = childDispatch.cases[0].actions;
  const childCompleted = childActions.findIndex(action => action.op === 'complete' && action.ref === 'high.child' && action.expect.statusCode === 200);
  assert.notEqual(childCompleted, -1);
  childActions.splice(childCompleted + 1, 0, { ...dispatch('high.child'), hook: 'TaskCompleted' });
  await assert.rejects(compile(childDispatch), { status: 503 });
  const unconfirmedCreation = structuredClone(sequence);
  unconfirmedCreation.cases[0].actions.find(action => action.expect.reportStatus === 'CREATED').expect.receipt = 'NONE';
  await assert.rejects(compile(unconfirmedCreation), { status: 503 });
  t.diagnostic('Mixed /8 + /9 retained TaskCompleted: two verified archives, two no-ops, missing and borrowed effects rejected.');
  t.diagnostic('Legacy /9 rejects a generated-child dispatch and an expected creation with no confirmed receipt.');

  const host = sharedHost('TEAM', COMPLETED_UPDATE_CHECK);
  const update = sourceUpdateOffer(project, { ...JSON.parse(host.dcmBytes), fingerprint: host.pins.modelDigest }, 'TaskCompleted');
  offer.bindings.TaskCompleted = update.bindings.TaskCompleted;
  offer.cases.TaskCompleted = update.cases.TaskCompleted;
  const plan = priorityCheck();
  plan.hookCheck = TRIGGER_DUE_CHECK;
  for (const action of plan.cases[0].actions) if (action.op === 'create') {
    action.notes = 'Intake noted.';
    if (action.ref === 'normal') action.tags = [...action.tags, 'intake'];
    if (action.ref === 'high') action.tags = [...action.tags, 'intake', 'ready'];
  }
  plan.cases[0].actions = plan.cases[0].actions.flatMap(action => action.op === 'complete'
      && action.expect.statusCode === 200 && !action.ref.endsWith('.child')
    ? [action, { ...dispatch(action.ref), hook: 'TaskCompleted',
       ...(['high', 'normal'].includes(action.ref) && { expect: { outcome: 'COMPLETED', children: 0, receipt: 'CONFIRMED',
         reportStatus: 'UPDATED', changed: action.ref === 'normal' } }) }]
    : [action]);
  const updateBundle = await compile(plan);
  const updateReport = await checkTaskBundle(updateBundle, revisionId, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(updateReport.eligible, true);
  const invalid = structuredClone(updateReport);
  const updates = updateReport.sequence.rows.filter(row => row.observed.reportStatus === 'UPDATED');
  assert.deepEqual(updates.map(row => [row.ref, row.observed.changed]), [['high', false], ['normal', true]]);
  const updated = invalid.sequence.rows.find(row => row.ref === 'normal' && row.observed.changed);
  updated.receipt.observation.updated.after.priority = 'low';
  assert.equal(bundleProofMatches(updateBundle, revisionId, invalid), false);
  const wrongLabel = structuredClone(plan);
  wrongLabel.cases[0].actions.at(-1).expect.changed = false;
  const sameProgram = await compile(wrongLabel);
  assert.deepEqual(sameProgram.manifest.hooks, updateBundle.manifest.hooks);
  const wrongReport = await checkTaskBundle(sameProgram, revisionId, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(wrongReport.eligible, false);
  assert.equal(wrongReport.sequence.rows.at(-1).observed.changed, true);
  assert.equal(bundleProofMatches(sameProgram, revisionId, { ...wrongReport, passed: true }), false);
  const wrongReadback = structuredClone(wrongReport);
  wrongReadback.passed = true;
  wrongReadback.sequence.rows.at(-1).observed.changed = false;
  assert.equal(bundleProofMatches(sameProgram, revisionId, wrongReadback), false);
  t.diagnostic('Same program returned UPDATED twice; verified receipts showed unchanged and changed. Flipping the native expectation failed execution and readback.');
});

test('private Team checker derives effects from human actions and native capture', async t => {
  const project = randomUUID(), revision = randomUUID(), compiler = createCompiler();
  const cleanup = authoredTaskBundle(project, models);
  const linked = orderedOffer(project);
  linked.bindings.TaskCompleted = cleanup.bindings.TaskCompleted;
  linked.cases.TaskCompleted = cleanup.cases.TaskCompleted;
  const compile = (offer, format) => compileTaskBundle(compiler, 'TEAM', project, offer, () => {}, undefined, format);
  const observe = (bundle, actions) => observeNativeTeamBusinessCase(bundle, revision,
    orderedCheck('business-check', actions.map(({ expect, ...action }) => action)).cases[0], () => {}, executionLease());
  const humanActions = [
    create('source', 'File receipt', { priority: 'high', tags: ['receipt', 'urgent'] }),
    complete('source', 422),
    complete('source.child', 200, 'reviewer'),
    complete('source', 200),
    create('miss', 'Unrelated receipt', { tags: ['receipts'] }),
    complete('miss', 200),
  ];
  const rows = await observe(await compile(linked, TEAM_GATE_MANIFEST), humanActions);
  assert.deepEqual(rows.map(r => [r.human.statusCode, r.capture.kind, r.effect.kind]), [
    [201, 'settled', 'create'], [422, 'not-performed', 'none'], [200, 'generated-task', 'none'],
    [200, 'settled', 'create'], [201, 'settled', 'none'], [200, 'settled', 'none'],
  ]);
  assert.equal(rows[0].effect.linked, true);
  assert.equal(rows[0].effect.assigneeId, 'leo');
  assert.equal(rows[2].target, rows[0].receipt.result.value.id);
  assert.equal(rows[3].effect.title, 'Archive receipt');
  assert.equal(rows[3].effect.linked, false);
  assert.equal(rows[5].capture.outcome.result.status, 'NO_OP');
  assert.equal(Object.hasOwn(rows[5], 'receipt'), false);
  assert.equal(Object.hasOwn(rows[2], 'receipt'), false);

  const host = sharedHost('TEAM', CREATED_UPDATE_CHECK);
  const marker = sourceUpdateOffer(project, { ...JSON.parse(host.dcmBytes), fingerprint: host.pins.modelDigest }, 'TaskCreated');
  marker.bindings.TaskCompleted = cleanup.bindings.TaskCompleted;
  marker.cases.TaskCompleted = cleanup.cases.TaskCompleted;
  const completion = JSON.parse(marker.bindings.TaskCompleted);
  completion.steps[1].let.cel = '"ready" in source.tags';
  marker.bindings.TaskCompleted = JSON.stringify(completion);
  marker.cases.TaskCompleted[0].tags = ['ready'];
  const actions = [create('source', 'File intake', { tags: ['intake'], priority: 'low' }), complete('source', 200)];
  const checked = await observe(await compile(marker, COMPOSED_MANIFEST), actions);
  assert.deepEqual(checked.map(r => r.effect.kind), ['update', 'create']);
  assert.deepEqual(checked[0].effect.fields, { priority: 'high', tags: ['intake', 'ready'] });
  assert.equal(checked[0].receipt.result.value.id, checked[1].target);
  assert.equal(checked[1].effect.title, 'Archive receipt');
  const plan = orderedCheck('marker-business', [
    { ...actions[0], effect: { kind: 'update', fields: { priority: 'high', tags: ['intake', 'ready'] } } },
    { ...actions[1], effect: { kind: 'create', title: 'Archive receipt', linked: false, assigneeId: null,
      notes: 'Keep the intake record.', priority: 'normal', tags: [], dueAt: null } },
  ], TRIGGER_DUE_CHECK);
  const pinned = await compileTaskBundle(compiler, 'TEAM', project, marker, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, plan);
  const report = await checkTaskBundle(pinned, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(report.eligible, true, JSON.stringify(report));
  const forgedBefore = structuredClone(report);
  forgedBefore.sequence.rows[0].receipt.observation.updated.before.priority = 'normal';
  assert.equal(bundleProofMatches(pinned, revision, forgedBefore), false);
  const compileCore = offer => compileTaskBundle(compiler, 'TEAM', project, offer, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_CORE_BUSINESS_CHECK, plan);
  const core = await compileCore(marker);
  const coreReport = await checkTaskBundle(core, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(coreReport.eligible, true, JSON.stringify(coreReport));
  const [{ caseDigest, verdict }] = coreReport.miniApp.cases;
  assert.deepEqual(verdict, { status: 'PASS' });
  const tampered = structuredClone(coreReport);
  tampered.miniApp.cases[0].caseDigest = digest('another case');
  assert.equal(bundleProofMatches(core, revision, tampered), false);
  assert.equal(bundleProofMatches(core, randomUUID(), coreReport), false);
  const projected = sequence => compareTeamMiniApp(core, revision, sequence)?.cases[0].verdict;
  const [saved, completed] = coreReport.sequence.rows;
  const prefix = { ...coreReport.sequence, rows: [saved] };
  assert.deepEqual(projected(prefix), { status: 'INCONCLUSIVE', row: 1 });
  const observed503 = { ...completed, human: { status: 'open', statusCode: 503, decision: 'BLOCKED' },
    capture: { kind: 'not-performed' }, effect: { kind: 'none' } };
  assert.deepEqual(projected({ ...prefix, rows: [saved, observed503] }), { status: 'FAIL', row: 1 });
  const missingNull = structuredClone(completed);
  delete missingNull.effect.dueAt;
  assert.deepEqual(projected({ ...prefix, rows: [saved, missingNull] }), { status: 'FAIL', row: 1 });
  for (const rows of [[completed, saved], [saved, completed, completed], [{ ...saved, actor: 'leo' }, completed]])
    assert.equal(projected({ ...prefix, rows }), undefined);
  for (const [field, value] of [['target', randomUUID()], ['receipt', { ...saved.receipt, eventId: randomUUID() }]]) {
    const invalid = { ...coreReport, sequence: { ...prefix, rows: [{ ...saved, [field]: value }, completed] } };
    assert.deepEqual(projected(invalid.sequence), { status: 'PASS' });
    assert.equal(bundleProofMatches(core, revision, invalid), false);
  }
  const oversized = structuredClone(core.sequence);
  oversized.cases[0].actions[1].effect.notes = 'x'.repeat(32000);
  assert.throws(() => freezeMiniAppCases(core.miniApp.bundleDigest, oversized), /Core evidence contract/);
  const updateHost = sharedHost('TEAM', COMPLETED_UPDATE_CHECK);
  const afterUpdate = sourceUpdateOffer(project, { ...JSON.parse(updateHost.dcmBytes), fingerprint: updateHost.pins.modelDigest }, 'TaskCompleted', happenedAt);
  const chained = { bindings: { ...marker.bindings, TaskCompleted: afterUpdate.bindings.TaskCompleted },
    cases: { ...marker.cases, TaskCompleted: afterUpdate.cases.TaskCompleted } };
  const chainedPlan = structuredClone(plan);
  chainedPlan.cases[0].actions[1].effect = { kind: 'update', fields: { dueAt: happenedAt } };
  const chainedBundle = await compileTaskBundle(compiler, 'TEAM', project, chained, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, chainedPlan);
  const chainedReport = await checkTaskBundle(chainedBundle, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(chainedReport.sequence.passed, true, JSON.stringify(chainedReport.sequence));
  const forgedSecond = structuredClone(chainedReport.sequence);
  forgedSecond.rows[1].receipt.observation.updated.before.dueAt = '2026-05-11T00:00:00.000Z';
  assert.equal(businessSequenceMatches(chainedBundle, revision, forgedSecond), false);
  t.diagnostic('Verified update before-images must match initial inputs and the state after earlier effects.');
  const wrongLabel = structuredClone(plan);
  wrongLabel.cases[0].actions[0].effect.fields.priority = 'normal';
  const wrong = await compileTaskBundle(compiler, 'TEAM', project, marker, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, wrongLabel);
  assert.equal((await checkTaskBundle(wrong, revision, 'maya', Object.values(roles), () => {}, executionLease())).eligible, false);
});

