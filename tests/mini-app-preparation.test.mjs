import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { backup } from 'node:sqlite';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { compareMiniApp } from '@keir/runtime-node/mini-app';
import { createCompiler } from '../src/compiler.mjs';
import { daymarkSemantics } from '../src/host-semantics.mjs';
import { describeCatalog } from './fixtures/host-semantics.mjs';
import { daymarkCaseFacts, daymarkFeasibilityCatalog, daymarkPublishedDefinition } from '../src/feasibility-catalog.mjs';
import { PREPARED_MINI_APP, PreparationError, preparePublishedMiniApp, validateScopedOperations } from '../src/mini-app-preparation.mjs';
import { checkMiniApp, miniAppEligible, observeTeamMiniAppCase, personalMiniAppIsolation, readPersonalMiniApp, readTeamMiniApp, teamEventIsolation, teamMiniAppIsolation,
  validatePersonalMiniAppPlan, validateTeamMiniAppPlan } from '../src/mini-app-native-check.mjs';
import { DAYMARK_PACKET_PIN, loadDaymarkPreparationPacket, loadPreparationPacket, readDaymarkPreparationPacket,
  readPackagedPreparationPacket, SHARED_PACKET_PIN } from '../src/preparation-packet.mjs';
import { beforeCreateOffer, correction } from './fixtures/shared-before-create.mjs';
import { createApp } from '../src/app.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { openData, taskService, transaction } from '../src/data.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { createLifecycle, sharedStudioCreationHash } from '../src/extension-lifecycle.mjs';
import { createTaskCreateGuard } from '../src/task-create-guard.mjs';
import { createSharedCompletion } from '../src/shared-completion.mjs';
import { createTeamRuntime } from '../src/team-runtime.mjs';
import { sourceUpdateOffer } from './fixtures/shared-task-bundle.mjs';
import { admitTaskDraft, seedEarlierTeamDiscussion } from './fixtures/task-authoring.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { CHECK_ADDED_AT, CHECK_COMPLETED_AT } from '../src/shared-completion.mjs';
import { candidateArgs, programSource, requestTool } from './fixtures/candidate-wire.mjs';
import { miniAppAuthoringHandler } from '../src/mini-app-authoring.mjs';
import { estimateAuthoringMicros, readAuthoringConfig } from '../src/authoring-config.mjs';

const describedBy = (packet, target) => () => packet.readHostSemantics(daymarkSemantics({ target }), daymarkFeasibilityCatalog({ target }).entries);

test('scoped boolean schemas accept or reject at the declared field', () => {
  const cases = [{ initial: {}, actions: [{ operation: 'example.check', args: {} }], expected: [{ facts: { ready: true } }] }];
  const entries = [{ entrypoints: { ExampleCheck: {} } }];
  const operation = { id: 'example.check', input: true, observation: true, entrypoints: ['ExampleCheck'] };
  const isolation = { initial: true, operations: [operation] };
  validateScopedOperations(cases, isolation, entries);
  assert.throws(() => validateScopedOperations(cases, { ...isolation, initial: false }, entries),
    { code: 'TYPE_MISMATCH', path: '/cases/0/initial' });
  for (const [field, path] of [['input', '/cases/0/actions/0/args'], ['observation', '/cases/0/expected/0/facts']]) {
    assert.throws(() => validateScopedOperations(cases, { ...isolation, operations: [{ ...operation, [field]: false }] }, entries),
      { code: 'TYPE_MISMATCH', path });
  }
  validateScopedOperations(cases, isolation, entries);
});

test('ordinary cutover fails closed and reopens only exact legacy Send operations', async t => {
  const db = openData(':memory:');
  t.after(() => db.close());
  const actor = 'maya';
  const { id } = taskService(db).createProject(actor, { name: 'Cutover Team', mode: 'TEAM' });
  const teamDiscussion = seedEarlierTeamDiscussion(db, id);
  const personal = admitTaskDraft(db, createLifecycle(db));
  const teamUrl = `/api/projects/${id}/authoring`, studio = `/api/shared-studio/${encodeURIComponent(`TEAM:${id}`)}`;
  const legacyTeam = { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Earlier Team Send.' };
  const legacyPersonal = { ...legacyTeam, operationId: randomUUID(), conversationId: personal.conversationId,
    target: { kind: 'resume', extensionId: personal.extensionId } };
  const insert = db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)');
  for (const [conversation, input] of [[teamDiscussion, legacyTeam], [personal.conversationId, legacyPersonal]]) {
    const { run_id: runId } = db.prepare('SELECT run_id FROM authoring_conversations WHERE id=?').get(conversation);
    insert.run(conversation, actor, input.operationId, digest(json(input)), runId, 0);
  }
  const origin = 'http://127.0.0.1:32089';
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'offline-fixture' });
  let calls = 0;
  for (const preparation of [undefined, { manifestDigest: `sha256:${'0'.repeat(64)}`, manifestBytes: Buffer.from('{}') }]) {
    const app = await createApp({ db, origin, authoring: { preparation, config, fetchImpl() { calls++; } } });
    try {
      const headers = { origin, host: new URL(origin).host };
      const request = (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
      headers['x-session-context'] = (await request('/api/session')).json().contextToken;
      const login = await request('/api/session', { userId: actor });
      assert.equal(login.statusCode, 200);
      headers.cookie = `keir_demo_session=${login.cookies[0].value}`;
      headers['x-session-context'] = login.json().contextToken;
      const read = await request(`${studio}?discussion=new`);
      assert.equal(read.statusCode, 200);
      assert.equal(read.json().availability.available, false);
      assert.equal(read.json().availability.code, 'AUTHORING_GUIDE_UNAVAILABLE');
      assert.equal((await request(`${studio}/turn?discussion=new`, { ...legacyTeam, operationId: randomUUID() })).statusCode, 503);
      for (const [url, input] of [[`${teamUrl}/turn`, legacyTeam], ['/api/authoring/turn', legacyPersonal]]) {
        const replay = await request(url, input);
        assert.equal(replay.statusCode, 202, replay.body);
        assert.equal((await request(url, { ...input, text: 'Changed earlier Send.' })).statusCode, 409);
        assert.equal((await request(url, { ...input, operationId: randomUUID() })).statusCode, 409);
      }
      assert.equal((await request(teamUrl)).json().conversation.messages[0].text, 'Earlier Team discussion');
      assert.equal((await request(`/api/authoring/conversations/${personal.conversationId}`)).statusCode, 200);
      assert.equal((await request(`/api/projects/${id}/capability/proposals`, {})).statusCode, 409);
      for (const path of ['compile', 'scenarios', 'restart'])
        assert.equal((await request(`/api/extensions/${personal.extensionId}/${path}`, {})).statusCode, 409);
      assert.equal(db.prepare('SELECT count(*) AS n FROM authoring_operations').get().n, 2);
      assert.equal(db.prepare('SELECT count(*) AS n FROM authoring_dispatches').get().n, 0);
      assert.equal(calls, 0);
    } finally { await app.close(); }
  }
});

async function preparationInput() {
  const packet = await readPackagedPreparationPacket();
  assert.ok(packet, 'The installed authoring SDK must supply the preparation packet.');
  return packet;
}

