import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { performance } from 'node:perf_hooks';
import { createCompiler } from '../src/compiler.mjs';
import { AppError, openData, taskService } from '../src/data.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { createSharedCompletion, observeNativeTeamBusinessCase } from '../src/shared-completion.mjs';
import { COMPLETED_UPDATE_CHECK, COMPLETION_GATE_CHECK, CREATED_CHECK, CREATED_UPDATE_CHECK, GUARD_CHECK, sharedHost, TAG_CHECK } from '../src/shared-completion-contract.mjs';
import { bundleProofMatches, checkTaskBundle, compileTaskBundle, COMPOSED_MANIFEST, readTaskBundle, TEAM_GATE_MANIFEST, TRIGGER_DUE_CHECK } from '../src/shared-task-bundle.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { teamProjectService, teamTables } from '../src/team-native.mjs';
import { createSequenceTeamRuntime, createTeamRuntime } from '../src/team-runtime.mjs';
import { TEAM_SEQUENCE_CHECK } from '../src/team-sequence-proof.mjs';
import { TEAM_BUSINESS_CHECK, TEAM_CORE_BUSINESS_CHECK, businessSequenceMatches, compareTeamMiniApp,
  freezeMiniAppCases, issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { authoredTaskBundle, sourceUpdateOffer, studioOffer, studioWire, teamGateOffer } from './fixtures/shared-task-bundle.mjs';
import { legacyLinkedAuthoringService, legacyLinkedModule, teamBusinessModule } from './fixtures/legacy-linked-authoring.mjs';
import { seaTrialTags as wet, tideGaugeTitle as beacon, tideGaugeOffer, tideGaugeRequest, tideGaugeRevision } from './fixtures/team-sequence-issuer.mjs';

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
  const off = open((await legacyLinkedModule('authoring-service', true)).createAuthoringService);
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
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, undefined, undefined, plan);
  const report = await checkTaskBundle(pinned, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(report.eligible, true, JSON.stringify(report));
  const forgedBefore = structuredClone(report);
  forgedBefore.sequence.rows[0].receipt.observation.updated.before.priority = 'normal';
  assert.equal(bundleProofMatches(pinned, revision, forgedBefore), false);
  const compileCore = offer => compileTaskBundle(compiler, 'TEAM', project, offer, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_CORE_BUSINESS_CHECK, undefined, undefined, plan);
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
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, undefined, undefined, chainedPlan);
  const chainedReport = await checkTaskBundle(chainedBundle, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(chainedReport.sequence.passed, true, JSON.stringify(chainedReport.sequence));
  const forgedSecond = structuredClone(chainedReport.sequence);
  forgedSecond.rows[1].receipt.observation.updated.before.dueAt = '2026-05-11T00:00:00.000Z';
  assert.equal(businessSequenceMatches(chainedBundle, revision, forgedSecond), false);
  t.diagnostic('Verified update before-images must match initial inputs and the state after earlier effects.');
  const wrongLabel = structuredClone(plan);
  wrongLabel.cases[0].actions[0].effect.fields.priority = 'normal';
  const wrong = await compileTaskBundle(compiler, 'TEAM', project, marker, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, undefined, undefined, wrongLabel);
  assert.equal((await checkTaskBundle(wrong, revision, 'maya', Object.values(roles), () => {}, executionLease())).eligible, false);
  const db = openData(':memory:'), lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability });
  const runtime = createTeamRuntime({ db, sharedCompletion: shared }), tasks = taskService(db, { team: runtime, sharedCompletion: shared });
  const liveProject = tasks.createProject('maya', { name: 'Intake review', mode: 'TEAM' }).id, target = `TEAM:${liveProject}`;
  for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', liveProject, { userId });
  const offers = structuredClone(marker);
  for (const hook of ['TaskCreated', 'TaskCompleted']) for (const c of offers.cases[hook]) c.projectId = liveProject;
  const examples = plan.cases.map(({ id, name, actors, actions }) => ({ id, name, actors: actors.map(({ id, userId }) => ({ id, userId })),
    actions: actions.map(({ expect, effect, ...action }) => ({
      ...(action.op === 'create' && { notes: '', dueAt: null }), ...action,
      expect: { result: action.op === 'create' ? 'saved' : 'completed', message: null },
      effect: effect.kind === 'update' ? { kind: 'update', fields: Object.entries(effect.fields).map(([name, value]) => ({ name, value })) } : effect,
    })) }));
  const { createAuthoringService: createService } = await teamBusinessModule(true);
  let mode = 'missing-sequence', diagnostic;
  const stubConfig = { status: 'ready', provider: 'openai', model: 'fixture', reserveMicros: 10, maxMicros: 1_000_000 };
  const service = createService({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
    config: stubConfig,
     providerFactory: () => ({ ...stubConfig, async complete({ toolResult, tools }) {
      const input = { ...studioOffer(offers), orderedSequence: mode === 'combined' ? examples : null };
      if (toolResult) diagnostic = JSON.parse(toolResult.output).diagnostics[0];
       if (mode === 'independent' || mode === 'narrow' && toolResult)
         input.bindings.TaskCompleted.steps[1].let.cel = '"reviewed" in source.tags';
       if (mode === 'independent') input.cases.TaskCompleted[0].tags = ['reviewed'];
      return { text: '', usage: { inputTokens: 4, outputTokens: 4 }, estimatedMicros: 2, calls: [{ id: toolResult ? 'marker-repair' : 'marker-offer',
         name: 'offer_proposal', arguments: studioWire(tools, input) }] };
    } }) });
  t.after(async () => { await service.close(); await runtime.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion, lease = { sessionId: 'intake-review', current: () => true };
  async function sendMarker(next) {
    mode = next;
    const sent = await api.turn('maya', target, { operationId: randomUUID(), text: 'Check the intake and follow-up rules.',
       expectedVersion: 0, expectedDraftVersion: capability.state('maya', liveProject).draftVersion }, lease, { discussionId: 'new' });
    return (await api.wait('maya', target, lease, sent.conversation.id)).conversation;
  }
  assert.equal((await sendMarker('missing-sequence')).canConfirm, false);
  assert.deepEqual(diagnostic, { code: 'TEAM_SEQUENCE_REQUIRED', path: '/orderedSequence' });
  const narrowed = await sendMarker('narrow');
  assert.equal(narrowed.canConfirm, false);
  assert.match(narrowed.messages.at(-1).text, /only the hooks separately/);
  const independent = await sendMarker('independent');
  assert.equal(independent.canConfirm, true);
  assert.equal(independent.offer.orderedExamples, undefined);
  t.diagnostic('Missing sequence and silent narrowing rejected; independent hooks still offer per-hook checks.');
  const snapshot = () => ['tasks', ...teamTables, 'shared_completion_events']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  for (const provider of ['openai', 'anthropic']) await t.test(`missing sequence repair through strict ${provider}`,
    { skip: !issueTeamCoreBusiness }, async t => {
      const openai = provider === 'openai';
      const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
        KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
      const marker = 'Changed case only';
       let variant, calls = 0, failure, validate, compiles = 0, firstCompiles;
       const strict = createService({ db, lifecycle, teamCapability: capability, config,
        sharedCompletionCompiler: { compile(...args) { compiles++; return compiler.compile(...args); } },
        async fetchImpl(_, { body }) {
          try {
            const wire = JSON.parse(body), last = (wire.input ?? wire.messages).at(-1);
            const part = openai ? last : last.content[0];
            const retry = ['function_call_output', 'tool_result'].includes(part.type);
             const compilerRepair = variant.startsWith('compiler-');
             const change = variant.replace(/^compiler-/, '');
             const independent = change === 'independent';
             const input = { ...studioOffer(offers), orderedSequence: retry && !independent && change !== 'missing' ? examples : null };
             if (independent) {
               input.bindings.TaskCompleted.steps[1].let.cel = '"reviewed" in source.tags';
               input.cases.TaskCompleted[0].tags = ['reviewed'];
             }
             if (compilerRepair && !retry) {
               const title = input.bindings.TaskCompleted.steps.flatMap(step => step.args ?? []).find(arg => arg.name === 'title');
               title.value.type = 'String';
             }
             if (retry) {
               firstCompiles = compiles;
               assert.deepEqual(wire.tools.map(({ name }) => name), ['offer_proposal']);
               const feedback = JSON.parse(openai ? part.output : part.content);
               if (compilerRepair) {
                 assert.equal(feedback.diagnostics[0].code, 'NOMINAL_MISMATCH');
                 assert.match(feedback.next, /If completion depends on the save, include orderedSequence in this same correction showing the same task through save and completion\. Keep independent hooks at null\. Preserve the rule and all per-hook inputs and expected outcomes\./);
               } else {
                 assert.deepEqual(feedback.diagnostics, [{ code: 'TEAM_SEQUENCE_REQUIRED', path: '/orderedSequence' }]);
               }
               assert.equal(feedback.remainingAttempts, 1);
               const cases = input.cases.TaskCompleted;
               if (change === 'input') cases[0].title = marker;
               if (change === 'expectation') cases[0].expect = { ...cases[0].expect, title: marker };
               input.cases.TaskCompleted = compactCases(cases);
             }
             const tool = wire.tools.find(item => item.name === 'offer_proposal');
             assert.equal(tool.strict, true);
             const schema = tool.parameters ?? tool.input_schema;
             assert.equal(schema.$defs['business-sequence'].description,
               'On the first offer, give 1–4 ordered cases if completion reads a field changed on save or depends on its own linked child. Use null only for independent hooks.');
             validate ??= new Ajv().compile(schema);
            const payload = studioWire(wire.tools, input);
            assert.ok(payload.hooks);
            assert.ok(validate(payload), JSON.stringify(validate.errors));
            const call = `marker-${++calls}`, usage = { input_tokens: 12, output_tokens: 8 };
            return Response.json(openai
              ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(payload) }], usage }
              : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: payload }], usage });
          } catch (error) { failure = error; throw error; }
        } });
      t.after(() => strict.close());
      const api = strict.sharedCompletion;
       for (variant of ['input', 'expectation', 'equivalent', 'compiler-input', 'compiler-expectation',
         'compiler-equivalent', 'compiler-missing', 'compiler-independent']) {
        const before = snapshot(), used = calls;
        const { conversation: sent } = await api.turn('maya', target, { operationId: randomUUID(),
          text: 'Check the intake and follow-up rules.', expectedVersion: 0,
          expectedDraftVersion: capability.state('maya', liveProject).draftVersion }, lease, { discussionId: 'new' });
        const { conversation } = await api.wait('maya', target, lease, sent.id);
        if (failure) throw failure;
        assert.equal(calls - used, 2, variant);
        assert.deepEqual(snapshot(), before, variant);
        const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(sent.id);
         if (variant === 'compiler-missing') {
           assert.equal(conversation.status, 'BLOCKED');
           assert.equal(conversation.offer, null);
           assert.deepEqual(JSON.parse(state).offerDiagnostic, { code: 'TEAM_SEQUENCE_REQUIRED', path: '/orderedSequence' });
           continue;
         }
         if (variant === 'compiler-independent') {
           assert.equal(conversation.canConfirm, true);
           assert.equal(conversation.offer.orderedExamples, undefined);
           continue;
         }
         if (!variant.endsWith('equivalent')) {
           assert.equal(conversation.status, 'AWAITING_USER', variant);
           assert.equal(conversation.canConfirm, false, variant);
           assert.equal(conversation.offer, null, variant);
           assert.equal(compiles, firstCompiles, variant);
           assert.deepEqual(JSON.parse(state).repairStop, { reason: 'HOOK_EXAMPLES_DIFFERED',
             firstRejectionCode: variant.startsWith('compiler-') ? 'NOMINAL_MISMATCH' : 'TEAM_SEQUENCE_REQUIRED' });
          const messages = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(sent.id);
          assert.doesNotMatch(state + view + json(messages), /Changed case only/);
          continue;
        }
        assert.equal(conversation.canConfirm, true);
        const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
          expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, sent.id);
        const { eligible, revisionId, evidenceId } = checked.confirmation;
        assert.equal(eligible, true);
        const { sourceBundle } = capability.source('maya', liveProject, revisionId);
        assert.deepEqual(sourceBundle.cases.TaskCompleted, offers.cases.TaskCompleted.map((row, i) => ({ ...row, id: `example-${i + 1}` })));
        assert.equal(capability.evidence('maya', liveProject, evidenceId).report.harness, TEAM_CORE_BUSINESS_CHECK);
        assert.equal(capability.state('maya', liveProject).selection.revisionId, null);
      }
      t.diagnostic('One retry adds the sequence with equivalent full-to-compact cases; valid-wire input or expectation drift leaves no proposal or domain writes.');
    });
  const pending = await sendMarker('combined');
  assert.equal(pending.canConfirm, true, JSON.stringify(pending.messages.at(-1)));
  const reviewed = await api.confirm('maya', target, { runId: pending.runId, expectedVersion: pending.version, offerDigest: pending.offer.digest },
    lease, undefined, pending.id);
  assert.equal(reviewed.conversation.confirmation.eligible, true);
  for (const action of ['approve', 'activate'])
    await api.decide('maya', target, lease, action, api.review('maya', target, lease).token);
  const task = await tasks.createTask('sam', { projectId: liveProject, title: 'File intake', tags: ['intake'], priority: 'low' }, { operationId: randomUUID() });
  assert.equal(await shared.run(shared.reaction('sam', task.id, false, 'TaskCreated').eventId), true);
  assert.deepEqual(tasks.getTask('sam', task.id).tags, ['intake', 'ready']);
  await tasks.completeTask('sam', task.id);
  assert.equal(await shared.run(shared.reaction('sam', task.id).eventId), true);
  assert.equal(tasks.getTask('sam', shared.reaction('sam', task.id).receipt.value.id).title, 'Archive receipt');
  const program = JSON.parse(marker.bindings.TaskCreated);
  program.steps[1].let.cel = '"other" in source.tags';
  marker.bindings.TaskCreated = JSON.stringify(program);
  const missing = await observe(await compile(marker, COMPOSED_MANIFEST), actions);
  assert.deepEqual(missing.map(r => r.effect.kind), ['none', 'none']);
  const removed = await compileTaskBundle(compiler, 'TEAM', project, marker, () => {}, undefined,
    COMPOSED_MANIFEST, TEAM_BUSINESS_CHECK, undefined, undefined, plan);
  const missingProof = await checkTaskBundle(removed, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(missingProof.sequence.passed, false);
  assert.equal(missingProof.eligible, false);
  const mutant = await compileCore(marker);
  const mutantReport = await checkTaskBundle(mutant, revision, 'maya', Object.values(roles), () => {}, executionLease());
  assert.equal(mutant.manifest.sequenceDigest, core.manifest.sequenceDigest);
  assert.notEqual(mutant.miniApp.bundleDigest, core.miniApp.bundleDigest);
  assert.deepEqual(mutantReport.miniApp.cases, [{ caseDigest, verdict: { status: 'FAIL', row: 0 } }]);
  assert.equal(mutantReport.eligible, false);
  const [, later] = mutantReport.sequence.rows;
  assert.equal(later.capture.outcome.result.status, 'NO_OP');
  // Compare the two native completion rows independently, so the earlier
  // marker difference cannot mask whether the dependent completion failed.
  const expected = mutant.miniApp.cases[0];
  const completionOnly = { ...expected, rows: [expected.rows[1]] };
  const { compareMiniApp } = await import('@keir/runtime-node/mini-app');
  const human = Object.fromEntries(Object.keys(plan.cases[0].actions[1].expect).map(key => [key, later.human[key]]));
  assert.deepEqual(compareMiniApp(completionOnly, { ...completionOnly,
    rows: [{ step: 'action1', state: 'KNOWN', facts: { human: json(human), effect: json(later.effect) } }] }),
  { status: 'FAIL', row: 0 });
  t.diagnostic(`/12 ${caseDigest}: marker removal FAIL at save and independently at completion`);
  t.diagnostic('Linked child had verified no capture. A separate no-gate workflow required the native save update for its completion effect.');
});

