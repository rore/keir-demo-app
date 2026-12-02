import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { createSharedCompletion } from '../src/shared-completion.mjs';
import { COMPLETED_UPDATE_CHECK, COMPLETION_GATE_CHECK, CREATED_CHECK, GUARD_CHECK, sharedHost, TAG_CHECK } from '../src/shared-completion-contract.mjs';
import { bundleProofMatches, checkTaskBundle, compileTaskBundle, readTaskBundle, TEAM_GATE_MANIFEST, TRIGGER_DUE_CHECK } from '../src/shared-task-bundle.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { createSequenceTeamRuntime, createTeamRuntime } from '../src/team-runtime.mjs';
import { TEAM_SEQUENCE_CHECK } from '../src/team-sequence-proof.mjs';
import { authoredTaskBundle, sourceUpdateOffer, studioOffer, teamGateOffer } from './fixtures/shared-task-bundle.mjs';
import { legacyLinkedAuthoringService } from './fixtures/legacy-linked-authoring.mjs';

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

test('issuance-off Team reader confirms only the exact pending sequence and retains the public activation fence', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability });
  const runtime = createTeamRuntime({ db, sharedCompletion: shared });
  const tasks = taskService(db, { team: runtime, sharedCompletion: shared });
  const project = tasks.createProject('maya', { name: 'Dispatch', mode: 'TEAM' }).id, target = `TEAM:${project}`;
  for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', project, { userId });
  const services = [];
  t.after(async () => {
    for (const service of services.reverse()) await service.close();
    await runtime.close();
    await capability.close();
    db.close();
  });
  const lease = { sessionId: 'review-session', current: () => true };
  let calls = 0, variant;
  function open(make) {
    const service = make({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
      config: { status: 'ready', provider: 'openai', model: 'fixture', reserveMicros: 5, maxMicros: 100 },
      providerFactory: () => ({ reserveMicros: 5, maxMicros: 100, async complete({ input, continuation, toolResult }) {
        calls++;
        const offer = studioOffer(variant === 'custody' ? custodyOffer(project).offer : orderedOffer(project));
        if (variant === 'explicit') offer.orderedSequence = priorityCheck();
        if (variant === 'unlinked') offer.bindings.TaskCreated.steps.at(-1).args =
          offer.bindings.TaskCreated.steps.at(-1).args.filter(arg => arg.name !== 'parentTaskId');
        return { text: '', usage: { inputTokens: 10, outputTokens: 4 }, estimatedMicros: 1, continuation: input ?? continuation,
          calls: [{ id: toolResult ? 'retry' : 'ordered', name: 'offer_proposal', arguments: offer }] };
      } }) });
    services.push(service);
    return service.sharedCompletion;
  }
  async function offer(api, version, draftVersion = 0) {
    await api.turn('maya', target, { text: 'Create and verify a dispatch receipt, then check it before completing high priority tasks.',
      expectedVersion: version, expectedDraftVersion: draftVersion, operationId: randomUUID() }, lease);
    return (await api.wait('maya', target, lease)).conversation;
  }
  const off = open(createAuthoringService);
  let version = 0;
  for (const candidate of ['priority', 'custody', 'explicit', 'unlinked']) {
    variant = candidate;
    const rejected = await offer(off, version);
    version = rejected.version;
    assert.equal(rejected.offer, null);
    assert.equal(rejected.canConfirm, false);
    if (candidate === 'explicit') assert.equal(rejected.code, 'SHARED_OFFER_INVALID');
    else assert.match(rejected.messages.at(-1).text, candidate === 'unlinked' ? /after-save rule does not create that link/
      : /can read saved ordered Team checks, but cannot offer a new one/, candidate);
  }
  assert.equal(capability.state('maya', project).draftVersion, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);

  variant = 'priority';
  const issuer = open(await legacyLinkedAuthoringService()), admitted = await offer(issuer, version);
  assert.equal(admitted.canConfirm, true, JSON.stringify(admitted));
  const view = JSON.parse(db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(admitted.runId).view);
  const writeView = db.prepare('UPDATE authoring_conversations SET view=? WHERE run_id=?');
  const conflicting = structuredClone(view);
  conflicting.proposal.orderedSequence = priorityCheck();
  writeView.run(JSON.stringify(conflicting), admitted.runId);
  const invalidOld = off.read('maya', target, lease).conversation;
  assert.equal(invalidOld.offer, null);
  assert.equal(invalidOld.canConfirm, false);
  await assert.rejects(off.confirm('maya', target, { runId: admitted.runId, expectedVersion: admitted.version,
    offerDigest: digest(json(conflicting.proposal)) }, lease), { status: 409 });
  assert.equal(capability.state('maya', project).draftVersion, 0);
  for (const table of ['team_revisions', 'team_evidence'])
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  writeView.run(JSON.stringify(view), admitted.runId);
  const oldDigest = digest(json(view.proposal));
  assert.equal(off.read('maya', target, lease).conversation.offer.digest, oldDigest);
  const old = (await off.confirm('maya', target, { runId: admitted.runId, expectedVersion: admitted.version, offerDigest: oldDigest }, lease)).conversation.confirmation;
  assert.equal(old.eligible, true);
  assert.equal(capability.evidence('maya', project, old.evidenceId).report.harness, 'daymark.shared-task-bundle-check/3');
  const next = await offer(issuer, admitted.version, old.draftVersion);
  const nextView = JSON.parse(db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(next.runId).view);
  const stored = nextView.proposal;
  assert.equal(json(stored.offer), json(view.proposal.offer));
  stored.qualification = TEAM_SEQUENCE_CHECK;
  stored.orderedSequence = priorityCheck();
  const pendingBundle = await compileTaskBundle(compiler, 'TEAM', project, stored.offer, () => {},
    undefined, TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, undefined, undefined, stored.orderedSequence);
  stored.artifactDigest = pendingBundle.executableIdentity;
  db.prepare('UPDATE authoring_conversations SET view=? WHERE run_id=?').run(JSON.stringify(nextView), next.runId);
  const originalDigest = digest(json(stored));
  const missingPlan = structuredClone(nextView);
  delete missingPlan.proposal.orderedSequence;
  db.prepare('UPDATE authoring_conversations SET view=? WHERE run_id=?').run(JSON.stringify(missingPlan), next.runId);
  assert.equal(off.read('maya', target, lease).conversation.canConfirm, false);
  await assert.rejects(off.confirm('maya', target, { runId: next.runId, expectedVersion: next.version,
    offerDigest: digest(json(missingPlan.proposal)) }, lease), { status: 409 });
  assert.equal(capability.state('maya', project).draftVersion, old.draftVersion);
  db.prepare('UPDATE authoring_conversations SET view=? WHERE run_id=?').run(JSON.stringify(nextView), next.runId);
  const pending = off.read('maya', target, lease).conversation;
  assert.equal(stored.qualification, TEAM_SEQUENCE_CHECK);
  assert.equal(pending.offer.digest, originalDigest);
  assert.equal(pending.offer.orderedExamples[0].actions.length, 18);
  const input = { runId: pending.runId, expectedVersion: pending.version, offerDigest: pending.offer.digest };
  const callsBefore = calls;
  await assert.rejects(off.confirm('maya', target, { ...input, offerDigest: digest('different pending offer') }, lease), { status: 409 });
  const proof = (await off.confirm('maya', target, input, lease)).conversation.confirmation;
  assert.equal(proof.eligible, true, JSON.stringify(proof));
  assert.equal(proof.status, 'CHECKED');
  assert.deepEqual((await off.confirm('maya', target, input, lease)).conversation.confirmation, proof);
  assert.equal(calls, callsBefore);
  assert.deepEqual(off.review('maya', target, lease).orderedExamples, pending.offer.orderedExamples);

  const source = capability.source('maya', project, proof.revisionId);
  const report = capability.evidence('maya', project, proof.evidenceId).report;
  const { sources, cases, orderedSequence } = source.sourceBundle, { manifest } = source;
  const bytes = Object.fromEntries(Object.keys(sources).map(hook => [hook, Buffer.from(source.artifacts[manifest.hooks[hook].artifactDigest])]));
  const bundle = readTaskBundle('TEAM', project, sources, bytes, cases, manifest, undefined, undefined, orderedSequence);
  assert.ok(bundleProofMatches(bundle, proof.revisionId, report));
  assert.equal(report.sequence.rows.length, 18);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_admissions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_completion_roots').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_approvals').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_activations').get().n, 0);

  for (const tamper of [
    sequence => sequence.rows.pop(),
    sequence => sequence.rows.reverse(),
    sequence => { sequence.rows[0].actor = roles.reviewer; },
    sequence => { sequence.rows[1].artifactDigest = manifest.hooks.TaskCreated.artifactDigest; },
    sequence => { sequence.rows[5].targetId = sequence.rows.at(-1).parentId; },
    sequence => { sequence.rows[3].eventId = sequence.rows[4].eventId; },
    sequence => { sequence.rows[3].operationId = sequence.rows[4].operationId; },
    sequence => { sequence.rows[5].receipt = sequence.rows[16].receipt; },
    sequence => { sequence.rows[13].targetId = sequence.rows[16].receipt.result.value.id; },
    sequence => { sequence.rows.at(-1).observed.statusCode = 422; },
    sequence => {
      const row = sequence.rows[5];
      row.receipt.result.value.id = randomUUID();
      for (const other of sequence.rows.slice(6).filter(entry => entry.ref === 'high.child')) other.targetId = row.receipt.result.value.id;
    },
  ]) {
    const bad = structuredClone(report);
    tamper(bad.sequence);
    assert.equal(bad.passed, true);
    assert.equal(bundleProofMatches(bundle, proof.revisionId, bad), false);
  }
  assert.throws(() => readTaskBundle('TEAM', project, sources, bytes, cases, manifest, undefined, undefined,
    { ...orderedSequence, hookCheck: 'daymark.shared-task-bundle-check/4' }), { status: 503 });
  const mutant = orderedOffer(project, true);
  mutant.cases = stored.offer.cases;
  mutant.bindings.TaskCreated = stored.offer.bindings.TaskCreated;
  const wrong = await compileTaskBundle(compiler, 'TEAM', project, mutant, () => {},
    undefined, TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, undefined, undefined, orderedSequence);
  assert.equal(json(wrong.cases), json(cases));
  assert.equal(wrong.manifest.hooks.TaskCreated.artifactDigest, manifest.hooks.TaskCreated.artifactDigest);
  assert.equal(wrong.manifest.sequenceDigest, manifest.sequenceDigest);
  const negative = await checkTaskBundle(wrong, randomUUID(), 'maya', ['sam', 'leo', 'maya'], () => {}, executionLease());
  assert.equal(negative.eligible, false);
  assert.equal(negative.sequence.passed, false);
  assert.deepEqual(negative.sequence.rows.map(({ ref, op, observed }) => [ref, op, observed.statusCode]),
    report.sequence.rows.map(({ ref, op, observed }, index) => [ref, op, index === 17 ? 422 : observed.statusCode]));

  assert.throws(() => createSequenceTeamRuntime(shared), { status: 503 });
  const unapproved = randomUUID(), event = randomUUID(), at = new Date().toISOString();
  db.prepare(`INSERT INTO tasks(id,owner_id,project_id,title,notes,status,created_at,updated_at,creator_id)
    VALUES (?,'maya',?,'Unapproved control','','open',?,?,'sam')`).run(unapproved, project, at, at);
  db.prepare(`INSERT INTO team_admissions(event_id,project_id,source_task_id,initiator_id,operation_id,original_key,
    revision_id,policy_state,manifest,state,created_at) VALUES (?,?,?,'sam',?,?,?,'PINNED',?,'PENDING',?)`)
    .run(event, project, unapproved, randomUUID(), randomUUID(), proof.revisionId, json(manifest), at);
  await assert.rejects(shared.run(event), { status: 503 });
  assert.throws(() => shared.reaction('maya', unapproved, false, 'TaskCreated'), { status: 503 });
  await assert.rejects(tasks.completeTask('maya', unapproved), { status: 503 });
  assert.equal(tasks.getTask('maya', unapproved).status, 'open');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const add = () => tasks.createTask('sam', { projectId: project, title: 'Dispatch', priority: 'high', tags: ['receipt'] }, { operationId: randomUUID() });
  const beforeOn = await add();
  assert.equal(shared.reaction('maya', beforeOn.id, false, 'TaskCreated'), null);
  const act = action => off.decide('maya', target, lease, action, off.review('maya', target, lease).token);
  assert.equal(off.review('maya', target, lease).eligible, true);
  await act('approve');
  assert.equal(capability.state('maya', project).selection.revisionId, null);
  await act('activate');
  assert.equal(capability.state('maya', project).selection.revisionId, proof.revisionId);
  const original = await add();
  const pendingEffect = shared.reaction('maya', original.id, false, 'TaskCreated');
  assert.equal(pendingEffect.revisionId, proof.revisionId);
  assert.equal(await shared.run(pendingEffect.eventId), true);
  const receipt = shared.reaction('maya', original.id, false, 'TaskCreated').receipt;
  const child = tasks.getTask('leo', receipt.value.id);
  assert.equal(child.originEventId, pendingEffect.eventId);
  assert.equal(child.parentTaskId, original.id);
  await assert.rejects(Promise.resolve().then(() => tasks.completeTask('maya', original.id)), { status: 422, message: completeMessage });
  assert.equal((await tasks.completeTask('leo', child.id)).status, 'completed');
  assert.equal((await tasks.completeTask('maya', original.id)).status, 'completed');
  await assert.rejects(shared.run(event), { status: 503 }); // Turning on does not retroactively supply a pin.
  t.diagnostic('18 ordered rows matched; 11 report mutations rejected; fixed mutation changed only normal/open.');
  t.diagnostic('Fresh issuance off; exact pending Confirm replay-safe; public read, effect and completion require the activation pin.');
});

test('the same Team reader checks a different due-date sequence and binds its per-hook proof policy', async t => {
  const compiler = createCompiler(), project = randomUUID();
  const { offer, sequence, mutant } = custodyOffer(project);
  const compile = (candidate, plan = sequence) => compileTaskBundle(compiler, 'TEAM', project, candidate, () => {}, undefined,
    TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, undefined, undefined, plan);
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
    TEAM_GATE_MANIFEST, TEAM_SEQUENCE_CHECK, undefined, undefined, plan);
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
  t.diagnostic('Mixed /8 + /9 retained TaskCompleted: two verified archives, two no-ops, missing and borrowed effects rejected.');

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