test('Daymark defaults to the installed packet and honors a pinned explicit override without fallback', async t => {
  const installed = await readDaymarkPreparationPacket();
  assert.equal((await loadDaymarkPreparationPacket(installed)).manifestDigest, SHARED_PACKET_PIN);
  assert.equal(installed.manifestDigest, DAYMARK_PACKET_PIN);
  assert.equal(DAYMARK_PACKET_PIN, 'sha256:31eb1773c3aeda291d7c7fa06eccb13336886fafc8edda3f3425b5c1ed831d7d');

  const directory = mkdtempSync(join(tmpdir(), 'daymark-packet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const folder of ['docs/agents', 'docs/specs', 'authoring']) mkdirSync(join(directory, folder), { recursive: true });
  const skill = join(directory, 'docs/agents/keir-authoring-skill-v3.md');
  for (const [path, bytes] of [
    [skill, installed.skillBytes],
    [join(directory, 'docs/agents/keir-authoring-conversation-v1.md'), installed.conversationInstructions],
    [join(directory, 'docs/agents/keir-authoring-skill-v3.json'), installed.manifestBytes],
    [join(directory, 'docs/specs/language.md'), installed.referenceBytes],
     [join(directory, 'authoring/prepare-candidate-v3.mjs'), installed.toolBytes],
     [join(directory, 'authoring/host-semantics.mjs'), installed.semanticsBytes],
     [join(directory, 'authoring/review.mjs'), installed.reviewBytes],
    [join(directory, 'docs/agents/keir-authoring-skill-v4.json'), installed.evaluationManifest],
    [join(directory, 'docs/agents/keir-evaluation.md'), installed.evaluationInstructions],
    [join(directory, 'authoring/evaluation-packet.mjs'), installed.evaluationTools],
    [join(directory, 'authoring/review-evaluation.mjs'), installed.evaluationReview],
    [join(directory, 'docs/agents/keir-authoring-skill-v5-current.json'), installed.settingsManifest],
    [join(directory, 'docs/agents/keir-settings.md'), installed.settingsInstructions],
    [join(directory, 'authoring/configured-packet.mjs'), installed.settingsTools],
    [join(directory, 'authoring/review-configured.mjs'), installed.settingsReview],
    [join(directory, 'docs/agents/keir-authoring-skill-v6.json'), installed.currentEvaluationManifest],
    [join(directory, 'docs/agents/keir-evaluation-v6.md'), installed.currentEvaluationInstructions],
    [join(directory, 'authoring/review-evaluation-v6.mjs'), installed.currentEvaluationReview],
    [join(directory, 'docs/agents/keir-authoring-skill-v7.json'), installed.evaluationV7Manifest],
    [join(directory, 'docs/agents/keir-evaluation-v7.md'), installed.evaluationV7Instructions],
    [join(directory, 'authoring/review-evaluation-v7.mjs'), installed.evaluationV7Review],
    [join(directory, 'docs/agents/keir-authoring-loop-v8.json'), installed.sharedManifest],
    [join(directory, 'docs/agents/keir-authoring-loop-v8.md'), installed.sharedInstructions],
     [join(directory, 'authoring/shared-loop-v8.mjs'), installed.sharedTools],
     [join(directory, 'docs/agents/keir-authoring-loop-v9.json'), installed.sharedV9Manifest],
     [join(directory, 'authoring/review-configured-v9.mjs'), installed.sharedV9Review],
  ]) writeFileSync(path, bytes);
  assert.deepEqual(await readDaymarkPreparationPacket(directory), installed);
  assert.equal((await loadDaymarkPreparationPacket(await readDaymarkPreparationPacket(directory))).manifestDigest, SHARED_PACKET_PIN);
  writeFileSync(skill, 'corrupt skill');
  assert.equal(await loadDaymarkPreparationPacket(await readDaymarkPreparationPacket(directory)), null);
  assert.equal(await readDaymarkPreparationPacket(''), null);
  assert.equal(await readDaymarkPreparationPacket(join(directory, 'missing')), null);
});

test('Personal selection diagnostics use captured and current native catalog keys', async t => {
  const input = await preparationInput();
  const packet = await loadPreparationPacket(input), db = openData(':memory:'), actor = 'maya';
  const lifecycle = createLifecycle(db), extensionId = randomUUID(), operationId = randomUUID();
  const target = `PERSONAL:${extensionId}`, lease = { sessionId: randomUUID(), current: () => true };
  transaction(db, () => lifecycle.admit(actor, { extensionId, operationId, hash: sharedStudioCreationHash(operationId), name: 'Blank' }, () => actor));
  const renamed = 'Parcel.BeforeSave', unknown = 'Parcel.Unknown', model = digest('synthetic definition');
  const selection = { revisionId: randomUUID(), generation: 3, pinsDigest: digest('selection') };
  let published = true, selectable = true, calls = 0, reportedHook = renamed;
  const parcel = [{ model: { digest: model }, domain: { id: 'parcel', version: '1' }, entrypoints: { [renamed]: {} }, capabilities: {} }];
  const adapter = {
    discover: () => ({ snapshot: 'parcel', status: 'PARTIAL', entries: published ? parcel : [] }),
    semantics: () => describeCatalog(published ? parcel : []),
    isolation: () => ({ initial: true, operations: [{ id: 'parcel.save', input: true, observation: true, entrypoints: [renamed] }] }),
    validatePlan() { throw new PreparationError('SELECTION_OCCUPIED', `/selection/${reportedHook}`); },
    resolveDefinition() { assert.fail('An obstructed proposal must stop before resolving models.'); },
    confirm() { assert.fail('An obstructed proposal must not reach Confirm.'); },
  };
  const reads = [];
  const service = createAuthoringService({ db, sharedCompletionCompiler: {}, preparationPacket: packet, preparationAdapter: adapter,
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'offline-fixture' }),
    lifecycle: {
      ...lifecycle,
      preparedSelections: () => selectable ? { [renamed]: selection } : {},
      bundleOccupants(owner, hooks) {
        assert.equal(owner, actor);
        reads.push(...hooks);
        return [{ id: 'existing-parcel-rule', name: 'Existing parcel rule' }];
      },
    },
    async fetchImpl(_, { body }) {
      calls++;
      const request = JSON.parse(body);
      const { currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const { snapshot, base } = currentContext;
      const tool = requestTool(request);
      assert.deepEqual(request.tools.map(({ name }) => name), ['ask_clarification', 'prepare_candidate']);
      assert.deepEqual(currentContext.entries.flatMap(entry => Object.keys(entry.entrypoints)), [renamed]);
      assert.deepEqual(Object.keys(tool.parameters.properties), ['candidate']);
      assert.doesNotMatch(JSON.stringify([request.instructions, tool, currentContext]),
        /Daymark|TaskBefore|TaskCreated|taskView|includeProjects|excludeProjects|projectReferences|excludedProjects/);
      const candidate = { snapshot, base, agreement: { outcomes: ['Save parcel'], exclusions: [] },
        programs: [{ model, entrypoint: renamed, source: JSON.stringify({ domain: { id: 'parcel', version: '1' }, name: 'fixture', steps: [{ id: 'stop', let: { literal: true } }], return: { record: {} } }) }],
        cases: [{ id: 'Example', initial: {}, actions: [{ id: 'Save', operation: 'parcel.save', args: {} }],
          expected: [{ step: 'Save', facts: { saved: true } }] }] };
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: `request-${calls}`,
          arguments: JSON.stringify(candidateArgs(candidate, tool)) }] });
    },
  });
  t.after(async () => { await service.close(); db.close(); });
  const studio = service.sharedCompletion;
  const send = async version => {
    await studio.turn(actor, target, { operationId: randomUUID(), expectedVersion: version, expectedDraftVersion: 0, text: 'Save a parcel.' }, lease);
    return (await studio.wait(actor, target, lease)).conversation;
  };
  const first = await send(0);
  assert.equal(first.status, 'BLOCKED');
  assert.equal(first.blockedBy, 'Existing parcel rule');
  assert.equal(first.blockedById, 'existing-parcel-rule');
  assert.ok(reads.length && reads.every(hook => hook === renamed));
  const saved = () => db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(first.id).state;
  assert.deepEqual(JSON.parse(saved()).base.hookSelections, { [renamed]: selection });
  assert.deepEqual(JSON.parse(saved()).offerDiagnostic, { code: 'SELECTION_OCCUPIED', hook: renamed });
  assert.ok(!saved().includes('/selection/'));
  assert.ok(!JSON.stringify(first.messages).includes('/selection/'));

  published = false;
  assert.equal(studio.read(actor, target, lease).conversation.blockedBy, undefined);
  assert.equal(studio.read(actor, target, lease).conversation.blockedById, undefined);
  published = true;
  selectable = false;
  assert.equal(studio.read(actor, target, lease).conversation.blockedBy, undefined);
  selectable = true;
  reportedHook = unknown;
  reads.length = 0;
  const second = await send(1);
  assert.equal(second.status, 'BLOCKED');
  assert.equal(second.blockedBy, undefined);
  assert.equal(JSON.parse(saved()).offerDiagnostic, undefined);
  assert.ok(!saved().includes(unknown));
  assert.deepEqual(reads, []);
  assert.equal(calls, 2);
});

test('Personal proof readers keep the scalar and per-hook formats distinct', async () => {
  const target = 'PERSONAL:proof', entrypoint = 'TaskBeforeCreate';
  const { entries } = daymarkFeasibilityCatalog({ target });
  const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint)), model = declaration.model.digest;
  const { bindings } = beforeCreateOffer({ ...declaration, fingerprint: model }, 'example-personal-project');
  const program = { model, entrypoint, source: bindings[entrypoint] };
  const { artifact } = await createCompiler().compile(Buffer.from(program.source), { definition: daymarkPublishedDefinition(target, model, entrypoint) });
  const source = { parameters: { kind: PREPARED_MINI_APP }, programs: [program], cases: [
    { id: 'Match', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add',
      args: { title: 'File intake', priority: 'normal', notes: '', dueAt: null, tags: [] } }],
    expected: [{ step: 'Save', facts: { statusCode: 422, taskSaved: false, message: correction } }] },
    { id: 'NearMiss', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add',
      args: { title: 'File intake', priority: 'normal', notes: 'Intake recorded.', dueAt: null, tags: [] } }],
    expected: [{ step: 'Save', facts: { statusCode: 201, taskSaved: true, message: '' } }] },
  ] };
  const selection = { generation: 0, revisionId: null, pinsDigest: null };
  for (const [metadata, historical] of [
    [{ selectionBase: selection }, true],
    [{ selectionBase: selection, proofVersion: 2 }, false],
    [{ selectionBase: { [entrypoint]: selection } }, false],
    [{ selectionBase: { [entrypoint]: selection }, proofVersion: 2 }, false],
  ]) {
    const bundle = readPersonalMiniApp('proof', { ...source, ...metadata }, { [entrypoint]: artifact });
    const report = await checkMiniApp(bundle, 'maya', () => {});
    assert.equal(miniAppEligible(bundle, report), true);
    for (const item of report.cases) {
      delete item.invocations;
      delete item.invocationDigest;
    }
    assert.equal(miniAppEligible(bundle, report), historical);
  }
});