function compactCases(cases) {
  const { expect: _expect, ...baseline } = cases[0];
  return { baseline, rows: cases.map(({ expect, ...facts }) => ({ expect,
    changes: Object.entries(facts).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(baseline[field]))
      .map(([field, value]) => ({ field, value })) })) };
}

for (const business of [false, true]) for (const provider of ['openai', 'anthropic'])
test(`fresh ${business ? 'business' : 'ordered'} Team issuer through strict ${provider}`, async t => {
  const openai = provider === 'openai';
  const directory = business && openai ? mkdtempSync(join(tmpdir(), 'daymark-repair-stop-')) : null;
  const path = directory ? join(directory, 'app.sqlite') : ':memory:';
  const db = openData(path), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability });
  const runtime = createTeamRuntime({ db, sharedCompletion: shared });
  const tasks = taskService(db, { team: runtime, sharedCompletion: shared });
  const project = tasks.createProject('maya', { name: 'Tide gauge maintenance', mode: 'TEAM' }).id, target = `TEAM:${project}`;
  for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', project, { userId });
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
    KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
  const lease = { sessionId: 'tide-gauge-review', current: () => true };
  const original = tideGaugeOffer(project, false, business), revised = tideGaugeOffer(project, true, business);
  const paired = business && issueTeamCoreBusiness;
  const assigneeIssue = mode => ({ code: 'NOMINAL_MISMATCH',
    path: `${paired ? '/hooks/TaskCreated/binding' : '/bindings/TaskCreated'}/steps/2/args/2/value/${mode === 'nominal-unknown' ? 'type' : 'literal'}`,
    parameter: 'assigneeId', expectedType: 'UserId' });
  const unknownAssignee = 'undiscovered-reviewer';
   const privateStop = /repairStop|firstRejectionCode|firstExampleLocation|ORIGINAL_ACTION_AMBIGUOUS|ORDERED_EXAMPLES_NOT_PRESERVED|HOOK_EXAMPLES_(UNCOMPARABLE|DIFFERED)/;
  let createdDomain;
  let calls = 0, mode, failure, discussionId = 'new', version = 0;
  const { createAuthoringService: createService } = await teamBusinessModule(business);
  const service = createService({ db, lifecycle, teamCapability: capability, config,
    sharedCompletionCompiler: { compile(...args) {
      // The host handles a bad request without a specific diagnostic code.
      if (mode === 'unknown-first') throw new AppError(400, 'An unclassified offer rejection.');
      return compiler.compile(...args);
    } },
    async fetchImpl(_url, { body }) {
      try {
        assert.doesNotMatch(body, privateStop);
        const wire = JSON.parse(body), tool = wire.tools.find(tool => tool.name === 'offer_proposal');
        const last = (wire.input ?? wire.messages).at(-1);
        const part = openai ? last : last.content[0];
        const repair = ['function_call_output', 'tool_result'].includes(part.type);
        if (repair) assert.deepEqual(wire.tools.map(tool => tool.name), ['offer_proposal']);
        const input = structuredClone(mode === 'revision' ? revised : original);
        const refRepair = ['ref-fix', 'ref-drift', 'ambiguous-ref'].includes(mode);
        if (refRepair && !repair)
          input.orderedSequence[0].actions[mode === 'ambiguous-ref' ? 2 : 3].ref = 'missing-ref';
        const partialEffect = mode.startsWith('partial-effect-');
        const partialOutcome = mode.startsWith('partial-outcome-');
        if (partialEffect || partialOutcome) {
          const action = input.orderedSequence[0].actions.at(-1);
          assert.equal(action.op, 'complete');
          assert.equal(action.effect.kind, 'create');
          if (!repair) {
            if (mode === 'partial-effect-unclear') delete action.effect.title;
            else if (partialEffect) delete action.effect.notes;
            else delete action.expect.message;
          } else {
            if (mode === 'partial-effect-none') action.effect = { kind: 'none' };
            if (mode === 'partial-effect-title') action.effect.title = 'Different expectation';
            if (mode === 'partial-outcome-result') action.expect.result = 'denied';
          }
        }
        if (mode === 'partial-wire-drift' && !repair) delete input.orderedSequence[1].actions[0].priority;
        if (['ref-drift', 'partial-wire-drift'].includes(mode) && repair)
          input.orderedSequence[0].actions[0].effect.title = 'Different expectation';
        if (mode === 'unknown-first' && repair) input.orderedSequence[0].actions[0].effect.notes += ' Changed.';
        if (!repair) {
          const { currentContext } = JSON.parse(openai ? last.content : part.text);
          assert.deepEqual(currentContext.members.find(member => member.id === 'leo').role, 'MEMBER');
          const { domain, fingerprint } = currentContext.createdModel;
          createdDomain = { ...domain, fingerprint };
          if (mode === 'revision') {
            assert.deepEqual(currentContext.currentRule.orderedSequence, original.orderedSequence);
            assert.equal(currentContext.priorOffer, undefined);
            input.orderedSequence.splice(0, 2, ...currentContext.currentRule.orderedSequence.slice(0, 2));
          }
           if (mode === 'foreign') {
             const { priorOffer, currentRule } = currentContext;
             if (paired) {
               assert.equal(priorOffer.samePresentedContentAs, 'currentRule');
               assert.match(priorOffer.meaning, /separate identity, approval and authority/);
               assert.deepEqual(currentRule.orderedSequence, revised.orderedSequence);
             } else assert.deepEqual(priorOffer.orderedSequence, revised.orderedSequence);
           }
        }
        if (business && (mode === 'original' || mode === 'revision' || mode.startsWith('nominal-'))) {
          const binding = input.bindings.TaskCreated;
          binding.domain = createdDomain;
          const args = binding.steps[2].args;
          const [assignee] = args.splice(args.findIndex(arg => arg.name === 'assigneeId'), 1);
          args.splice(2, 0, assignee);
          assignee.value.type = mode === 'original' && openai || mode === 'nominal-wrong' || mode === 'nominal-drift'
            ? 'TaskId' : mode === 'revision' && openai ? null : 'String';
          if (mode === 'nominal-unknown') assignee.value.literal = unknownAssignee;
          if (repair) {
            const feedback = JSON.parse(openai ? part.output : part.content);
            assert.deepEqual(feedback.diagnostics, [assigneeIssue(mode)]);
            assert.match(feedback.next, /assigneeId argument requires UserId/);
            assert.doesNotMatch(JSON.stringify(feedback), /undiscovered-reviewer|Verify the tide gauge|\"TaskId\"/);
            if (mode === 'original') {
              assignee.value.type = 'UserId';
              input.cases.TaskCreated = compactCases(input.cases.TaskCreated);
            }
            if (mode === 'nominal-drift') {
              assignee.value.type = 'UserId';
              input.orderedSequence[0].actions[0].effect.title = 'Different expectation';
            }
          }
        }
        const caseRepair = mode.startsWith('cases-'), caseMode = mode.slice('cases-'.length);
        if (caseRepair) {
           if (!repair) input.bindings.TaskCreated.steps[1].let.cel = paired ? 'unknownExampleCondition' : 0;
          if (caseMode === 'limit') {
            for (const hook of ['TaskCreated', 'TaskCompleted']) {
              input.cases[hook][0].title = 'x'.repeat(16_000);
            }
          }
          if (caseMode === 'reverse' ? !repair : repair)
            input.cases.TaskCreated = compactCases(input.cases.TaskCreated);
          if (caseMode === 'invalid-first' && !repair) input.cases.Unexpected = null;
          if (repair) {
            const { baseline, rows } = input.cases.TaskCreated;
            if (caseMode === 'given') baseline.priority = 'high';
            if (caseMode === 'outcome') rows[0].expect = null;
            if (caseMode === 'reorder') rows.reverse();
            if (caseMode === 'remove') rows.pop();
            if (caseMode === 'null-hook') input.cases.TaskCompleted = null;
            if (caseMode === 'duplicate') rows[0].changes.push({ field: 'priority', value: baseline.priority }, { field: 'priority', value: baseline.priority });
            if (caseMode === 'invalid-retry') delete input.cases.TaskBeforeCreate;
          }
        }
        if (mode === 'repair-drift' && !repair) {
          if (openai) input.bindings.TaskCreated.steps[1].let.cel = '(';
          else input.bindings.TaskCreated.steps[0].call = { name: 'tasks.get' };
        }
        if (mode === 'repair-drift' && repair) {
          if (business) input.orderedSequence[0].actions[0].effect.title = 'Different expectation';
          else input.orderedSequence[0].actions[1].expect.childTitle = 'Different expectation';
        }
        if (mode === 'foreign') input.orderedSequence[0].actors[1].userId = 'not-a-member';
        assert.equal(tool.strict, true);
           const validate = new Ajv().compile(tool.parameters ?? tool.input_schema);
         const payload = studioWire(wire.tools, input);
         if (paired && caseRepair) {
           if (caseMode === 'invalid-first' && !repair) payload.hooks.Unexpected = null;
           if (caseMode === 'invalid-retry' && repair) delete payload.hooks.TaskBeforeCreate;
         }
         assert.equal(validate(payload), caseRepair ? paired
           ? !((!repair && caseMode === 'invalid-first') || (repair && ['invalid-retry', 'null-hook'].includes(caseMode)))
           : repair && caseMode !== 'invalid-retry'
           : repair || !partialEffect && !partialOutcome && mode !== 'partial-wire-drift' && (openai || mode !== 'repair-drift'),
        JSON.stringify(validate.errors));
        if (business) assert.equal(validate(tideGaugeOffer(project, false)), false);
        const bypass = structuredClone(input);
        bypass.orderedSequence[0].actors[0].role = 'ADMIN';
         assert.equal(validate(studioWire(wire.tools, bypass)), false);
        const id = `tide-${++calls}`, name = 'offer_proposal';
        return Response.json(openai
           ? { status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(payload) }],
            usage: { input_tokens: 12, output_tokens: 8 } }
           : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: payload }],
            usage: { input_tokens: 12, output_tokens: 8 } });
      } catch (error) { failure = error; throw error; }
    } });
  t.after(async () => {
    await service.close(); await runtime.close(); await capability.close(); db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const api = service.sharedCompletion;
  const savedRun = runId => db.prepare('SELECT state,view,status FROM authoring_conversations WHERE run_id=?').get(runId);
  function checkRepairStop(conversation, reason, firstRejectionCode) {
    const { state, view, status } = savedRun(conversation.runId);
    const diagnostic = reason && { reason, ...(firstRejectionCode && { firstRejectionCode }),
      ...(paired && firstRejectionCode === 'INVALID_HOOK_EXAMPLES' && { firstExampleLocation: { field: 'CASE_SET' } }) };
    assert.deepEqual(JSON.parse(state).repairStop, diagnostic);
    assert.doesNotMatch(view + JSON.stringify(conversation), privateStop);
    if (!reason) return;
    assert.equal(status, 'AWAITING_USER');
    assert.equal(JSON.parse(view).code, null);
    assert.equal(conversation.offer, null);
    assert.equal(conversation.canConfirm, false);
    assert.equal(JSON.parse(state).offerDiagnostic, undefined);
    assert.deepEqual(db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal')
      .all(conversation.runId).map(({ kind, outcome }) => `${kind}:${outcome}`),
    ['provider:SUCCESS', 'tool:REJECTED', 'provider:SUCCESS', 'tool:SUCCESS']);
  }
  async function send(next, text) {
    mode = next;
    const sent = await api.turn('maya', target, { text, expectedVersion: version, operationId: randomUUID(),
      expectedDraftVersion: capability.state('maya', project).draftVersion }, lease, { discussionId });
    discussionId = sent.conversation.id;
    const { conversation } = await api.wait('maya', target, lease, discussionId);
    if (failure) throw failure;
    version = conversation.version;
    return conversation;
  }
  const activate = action => api.decide('maya', target, lease, action, api.review('maya', target, lease).token);
  async function checkAndApprove(offer) {
    assert.ok(offer.canConfirm, JSON.stringify(offer.messages.at(-1)));
    const before = calls;
    const result = await api.confirm('maya', target, { runId: offer.runId, expectedVersion: offer.version,
      offerDigest: offer.offer.digest }, lease, undefined, discussionId);
    assert.equal(result.conversation.confirmation.eligible, true, JSON.stringify(result.conversation.confirmation));
    assert.equal(capability.source('maya', project, result.conversation.confirmation.revisionId).manifest.harness,
      business ? (issueTeamCoreBusiness ? TEAM_CORE_BUSINESS_CHECK : TEAM_BUSINESS_CHECK) : TEAM_SEQUENCE_CHECK);
    if (business) {
      const { revisionId, evidenceId } = result.conversation.confirmation;
      const source = capability.source('maya', project, revisionId);
      const { manifest, sourceBundle } = source;
      const saved = JSON.parse(sourceBundle.sources.TaskCreated);
      assert.deepEqual(saved.domain, createdDomain);
      assert.deepEqual(saved.steps[2].args.assigneeId, { literal: 'leo', type: 'UserId' });
      assert.deepEqual(saved.steps[2].args.parentTaskId, { cel: 'input.taskId' });
      assert.deepEqual(saved.steps[2].args.title, { literal: 'Verify the tide gauge reading' });
      for (const [hook, cases] of Object.entries((mode === 'revision' ? revised : original).cases)) {
        if (cases) assert.deepEqual(sourceBundle.cases[hook], cases.map((row, i) => ({ ...row, id: `example-${i + 1}` })));
      }
      const stored = readTaskBundle('TEAM', project, sourceBundle.sources,
        Object.fromEntries(Object.entries(manifest.hooks).filter(([, pins]) => pins)
          .map(([hook, pins]) => [hook, Buffer.from(source.artifacts[pins.artifactDigest])])),
        sourceBundle.cases, manifest, undefined, undefined, sourceBundle.orderedSequence);
      const proof = capability.evidence('maya', project, evidenceId).report;
      assert.equal(bundleProofMatches(stored, revisionId, proof), true);
      for (const [index, capture] of [[2, { kind: 'no-hook' }], [5, { kind: 'not-performed' }]]) {
        const forged = structuredClone(proof);
        forged.sequence.rows[index].capture = capture;
        assert.equal(bundleProofMatches(stored, revisionId, forged), false);
      }
      const forgedEffect = structuredClone(proof);
      forgedEffect.sequence.rows[3].capture.outcome.effects[0] = { step: 'unrelated', capability: 'tasks.update', state: 'UNKNOWN' };
      assert.equal(bundleProofMatches(stored, revisionId, forgedEffect), false);
    }
    assert.deepEqual(api.review('maya', target, lease).orderedExamples, offer.offer.orderedExamples);
    assert.equal(api.read('maya', target, lease, discussionId).conversation.confirmation.revisionId,
      result.conversation.confirmation.revisionId);
    await activate('approve');
    assert.equal(calls, before);
    return result.conversation.confirmation.revisionId;
  }
  if (business && openai) {
    const countWrites = () => ['tasks', 'team_revisions', 'team_evidence', 'team_approvals', 'team_activations', 'team_admissions', 'shared_completion_events']
      .map(table => db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count);
    const writes = countWrites();
    const sendFresh = (next, text) => {
      discussionId = 'new';
      version = 0;
      return send(next, text);
    };
    for (const mode of ['nominal-wrong', 'nominal-unknown', 'nominal-drift']) {
      const before = calls;
      const rejected = await sendFresh(mode, 'Keep the linked verification and its agreed examples.');
      assert.equal(calls - before, 2, mode);
      assert.equal(rejected.offer, null, mode);
      assert.equal(rejected.canConfirm, false, mode);
      assert.equal(capability.state('maya', project).draftVersion, 0);
      const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(rejected.runId);
      if (mode === 'nominal-drift') {
        assert.match(rejected.messages.at(-1).text, /could not keep the agreed ordered examples/);
        checkRepairStop(rejected, 'ORDERED_EXAMPLES_NOT_PRESERVED', 'NOMINAL_MISMATCH');
      }
      else assert.deepEqual(JSON.parse(state).offerDiagnostic, assigneeIssue(mode));
      if (mode !== 'nominal-drift') checkRepairStop(rejected);
      assert.doesNotMatch(state + view, /undiscovered-reviewer|\"TaskId\"|Verify the tide gauge/);
    }
    for (const caseMode of ['reverse', 'given', 'outcome', 'reorder', 'remove', 'null-hook',
      'duplicate', 'invalid-first', 'invalid-retry', 'limit']) {
      const before = calls;
      const checked = await sendFresh(`cases-${caseMode}`, 'Correct the program and keep the agreed examples.');
       const malformed = paired && ['invalid-first', 'invalid-retry', 'null-hook'].includes(caseMode);
       assert.equal(calls - before, malformed && caseMode === 'invalid-first' ? 1 : 2, caseMode);
      assert.equal(checked.canConfirm, caseMode === 'reverse', JSON.stringify(checked.messages.at(-1)));
      if (caseMode !== 'reverse') {
        assert.equal(checked.offer, null, caseMode);
         if (malformed) assert.equal(checked.status, 'BLOCKED', caseMode);
         else assert.match(checked.messages.at(-1).text, /could not keep the agreed ordered examples/, caseMode);
      }
      const reason = ['duplicate', 'invalid-first', 'invalid-retry', 'limit'].includes(caseMode) ? 'HOOK_EXAMPLES_UNCOMPARABLE'
        : caseMode === 'reverse' ? undefined : 'HOOK_EXAMPLES_DIFFERED';
       if (malformed) checkRepairStop(checked);
       else checkRepairStop(checked, reason, !paired ? 'WRONG_FIELD_TYPE' : caseMode === 'limit' ? 'INVALID_HOOK_EXAMPLES' : 'DATAFLOW_UNAVAILABLE');
      assert.equal(capability.state('maya', project).draftVersion, 0, caseMode);
    }
    const unknown = await sendFresh('unknown-first', 'Keep the agreed examples.');
    checkRepairStop(unknown, 'ORDERED_EXAMPLES_NOT_PRESERVED');
    const ambiguous = await sendFresh('partial-effect-unclear', 'Check the agreed completion examples.');
     if (paired) assert.equal(ambiguous.status, 'BLOCKED');
     else checkRepairStop(ambiguous, 'ORIGINAL_ACTION_AMBIGUOUS', 'REQUIRED_FIELD');
    assert.deepEqual(countWrites(), writes);
    assert.equal(capability.state('maya', project).selection.revisionId, null);

    const reopened = openData(path), reopenedLifecycle = createLifecycle(reopened, { compiler });
    const reopenedCapability = createTeamCapability(reopened, { compiler });
    const reopenedService = createService({ db: reopened, lifecycle: reopenedLifecycle, teamCapability: reopenedCapability,
      sharedCompletionCompiler: compiler, config, fetchImpl() { assert.fail('Saved-work readback must not dispatch.'); } });
    try {
      assert.deepEqual(reopenedService.sharedCompletion.read('maya', target, lease, ambiguous.id).conversation, ambiguous);
      const saved = reopened.prepare('SELECT state,view,status FROM authoring_conversations WHERE run_id=?').get(ambiguous.runId);
      assert.deepEqual(saved, savedRun(ambiguous.runId));
    } finally { await reopenedService.close(); await reopenedCapability.close(); reopened.close(); }
    const beforeContinuation = calls;
    const continued = await send('partial-effect-unclear', 'Check the agreed completion examples on this discussion.');
    assert.equal(continued.id, ambiguous.id);
     assert.equal(calls - beforeContinuation, paired ? 1 : 2);
    assert.equal(continued.offer, null);
    assert.equal(continued.status, ambiguous.status);
    assert.equal(continued.messages.at(-1).text, ambiguous.messages.at(-1).text);
    const ledger = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal');
    assert.deepEqual(ledger.all(continued.runId), ledger.all(ambiguous.runId));
    checkRepairStop(continued);
    assert.deepEqual(countWrites(), writes);
    t.diagnostic('All four private stop reasons and omitted unknown rejection verified; restart readback and next provider input stayed clean.');
    discussionId = 'new';
    version = 0;
    t.diagnostic('Wrong nominal and undiscovered ID stayed compiler rejections with only the verified slot retained. Repair with changed expectations produced no offer.');
  }
  const beforeFirst = calls;
  const first = await send('original', tideGaugeRequest);
  checkRepairStop(first);
  if (business) assert.equal(calls - beforeFirst, openai ? 2 : 1);
  const firstRevision = await checkAndApprove(first);
  assert.equal(capability.state('maya', project).selection.revisionId, null);
  await activate('activate');
  const add = (title, tags) => tasks.createTask('sam', { projectId: project, title, tags }, { operationId: randomUUID() });
  const read = task => shared.reaction('maya', task.id, false, 'TaskCreated');
  async function effect(task) {
    const event = read(task);
    assert.equal(await shared.run(event.eventId), true);
    assert.equal(await shared.run(event.eventId), false);
    const observed = read(task);
    return { revision: observed.revisionId, child: observed.receipt?.value.id, event: event.eventId };
  }
  async function finishPair(task, observed) {
    await assert.rejects(tasks.completeTask('maya', task.id), { status: 422, message: completeMessage });
    const child = tasks.getTask('leo', observed.child);
    assert.equal(child.parentTaskId, task.id);
    assert.equal(child.originEventId, observed.event);
    assert.equal(child.assigneeId, 'leo');
    const before = db.prepare('SELECT count(*) n FROM shared_completion_events').get().n;
    assert.equal((await tasks.completeTask('leo', child.id)).status, 'completed');
    assert.equal(shared.reaction('maya', child.id), null);
    assert.equal(db.prepare('SELECT count(*) n FROM shared_completion_events').get().n, before);
    assert.equal((await tasks.completeTask('maya', task.id)).status, 'completed');
    if (business) {
      const parent = shared.reaction('maya', task.id);
      assert.equal(await shared.run(parent.eventId), true);
      assert.equal(await shared.run(parent.eventId), false);
      const cleanup = shared.reaction('maya', task.id).receipt;
      assert.equal(tasks.getTask('maya', cleanup.value.id).title, 'File the verified tide gauge reading');
    }
  }
  const match = await add(beacon, wet), miss = await add(beacon.toLowerCase(), wet), pinned = await add(beacon, []);
  const firstEffects = [await effect(match), await effect(miss)];
  await finishPair(match, firstEffects[0]);
  assert.equal((await tasks.completeTask('maya', miss.id)).status, 'completed');
  discussionId = 'new';
  version = 0;
  const beforeRevision = calls;
  const change = await send('revision', tideGaugeRevision);
  if (business) assert.equal(calls - beforeRevision, 1);
  const replacement = await checkAndApprove(change);
  if (business && openai) {
    const { createAuthoringService: createReader } = await teamBusinessModule(false);
    const reader = createReader({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler, config,
      fetchImpl() { assert.fail('Reading saved business examples must not call the provider'); } });
    try {
      const reopened = reader.sharedCompletion.review('maya', target, lease);
      assert.equal(reopened.eligible, true);
      assert.deepEqual(reopened.orderedExamples, change.offer.orderedExamples);
    } finally { await reader.close(); }
  }
  assert.equal(capability.state('maya', project).selection.revisionId, firstRevision);
  assert.equal(api.review('maya', target, lease).token, null);
  const active = capability.state('maya', project).selection;
  await capability.deactivate('maya', project, { operationId: randomUUID(), targetRevisionId: firstRevision,
    expectedSelectionRevisionId: firstRevision, expectedSelectionGeneration: active.generation });
  const gap = await add(beacon, wet);
  assert.equal(read(gap), null);
  assert.equal(db.prepare('SELECT policy_state FROM team_admissions WHERE source_task_id=?').get(gap.id).policy_state, 'NO_POLICY');
  const held = await effect(pinned);
  assert.equal(held.revision, firstRevision);
  await finishPair(pinned, held);
  await activate('activate');
  const nextTasks = [await add(beacon, wet), await add(beacon.toLowerCase(), wet), await add(beacon, [])];
  const nextEffects = [];
  for (const task of nextTasks) nextEffects.push(await effect(task));
  assert.deepEqual([...firstEffects, held].map(row => Number(Boolean(row.child))), [1, 0, 1]);
  assert.deepEqual(nextEffects.map(row => Number(Boolean(row.child))), [1, 0, 0]);
  assert.ok(nextEffects.every(row => row.revision === replacement));
  await finishPair(nextTasks[0], nextEffects[0]);
  assert.equal(read(gap), null);
  const failed = await send('foreign', 'Check against the current team.');
  assert.match(failed.messages.at(-1).text, business ? /couldn’t prepare a proposal/ : /could not verify these ordered examples/);
   const drift = await send('repair-drift', 'Keep the originally agreed outcome through a program correction.');
   if (paired && !openai) assert.equal(drift.status, 'BLOCKED');
   else assert.match(drift.messages.at(-1).text, /could not keep the agreed ordered examples/);
  checkRepairStop(drift);
  if (business && openai) {
    const fixed = await send('ref-fix', 'Fix the unambiguous reference in the example.');
    assert.equal(fixed.canConfirm, true, JSON.stringify(fixed.messages.at(-1)));
    for (const mode of ['ref-drift', 'partial-wire-drift', 'ambiguous-ref']) {
       const rejected = await send(mode, 'Keep the agreed outcomes while correcting the example.');
       assert.equal(rejected.canConfirm, false);
       if (paired && mode === 'partial-wire-drift') assert.equal(rejected.status, 'BLOCKED');
       else assert.match(rejected.messages.at(-1).text, /could not keep the agreed ordered examples/, mode);
    }
    t.diagnostic('Unique reference repair accepted; changed labels, partial-wire label drift and ambiguous target rejected.');
    for (const mode of ['partial-effect-restore', 'partial-effect-none', 'partial-effect-title', 'partial-effect-unclear',
      'partial-outcome-restore', 'partial-outcome-result']) {
       const before = calls;
       const repaired = await send(mode, 'Keep the agreed completion and follow-up while correcting the example.');
       if (paired) {
         assert.equal(calls - before, 1, mode);
         assert.equal(repaired.status, 'BLOCKED', mode);
         assert.equal(repaired.offer, null, mode);
         assert.equal(capability.state('maya', project).draftVersion, 2, mode);
         continue;
       }
      assert.equal(calls - before, 2, mode);
      if (mode.endsWith('-restore')) {
        assert.equal(repaired.canConfirm, true, JSON.stringify(repaired.messages.at(-1)));
        assert.deepEqual(repaired.offer.orderedExamples, first.offer.orderedExamples);
      } else {
        assert.equal(repaired.canConfirm, false, mode);
        assert.equal(repaired.offer, null);
        assert.match(repaired.messages.at(-1).text, /could not keep the agreed ordered examples/, mode);
      }
      assert.equal(capability.state('maya', project).draftVersion, 2, mode);
    }
     t.diagnostic(paired ? 'Malformed ordered effects/outcomes stopped without an unanchored retry.'
       : 'Studio repair restored missing effect notes and outcome message with identical examples; changed kind, title or human result and unclear effect intent returned no proposal and wrote no draft.');
  }
  assert.equal(capability.state('maya', project).draftVersion, 2);
  if (business && openai) t.diagnostic('One annotation repair with equivalent full-to-compact cases reached eligible Confirm and saved identical expanded rows and ordered examples. Reverse accepted; changed inputs/outcomes, reordered/removed rows, changed null hook, duplicates, invalid maps and combined overflow blocked.');
  if (business) t.diagnostic('Known UserId with plain annotation reached proposal on the first call, confirmed unchanged cases and produced the exact native member link.');
  t.diagnostic(`${provider}: fresh strict offers, exact saved readback, Stop gap, old pin and native [1,0,1] → [1,0,0].`);
});