test('prepared Personal lifecycle events settle exact V1 and V2 admissions through Shared Studio and native Tasks', async t => {
  const preparation = await readDaymarkPreparationPacket();
  const db = openData(':memory:'), actor = 'maya', origin = 'http://127.0.0.1:32089';
  const projectId = taskService(db).listProjects(actor).find(item => item.mode === 'PERSONAL').id;
  const hooks = ['TaskCreated', 'TaskCompleted'], candidates = [];
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'offline-fixture' });
  const open = packet => createApp({ db, origin, authoring: {
    config, preparation: packet, exampleClock: () => 0,
    async fetchImpl(_, { body }) {
      const { input, tools } = JSON.parse(body);
      assert.deepEqual(tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
      const offered = tools[1].parameters.properties.candidate.properties.programs.items.properties;
      assert.ok(offered.model.enum.length > 0 && offered.model.enum.every(model => /^sha256:[a-f0-9]{64}$/.test(model)));
      assert.ok(offered.entrypoint.enum.length > 0);
      const { snapshot, base, entries, prior } = JSON.parse(input.find(item => item.role === 'user').content).currentContext;
      const version = candidates.length + 1, label = `revision-${version}`;
      assert.deepEqual(prior?.programs, candidates.at(-1)?.programs);
      const programs = hooks.map(entrypoint => {
        const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
        const tag = `${entrypoint === hooks[0] ? 'saved' : 'completed'}-${label}`;
        return { entrypoint, model: model.digest, source: programSource({ entrypoint, name: 'classify-intake',
          domain: { ...domain, fingerprint: model.digest },
          steps: [{ id: 'source', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
            { id: 'eligible', let: { cel: '"intake" in source.tags' } },
            { id: 'mark', call: 'tasks.update', args: { addTag: { literal: tag } }, when: 'eligible' }],
          return: { record: { status: { cel: 'eligible ? "UPDATED" : "NO_OP"' } } },
        }) };
      });
      const cases = [true, false].map(match => {
        const id = match ? 'Intake' : 'Unrelated', tags = match ? ['intake'] : [];
        const facts = { priority: 'normal', dueAt: '', createdTitle: '', createdDetails: {}, effect: match ? 'UPDATED' : 'NONE' };
        return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.save',
          args: { title: id, notes: '', priority: 'normal', tags, dueAt: null } },
        { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
        expected: [{ step: 'Save', facts: { ...facts, status: 'OPEN', tags: match ? [...tags, `saved-${label}`] : tags } },
          { step: 'Complete', facts: { ...facts, status: 'COMPLETED',
            tags: match ? [...tags, `saved-${label}`, `completed-${label}`] : tags } }] };
      });
       const candidate = { snapshot, base, programs, cases, agreement: { outcomes: ['Tag intake tasks at save and completion.'], exclusions: ['Other tasks stay unchanged.'],
         dependencies: [{ outcome: 1, hooks, mode: 'independent', links: [] }] } };
      candidates.push(candidate);
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: label, arguments: JSON.stringify(candidateArgs(candidate, requestTool(JSON.parse(body)))) }] });
    },
  } });
  let app = await open(preparation);
  t.after(async () => { await app.close(); db.close(); });
  const headers = { origin, host: new URL(origin).host };
  async function request(url, payload, expected = 200, extra = {}) {
    const result = await app.inject({ url, payload, method: payload ? 'POST' : 'GET', headers: { ...headers, ...extra } });
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  }
  async function signIn() {
    delete headers.cookie;
    headers['x-session-context'] = (await request('/api/session')).contextToken;
    const login = await app.inject({ url: '/api/session', method: 'POST', payload: { userId: actor }, headers });
    assert.equal(login.statusCode, 200, login.body);
    headers.cookie = `keir_demo_session=${login.cookies[0].value}`;
    headers['x-session-context'] = login.json().contextToken;
  }
  await signIn();
  const { extensionId } = await request('/api/shared-studio/new-personal', { operationId: randomUUID() });
  const path = `/api/shared-studio/PERSONAL:${extensionId}`;
  async function until(read, ready) {
    const limit = performance.now() + 60_000;
    do {
      const found = await read();
      if (ready(found)) return found;
      await setTimeout(10);
    } while (performance.now() < limit);
    assert.fail('Native settlement did not finish.');
  }
  const active = () => db.prepare("SELECT hook_id,revision_id,generation FROM extension_selections WHERE owner_id=? ORDER BY hook_id")
    .all(actor).map(row => ({ ...row }));
  const save = title => request('/api/tasks', { projectId, title, tags: ['intake'] }, 201, { 'x-task-create-id': randomUUID() });
  const reaction = (id, hook) => until(() => request(`/api/tasks/${id}/reaction?trigger=${hook}`), result => result.state === 'FINISHED');
  const receipts = [];
  let originalTask;
  for (let version = 0; version < 2; version++) {
    const before = active();
    await request(`${path}/turn`, { operationId: randomUUID(), expectedVersion: version, expectedDraftVersion: version, text: 'Use the intake tags.' });
    const { conversation } = await until(() => request(path), ({ conversation }) => !['RUNNING', 'CANCELLING'].includes(conversation?.status));
    assert.ok(conversation.offer, JSON.stringify(conversation));
    const input = { runId: conversation.runId, expectedVersion: conversation.version, offerDigest: conversation.offer.digest };
    const checked = await request(`${path}/confirm`, input);
    const receipt = checked.conversation.confirmation;
    assert.equal(receipt.status, 'CHECKED', JSON.stringify(checked));
    assert.equal(receipt.eligible, true);
    const proof = await request(`/api/extensions/${extensionId}/evidence/${receipt.evidenceId}`);
    assert.deepEqual(proof.cases.map(({ nativeEvents }) => nativeEvents.map(event => [event.entrypoint, !!event.receiptDigest])),
      [hooks.map(hook => [hook, true]), hooks.map(hook => [hook, false])]);
    assert.deepEqual(active(), before);
    assert.deepEqual((await request(`${path}/confirm`, input)).conversation.confirmation, receipt);
    const approved = await request(`${path}/approve`, { token: checked.review.token });
    assert.deepEqual(active(), before);
    assert.equal((await request(`${path}/activate`, { token: approved.review.token })).review.on, true);
    assert.deepEqual(active(), before.map(row => hooks.includes(row.hook_id)
      ? { ...row, revision_id: receipt.revisionId, generation: row.generation + 1 } : row));
    const task = await save(`Intake ${version + 1}`);
    const created = await reaction(task.id, hooks[0]);
    assert.equal(created.revisionId, receipt.revisionId);
    assert.equal(created.receipt.effect, 'CONFIRMED');
    if (version === 0) originalTask = task;
    else {
      const activeBeforeRestart = active();
      await app.close();
      app = await open(null);
      await signIn();
      assert.deepEqual(active(), activeBeforeRestart);
      assert.equal((await request(path)).availability.available, false);
      for (const [index, id] of [originalTask.id, task.id].entries()) {
        await request(`/api/tasks/${id}/complete`, {});
        await request(`/api/tasks/${id}/complete`, {});
        const completed = await reaction(id, hooks[1]);
        assert.equal(completed.revisionId, index ? receipt.revisionId : receipts[0].receipt.revisionId);
        const pin = db.prepare(`SELECT p.selection_generation,p.revision_id FROM task_events c
          JOIN shared_personal_completion_pins p ON p.event_id=c.event_id WHERE c.source_task_id=? AND c.hook_id=?`).get(id, hooks[0]);
        const event = db.prepare('SELECT * FROM task_events WHERE event_id=?').get(completed.eventId);
        assert.equal(event.selection_generation, pin.selection_generation);
        assert.equal(event.revision_id, pin.revision_id);
        assert.equal(event.original_key, completed.originalKey);
        assert.equal(completed.receipt.effect, 'CONFIRMED');
        assert.deepEqual((await request(`/api/tasks/${id}`)).tags, ['intake', `saved-revision-${index + 1}`, `completed-revision-${index + 1}`]);
        const exact = await request(`/api/tasks/${id}/reaction/reconcile?trigger=${hooks[1]}`, {});
        assert.equal(exact.originalKey, completed.originalKey);
        assert.deepEqual(exact.receipt, completed.receipt);
      }
    }
    receipts.push({ input, receipt });
  }
  const { input, receipt } = receipts[0];
  assert.deepEqual((await request(`${path}/discussions/confirmation?${new URLSearchParams(input)}`)).recoveredConfirm.receipt,
    { ...receipt, offerDigest: input.offerDigest });
  assert.deepEqual((await request(`/api/extensions/${extensionId}/revisions/${receipt.revisionId}`)).sourceBundle.programs, candidates[0].programs);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_effect_receipts').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_created_updates WHERE receipt IS NOT NULL').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_completion_events WHERE receipt IS NOT NULL').get().n, 2);
  const missingPin = await request('/api/tasks', { projectId, title: 'Missing lifetime pin' }, 201, { 'x-task-create-id': randomUUID() });
  await reaction(missingPin.id, hooks[0]);
  db.prepare('DELETE FROM shared_personal_completion_pins WHERE event_id IN (SELECT event_id FROM task_events WHERE source_task_id=? AND hook_id=?)')
    .run(missingPin.id, hooks[0]);
  await request(`/api/tasks/${missingPin.id}/complete`, {}, 503);
  assert.equal((await request(`/api/tasks/${missingPin.id}`)).status, 'open');
  assert.equal(db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE kind='provider'").get().n, 2);
  assert.equal(candidates.length, 2);
});

test('standalone prepared Personal hooks keep independent selection timing', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), actor = 'maya';
  const lifecycle = createLifecycle(db, { compiler });
  const guard = createTaskCreateGuard({ db, lifecycle, sharedPersonalBinding: lifecycle.sharedBeforeCreateBinding, commitReserveMs: 100 });
  const shared = createSharedCompletion({ db, guard, lifecycle });
  const tasks = taskService(db, { guard, sharedCompletion: shared });
  const projectId = tasks.listProjects(actor).find(item => item.mode === 'PERSONAL').id;
  const authorize = () => actor;
  t.after(async () => { await guard.close(); db.close(); });

  async function activate(hook, gaps) {
    const extensionId = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${extensionId}`;
    transaction(db, () => lifecycle.admit(actor, { extensionId, operationId, hash: sharedStudioCreationHash(operationId), name: hook }, authorize));
    const declaration = daymarkFeasibilityCatalog({ target }).entries.find(entry => Object.hasOwn(entry.entrypoints, hook));
    const model = declaration.model.digest, { bindings } = sourceUpdateOffer(projectId, { ...declaration, fingerprint: model }, hook);
    const programs = [{ entrypoint: hook, model, source: bindings[hook] }];
    const cases = ['intake', 'unrelated'].map(tag => {
      const matches = tag === 'intake', atSave = matches && hook === 'TaskCreated';
      const original = { priority: 'low', tags: [tag], dueAt: '', effect: 'NONE', createdTitle: '', createdDetails: {} };
      const updated = { ...original, priority: 'high', tags: [tag, 'ready'], effect: 'UPDATED' };
      return { id: tag, initial: {}, actions: [{ id: 'Save', operation: 'tasks.save',
        args: { title: 'File receipt', notes: '', tags: [tag], priority: 'low', dueAt: null } },
      { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
      expected: [{ step: 'Save', facts: { ...(atSave ? updated : original), status: 'OPEN' } },
        { step: 'Complete', facts: { ...(matches ? updated : original), status: 'COMPLETED', effect: matches && !atSave ? 'UPDATED' : 'NONE' } }] };
    });
    const { artifact } = await compiler.compile(Buffer.from(programs[0].source), { definition: daymarkPublishedDefinition(target, model, hook) });
    assert.ok(artifact);
    const artifacts = { [hook]: artifact };
    const source = { programs, cases, parameters: { kind: PREPARED_MINI_APP }, agreement: { outcomes: [hook], exclusions: [] },
      ...(gaps && { preparation: SHARED_PACKET_PIN, review: { gaps } }) };
    const { bundleDigest } = readPersonalMiniApp(extensionId, source, artifacts);
    const selected = lifecycle.preparedSelection(actor, hook);
    const base = { draftVersion: 0, revisionId: null, hookSelections: { [hook]: selected } };
    const prepared = await lifecycle.confirmPreparedMiniApp(actor, extensionId, { base, source, artifacts, bundleDigest }, authorize);
    const input = { ...prepared, extensionId, generation: selected.generation };
    if (gaps) {
      assert.equal(prepared.eligible, false);
      assert.equal(lifecycle.state(actor, extensionId).evidence.passed, true);
      assert.throws(() => lifecycle.approve(actor, input, authorize), /The task examples do not verify the full rule/);
      assert.equal(db.prepare('SELECT 1 FROM extension_approvals WHERE revision_id=?').get(prepared.revisionId), undefined);
      db.prepare('INSERT INTO extension_approvals VALUES (?,?,?)').run(actor, prepared.revisionId, prepared.evidenceId);
      assert.throws(() => lifecycle.activate(actor, input, authorize), /The task examples do not verify the full rule/);
      assert.deepEqual(lifecycle.preparedSelection(actor, hook), selected);
      return;
    }
    assert.equal(prepared.eligible, true);
    lifecycle.approve(actor, input, authorize);
    lifecycle.activate(actor, input, authorize);
    return prepared.revisionId;
  }

  await activate('TaskCreated', [{ kind: 'handler', checked: false }]);
  const createdRevision = await activate('TaskCreated');
  const saved = await tasks.createTask(actor, { projectId, title: 'Intake', tags: ['intake'] }, { operationId: randomUUID(), authorize });
  const admitted = db.prepare("SELECT * FROM task_events WHERE source_task_id=? AND hook_id='TaskCreated'").get(saved.id);
  assert.equal(admitted.revision_id, createdRevision);
  assert.equal(await shared.run(admitted.event_id), true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM shared_personal_completion_pins').get().n, 0);
  const completedRevision = await activate('TaskCompleted');
  assert.equal(lifecycle.preparedSelection(actor, 'TaskCreated').revisionId, createdRevision);
  await tasks.completeTask(actor, saved.id, { authorize });
  const completed = db.prepare("SELECT * FROM task_events WHERE source_task_id=? AND hook_id='TaskCompleted'").get(saved.id);
  assert.equal(completed.revision_id, completedRevision);
  assert.equal(await shared.run(completed.event_id), true);
  assert.equal(shared.reaction(actor, saved.id).receipt.effect, 'CONFIRMED');
});

test('loads the exact Core preparation tool only with the independently pinned edition-3 packet', async () => {
  const input = await preparationInput();
  const packet = await loadPreparationPacket(input);
  assert.equal(packet.instructions, `${input.skillBytes.toString('utf8')}\n\n${input.referenceBytes.toString('utf8')}`);
  assert.deepEqual(packet.prepareCandidateTool(teamMiniAppIsolation).parameters.required, ['candidate']);
  assert.equal(packet.readCandidate({ candidate: '{}' }, teamMiniAppIsolation).problem.path, '/candidate');
  for (const part of ['manifestBytes', 'skillBytes', 'referenceBytes', 'toolBytes', 'semanticsBytes', 'reviewBytes'])
    assert.equal(await loadPreparationPacket({ ...input, [part]: Buffer.concat([input[part], Buffer.from('\n')]) }), null);
  assert.equal(await loadPreparationPacket({ ...input, manifestDigest: `sha256:${'0'.repeat(64)}` }), null);

  const handler = miniAppAuthoringHandler(packet, { described: () => ({ entries: [{ model: { digest: `sha256:${'0'.repeat(64)}` }, entrypoints: { TaskBeforeCreate: {} }, capabilities: {} }] }),
    check() {}, isolation: teamMiniAppIsolation, validatePlan: validateTeamMiniAppPlan });
  const candidate = { snapshot: 'snapshot', base: 'base', agreement: { outcomes: ['Check the new task.'], exclusions: [] },
    programs: [{ model: `sha256:${'0'.repeat(64)}`, entrypoint: 'TaskBeforeCreate', source: JSON.stringify({ domain: { id: 'example', version: '1' },
      name: 'example', steps: [{ id: 'stop', let: { literal: true } }], return: { record: {} } }) }],
    cases: [{ id: 'Match', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add',
      args: { title: 'Example', notes: 123, priority: 'high', tags: [], dueAt: null } }],
    expected: [{ step: 'Save', facts: { taskSaved: false, statusCode: 422, message: 'Add notes.' } }] }] };
  await assert.rejects(handler.run(null, candidateArgs(candidate, packet.prepareCandidateTool(teamMiniAppIsolation)), {}), {
    code: 'INVALID_TOOL_ARGUMENTS', diagnostics: [{ code: 'TYPE_MISMATCH', path: '/cases/0/actions/0/args/notes' }],
    stopRepair: false, repairHint: /was rejected: TYPE_MISMATCH.*only that place and keep every expected result/,
  });
});

test('the shared packet rejects malformed and unknown calls without another dispatch', async t => {
  const preparation = await readDaymarkPreparationPacket();
  const db = openData(':memory:');
  const { id } = taskService(db).createProject('maya', { name: 'Preparation Team', mode: 'TEAM' });
  const origin = 'http://127.0.0.1:32089', base = `/api/shared-studio/${encodeURIComponent(`TEAM:${id}`)}`;
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'offline-fixture' });
  const usage = { input_tokens: 20, output_tokens: 10 }, requests = [];
  const app = await createApp({ db, origin, compiler: createCompiler(), authoring: {
    config, preparation, async fetchImpl(_, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      const { currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const [name, args] = {
        'Missing candidate': ['prepare_candidate', {}],
        'Wrong type': ['prepare_candidate', { candidate: 42 }],
        'Extra authority': ['prepare_candidate', { candidate: '{}', scope: 'another' }],
        'Invalid candidate': ['prepare_candidate', { candidate: '{}' }],
        'Unknown tool': ['discover_catalog', {}],
        'Start another Send.': ['ask_clarification', { question: 'Which priority?' }],
      }[currentUserMessage];
      return Response.json({ status: 'completed', usage, output: [{ type: 'function_call',
        call_id: `call-${requests.length}`, name, arguments: JSON.stringify(args) }] });
    },
  } });
  t.after(async () => { await app.close(); db.close(); });
  const headers = { origin, host: new URL(origin).host };
  const request = (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
  headers['x-session-context'] = (await request('/api/session')).json().contextToken;
  const login = await request('/api/session', { userId: 'maya' });
  assert.equal(login.statusCode, 200);
  headers.cookie = `keir_demo_session=${login.cookies[0].value}`;
  headers['x-session-context'] = login.json().contextToken;

  const send = async (discussion, expectedVersion, text) => {
    const response = await request(`${base}/turn?discussion=${discussion}`, {
      operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text,
    });
    assert.equal(response.statusCode, 200, response.body);
    const { id: discussionId } = response.json().conversation;
    for (let attempt = 0; attempt < 50; attempt++) {
      const read = await request(`${base}?discussion=${discussionId}`);
      assert.equal(read.statusCode, 200, read.body);
      const { conversation } = read.json();
      if (conversation.status !== 'RUNNING') return conversation;
      await setImmediate();
    }
    assert.fail('Shared authoring Send did not settle.');
  };
  let discussion = 'new', version = 0;
  for (const text of ['Missing candidate', 'Wrong type', 'Extra authority', 'Invalid candidate', 'Unknown tool']) {
    const blocked = await send(discussion, version, text);
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.code, text === 'Unknown tool' ? 'INVALID_TOOL_ARGUMENTS' : 'SHARED_OFFER_INVALID');
    assert.equal(blocked.offer, null);
    assert.equal(requests.length, version + 1);
    const { currentContext } = JSON.parse(requests[version].input.find(item => item.role === 'user').content);
    assert.ok(currentContext.entries.length > 0 && currentContext.base && currentContext.snapshot);
    assert.deepEqual(requests[version].tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
    assert.deepEqual(db.prepare('SELECT kind,outcome,reserved_micros FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal')
      .all(blocked.runId).map(row => Object.values(row)), [
      ['provider', 'SUCCESS', config.reserveMicros],
      ...(text === 'Unknown tool' ? [] : [['tool', 'REJECTED', 0]]),
    ]);
    discussion = blocked.id;
    version = blocked.version;
  }
  assert.deepEqual((await request('/api/authoring/setup')).json().allowance, {
    estimatedMicros: 5 * estimateAuthoringMicros('openai', usage), heldMicros: 0,
  });
  const next = await send(discussion, version, 'Start another Send.');
  assert.equal(next.status, 'AWAITING_USER');
  assert.equal(next.messages.at(-1).text, 'Which priority?');
  assert.equal(requests.length, 6);
});

test('a diagnosed literal annotation cannot be used to change the candidate', async () => {
  const input = await preparationInput();
  const packet = await loadPreparationPacket(input);
  const projectId = 'team-example', target = `TEAM:${projectId}`, entrypoint = 'TaskBeforeCreate';
  const { snapshot, entries } = daymarkFeasibilityCatalog({ target });
  const model = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint)).model.digest;
  const definition = daymarkPublishedDefinition(target, model, entrypoint);
  const { bindings } = beforeCreateOffer({ ...JSON.parse(definition.dcmBytes), fingerprint: model }, projectId);
  const source = JSON.parse(bindings[entrypoint]);
  source.return.record.message = { literal: correction, type: 'ProjectId' };
  const compiled = await createCompiler().compile(Buffer.from(JSON.stringify(source)), { definition });
  const base = { draftVersion: 0, selectionRevisionId: null, generation: 0 };
  const args = { title: 'Intake', priority: 'normal', tags: [], dueAt: null };
  const candidate = { base: 'opaque', snapshot, agreement: { outcomes: ['Require notes.'], exclusions: [] },
    programs: [{ model, entrypoint, source: JSON.stringify(source) }],
    cases: [
      { id: 'Match', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { ...args, notes: '' } }],
        expected: [{ step: 'Save', facts: { statusCode: 422, taskSaved: false, message: correction } }] },
      { id: 'NearMiss', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { ...args, notes: 'Ready.' } }],
        expected: [{ step: 'Save', facts: { statusCode: 201, taskSaved: true, message: '' } }] },
    ] };
  const run = (handler, value) => handler.run(null, candidateArgs(value, packet.prepareCandidateTool(teamMiniAppIsolation)), {});
  for (const change of [
    (_, expression) => { expression.literal = 'A different message.'; },
    value => { value.cases[0].actions[0].args.title = 'Other intake'; },
    value => { value.cases[0].expected[0].facts.message = 'A different expectation.'; },
    value => { value.cases.reverse(); },
    value => { value.agreement.exclusions.push('Only on Mondays.'); },
  ]) {
    let compiles = 0;
    const handler = miniAppAuthoringHandler(packet, { described: describedBy(packet, target), examine: async () => ({ status: 'PASSED', gaps: [] }), base, target, isolation: teamMiniAppIsolation, check() {}, resolveDefinition: () => definition,
      validatePlan: (programs, cases) => validateTeamMiniAppPlan(programs, cases, base),
      compiler: { async compile() { assert.equal(++compiles, 1); return compiled; } } });
    await assert.rejects(run(handler, candidate), error => {
      assert.equal(error.stopRepair, false);
      assert.deepEqual(error.diagnostics, [{ code: 'NOMINAL_MISMATCH', path: '/programs/0/source/return/record' }]);
      assert.match(error.repairHint, /\/return\/record\/message requires String\. Remove the type annotation\./);
      return true;
    });
    const revised = structuredClone(candidate);
    const corrected = JSON.parse(revised.programs[0].source);
    delete corrected.return.record.message.type;
    change(revised, corrected.return.record.message);
    revised.programs[0].source = JSON.stringify(corrected);
    await assert.rejects(run(handler, revised), {
      stopRepair: true, diagnostics: [{ code: 'REPAIR_CHANGED_CANDIDATE', path: '/programs' }],
    });
    assert.equal(compiles, 1);
  }
});

test('one correction may change only the place that was rejected', async () => {
  const input = await preparationInput();
  const packet = await loadPreparationPacket(input);
  const target = 'PERSONAL:example', entrypoint = 'TaskCreated', { snapshot, entries } = daymarkFeasibilityCatalog({ target });
  const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
  const facts = { status: 'OPEN', priority: 'high', tags: [], createdTitle: '', createdDetails: {} };
  const save = (id, dueAt, expected) => ({ id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.save',
    args: { title: id, notes: '', priority: 'high', tags: [], dueAt } }], expected: [{ step: 'Save', facts: { ...facts, ...expected } }] });
  const candidate = { snapshot, base: 'opaque', agreement: { outcomes: ['Give new high-priority tasks two days.'], exclusions: [] },
    programs: [{ model: model.digest, entrypoint, source: JSON.stringify({ domain, name: 'two-days', steps: [
      { id: 'task', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
      { id: 'due', let: { cel: "task.priority == 'high' && !has(task.dueAt)" } },
      { id: 'set', call: 'tasks.update', args: { dueAt: { cel: "input.occurredAt + duration('172800s')" } }, when: 'due' },
    ], return: { record: { status: { cel: "due ? 'UPDATED' : 'NO_OP'" } } } }) }],
    // The isolated check adds every task at one fixed time.
    cases: [save('Undated', null, { dueAt: '2026-01-04T03:04:05.678Z', effect: 'UPDATED' }),
      save('Dated', '2026-02-01T09:00:00.000Z', { dueAt: '2026-02-01T09:00:00.000Z', effect: 'NONE' })] };
  const good = candidateArgs(candidate, packet.prepareCandidateTool(personalMiniAppIsolation));
  const changed = (args, mutate) => { const copy = structuredClone(args); mutate(copy.candidate); return copy; };
  const handler = () => miniAppAuthoringHandler(packet, { described: describedBy(packet, target), examine: async () => ({ status: 'PASSED', gaps: [] }), target, base: {}, isolation: personalMiniAppIsolation, snapshot: () => snapshot, check() {},
    resolveDefinition: (digest, hook) => daymarkPublishedDefinition(target, digest, hook), validatePlan: validatePersonalMiniAppPlan, compiler: createCompiler() });
  const rejected = async (tool, args) => {
    try { await tool.run(null, args, {}); } catch (error) { return error; }
    assert.fail('Expected a rejected candidate.');
  };
  const badProgram = changed(good, value => value.programs[0].return[0].value.cel = "due ? 'UPDATED' : 'NO_OP");
  const badCase = changed(good, value => value.cases[1].id = 'not-allowed');
  // A correction may not drop an example just because the proposed programs cannot run it.
  const foreign = changed(good, value => value.cases.push({ id: 'Unrelated', initial: value.cases[0].initial, actions: [{ id: 'Add', operation: 'tasks.add',
    args: value.cases[0].actions[0].args, facts: { statusCode: 201, taskSaved: true, message: '' } }] }));
  const unavailable = await rejected(handler(), foreign);
  assert.deepEqual(unavailable.diagnostics, [{ code: 'OPERATION_NOT_AVAILABLE', path: '/cases/2/actions/0/operation' }]);
  assert.equal(unavailable.stopRepair, true);
  for (const [first, path, hint, other] of [
    [badProgram, '/programs/0/source/return/record', /\/return\/record\/status\/cel: TYPE_MISMATCH.*Change only that CEL expression; keep all other fields, cases and expected results unchanged/, value => value.cases[0].actions[0].facts.effect = 'NONE'],
    [badProgram, '/programs/0/source/return/record', /./, value => Object.assign(value.programs[0], { entrypoint: 'TaskCompleted' })],
    [badProgram, '/programs/0/source/return/record', /./, value => value.programs[0].steps[1].let.cel = "task.priority != 'low' && !has(task.dueAt)"],
    [badCase, '/candidate/cases/1/id', /needs a letter.*only that place and keep every expected result/, value => value.programs[0].name = 'renamed'],
  ]) {
    let tool = handler();
    const error = await rejected(tool, first);
    assert.equal(error.stopRepair, false);
    assert.equal(error.diagnostics[0].path, path);
    assert.match(error.repairHint, hint);
    assert.equal((await rejected(tool, changed(good, other))).diagnostics[0].code, 'REPAIR_CHANGED_CANDIDATE');
    tool = handler();
    await rejected(tool, first);
    const { event } = await tool.run(null, good, {});
    const { source, artifacts } = event.terminal.proposal;
    const bundle = readPersonalMiniApp('example', source, artifacts), report = await checkMiniApp(bundle, 'maya', () => {});
    assert.equal(miniAppEligible(bundle, report), true, JSON.stringify(report.cases.map(({ rows }) => rows)));
    tool = handler();
    await rejected(tool, first);
    assert.equal((await rejected(tool, first)).stopRepair, true);
  }
});

test('published model keeps independent cases through native checks, approval and activation', async t => {
  const db = openData(':memory:'), compiler = createCompiler();
  const team = createTeamCapability(db, { sharedCompiler: compiler });
  const origin = 'http://127.0.0.1:32089', app = await createApp({ db, origin, compiler });
  t.after(async () => { await app.close(); await team.close(); db.close(); });
  const actor = 'maya', projectId = taskService(db).createProject(actor, { name: 'Preparation Team', mode: 'TEAM' }).id;
  const target = `TEAM:${projectId}`, entrypoint = 'TaskBeforeCreate';
  const { snapshot, entries } = daymarkFeasibilityCatalog({ target });
  const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
  const model = declaration.model.digest;
  const { bindings } = beforeCreateOffer({ ...declaration, fingerprint: model }, projectId);
  const args = { title: 'Receive a sample', priority: 'normal', tags: [], dueAt: null };
  const candidate = { snapshot, base: 'test-base', agreement: { outcomes: ['Require notes for normal undated tasks.'], exclusions: [] },
    programs: [{ model, entrypoint, source: bindings[entrypoint] }],
    cases: [
      { id: 'Match', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { ...args, notes: '' } }],
        expected: [{ step: 'Save', facts: { statusCode: 422, taskSaved: false, message: correction } }] },
      { id: 'NearMiss', initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { ...args, notes: 'Intake noted.' } }],
        expected: [{ step: 'Save', facts: { statusCode: 201, taskSaved: true, message: '' } }] },
    ],
  };
  let authorized = true;
  const check = value => {
    assert.equal(authorized, true, 'Scope changed.');
    assert.equal(value.snapshot, snapshot);
    assert.equal(value.base, 'test-base');
  };
  const base = { draftVersion: 0, revisionId: null, generation: 0, selectionRevisionId: null };
  const options = { compiler, check, validatePlan: (programs, cases) => validateTeamMiniAppPlan(programs, cases, base),
    resolveDefinition: (digest, hook) => daymarkPublishedDefinition(target, digest, hook) };
  const wrongScope = structuredClone(candidate);
  wrongScope.programs[0].model = daymarkFeasibilityCatalog({ target: 'PERSONAL:other' }).entries
    .find(entry => Object.hasOwn(entry.entrypoints, entrypoint)).model.digest;
  await assert.rejects(preparePublishedMiniApp(wrongScope, options), { code: 'MODEL_NOT_AVAILABLE', path: '/programs/0/model' });

  const wrongType = structuredClone(candidate);
  wrongType.cases[0].actions[0].args.notes = 123;
  await assert.rejects(preparePublishedMiniApp(wrongType, options), { code: 'TYPE_MISMATCH', path: '/cases/0/actions/0/args/notes' });

  const neverCompile = { ...options, compiler: { compile: () => assert.fail('Unconfirmable candidate reached compilation') } };
  assert.doesNotThrow(() => validateTeamMiniAppPlan(candidate.programs, candidate.cases.slice(0, 1), base));
  const largeCases = [structuredClone(candidate.cases[0]), ...Array.from({ length: 9 }, (_, index) => {
    const scenario = structuredClone(candidate.cases[1]);
    scenario.id = `Save${index}`;
    scenario.actions[0].args.notes = 'x'.repeat(3700);
    return scenario;
  })];
  const lastArgs = largeCases.at(-1).actions[0].args;
  const excess = Buffer.byteLength(json(largeCases)) - 32768;
  lastArgs.notes = lastArgs.notes.slice(excess);
  assert.equal(Buffer.byteLength(json(largeCases)), 32768);
  const oversizedCases = structuredClone(largeCases);
  oversizedCases.at(-1).actions[0].args.notes += 'x';
  assert.equal(Buffer.byteLength(json(oversizedCases)), 32769);
  await assert.rejects(preparePublishedMiniApp({ ...candidate, cases: oversizedCases }, neverCompile),
    { code: 'CANDIDATE_TOO_LARGE', path: '/cases' });

  const prepared = await preparePublishedMiniApp(candidate, options);
  const host = options.resolveDefinition(model, entrypoint);
  const binding = { host, artifact: prepared.artifacts[entrypoint], hook: entrypoint, manifest: { scope: 'TEAM' } };
  for (const { digest: caseDigest, frozen } of prepared.cases) {
    const { actions, expected } = JSON.parse(frozen);
    const identity = { bundleDigest: prepared.bundleDigest, caseDigest };
    const rows = await observeTeamMiniAppCase({ binding, actor: 'example-admin', projectId, actions, check: () => check(candidate) });
    assert.deepEqual(compareMiniApp({ ...identity, rows: expected }, { ...identity, rows }), { status: 'PASS' });
  }
  const wrongExpectation = structuredClone(candidate.cases[0]);
  wrongExpectation.expected[0].facts.message = 'Different expected correction.';
  const frozenWrongCase = json(wrongExpectation);
  const wrongIdentity = { bundleDigest: prepared.bundleDigest, caseDigest: digest(frozenWrongCase) };
  const { actions, expected } = JSON.parse(frozenWrongCase);
  const rows = await observeTeamMiniAppCase({ binding, actor: 'example-admin', projectId, actions, check: () => check(candidate) });
  assert.deepEqual(compareMiniApp({ ...wrongIdentity, rows: expected }, { ...wrongIdentity, rows }), { status: 'FAIL', row: 0 });

  const invalidSource = structuredClone(candidate);
  const source = JSON.parse(candidate.programs[0].source);
  source.return.record.message = { literal: false };
  invalidSource.programs[0].source = JSON.stringify(source);
  await assert.rejects(preparePublishedMiniApp(invalidSource, options), error =>
    ['TYPE_MISMATCH', 'NOMINAL_MISMATCH'].includes(error.code) && error.path.startsWith('/programs/0/source'));

  const authorize = () => actor;
  const { programs, agreement } = candidate, cases = largeCases;
  const { bundleDigest, artifacts } = prepared;
  const sourceBundle = { parameters: { kind: PREPARED_MINI_APP }, programs, agreement, cases };
  const confirm = { base, source: sourceBundle,
    artifacts: Object.fromEntries(Object.entries(artifacts).map(([hook, artifact]) => [hook, Buffer.from(artifact).toString('utf8')])),
    bundleDigest };
  await assert.rejects(team.confirmPreparedMiniApp(actor, projectId,
    { ...confirm, source: { ...sourceBundle, cases: oversizedCases } }, authorize), { code: 'CANDIDATE_TOO_LARGE', path: '/cases' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_evidence').get().n, 0);
  assert.equal(team.state(actor, projectId, authorize).draftVersion, 0);
  const saved = await team.confirmPreparedMiniApp(actor, projectId, confirm, authorize);
  assert.equal(saved.eligible, true);
  const evidence = db.prepare('SELECT cases,passed FROM team_evidence WHERE id=?').get(saved.evidenceId);
  assert.equal(Buffer.byteLength(evidence.cases), 32768);
  assert.equal(evidence.cases, json(cases));
  assert.equal(evidence.passed, 1);
  assert.equal(team.state(actor, projectId, authorize).selection.revisionId, null);
  assert.equal(taskService(db).listTasks(actor, projectId).length, 0);
  const { draftVersion: expectedDraftVersion, revisionId, evidenceId } = saved;
  const selection = { expectedSelectionRevisionId: null, expectedSelectionGeneration: 0 };
  const approved = await team.approve(actor, projectId, { operationId: randomUUID(), expectedDraftVersion, revisionId, evidenceId, cases, ...selection }, authorize);
  assert.equal(team.state(actor, projectId, authorize).selection.revisionId, null);
  await assert.rejects(team.activate(actor, projectId, { operationId: randomUUID(), expectedDraftVersion, revisionId, evidenceId, cases,
    approvalId: approved.receipt.id, ...selection, expectedSelectionRevisionId: randomUUID() }, authorize), { status: 409 });
  await team.activate(actor, projectId, { operationId: randomUUID(), expectedDraftVersion, revisionId, evidenceId, cases,
    approvalId: approved.receipt.id, ...selection }, authorize);
  assert.equal(team.state(actor, projectId, authorize).selection.revisionId, revisionId);
  const headers = { origin, host: new URL(origin).host };
  const request = (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
  headers['x-session-context'] = (await request('/api/session')).json().contextToken;
  const login = await request('/api/session', { userId: actor });
  assert.equal(login.statusCode, 200);
  headers.cookie = `keir_demo_session=${login.cookies[0].value}`;
  headers['x-session-context'] = login.json().contextToken;
  for (const { actions: [action], expected: [row] } of candidate.cases) {
    headers['x-task-create-id'] = randomUUID();
    const response = await request('/api/tasks', { ...action.args, projectId });
    assert.equal(response.statusCode, row.facts.statusCode, response.body);
  }
  const tasks = taskService(db).listTasks(actor, projectId);
  assert.equal(tasks.length, 1);
  const completed = await request(`/api/tasks/${tasks[0].id}/complete`, {});
  assert.equal(completed.statusCode, 200, completed.body);
  assert.deepEqual(team.source(actor, projectId, revisionId, authorize).sourceBundle.cases, cases);

  await assert.rejects(preparePublishedMiniApp(candidate, { ...options, compiler: { async compile() {
    authorized = false;
    return { artifact: binding.artifact };
  } } }), /Scope changed/);
});

test('prepared Team linked work checks native ordering and recovers only confirmed STARTED effects', { timeout: 20000 }, async t => {
  const db = openData(':memory:'), compiler = createCompiler(), capability = createTeamCapability(db, { sharedCompiler: compiler });
  const guard = createTaskCreateGuard({ db, teamCapability: capability, commitReserveMs: 100 });
  const beforeCommit = Promise.withResolvers(), afterCommit = Promise.withResolvers(), release = Promise.withResolvers();
  let unresolvedEvent, confirmedEvent;
  const sharedCompletion = createSharedCompletion({ db, teamCapability: capability, guard, clock: () => 0,
    beforeWrite({ eventId }) {
      if (eventId === unresolvedEvent) { beforeCommit.resolve(); return release.promise; }
    },
    writeReply(result) {
      if (!confirmedEvent) return result;
      afterCommit.resolve();
      return release.promise.then(() => result);
    },
  });
  const team = createTeamRuntime({ db, sharedCompletion });
  const tasks = taskService(db, { guard, team, sharedCompletion });
  t.after(async () => { await team.close(); await guard.close(); await capability.close(); db.close(); });
  const actor = 'maya', projectId = taskService(db).createProject(actor, { name: 'Linked intake', mode: 'TEAM' }).id;
  db.prepare("INSERT INTO project_members VALUES (?,?,'MEMBER')").run(projectId, 'leo');
  const target = `TEAM:${projectId}`, resolve = (model, hook) => daymarkPublishedDefinition(target, model, hook);
  const { entries, snapshot } = daymarkFeasibilityCatalog({ target });
  const programs = ['TaskCreated', 'TaskBeforeComplete', 'TaskBeforeCreate'].map(entrypoint => {
    const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
    const gate = entrypoint === 'TaskBeforeComplete';
    if (entrypoint === 'TaskBeforeCreate') return { entrypoint, model: model.digest,
      source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'receipt-check-before-save',
        domain: { ...domain, fingerprint: model.digest }, steps: [{ id: 'blocked', let: { cel: '"blocked" in input.tags' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { cel: 'blocked ? "Remove the blocked tag." : ""' } } },
      }) };
    return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'receipt-check',
      domain: { ...domain, fingerprint: model.digest },
      steps: gate ? [{ id: 'linked', call: 'tasks.linkedTask', args: { parentTaskId: { cel: 'input.taskId' }, originEventId: { cel: 'input.creationEventId' } } }]
        : [{ id: 'task', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
          { id: 'make', call: 'tasks.create', args: { projectId: { cel: 'task.projectId' }, parentTaskId: { cel: 'input.taskId' },
             title: { cel: '"Check: " + task.title' }, assigneeId: { literal: 'leo', type: 'UserId' } } }],
      return: { record: gate ? { decision: { cel: 'linked.status == "COMPLETED" ? "ALLOW" : "DENY"' },
        message: { cel: 'linked.status == "COMPLETED" ? "" : "Finish linked work."' } } : { status: { literal: 'CREATED' } } },
    }) };
  });
  const base = { revisionId: null, draftVersion: 0, selectionRevisionId: null, generation: 0 };
  const fact = { priority: 'normal', tags: [], dueAt: '', effect: 'NONE', createdTitle: '', createdDetails: {}, linked: false, message: '' };
  const cases = [{ id: 'Order', initial: {}, actions: [
    { id: 'Save', operation: 'tasks.save', args: { title: 'Intake', notes: '', priority: 'normal', tags: [], dueAt: null } },
    { id: 'Forbidden', operation: 'tasks.complete', args: { savedStep: 'Save', by: 'leo' } },
    { id: 'Blocked', operation: 'tasks.complete', args: { savedStep: 'Save' } },
    { id: 'Child', operation: 'tasks.complete', args: { savedStep: 'Save.child', by: 'leo' } },
    { id: 'Done', operation: 'tasks.complete', args: { savedStep: 'Save' } },
  ], expected: [
     { step: 'Save', facts: { ...fact, status: 'OPEN', statusCode: 201, effect: 'CREATED', linked: true, createdTitle: 'Check: Intake',
      createdDetails: { notes: '', tags: [], priority: 'normal', dueAt: '', assigneeId: 'leo' } } },
    { step: 'Forbidden', facts: { ...fact, status: 'OPEN', statusCode: 403,
      message: 'Only the assignee, task creator or project admin can change this task.' } },
    { step: 'Blocked', facts: { ...fact, status: 'OPEN', statusCode: 422, message: 'Finish linked work.' } },
    ...['Child', 'Done'].map(step => ({ step, facts: { ...fact, status: 'COMPLETED', statusCode: 200 } })),
  ] }];
  const candidate = { snapshot, base: 'fixture', programs, cases, agreement: { outcomes: ['Finish linked work first.'], exclusions: [] } };
  const packet = await loadDaymarkPreparationPacket(await readDaymarkPreparationPacket());
  const { artifacts, bundleDigest } = await preparePublishedMiniApp(candidate, { compiler, packet, check() {}, resolveDefinition: resolve,
     validatePlan: (programs, cases) => capability.validatePreparedPlan(actor, projectId, programs, cases, base) });
  const described = describedBy(packet, target)();
  const relationships = described.semantics.relationships;
  const relationship = relationships.findIndex(({ to }) => to === 'tasks.linkedTask.status');
  assert.ok(relationship >= 0);
  const from = { hook: 'TaskCreated', step: 'make' }, to = { hook: 'TaskBeforeComplete', step: 'linked' };
  candidate.agreement.dependencies = [{ outcome: 1, mode: 'linked', hooks: [from.hook, to.hook],
    links: [{ relationship, from, to, example: 'Order' }] }];
  const resolveLinks = semantics => packet.reviewDependencies(candidate, described.entries, semantics, teamEventIsolation);
  const { dependencies } = resolveLinks(described.semantics);
  assert.deepEqual(dependencies?.[0]?.links?.[0]?.declaration, relationships[relationship]);
  assert.ok(resolveLinks({ ...described.semantics, relationships: relationships.filter((_, index) => index !== relationship) }).problem);
  const authorize = () => actor;
  const { evidenceId, eligible, draftVersion, revisionId } = await capability.confirmPreparedMiniApp(actor, projectId,
     { base, source: { programs, cases, agreement: candidate.agreement, preparation: SHARED_PACKET_PIN,
       semantics: { version: 1 }, review: { dependencies, gaps: [] } }, artifacts, bundleDigest }, authorize);
  const { report } = capability.evidence(actor, projectId, evidenceId, authorize);
  assert.equal(eligible, true, JSON.stringify(report));
  assert.deepEqual(report.cases[0].invocations, [
     { step: 'Save', entrypoint: 'TaskBeforeCreate' }, { step: 'Save', entrypoint: 'TaskCreated' }, { step: 'Blocked', entrypoint: 'TaskBeforeComplete' },
    { step: 'Done', entrypoint: 'TaskBeforeComplete' },
  ]);
  assert.match(report.cases[0].nativeEvents[0].receiptDigest, /^sha256:/);
  const savedSource = capability.source(actor, projectId, revisionId, authorize).sourceBundle;
  const savedBundle = readTeamMiniApp(projectId, savedSource, artifacts);
  assert.equal(miniAppEligible(savedBundle, report), true);
  const reversed = [{ ...dependencies[0], links: [{ ...dependencies[0].links[0], from: to, to: from }] }];
  assert.equal(miniAppEligible({ ...savedBundle, dependencies: reversed }, report), false);

  const decision = { revisionId, evidenceId, cases, expectedDraftVersion: draftVersion,
    expectedSelectionGeneration: 0, expectedSelectionRevisionId: null };
  const { receipt } = await capability.approve(actor, projectId, { ...decision, operationId: randomUUID() }, authorize);
  const turnOn = { ...decision, approvalId: receipt.id, operationId: randomUUID() };
  db.prepare("DELETE FROM project_members WHERE project_id=? AND user_id='leo'").run(projectId);
  assert.equal(capability.state(actor, projectId, authorize).eligibility.eligible, false);
  await assert.rejects(capability.activate(actor, projectId, turnOn, authorize), { status: 409 });
  db.prepare("INSERT INTO project_members VALUES (?,?,'MEMBER')").run(projectId, 'leo');
  await capability.activate(actor, projectId, turnOn, authorize);
  const parent = await tasks.createTask(actor, { title: 'Native intake', projectId }, { operationId: randomUUID() });
  await team.wake();
  const { receipt: childReceipt, eventId } = sharedCompletion.reaction(actor, parent.id, true, 'TaskCreated');
  const child = tasks.getTask('leo', childReceipt.value.id);
  assert.equal(child.parentTaskId, parent.id);
  assert.equal(child.originEventId, eventId);
  assert.equal(child.assigneeId, 'leo');
  assert.throws(() => tasks.completeTask('leo', parent.id), { status: 403 });
  await assert.rejects(tasks.completeTask(actor, parent.id), { status: 422, message: 'Finish linked work.' });
  assert.equal((await tasks.completeTask('leo', child.id)).status, 'completed');
  assert.equal((await tasks.completeTask(actor, parent.id)).status, 'completed');

  const save = title => tasks.createTask(actor, { title, projectId }, { operationId: randomUUID() });
  const readAdmission = (store, id) => store.prepare('SELECT * FROM team_admissions WHERE source_task_id=?').get(id);
  const unresolved = await save('Interrupted before write'), confirmed = await save('Interrupted after write');
  const pending = await save('Awaiting dispatch');
  for (const task of [parent, pending]) assert.equal(sharedCompletion.linkedRecovery.availability(actor, task.id, authorize).available, false);
  await assert.rejects(tasks.completeTask(actor, pending.id), { status: 503 });
  unresolvedEvent = readAdmission(db, unresolved.id).event_id;
  confirmedEvent = readAdmission(db, confirmed.id).event_id;
  const runs = [sharedCompletion.run(unresolvedEvent), sharedCompletion.run(confirmedEvent)];
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-team-started-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  let unresolvedPin, confirmedPin;
  try {
    await Promise.race([Promise.all([beforeCommit.promise, afterCommit.promise]),
      ...runs.map(async run => { await run; assert.fail('Native attempt closed before the copy'); })]);
    unresolvedPin = readAdmission(db, unresolved.id);
    confirmedPin = readAdmission(db, confirmed.id);
    assert.equal(unresolvedPin.state, 'STARTED');
    assert.equal(unresolvedPin.receipt, null);
    assert.equal(confirmedPin.state, 'STARTED');
    assert.ok(confirmedPin.receipt);
    for (const task of [unresolved, confirmed]) assert.equal(sharedCompletion.linkedRecovery.availability(actor, task.id, authorize).available, false);
    await backup(db, path);
  } finally {
    release.resolve();
    await Promise.allSettled(runs);
  }

  const copy = openData(path), copiedCapability = createTeamCapability(copy);
  const copiedShared = createSharedCompletion({ db: copy, teamCapability: copiedCapability });
  const copiedTeam = createTeamRuntime({ db: copy, sharedCompletion: copiedShared });
  const recoveredTasks = taskService(copy, { team: copiedTeam, sharedCompletion: copiedShared });
  try {
    const recovered = copiedShared.reaction(actor, confirmed.id, true, 'TaskCreated');
    assert.equal(recovered.state, 'STARTED');
    assert.equal(recovered.eventId, confirmedPin.event_id);
    assert.equal(recovered.originalKey, confirmedPin.original_key);
    assert.equal(recovered.revisionId, revisionId);
    assert.deepEqual(recovered.reconciliation.receipt, JSON.parse(confirmedPin.receipt).result);
    await assert.rejects(recoveredTasks.completeTask(actor, unresolved.id), { status: 503 });
    assert.equal(recoveredTasks.getTask(actor, unresolved.id).status, 'open');
    await assert.rejects(recoveredTasks.completeTask(actor, confirmed.id), { status: 422, message: 'Finish linked work.' });
    await recoveredTasks.completeTask('leo', recovered.receipt.value.id);
    assert.equal((await recoveredTasks.completeTask(actor, confirmed.id)).status, 'completed');
    assert.equal(await copiedShared.run(confirmedEvent), false);
    assert.equal(await copiedShared.run(unresolvedEvent), false);
    assert.deepEqual(readAdmission(copy, confirmed.id), confirmedPin);
    assert.deepEqual(readAdmission(copy, unresolved.id), unresolvedPin);
    assert.equal(copy.prepare('SELECT count(*) AS n FROM tasks WHERE origin_event_id=?').get(confirmedEvent).n, 1);
    assert.equal(copy.prepare('SELECT count(*) AS n FROM tasks WHERE origin_event_id=?').get(unresolvedEvent).n, 0);
  } finally { await copiedTeam.close(); await copiedCapability.close(); copy.close(); }

  const failed = await tasks.createTask('leo', { title: 'A'.repeat(120), projectId }, { operationId: randomUUID() });
  await team.wake();
  const original = readAdmission(db, failed.id), recovery = sharedCompletion.linkedRecovery;
  assert.equal(JSON.parse(original.outcome).classification, 'BUSINESS_REJECTION');
  assert.equal(capability.source(actor, projectId, revisionId, authorize).sourceBundle.semantics.version, 1);
  await capability.deactivate(actor, projectId, { operationId: randomUUID(), targetRevisionId: revisionId,
    expectedSelectionRevisionId: revisionId, expectedSelectionGeneration: 1 }, authorize);
  assert.equal(recovery.availability(actor, failed.id, authorize).available, true);
  const replace = fields => recovery.create(actor, failed.id, { title: 'Replacement intake', ...fields }, { authorize });
  const denied = await replace({ operationId: randomUUID(), tags: ['blocked'] });
  assert.deepEqual(denied, { state: 'NOT_CREATED', message: 'Remove the blocked tag.' });
  assert.deepEqual(readAdmission(db, failed.id), original);
  const recovered = await replace({ operationId: randomUUID(), assigneeId: 'leo' });
  assert.equal(recovered.state, 'CREATED');
  assert.equal(readAdmission(db, recovered.task.id), undefined);
  assert.equal(readAdmission(db, failed.id).outcome, original.outcome);
  await assert.rejects(tasks.completeTask(actor, failed.id), { status: 422, message: 'Finish linked work.' });
  await tasks.completeTask('leo', recovered.task.id);
  assert.equal((await tasks.completeTask(actor, failed.id)).status, 'completed');
});

test('a Team linked-work rule leaves tasks it does not cover free to complete', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), capability = createTeamCapability(db, { sharedCompiler: compiler });
  const guard = createTaskCreateGuard({ db, teamCapability: capability, commitReserveMs: 100 });
  const sharedCompletion = createSharedCompletion({ db, teamCapability: capability, guard });
  const team = createTeamRuntime({ db, sharedCompletion }), tasks = taskService(db, { guard, team, sharedCompletion });
  t.after(async () => { await team.close(); await guard.close(); await capability.close(); db.close(); });
  const actor = 'maya', authorize = () => actor, projectId = tasks.createProject(actor, { name: 'Selective intake', mode: 'TEAM' }).id;
  const target = `TEAM:${projectId}`, { entries, snapshot } = daymarkFeasibilityCatalog({ target });
  const program = (entrypoint, steps, record) => {
    const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
    return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'selective-check',
      domain: { ...domain, fingerprint: model.digest }, steps, return: { record } }) };
  };
  const programs = [
    program('TaskCreated', [{ id: 'task', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
      { id: 'covered', let: { cel: "'intake' in task.tags" } },
      { id: 'make', call: 'tasks.create', when: 'covered', args: { projectId: { cel: 'task.projectId' }, parentTaskId: { cel: 'input.taskId' },
        title: { literal: 'Check intake' } } }], { status: { cel: "covered ? 'CREATED' : 'NO_OP'" } }),
    program('TaskBeforeComplete', [{ id: 'covered', let: { cel: "'intake' in input.tags" } },
      { id: 'linked', call: 'tasks.linkedTask', when: 'covered',
        args: { parentTaskId: { cel: 'input.taskId' }, originEventId: { cel: 'input.creationEventId' } } },
      { id: 'allow', let: { cel: "covered ? (linked.status == 'COMPLETED') : true" } }],
    { decision: { cel: "allow ? 'ALLOW' : 'DENY'" }, message: { cel: "allow ? '' : 'Finish linked work.'" } }),
  ];
  const fact = { priority: 'normal', tags: [], dueAt: '', effect: 'NONE', createdTitle: '', createdDetails: {}, linked: false, message: '' };
  const cases = [{ id: 'Unrelated', initial: {}, actions: [
    { id: 'Save', operation: 'tasks.save', args: { title: 'Lunch', notes: '', priority: 'normal', tags: [], dueAt: null } },
    { id: 'Done', operation: 'tasks.complete', args: { savedStep: 'Save' } },
  ], expected: [{ step: 'Save', facts: { ...fact, status: 'OPEN', statusCode: 201 } },
    { step: 'Done', facts: { ...fact, status: 'COMPLETED', statusCode: 200 } }] }];
  const base = { revisionId: null, draftVersion: 0, selectionRevisionId: null, generation: 0 };
  const agreement = { outcomes: ['Finish linked work first.'], exclusions: ['Other tasks stay as they are.'] };
  const { artifacts, bundleDigest } = await preparePublishedMiniApp({ snapshot, base: 'fixture', programs, cases, agreement }, { compiler, check() {},
    resolveDefinition: (model, hook) => daymarkPublishedDefinition(target, model, hook),
    validatePlan: (plan, examples) => capability.validatePreparedPlan(actor, projectId, plan, examples, base) });
  const { evidenceId, eligible, draftVersion, revisionId } = await capability.confirmPreparedMiniApp(actor, projectId,
    { base, source: { programs, cases, agreement }, artifacts, bundleDigest }, authorize);
  assert.equal(eligible, true, JSON.stringify(capability.evidence(actor, projectId, evidenceId, authorize).report));
  const decision = { revisionId, evidenceId, cases, expectedDraftVersion: draftVersion, expectedSelectionGeneration: 0, expectedSelectionRevisionId: null };
  const { receipt } = await capability.approve(actor, projectId, { ...decision, operationId: randomUUID() }, authorize);
  await capability.activate(actor, projectId, { ...decision, approvalId: receipt.id, operationId: randomUUID() }, authorize);

  const save = (title, tags = []) => tasks.createTask(actor, { title, tags, projectId }, { operationId: randomUUID() });
  const lunch = await save('Lunch'), intake = await save('Intake', ['intake']);
  await team.wake();
  assert.equal((await tasks.completeTask(actor, lunch.id)).status, 'completed');
  await assert.rejects(tasks.completeTask(actor, intake.id), { status: 422, message: 'Finish linked work.' });
});

test('case facts match the isolated checks they describe', () => {
  for (const target of ['TEAM:x', 'PERSONAL:x']) {
    const facts = daymarkCaseFacts({ target });
    assert.ok(facts.times.includes(CHECK_ADDED_AT) && facts.times.includes(CHECK_COMPLETED_AT));
    assert.equal(Object.hasOwn(facts, 'timingExample'), target.startsWith('TEAM:'));
  }
  for (const personalReview of [false, true]) {
    const scope = { target: 'PERSONAL:x', personalReview };
    assert.equal(Object.hasOwn(daymarkCaseFacts(scope), 'timingExample'), false);
    assert.ok(daymarkSemantics(scope).limits.every(limit => !limit.includes('skip only the dependent action')));
  }
});
