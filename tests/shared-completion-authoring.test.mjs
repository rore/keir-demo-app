import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createAuthoringProvider } from '../src/authoring-provider.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { authoringTranscript } from '../src/authoring-transcript.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService, transaction } from '../src/data.mjs';
import { createLifecycle, sharedStudioCreationHash } from '../src/extension-lifecycle.mjs';
import { sharedCompletionDefinition } from '../src/extension-catalog.mjs';
import { materializePersonalCompletion } from '../src/personal-completion-scenarios.mjs';
import { createSharedCompletion } from '../src/shared-completion.mjs';
import { issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { createTeamRuntime } from '../src/team-runtime.mjs';
import { CREATED_CHECK, CREATED_UPDATE_CHECK, sharedHost } from '../src/shared-completion-contract.mjs';
import { bundleProofMatches, checkTaskBundle, compileTaskBundle, COMPOSED_MANIFEST, GROUPED_OWNED_GUARD_CHECK, TEAM_GATE_MANIFEST,
  TRIGGER_DUE_CHECK } from '../src/shared-task-bundle.mjs';
import { createTaskCreateGuard } from '../src/task-create-guard.mjs';
import { beforeCreateOffer } from './fixtures/shared-before-create.mjs';
import { admitTaskDraft } from './fixtures/task-authoring.mjs';
import { compileTaskCustomization } from './fixtures/task-customization.mjs';
import { flatOfferModule, groupedOwnedAuthoringService, legacyLinkedAuthoringService } from './fixtures/legacy-linked-authoring.mjs';
import { authoredTaskBundle, completedUpdateRequest, composedOffer, createdUpdateOffer, createdUpdateRequest, exactCreateOffer, exactCreateRequest, exactLookupUpdateOffer,
  exactLookupUpdateRequest, exactReadOffer, exactReadRequest, ownedLookupUpdateOffer, ownedLookupUpdateRequest,
   ownedProjectOffer, personalCompletionScenarios, sourceUpdateOffer, studioOffer, studioWire, teamGateOffer } from './fixtures/shared-task-bundle.mjs';

const permit = () => {};
const lease = { sessionId: 'review-session', current: () => true };
const cel = value => ({ cel: value });
const occurredAt = '2026-03-07T16:00:00.417Z';
const discussion = 'What can this rule do on completion?';
const request = 'Offer a follow-up for work tagged for audit.';
const missingAssignee = { code: 'REQUIRED_FIELD', path: '/cases/TaskCompleted/0/expect/assigneeId' };
const authoringConfig = { status: 'ready', provider: 'openai', model: 'fixture', reserveMicros: 10, maxMicros: 100 };

function compactCases(full, baselineIndex = 0) {
  const { expect: _expect, ...baseline } = full[baselineIndex];
  const rows = full.map(({ expect, ...facts }) => ({
    changes: Object.entries(facts).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(baseline[field]))
      .map(([field, value]) => ({ field, value })),
    expect,
  }));
  return { baseline, rows };
}

test('Personal Studio context is bounded, read-only and needs message consent through both strict providers', async t => {
  const actor = 'maya', db = openData(':memory:'), compiler = createCompiler(), tasks = taskService(db);
  const lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  t.after(async () => { await capability.close(); db.close(); });
  const project = (owner, name, mode = 'PERSONAL') => tasks.createProject(owner, { name, mode }).id;
  const owned = project(actor, 'Personal work'), foreign = project('leo', 'Foreign project'), team = project(actor, 'Team project', 'TEAM');
  const secret = 'Private witness text ' + '😀'.repeat(260);
  const task = await tasks.createTask(actor, { projectId: owned, title: 'Relevant task', notes: secret, tags: ['work'] }, { operationId: randomUUID() });
  const other = (owner, name) => admitTaskDraft(db, lifecycle, { owner, name }).extensionId;
  const legacy = other(actor, 'Earlier saved rule'), shared = other(actor, 'Shared saved rule'), foreignItem = other('leo', 'Foreign rule');
  const earlier = await compileTaskCustomization({ title: 'Earlier exact behavior' });
  const compiled = await lifecycle.compile(actor, { extensionId: legacy, hookId: 'TaskCompleted', source: earlier.source, draftVersion: 0 }, permit);
  const prepared = await lifecycle.proposeScenarios(actor, { extensionId: legacy, revisionId: compiled.revisionId,
    draftVersion: compiled.draftVersion, cases: earlier.cases }, permit);
  const legacyDraft = await lifecycle.simulate(actor, { extensionId: legacy, revisionId: prepared.revisionId, draftVersion: prepared.draftVersion }, permit);
  const definition = sharedHost('PERSONAL', CREATED_UPDATE_CHECK);
  const offer = createdUpdateOffer(owned, { ...JSON.parse(definition.dcmBytes), fingerprint: definition.pins.modelDigest });
  const confirm = (draftVersion, revisionId) => lifecycle.confirmTaskBundle(actor, { extensionId: shared, draftVersion, revisionId,
    selections: { TaskCreated: lifecycle.bundleSelection(actor).TaskCreated }, offer, format: COMPOSED_MANIFEST }, permit);
  const selected = await confirm(0, null);
  lifecycle.approve(actor, { extensionId: shared, ...selected }, permit);
  lifecycle.activateTaskBundle(actor, { extensionId: shared, ...selected, generations: { TaskCreated: 0 } }, permit);
  const newest = await confirm(selected.draftVersion, selected.revisionId);
  const unavailable = reason => ({ available: false, unavailableReason: reason });
  const search = (projectId, query, includeNotes) => ({ projectId, query, tag: '', after: '', includeNotes });
  const rows = () => ['tasks', 'extensions', 'extension_revisions', 'extension_evidence', 'extension_approvals', 'extension_selections']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const preflightErrors = [];
  for (const provider of ['openai', 'anthropic']) {
    const openai = provider === 'openai', ajv = new Ajv(), config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    const id = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${id}`;
    transaction(db, () => lifecycle.admit(actor, { extensionId: id, operationId, hash: sharedStudioCreationHash(operationId), name: 'Opened target' }, permit));
    const before = rows();
    let queue, cursor, failure, responseCount = 0, optedIn;
    const preflight = createAuthoringProvider(config, { fetchImpl() { assert.fail('Preflight must never dispatch'); } });
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config, sharedCompletionCompiler: compiler,
      async fetchImpl(_url, { body }) {
        try {
          const wire = JSON.parse(body), last = (wire.input ?? wire.messages).at(-1);
          const part = openai ? last : last.content[0];
          if (cursor === 0) {
            const input = JSON.parse(openai ? last.content : part.text);
            assert.deepEqual(input.hostContext.target, { scope: 'PERSONAL', name: 'Opened target' });
            assert.equal(input.currentContext.taskNoteExcerptsEnabledForThisMessage, optedIn ? true : undefined);
            assert.doesNotMatch(JSON.stringify(input), /Earlier saved rule|Shared saved rule|Private witness text|Foreign rule/);
            if (responseCount === 0) {
              const transcript = authoringTranscript(Array.from({ length: 16 }, (_, i) => ({ payload: JSON.stringify({
                role: i % 2 ? 'user' : 'assistant', text: 'x'.repeat(920),
              }) })));
              assert.equal(transcript.truncated, false);
              assert.equal(Buffer.byteLength(JSON.stringify(transcript)), 15208);
              const request = 'Keep the earlier rule and revise its returned task title. '.padEnd(4600, 'r');
              const tools = wire.tools.map(({ name, description, parameters, input_schema }) => ({
                name, description, parameters: parameters ?? input_schema,
              }));
              try {
                preflight.preflight({ input: JSON.stringify({ ...input, transcript, currentUserMessage: request }),
                  tools, instructions: wire.instructions ?? wire.system });
              } catch (error) { preflightErrors.push(`${provider}: ${error.message}`); }
            }
          } else {
            const { ok, result } = JSON.parse(part.output ?? part.content);
            assert.equal(ok, true);
            queue[cursor - 1][2](result);
            assert.doesNotMatch(JSON.stringify(result), /"(trace|artifact|source|providerKey|nativeContinuation)":/);
          }
          const call = queue[cursor++], usage = { input_tokens: 30, output_tokens: 4 };
          responseCount++;
          if (!call) return Response.json(openai ? { status: 'completed', output: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Read saved context. No changes made.' }] }], usage }
            : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Read saved context. No changes made.' }], usage });
          const [name, args] = call;
          const tool = wire.tools.find(tool => tool.name === name);
          assert.equal(tool.strict, true);
          assert.equal(ajv.compile(tool.parameters ?? tool.input_schema)(args), true);
          const callId = `context-${responseCount}`;
          return Response.json(openai
            ? { status: 'completed', output: [{ type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) }], usage }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: callId, name, input: args }], usage });
        } catch (cause) { failure = cause; throw cause; }
      } });
    try {
      const api = service.sharedCompletion;
      const inspect = (extensionId, verify) => ['inspect_customization', { extensionId }, verify];
      const find = (projectId, query, notes, verify) => ['search_tasks', search(projectId, query, notes), verify];
      const withheld = reason => result => assert.deepEqual(result, unavailable(reason));
      const run = async (expectedVersion, calls, includeTaskNotes) => {
        queue = calls; cursor = 0; optedIn = includeTaskNotes === true;
        const input = { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text: 'Read relevant context.',
          ...(includeTaskNotes !== undefined && { includeTaskNotes }) };
        await api.turn(actor, target, input, lease);
        const { conversation } = await api.wait(actor, target, lease);
        if (failure) throw failure;
        assert.equal(cursor, calls.length + 1);
        assert.equal(conversation.status, 'IDLE', JSON.stringify(conversation));
        assert.equal(conversation.offer, null);
        return input;
      };
      await run(0, [
        ['discover_customizations', { before: '' }, result => {
          const ids = result.items.map(item => item.extensionId);
          assert.ok(ids.includes(legacy) && ids.includes(shared));
          assert.ok(!ids.includes(id) && !ids.includes(foreignItem));
        }],
        inspect(legacy, result => {
          assert.equal(result.draft.revisionId, legacyDraft.revisionId);
          assert.equal(result.draft.behavior.action.fields.title.value, 'Earlier exact behavior');
          assert.equal(result.draft.check.passed, true);
        }),
        inspect(shared, result => {
          assert.equal(result.draft.revisionId, newest.revisionId);
          assert.deepEqual(result.draft.behavior.stageHooks, ['TaskCreated']);
          assert.equal(result.draft.check.passed, true);
          assert.deepEqual(result.draft.check.summary.TaskCreated.map(example => example.branch), ['UPDATED', 'UNCHANGED', 'SKIPPED']);
          assert.equal(result.draft.approval.approved, false);
          assert.equal(result.currentUse.selected.revisionId, selected.revisionId);
          assert.equal(result.currentUse.check.evidenceId, selected.evidenceId);
        }),
        inspect(foreignItem, withheld('CUSTOMIZATION_UNAVAILABLE')),
        inspect(team, withheld('CUSTOMIZATION_UNAVAILABLE')),
      ]);
      await run(1, [
        find(owned, 'Relevant', 'no', result => {
          assert.equal(result.items[0].id, task.id);
          assert.equal(result.items[0].hasNotes, true);
          assert.equal(Object.hasOwn(result.items[0], 'notesExcerpt'), false);
        }),
        find(owned, 'Private witness', 'no', result => assert.deepEqual(result.items, [])),
        find(owned, 'Relevant', 'yes', withheld('TASK_NOTES_NOT_ENABLED')),
      ]);
      const consent = await run(2, [
        find(owned, 'Private witness', 'yes', result => {
          assert.equal(result.items[0].notesExcerpt, Array.from(secret).slice(0, 256).join(''));
          assert.equal(result.items[0].notesTruncated, true);
        }),
        find(foreign, '', 'yes', withheld('TASKS_UNAVAILABLE')),
        find(team, '', 'yes', withheld('TASKS_UNAVAILABLE')),
      ], true);
      const priorCalls = responseCount;
      await api.turn(actor, target, consent, lease);
      await assert.rejects(api.turn(actor, target, { ...consent, includeTaskNotes: false }, lease), { status: 409 });
      await assert.rejects(api.turn(actor, `TEAM:${team}`, consent, lease), { status: 400 });
      assert.equal(responseCount, priorCalls);
      await run(3, [find(owned, 'Relevant', 'yes', withheld('TASK_NOTES_NOT_ENABLED'))]);
      assert.deepEqual(rows(), before);
    } finally { await service.close(); }
  }
  assert.deepEqual(preflightErrors, []);
});

function setup(t, scope, complete, createService = createAuthoringService) {
  const db = openData(':memory:'), actual = createCompiler(), team = scope === 'TEAM';
  let compiled = 0, called = 0, mode = 'normal', loseReply = false, service, providerFailure, beforeCompilerReply, compilerResult;
  const missingRepair = () => mode === 'repair-text' || mode === 'repair-wrong-tool';
  const compiler = { async compile(...args) {
    compiled++;
    const result = compilerResult = await actual.compile(...args);
    return beforeCompilerReply?.(result) ?? result;
  } };
  const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability });
  const runtime = createTeamRuntime({ db, sharedCompletion: shared });
  const tasks = taskService(db, { team: runtime, sharedCompletion: shared });
  const projectId = tasks.createProject('maya', { name: 'Synthetic audit', mode: scope }).id;
   const extensionId = randomUUID(), operationId = randomUUID();
   transaction(db, () => lifecycle.admit('maya', { extensionId, operationId, hash: sharedStudioCreationHash(operationId), name: 'Audit' }, permit));
  const target = `${scope}:${team ? projectId : extensionId}`;
  if (team) teamProjectService(db).addMember('maya', projectId, { userId: 'leo' });
   const make = () => service = createService({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
    config: authoringConfig, checkpointFault({ phase }) { if (phase === 'SHARED_CONFIRM' && loseReply) throw new Error('Synthetic lost Confirm reply'); },
    providerFactory: () => ({ reserveMicros: 10, maxMicros: 100, async complete(input) {
      try {
      called++;
       if (complete) return await complete(input);
       const repair = input.toolResult && JSON.parse(input.toolResult.output);
        if (repair) {
           const issue = missingRepair() ? missingAssignee : {
             'repair-required': missingAssignee,
            'repair-examples': { code: 'INVALID_HOOK_EXAMPLES', path: '/cases/TaskCompleted/0/occurredAt' },
           }[mode] ?? (mode === 'invalid' ? { code: 'SYNTAX_INVALID', path: '/bindings/TaskCompleted/name' }
             : { code: 'UNSUPPORTED_DESCRIPTION', path: '/bindings/TaskCompleted' });
           const paired = input.tools.find(tool => tool.name === 'offer_proposal').parameters.properties.hooks;
           const path = paired ? issue.path.replace(/^\/(bindings|cases)\/TaskCompleted/,
             (_, field) => `/hooks/TaskCompleted/${field === 'bindings' ? 'binding' : 'cases'}`) : issue.path;
           assert.deepEqual(repair.diagnostics, [{ ...issue, path }]);
          assert.equal(repair.remainingAttempts, 1);
          assert.doesNotMatch(input.toolResult.output, /private-sample/);
        }
       const message = repair ? JSON.parse(input.continuation) : JSON.parse(input.input);
       const { model } = message.currentContext;
      assert.equal(message.hostContext.target.scope, scope);
      assert.deepEqual(Object.keys(model.entrypoints), ['TaskCompleted']);
       assert.deepEqual(Object.keys(model.capabilities).sort(), ['tasks.create', 'tasks.get', 'tasks.openMatch', 'tasks.update']);
      assert.equal(Object.hasOwn(model.capabilities['tasks.create'].parameters, 'assigneeId'), team);
       assert.deepEqual(input.tools.map(tool => tool.name), repair ? ['offer_proposal'] : ['ask_clarification',
          ...(!team ? ['discover_projects', 'find_personal_tasks', 'discover_customizations', 'inspect_customization', 'search_tasks'] : []), 'offer_proposal']);
        const reply = { text: 'I can create a follow-up after completion.', usage: { inputTokens: 4, outputTokens: 4 }, estimatedMicros: 2,
          continuation: input.input };
       if (repair && missingRepair()) return { ...reply, text: 'private-sample-repair-text', calls: mode === 'repair-text' ? []
         : [{ id: 'wrong-repair', name: 'ask_clarification', arguments: { question: 'private-sample-repair-question' } }] };
       if (message.currentUserMessage === discussion) return { ...reply, calls: [], continuation: 'not-for-a-later-turn' };
       assert.deepEqual(message.transcript.messages.map(row => row.role), missingRepair() ? [] : ['user', 'assistant']);
       if (!missingRepair()) assert.equal(message.transcript.messages[0].text, discussion);
      const source = { language: 'keir/3', name: 'audit-follow-up', domain: { ...model.domain, fingerprint: model.fingerprint },
        entrypoint: 'TaskCompleted', steps: [
          { id: 'task', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
          { id: 'applies', let: cel('"for audit" in task.tags') },
          { id: 'followup', call: 'tasks.create', when: 'applies', args: {
            projectId: cel('task.projectId'), title: cel('task.title + " audit"'),
            dueAt: cel('input.occurredAt + duration("604800s")'),
            ...(team && { parentTaskId: cel('input.taskId'), assigneeId: { literal: 'leo', type: 'UserId' } }),
          } },
        ], return: { record: { status: cel('applies ? "CREATED" : "NO_OP"') } } };
      if (mode === 'invalid') source.name = 'Compiler rejects this';
      if (mode === 'unrepresentable') source.steps[1].let.cel += ' || task.title != "Different branch"';
      if (mode === 'private-assignee') source.steps[2].args.assigneeId.literal = 'sam';
      if (['no-effect', 'extra-read', 'read-expression'].includes(mode)) {
        source.steps.splice(1);
        source.return.record.status = { literal: 'NO_OP' };
        if (mode === 'extra-read') source.steps.push(
          { id: 'extra', let: cel('task.title == "Unseen task"') },
          { id: 'other', call: 'tasks.get', when: 'extra', args: { taskId: { literal: 'not-present', type: 'TaskId' } } }
        );
        if (mode === 'read-expression') source.steps.push({ id: 'dynamic', let: cel('task.title + " copy"') });
      }
      const cases = [
        { id: 'match', title: 'Ledger', tags: ['for audit'], occurredAt, priority: 'normal', openTitles: [],
          expect: { title: mode === 'failed' ? 'Wrong' : 'Ledger audit', dueAt: '2026-03-14T16:00:00.417Z',
            linked: team, assigneeId: team ? 'leo' : null, project: 'SAME_PROJECT', notes: '', tags: [], priority: 'normal' } },
        { id: 'miss', title: 'Ledger', tags: ['for audits'], occurredAt, priority: 'normal', openTitles: [], expect: null },
      ];
      if (mode === 'ineligible') cases.shift();
      if (['no-effect', 'extra-read', 'read-expression'].includes(mode)) cases.shift();
        const argumentsForOffer = studioOffer(composedOffer({
          bindings: { TaskBeforeComplete: null, TaskBeforeCreate: null, TaskCreated: null, TaskCompleted: JSON.stringify(source) }, cases,
        }, projectId));
         if ((mode === 'repair-required' || missingRepair()) && !repair) delete argumentsForOffer.cases.TaskCompleted[0].expect.assigneeId;
        if (mode === 'repair-examples') {
          const example = argumentsForOffer.cases.TaskCompleted[0];
          if (repair) example.expect['private-sample-key'] = 'private-sample-value';
          else example.occurredAt = 'private-sample-value';
        }
         if (team) argumentsForOffer.orderedSequence = null;
          return { ...reply, calls: [{ id: repair ? 'repair' : 'offer', name: 'offer_proposal', arguments: studioWire(input.tools, argumentsForOffer) }] };
      } catch (error) { providerFailure = error; throw error; }
    } }),
  });
  make();
  t.after(async () => { await service.close(); await runtime.close(); await capability.close(); db.close(); });
  async function offer(setMode = 'normal') {
    mode = setMode;
    const agent = service.sharedCompletion;
     for (const [expectedVersion, text] of (missingRepair() ? [request] : [discussion, request]).entries()) {
      await agent.turn('maya', target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text }, lease);
      await agent.wait('maya', target, lease);
    }
    const conversation = agent.read('maya', target, lease).conversation;
    if (providerFailure) throw providerFailure;
     const rejected = missingRepair() || ['invalid', 'unrepresentable', 'extra-read', 'read-expression', 'repair-examples'].includes(mode);
     assert.equal(conversation.status, rejected ? 'BLOCKED' : 'AWAITING_USER', JSON.stringify({ conversation,
       dispatches: db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(conversation.runId) }));
     if (rejected) assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
    return { runId: conversation.runId, expectedVersion: conversation.version, offerDigest: conversation.offer?.digest };
  }
  return { db, lifecycle, capability, runtime, tasks, shared, projectId, extensionId, target, offer,
    service: () => service, counters: () => ({ compiled, called }), loseReply: () => { loseReply = true; },
    assertProvider: () => { if (providerFailure) throw providerFailure; },
    beforeCompilerReply: fn => { beforeCompilerReply = fn; }, compilerResult: () => compilerResult,
    restart: async () => { await service.close(); make(); },
    create: (actor, title) => tasks.createTask(actor, { title, projectId, tags: ['for audit'] }, { operationId: randomUUID() }),
    event: task => db.prepare('SELECT * FROM shared_completion_events WHERE source_id=?').get(task.id),
  };
}

for (const [scope, provider, hook] of [['PERSONAL', 'openai', 'TaskCompleted'], ['TEAM', 'anthropic', 'TaskCreated']]) {
  test(`${scope}: compiler repair keeps safe wire locations through ${provider}`, async t => {
    const db = openData(':memory:'), compiler = createCompiler(), team = scope === 'TEAM';
    const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
    const projectId = taskService(db).createProject('maya', { name: 'Inspection queue', mode: scope }).id;
    const extensionId = randomUUID(), operationId = randomUUID();
    if (!team) transaction(db, () => lifecycle.admit('maya', { extensionId, operationId,
      hash: sharedStudioCreationHash(operationId), name: 'Inspection follow-up' }, permit));
    const target = `${scope}:${team ? projectId : extensionId}`;
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '10',
      KEIR_AI_MODEL: team ? 'claude-haiku-5-5' : 'gpt-5.6-terra', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
     const bindingPath = team && issueTeamCoreBusiness ? `/hooks/${hook}/binding` : `/bindings/${hook}`;
     const path = `${bindingPath}/steps`;
    const issue = team ? { code: 'DATAFLOW_UNAVAILABLE', path: `${path}/1/let/cel` }
      : { code: 'NOMINAL_MISMATCH', path: `${path}/2/args/1/value/cel` };
    const unmapped = { code: 'FIELD_UNKNOWN', path: `${path}/2/args` };
    const reordered = { code: 'NOMINAL_MISMATCH', path: `${path}/2/args/0/value/cel` };
     const returnIssue = { code: 'DATAFLOW_UNAVAILABLE', path: `${bindingPath}/return/0/value/cel` };
    const privateName = 'privateSentinelBinding';
    let calls = 0, mode, valid, bad, failure;
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config, sharedCompletionCompiler: compiler,
      async fetchImpl(_url, { body }) {
        try {
          const wire = JSON.parse(body), last = (wire.input ?? wire.messages).at(-1);
          const schema = wire.tools.find(tool => tool.name === 'offer_proposal');
          const repair = ++calls % 2 === 0;
          if (!repair) {
            const { currentContext } = JSON.parse(team ? last.content[0].text : last.content);
            const model = team ? currentContext.createdModel : currentContext.model;
            const source = { name: 'inspection-follow-up',
              domain: { ...model.domain, fingerprint: model.fingerprint }, steps: [
                { id: 'item', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
                { id: 'matches', let: cel('"staged" in item.tags') },
                { id: 'followup', call: 'tasks.create', when: 'matches',
                  args: { title: { literal: 'Review shelf label' }, projectId: cel('item.projectId') } },
              ], return: { record: { status: cel('matches ? "CREATED" : "NO_OP"') } } };
            const cases = [['staged', { title: 'Review shelf label', project: 'SAME_PROJECT', notes: '', priority: 'normal',
              tags: [], dueAt: null, linked: false, assigneeId: null }], ['staged-extra', null]].map(([tag, expect]) =>
              ({ title: 'Count shelf labels', tags: [tag], priority: 'normal', occurredAt, openTitles: [], expect }));
             valid = studioOffer(composedOffer({ bindings: { TaskBeforeComplete: null, TaskBeforeCreate: null,
               TaskCompleted: null, TaskCreated: null, [hook]: JSON.stringify(source) }, cases }, projectId));
             if (team) valid.orderedSequence = null;
            const args = valid.bindings[hook].steps[2].args;
            if (mode === 'reordered') args.reverse();
            bad = structuredClone(valid);
            const step = bad.bindings[hook].steps[2];
            if (mode === 'unmapped') step.args[1].name = privateName;
            else if (mode === 'return') bad.bindings[hook].return[0].value.cel = `${privateName}.status`;
            else if (team) {
              step.id = privateName;
              bad.bindings[hook].steps[1].let.cel = `"staged" in ${privateName}.tags`;
            } else step.args.find(arg => arg.name === 'projectId').value.cel = 'item.id';
          } else {
            assert.deepEqual(wire.tools.map(tool => tool.name), ['offer_proposal']);
            const feedback = JSON.parse(team ? last.content[0].content : last.output);
            assert.deepEqual(feedback.diagnostics, [{ unmapped, reordered, return: returnIssue }[mode] ?? issue]);
            assert.equal(feedback.remainingAttempts, 1);
            assert.equal(feedback.saved, false);
            assert.doesNotMatch(JSON.stringify(feedback), /privateSentinelBinding|item\.id|staged|Review shelf label/);
            if (mode === 'return') {
              assert.match(feedback.next, /same Boolean let named in when.*CREATED for creation or UPDATED for update.*NO_OP only when the write is skipped/s);
              assert.match(feedback.next, /Do not read the guarded call result.*native effects and receipts/s);
            } else assert.match(feedback.next, team ? /earlier steps.*guard/s : /declared.*ProjectId/s);
          }
           const offer = studioWire(wire.tools, repair && !['repeat', 'unmapped'].includes(mode) ? valid : bad);
          assert.equal(schema.strict, true);
          assert.equal(new Ajv().compile(schema.parameters ?? schema.input_schema)(offer), true);
          const name = schema.name, id = `compiler-offer-${calls}`;
          return Response.json({ usage: { input_tokens: 20, output_tokens: 4 }, ...(team
            ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: offer }] }
            : { status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(offer) }] }) });
        } catch (error) { failure = error; throw error; }
      },
    });
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const tables = ['tasks', 'extension_revisions', 'extension_approvals', 'extension_selections', 'team_revisions', 'team_approvals', 'team_selections'];
    const rows = () => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const baseline = rows(), api = service.sharedCompletion;
    const modes = team ? ['repeat', 'repair'] : ['repeat', 'unmapped', 'reordered', 'return', 'repair'];
    for (const [expectedVersion, nextMode] of modes.entries()) {
      mode = nextMode;
      await api.turn('maya', target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0,
        text: 'After the supported event, create a shelf-label review for tasks tagged staged.' }, lease);
      const { conversation } = await api.wait('maya', target, lease);
      if (failure) throw failure;
      assert.equal(calls, 2 * (expectedVersion + 1));
      if (mode === 'repeat' || mode === 'unmapped') {
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
        assert.equal(conversation.offer, null);
        assert.doesNotMatch(JSON.stringify(conversation), /privateSentinelBinding|NOMINAL_MISMATCH|DATAFLOW_UNAVAILABLE|FIELD_UNKNOWN/);
        const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(conversation.runId);
        assert.deepEqual(JSON.parse(state).offerDiagnostic, mode === 'unmapped' ? unmapped : issue);
        assert.doesNotMatch(state + view, /privateSentinelBinding|item\.id/);
      } else {
        assert.equal(conversation.canConfirm, true, JSON.stringify(conversation));
        assert.deepEqual(conversation.offer.stageHooks, [hook]);
        assert.match(JSON.stringify(conversation.offer), /Review shelf label/);
      }
      assert.deepEqual(rows(), baseline);
    }
  });
}

test('Retained trigger project uses the revised binding’s unique earlier unguarded read', async t => {
  const actor = 'maya', hook = 'TaskCompleted', db = openData(':memory:'), compiler = createCompiler();
  const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  const projectId = taskService(db).createProject(actor, { name: 'Inspection' }).id;
  const extensionId = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${extensionId}`;
  transaction(db, () => lifecycle.admit(actor, { extensionId, operationId,
    hash: sharedStudioCreationHash(operationId), name: 'Inspection rule' }, permit));
  let mode = 'original', conversation, offer, providerFailure;
  const service = createAuthoringService({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
    config: authoringConfig, providerFactory: () => ({ reserveMicros: 10, maxMicros: 100, async complete(request) {
      try {
        if (!request.toolResult) {
          const { currentContext: ctx } = JSON.parse(request.input);
          const fixture = authoredTaskBundle(projectId, { TaskBeforeCreate: ctx.beforeCreateModel,
            TaskCreated: ctx.createdModel, TaskCompleted: ctx.model });
          offer = studioOffer({ bindings: { TaskBeforeCreate: null, TaskCreated: null, TaskBeforeComplete: null,
            [hook]: fixture.bindings[hook] }, cases: { TaskBeforeCreate: null, TaskCreated: null, TaskBeforeComplete: null,
            [hook]: fixture.cases[hook] } });
          if (mode !== 'original') {
            const binding = offer.bindings[hook], [read, match, write] = binding.steps;
            binding.domain = { retain: 'saved' };
            read.id = 'revisedOrigin';
            read.args[0].value.cel = ' ( input . taskId ) ';
            match.let.cel = match.let.cel.replaceAll('source.', 'revisedOrigin.').replace('"receipt"', '"oversize"');
            offer.cases[hook][0].tags = ['oversize'];
            write.args[0].value = { retain: 'saved' };
            if (mode === 'absent') binding.steps.splice(0, 1);
            if (mode === 'wrong origin') read.args[0].value = { literal: 'another-task', type: 'TaskId' };
            if (mode === 'guarded') read.when = 'matches';
            if (mode === 'ambiguous') binding.steps.unshift({ ...read, id: 'anotherRead' });
          }
        } else {
          const repair = JSON.parse(request.toolResult.output);
          assert.deepEqual(repair.diagnostics, [{ code: 'SAVED_REFERENCE_UNAVAILABLE',
            path: `/bindings/${hook}/steps/${mode === 'absent' ? 1 : mode === 'ambiguous' ? 3 : 2}/args/0/value` }]);
          assert.equal(repair.remainingAttempts, 1);
        }
        return { text: '', usage: { inputTokens: 4, outputTokens: 4 }, estimatedMicros: 2,
          calls: [{ id: request.toolResult ? 'repair' : 'offer', name: 'offer_proposal', arguments: offer }] };
      } catch (error) { providerFailure = error; throw error; }
    } }),
  });
  t.after(async () => { await service.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion;
  async function turn(draftVersion) {
    await api.turn(actor, target, { operationId: randomUUID(), expectedVersion: conversation?.version ?? 0,
      expectedDraftVersion: draftVersion, text: 'Set the tag condition for this inspection follow-up.' }, lease);
    ({ conversation } = await api.wait(actor, target, lease));
    if (providerFailure) throw providerFailure;
  }
  async function confirm() {
    assert.equal(conversation.canConfirm, true);
    ({ conversation } = await api.confirm(actor, target, { runId: conversation.runId, expectedVersion: conversation.version,
      offerDigest: conversation.offer.digest }, lease));
    assert.equal(conversation.confirmation.status, 'CHECKED');
    assert.equal(conversation.confirmation.eligible, true);
    return conversation.confirmation;
  }
  await turn(0);
  const original = await confirm();
  for (mode of ['absent', 'wrong origin', 'guarded', 'ambiguous']) {
    await turn(original.draftVersion);
    assert.equal(conversation.status, 'BLOCKED');
    assert.equal(conversation.offer, null);
    assert.equal(lifecycle.state(actor, extensionId).revisionId, original.revisionId);
  }
  mode = 'renamed';
  await turn(original.draftVersion);
  const revised = await confirm();
  const saved = lifecycle.source(actor, revised.revisionId, extensionId);
  const program = JSON.parse(saved.source);
  assert.notEqual(revised.revisionId, original.revisionId);
  assert.deepEqual(program.domain, JSON.parse(lifecycle.source(actor, original.revisionId, extensionId).source).domain);
  assert.deepEqual(program.steps.at(-1).args.projectId, cel('revisedOrigin.projectId'));
});

test('Team tag-only revision uses the checked typed assignee, even when names match', async t => {
  for (const assigneeId of ['leo', 'sam']) await t.test(`saved assignee ${assigneeId}`, async t => {
    const actor = 'maya', db = openData(':memory:'), compiler = createCompiler();
    const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
    db.prepare("UPDATE users SET name='Alex' WHERE id IN ('leo','sam')").run();
    const projectId = taskService(db).createProject(actor, { name: 'Inspection queue', mode: 'TEAM' }).id;
    const projects = teamProjectService(db), target = `TEAM:${projectId}`;
    const other = assigneeId === 'leo' ? 'sam' : 'leo';
    for (const userId of [assigneeId, other]) projects.addMember(actor, projectId, { userId });
    const expected = [
      { parameter: 'projectId', type: 'ProjectId', source: 'trigger', field: 'projectId' },
      { parameter: 'parentTaskId', type: 'TaskId', source: 'trigger', field: 'taskId' },
      { parameter: 'assigneeId', type: 'UserId', source: 'literal', value: assigneeId },
    ].map(ref => ({ hook: 'TaskCreated', capability: 'tasks.create', ...ref }));
    let conversation, phase = 'original', dispatches = 0, providerFailure, input;
    const service = (await legacyLinkedAuthoringService())({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
      config: authoringConfig, providerFactory: () => ({ reserveMicros: 10, maxMicros: 100, async complete(request) {
        try {
          dispatches++;
          if (!request.toolResult) input = JSON.parse(request.input);
          const ctx = input.currentContext;
          if (phase === 'original') {
            assert.equal(ctx.savedActionReferences, undefined);
          } else if (phase === 'removed' || phase === 'revoked') {
            assert.equal(ctx.savedActionReferences, null);
          } else {
            assert.deepEqual(ctx.savedActionReferences, expected);
            assert.equal(ctx.currentDraft.revisionId, capability.state(actor, projectId).draft.revisionId);
            assert.equal(ctx.members.filter(member => member.name === 'Alex').length, 2);
            assert.doesNotMatch(JSON.stringify(ctx.savedActionReferences), /"cel"|"steps"|"artifact"|"sourceDigest"/);
          }
          const reply = { text: '', usage: { inputTokens: 4, outputTokens: 4 }, estimatedMicros: 2, calls: [] };
          if (phase === 'revise') {
            const transcript = authoringTranscript(Array.from({ length: 16 }, (_, i) => ({ payload: JSON.stringify({
              role: i % 2 ? 'user' : 'assistant', text: 'x'.repeat(920),
            }) })));
            assert.equal(Buffer.byteLength(JSON.stringify(transcript)), 15208);
            for (const provider of ['openai', 'anthropic']) {
              const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
                KEIR_AI_MODEL: provider === 'openai' ? 'gpt-5.6-terra' : 'claude-haiku-5-5',
                OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
              createAuthoringProvider(config, { fetchImpl() { assert.fail('Preflight must never dispatch'); } })
                .preflight({ ...request, input: JSON.stringify({ ...input, transcript, currentUserMessage: input.currentUserMessage.padEnd(4600, 'r') }) });
            }
          }
          const draft = teamGateOffer(projectId, { TaskBeforeCreate: ctx.beforeCreateModel, TaskBeforeComplete: ctx.beforeCompleteModel,
            TaskCreated: ctx.createdModel, TaskCompleted: ctx.model }, true);
          const tag = phase === 'original' ? 'pallet' : 'oversize';
          for (const hook of ['TaskCreated', 'TaskBeforeComplete']) {
            const binding = JSON.parse(draft.bindings[hook]);
            binding.steps[1].let.cel = binding.steps[1].let.cel.replace('"receipt"', JSON.stringify(tag));
             if (hook === 'TaskCreated') binding.steps.at(-1).args.assigneeId.literal = phase === 'wrong' ? other : assigneeId;
            draft.bindings[hook] = JSON.stringify(binding);
            for (const c of draft.cases[hook]) {
              c.tags = c.tags.map(value => value === 'receipt' ? tag : value);
              if (c.expect?.assigneeId) c.expect.assigneeId = assigneeId;
            }
          }
          const args = studioOffer(draft);
          if (phase !== 'original' && phase !== 'wrong') {
            const created = args.bindings.TaskCreated, write = created.steps.at(-1);
            // This fixture's original uses the TaskCreated v2 model. Version 1 is valid for the same hook, but differs.
            if (phase === 'other model') {
              const model = sharedHost('TEAM', CREATED_CHECK);
              created.domain = { ...JSON.parse(model.dcmBytes).domain, fingerprint: model.pins.modelDigest };
            }
            if (phase === 'other call') write.call = 'tasks.update';
            if (phase === 'other hook') {
              args.bindings.TaskCompleted = { ...created, domain: { retain: 'saved' } };
              args.cases.TaskCompleted = args.cases.TaskCreated;
            }
            const index = write.args.findIndex(arg => arg.name === 'assigneeId');
            write.args[index].value = { retain: 'saved' };
            if (request.toolResult) {
              const { diagnostics, remainingAttempts } = JSON.parse(request.toolResult.output);
              assert.deepEqual(diagnostics, [{ code: phase === 'other model' ? 'SAVED_REFERENCE_MODEL_MISMATCH' : 'SAVED_REFERENCE_UNAVAILABLE',
                path: phase === 'other hook' ? '/bindings/TaskCompleted/domain' : `/bindings/TaskCreated/steps/2/args/${index}/value` }]);
              assert.equal(remainingAttempts, 1);
            }
          }
          return { ...reply, calls: [{ id: `typed-${dispatches}`, name: 'offer_proposal', arguments: args }] };
        } catch (error) { providerFailure = error; throw error; }
      } }),
    });
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const api = service.sharedCompletion;
    const send = draftVersion => api.turn(actor, target, { operationId: randomUUID(), expectedVersion: conversation?.version ?? 0,
      expectedDraftVersion: draftVersion, text: phase === 'original' ? 'Set up linked pallet review for Alex.'
        : 'Match oversize items instead and keep the same assignee.' }, lease, { discussionId: conversation?.id ?? 'new' });
    async function submit(draftVersion) {
      const sent = await send(draftVersion);
      conversation = (await api.wait(actor, target, lease, sent.conversation.id)).conversation;
      if (providerFailure) throw providerFailure;
    }
    async function confirm() {
      assert.ok(conversation.offer);
      conversation = (await api.confirm(actor, target, { runId: conversation.runId, expectedVersion: conversation.version,
        offerDigest: conversation.offer.digest }, lease, undefined, conversation.id)).conversation;
      return conversation.confirmation;
    }
    await submit(0);
    const original = await confirm();
    assert.equal(original.eligible, true);
    await api.decide(actor, target, lease, 'approve', api.review(actor, target, lease).token);
    await api.decide(actor, target, lease, 'activate', api.review(actor, target, lease).token);
    phase = 'revise';
    await assert.rejects(send(0), { status: 409 });
    assert.equal(dispatches, 1);
    await submit(original.draftVersion);
    const revised = await confirm();
    assert.equal(revised.eligible, true);
    assert.notEqual(revised.revisionId, original.revisionId);
    assert.equal(capability.state(actor, projectId).selection.revisionId, original.revisionId);
    projects.removeMember(actor, projectId, assigneeId);
    phase = 'removed';
    await submit(revised.draftVersion);
    assert.equal(conversation.offer, null);
    projects.addMember(actor, projectId, { userId: assigneeId });
    if (assigneeId === 'leo') {
      for (phase of ['other model', 'other call', 'other hook']) {
        await submit(revised.draftVersion);
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.offer, null);
        assert.equal(capability.state(actor, projectId).draft.revisionId, revised.revisionId);
      }
      phase = 'wrong';
      await submit(revised.draftVersion);
      assert.equal((await confirm()).status, 'CHECK_FAILED');
      assert.equal(api.review(actor, target, lease).token, null);
    } else {
      phase = 'revise';
      await submit(revised.draftVersion);
      assert.ok(conversation.canConfirm);
      const { selection, eligibility } = capability.state(actor, projectId);
      assert.equal(eligibility.eligible, true);
      await capability.revoke(actor, projectId, { operationId: randomUUID(), targetRevisionId: revised.revisionId,
        expectedSelectionRevisionId: selection.revisionId, expectedSelectionGeneration: selection.generation });
      await assert.rejects(confirm(), { status: 409 });
      phase = 'revoked';
      await submit(revised.draftVersion);
      assert.equal(conversation.offer, null);
    }
    assert.equal(capability.state(actor, projectId).selection.revisionId, original.revisionId);
    assert.equal(dispatches, assigneeId === 'leo' ? 11 : 7);
  });
});

test('Shared Studio repairs malformed programs once through both strict providers without inventing a hook', async t => {
  const db = openData(':memory:'), actual = createCompiler();
  let compiles = 0;
  const compiler = { async compile(...args) { compiles++; return actual.compile(...args); } };
  const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability });
  const runtime = createTeamRuntime({ db, sharedCompletion: shared });
  const tasks = taskService(db, { team: runtime, sharedCompletion: shared });
  t.after(async () => { await runtime.close(); await capability.close(); db.close(); });
  for (const provider of ['openai', 'anthropic']) {
    const openai = provider === 'openai';
    const projectId = taskService(db).createProject('maya', { name: 'Gauge checks', mode: 'TEAM' }).id;
    teamProjectService(db).addMember('maya', projectId, { userId: 'leo' });
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '10',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    let valid, exact, invalid, calls = 0, failure, repeat, cleanOffer, omitSourceWitness;
    const witnessDiagnostic = { code: 'LINKED_SOURCE_WITNESS_REQUIRED', path: '/cases/TaskBeforeComplete' };
     const service = (await legacyLinkedAuthoringService())({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler, config,
      async fetchImpl(_url, { body }) {
        try {
          const wire = JSON.parse(body), user = (wire.input ?? wire.messages).at(-1);
          const tool = wire.tools.find(item => item.name === 'offer_proposal');
          const validate = new Ajv().compile(tool.parameters ?? tool.input_schema);
          calls++;
          const repair = !cleanOffer && calls % 2 === 0;
          if (!repair) {
            const { currentContext: ctx } = JSON.parse(openai ? user.content : user.content[0].text);
            valid = teamGateOffer(projectId, { TaskBeforeCreate: ctx.beforeCreateModel, TaskBeforeComplete: ctx.beforeCompleteModel,
              TaskCreated: ctx.createdModel, TaskCompleted: ctx.model }, true);
            for (const hook of ['TaskCreated', 'TaskBeforeComplete'])
              valid.bindings[hook] = valid.bindings[hook].replaceAll('\\"receipt\\"', '\\"gauge reading\\"');
            for (const examples of [valid.cases.TaskCreated, valid.cases.TaskBeforeComplete]) for (const example of examples) {
              example.tags = example.tags.includes('receipt') ? ['gauge reading'] : [];
              example.title = 'Inspect incoming gauges';
            }
            const created = JSON.parse(valid.bindings.TaskCreated);
            const fields = created.steps.at(-1).args;
            fields.title.literal = 'Calibrate shelf gauge';
            fields.dueAt.cel = 'input.occurredAt + duration("10800s")';
            valid.bindings.TaskCreated = JSON.stringify(created);
            Object.assign(valid.cases.TaskCreated[0].expect, { title: fields.title.literal,
              dueAt: new Date(Date.parse(valid.cases.TaskCreated[0].occurredAt) + 10_800_000).toISOString() });
             exact = valid;
             valid = studioOffer(exact);
             if (omitSourceWitness) valid.cases.TaskBeforeComplete.pop();
             if (omitSourceWitness || cleanOffer) {
               const full = valid.cases.TaskBeforeComplete;
               valid.cases.TaskBeforeComplete = compactCases(full);
               const compactBytes = Buffer.byteLength(JSON.stringify(valid.cases.TaskBeforeComplete));
               const fullBytes = Buffer.byteLength(JSON.stringify(full));
               assert.ok(compactBytes < fullBytes);
               if (cleanOffer) t.diagnostic(`${provider}: ${compactBytes} compact bytes vs ${fullBytes} full for linked gate cases`);
             }
            invalid = structuredClone(valid);
            // Keep both the nested call and bad binding rejection controls.
            if (repeat) invalid.bindings.TaskBeforeComplete = 'beforeCompleteModel';
            else invalid.bindings.TaskCreated.steps[0].call = { capability: 'tasks.get', arguments: {} };
          } else {
            assert.deepEqual(wire.tools.map(item => item.name), ['offer_proposal']);
            const result = JSON.parse(openai ? user.output : user.content[0].content);
            assert.deepEqual({ ...result, next: undefined }, {
              ok: false, saved: false, code: 'INVALID_TOOL_ARGUMENTS', remainingAttempts: 1, next: undefined,
              diagnostics: [omitSourceWitness ? witnessDiagnostic
                : { code: 'WRONG_FIELD_TYPE', path: repeat ? '/bindings/TaskBeforeComplete' : '/bindings/TaskCreated/steps/0/call' }],
            });
          }
          const args = cleanOffer || omitSourceWitness || repair && !repeat ? valid : invalid;
           assert.equal(tool.strict, true);
          assert.equal(validate(args), args === valid, JSON.stringify(validate.errors));
           if (args === valid) {
             const withId = structuredClone(valid);
             const cases = withId.cases.TaskBeforeComplete;
             if (Array.isArray(cases)) cases[0].id = 'same-task';
             else cases.baseline.id = 'same-task';
             assert.equal(validate(withId), false);
             if (!Array.isArray(cases)) {
               const missingExpectation = structuredClone(valid);
               delete missingExpectation.cases.TaskBeforeComplete.rows[0].expect;
               assert.equal(validate(missingExpectation), false);
               const wrongField = structuredClone(valid);
               wrongField.cases.TaskBeforeComplete.rows[0].changes = [{ field: 'originEventId', value: 'foreign-event' }];
               assert.equal(validate(wrongField), false);
             }
          }
          const name = tool.name, id = `offer-${calls}`;
          return Response.json({ usage: { input_tokens: 20, output_tokens: 4 }, ...(openai
            ? { status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }] }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: args }] }) });
        } catch (error) { failure = error; throw error; }
      }, });
    try {
      const api = service.sharedCompletion, target = `TEAM:${projectId}`, before = compiles;
      const send = async expectedVersion => {
        await api.turn('maya', target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0,
          text: 'When a task tagged exactly gauge reading is saved, create Calibrate shelf gauge for Leo due three elapsed hours later. Keep the original open until its own check is complete.' }, lease);
        const { conversation } = await api.wait('maya', target, lease);
        if (failure) throw failure;
        return conversation;
      };
      const offer = await send(0);
      assert.equal(offer.canConfirm, true);
      assert.deepEqual(offer.offer.stageHooks, ['TaskCreated', 'TaskBeforeComplete']);
      assert.match(JSON.stringify(offer.offer), /Calibrate shelf gauge/);
      assert.equal(calls, 2);
      assert.equal(compiles, before + 2, 'Only the corrected offer reaches the compiler.');
      const offerRow = db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(offer.runId);
      const lowered = JSON.parse(offerRow.view).proposal.offer;
      for (const hook of offer.offer.stageHooks) {
        assert.deepEqual(JSON.parse(lowered.bindings[hook]), JSON.parse(exact.bindings[hook]));
        assert.deepEqual(lowered.cases[hook], exact.cases[hook].map(({ id, ...example }, index) => ({ ...example, id: `example-${index + 1}` })));
      }
      repeat = true;
      const rejected = await send(1);
      assert.equal(calls, 4);
      assert.equal(compiles, before + 2);
      assert.equal(rejected.status, 'BLOCKED');
      assert.equal(rejected.code, 'SHARED_OFFER_INVALID');
      assert.equal(rejected.offer, null);
      assert.equal(rejected.canConfirm, false);
       assert.doesNotMatch(JSON.stringify(rejected), /WRONG_FIELD_TYPE|beforeCompleteModel/);
      const saved = db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(rejected.runId);
      assert.doesNotMatch(JSON.stringify(saved), /beforeCompleteModel|completionUpdateModel/);
      assert.equal(db.prepare('SELECT revision_id FROM team_drafts WHERE project_id=?').get(projectId).revision_id, null);
      repeat = false;
      omitSourceWitness = true;
      const incomplete = await send(2);
      assert.equal(incomplete.status, 'BLOCKED');
      assert.equal(incomplete.offer, null);
      assert.equal(incomplete.canConfirm, false);
      const blocked = db.prepare('SELECT state FROM authoring_conversations WHERE run_id=?').get(incomplete.runId);
      assert.deepEqual(JSON.parse(blocked.state).offerDiagnostic, witnessDiagnostic);
      assert.equal(api.review('maya', target, lease).token, null);
      assert.equal(db.prepare('SELECT revision_id FROM team_drafts WHERE project_id=?').get(projectId).revision_id, null);
      assert.equal(calls, 6);
      // The next request is a new user turn, not a repair of the prior proposal.
      omitSourceWitness = false;
       cleanOffer = true;
       const corrected = await send(incomplete.version);
       const compactRow = db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(corrected.runId);
       assert.deepEqual(JSON.parse(compactRow.view).proposal.offer, lowered);
       const result = await api.confirm('maya', target, {
        runId: corrected.runId, expectedVersion: corrected.version, offerDigest: corrected.offer.digest,
      }, lease);
      assert.equal(result.conversation.confirmation?.eligible, true);
      await api.decide('maya', target, lease, 'approve', api.review('maya', target, lease).token);
      assert.equal(api.review('maya', target, lease).approved, true);
       const revision = capability.source('maya', projectId, result.conversation.confirmation.revisionId);
       assert.equal(revision.manifest.format, TEAM_GATE_MANIFEST);
       assert.deepEqual(revision.sourceBundle.cases.TaskBeforeComplete, lowered.cases.TaskBeforeComplete);
       assert.equal(calls, 7, 'The complete offer needs one reply. Confirm and Approve make no calls.');
       assert.equal(db.prepare('SELECT revision_id FROM team_selections WHERE project_id=?').get(projectId).revision_id, null);
       await api.decide('maya', target, lease, 'activate', api.review('maya', target, lease).token);
       const make = tags => tasks.createTask('maya', { title: 'Inspect incoming gauges', projectId, tags }, { operationId: randomUUID() });
       const check = async root => {
         const admission = db.prepare('SELECT event_id FROM team_admissions WHERE source_task_id=?').get(root.id);
         assert.equal(await shared.run(admission.event_id), true);
         return shared.reaction('maya', root.id, false, 'TaskCreated')?.receipt?.value;
       };
       const root = await make(['gauge reading']), other = await make(['gauge reading']), miss = await make(['gauge readings']);
       const linked = await check(root), unrelated = await check(other);
       assert.equal(tasks.getTask('leo', linked.id).parentTaskId, root.id);
       assert.equal(tasks.getTask('leo', unrelated.id).parentTaskId, other.id);
       await check(miss);
       assert.equal((await tasks.completeTask('maya', miss.id)).status, 'completed');
       await tasks.completeTask('leo', unrelated.id);
       await assert.rejects(tasks.completeTask('maya', root.id), { status: 422 });
       await tasks.completeTask('leo', linked.id);
       assert.equal((await tasks.completeTask('maya', root.id)).status, 'completed');
    } finally { await service.close(); }
  }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: after-completion offer repairs a required field once and records only a safe terminal reason`, async t => {
  const table = scope === 'TEAM' ? 'team_revisions' : 'extension_revisions';
  const snapshot = db => ['tasks', table, 'team_selections', 'extension_selections'].map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
   const { createAuthoringService: flat } = await flatOfferModule();
   const fixed = setup(t, scope, undefined, flat), rejected = setup(t, scope, undefined, flat);
  const before = snapshot(fixed.db);
  const input = await fixed.offer('repair-required');
  const api = fixed.service().sharedCompletion;
  assert.deepEqual(fixed.counters(), { compiled: 1, called: 3 }); // Discussion, rejected offer, one repair.
  assert.equal(JSON.parse(fixed.db.prepare('SELECT state FROM authoring_conversations WHERE run_id=?').get(input.runId).state).offerDiagnostic, undefined);
  assert.deepEqual(snapshot(fixed.db), before);
  const checked = (await api.confirm('maya', fixed.target, input, lease)).conversation.confirmation;
  assert.equal(checked.eligible, true);
  assert.equal(checked.passed, true);
  const after = snapshot(fixed.db);
  assert.deepEqual([after[0], ...after.slice(2)], [before[0], ...before.slice(2)]);
  assert.equal(after[1].length, before[1].length + 1);
  assert.deepEqual(fixed.counters(), { compiled: 2, called: 3 });

  const beforeReject = snapshot(rejected.db);
  const blocked = await rejected.offer('repair-examples');
  assert.deepEqual(rejected.counters(), { compiled: 0, called: 3 });
  assert.deepEqual(snapshot(rejected.db), beforeReject);
  await rejected.restart();
  const read = rejected.service().sharedCompletion.read('maya', rejected.target, lease).conversation;
  assert.equal(read.status, 'BLOCKED');
  assert.equal(read.offer, null);
  assert.equal(read.canConfirm, false);
  assert.equal(read.confirmation, null);
  const row = rejected.db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(blocked.runId);
  assert.deepEqual(JSON.parse(row.state).offerDiagnostic, { code: 'UNEXPECTED_FIELD', path: '/cases/TaskCompleted/0/expect' });
  assert.doesNotMatch(JSON.stringify({ row, read }), /private-sample/);
  assert.doesNotMatch(JSON.stringify(read), /UNEXPECTED_FIELD/);
});

for (const [scope, mode] of [['TEAM', 'repair-text'], ['PERSONAL', 'repair-wrong-tool']])
test(`${scope}: a repair without the offer tool keeps the first safe reason private (${mode})`, async t => {
   const { createAuthoringService: flat } = await flatOfferModule();
   const f = setup(t, scope, undefined, flat);
  const tables = ['tasks', 'team_drafts', 'team_revisions', 'team_selections', 'extension_revisions', 'extension_selections'];
  const snapshot = () => tables.map(table => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const blocked = await f.offer(mode);
  assert.deepEqual(f.counters(), { called: 2, compiled: 0 });
  assert.deepEqual(f.db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(blocked.runId)
    .map(({ kind, outcome }) => [kind, outcome]), [['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS']]);
  await f.restart();
  const read = f.service().sharedCompletion.read('maya', f.target, lease).conversation;
  assert.equal(read.status, 'BLOCKED');
  assert.equal(read.code, 'SHARED_OFFER_INVALID');
  assert.equal(read.offer, null);
  assert.equal(read.canConfirm, false);
  assert.equal(read.confirmation, null);
  const row = f.db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(blocked.runId);
  assert.deepEqual(JSON.parse(row.state).offerDiagnostic, missingAssignee);
  assert.doesNotMatch(JSON.stringify({ read, row }), /private-sample-repair/);
  assert.doesNotMatch(JSON.stringify(read), /REQUIRED_FIELD|assigneeId/);
  assert.deepEqual(snapshot(), before);
});

test('Personal Studio retains the safe first rejection when the repair reply body is interrupted', async t => {
  const db = openData(':memory:');
  const compiler = { compile() { assert.fail('An invalid offer must not reach the compiler'); } };
  const lifecycle = createLifecycle(db, { compiler });
  const extensionId = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${extensionId}`;
  transaction(db, () => lifecycle.admit('maya', { extensionId, operationId,
    hash: sharedStudioCreationHash(operationId), name: 'Offline repair' }, permit));
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '20', OPENAI_API_KEY: 'offline' });
  const issue = { code: 'WRONG_FIELD_TYPE', path: '/bindings/TaskCompleted' };
  const requests = [];
  const emptyHooks = { TaskCreated: null, TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCompleted: null };
  const make = () => createAuthoringService({ db, lifecycle, sharedCompletionCompiler: compiler, config,
    async fetchImpl(_url, { body }) {
      requests.push(JSON.parse(body));
      if (requests.length === 1) return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 4 },
        output: [{ type: 'function_call', call_id: 'offline-offer', name: 'offer_proposal',
          arguments: JSON.stringify({ bindings: { ...emptyHooks, TaskCompleted: 'private-invalid-binding' }, cases: emptyHooks }) }] });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"text":"private-partial-body')); },
        pull(controller) { controller.error(new Error('private-interruption')); },
      }), { headers: { 'content-type': 'application/json' } });
    } });
  let service = make();
  t.after(async () => { await service.close(); db.close(); });
  const input = { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Prepare a follow-up.' };
  const api = service.sharedCompletion;
  await api.turn('maya', target, input, lease);
  const { conversation } = await api.wait('maya', target, lease);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].tools.map(tool => tool.name), ['offer_proposal']);
  assert.deepEqual(JSON.parse(requests[1].input.at(-1).output).diagnostics, [issue]);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.code, 'PROVIDER_REPLY_BODY_INTERRUPTED');
  assert.equal(conversation.offer, null);
  assert.equal(conversation.canConfirm, false);
  assert.equal(conversation.confirmation, null);

  const dispatches = () => db.prepare(`SELECT kind,outcome,reserved_micros,estimated_micros FROM authoring_dispatches
    WHERE run_id=? ORDER BY ordinal`).all(conversation.runId).map(row => ({ ...row }));
  const ledger = dispatches();
  const estimate = ledger[0].estimated_micros;
  assert.ok(estimate > 0 && estimate < config.reserveMicros);
  assert.deepEqual(ledger, [
    { kind: 'provider', outcome: 'SUCCESS', reserved_micros: config.reserveMicros, estimated_micros: estimate },
    { kind: 'tool', outcome: 'REJECTED', reserved_micros: 0, estimated_micros: null },
    { kind: 'provider', outcome: 'UNKNOWN', reserved_micros: config.reserveMicros, estimated_micros: null },
  ]);
  const held = () => db.prepare('SELECT reserved_micros FROM authoring_budget WHERE id=1').get().reserved_micros;
  assert.equal(held(), config.reserveMicros + estimate);
  assert.equal(db.prepare('SELECT count(*) AS total FROM extension_revisions').get().total, 0);
  assert.equal(api.review('maya', target, lease).token, null);

  await service.close();
  service = make();
  const reopened = await service.sharedCompletion.turn('maya', target, input, lease);
  assert.deepEqual(reopened.conversation, conversation);
  assert.equal(requests.length, 2);
  assert.deepEqual(dispatches(), ledger);
  assert.equal(held(), config.reserveMicros + estimate);
  const row = db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(conversation.runId);
  assert.deepEqual(JSON.parse(row.state).offerDiagnostic, issue);
  const messages = db.prepare('SELECT payload FROM authoring_messages').all();
  assert.doesNotMatch(JSON.stringify({ row, messages }), /private-invalid-binding|private-partial-body|private-interruption/);
  assert.doesNotMatch(JSON.stringify({ reopened, messages, view: row.view }), /WRONG_FIELD_TYPE|\/bindings\/TaskCompleted/);
});

test('Team decisions, source updates and Personal owned-project offers fit both strict provider schemas', async t => {
  const db = openData(':memory:'), compiler = createCompiler();
  const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  t.after(async () => { await capability.close(); db.close(); });
  for (const provider of ['openai', 'anthropic']) {
    const openai = provider === 'openai', ajv = new Ajv({ allErrors: true });
    const tasks = taskService(db);
    const projectId = tasks.createProject('maya', { name: 'Synthetic intake', mode: 'TEAM' }).id;
    teamProjectService(db).addMember('maya', projectId, { userId: 'leo' });
    const make = owner => tasks.createProject(owner, { name: 'Accounts' }).id;
    const source = make('maya'), destination = make('maya'), foreign = make('leo');
    const { id: referenceId, title: referenceTitle } = await tasks.createTask('maya', { projectId: destination,
      title: 'Exact reference', notes: 'Not sent to the assistant.' }, { operationId: randomUUID() });
    const extensionId = randomUUID(), operationId = randomUUID();
    transaction(db, () => lifecycle.admit('maya', { extensionId, operationId, hash: sharedStudioCreationHash(operationId), name: 'Route' }, permit));
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '10',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    let wireFailure, calls = 0, exactContext;
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler, config,
      async fetchImpl(_url, { body }) {
        try {
          const wire = JSON.parse(body), tool = wire.tools.find(tool => tool.name === 'offer_proposal');
           const user = (wire.input ?? wire.messages).at(-1);
           const part = openai ? user : user.content[0];
           const result = ['function_call_output', 'tool_result'].includes(part.type)
             && JSON.parse(openai ? part.output : part.content);
           if (result) {
             assert.equal(result.ok, true);
             assert.deepEqual(result.result.items.map(item => item.id), [referenceId]);
           }
           const { currentContext: ctx, currentUserMessage } = result ? exactContext : JSON.parse(openai ? user.content : part.text);
           const lowerExact = currentUserMessage === exactCreateRequest('TaskCompleted') && !ctx.currentDraft.revisionId;
           if (lowerExact && !result) {
             exactContext = { currentContext: ctx, currentUserMessage };
             const find = wire.tools.find(item => item.name === 'find_personal_tasks');
             const args = { projectId: destination, query: referenceTitle, after: '' };
             const id = `find-exact-${++calls}`;
             assert.equal(ajv.compile(find.parameters ?? find.input_schema)(args), true);
             return Response.json({ usage: { input_tokens: 20, output_tokens: 4 }, ...(openai
               ? { status: 'completed', output: [{ type: 'function_call', call_id: id, name: find.name, arguments: JSON.stringify(args) }] }
               : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: find.name, input: args }] }) });
           }
          const owned = currentUserMessage.startsWith('Owned ');
          const ownedHook = ['TaskCreated', 'TaskCompleted'].find(hook => currentUserMessage.startsWith(ownedLookupUpdateRequest(hook)));
          const exactHook = ['TaskCreated', 'TaskCompleted', 'TaskBeforeCreate'].find(hook => currentUserMessage === exactReadRequest(hook));
           const createHook = ['TaskCreated', 'TaskCompleted'].find(hook => currentUserMessage === exactCreateRequest(hook));
            if (createHook && ctx.currentDraft.revisionId) {
             assert.deepEqual(ctx.savedActionReferences, [{ hook: createHook, capability: 'tasks.create',
               parameter: 'projectId', type: 'ProjectId', source: 'literal', value: destination }]);
           }
          const lookupUpdateHook = ['TaskCreated', 'TaskCompleted'].find(hook => currentUserMessage === exactLookupUpdateRequest(hook));
          const completedUpdate = [completedUpdateRequest(), `Personal: ${completedUpdateRequest()}`].includes(currentUserMessage);
          const personalScope = owned || ownedHook || exactHook || createHook || lookupUpdateHook || currentUserMessage.startsWith('Personal: ');
          assert.equal(wire.tools.some(tool => tool.name === 'discover_projects'), !!personalScope);
          assert.equal(wire.tools.some(tool => tool.name === 'find_personal_tasks'), !!personalScope);
          const wrongLookup = currentUserMessage === 'Owned foreign lookup', wrongDestination = currentUserMessage === 'Owned Team destination';
          const updateLookup = currentUserMessage.endsWith('Foreign lookup.') ? foreign
            : currentUserMessage.endsWith('Team lookup.') ? projectId : destination;
          const reference = { id: referenceId, title: referenceTitle, projectId: destination };
           const args = studioOffer(lookupUpdateHook ? exactLookupUpdateOffer(source, destination, ctx.exactTaskLookupUpdateModels[lookupUpdateHook], lookupUpdateHook, reference)
            : createHook ? exactCreateOffer(ctx.exactTaskCreateModels[createHook], createHook, source, destination, reference, destination)
            : exactHook ? exactReadOffer(source, reference,
            exactHook === 'TaskBeforeCreate' ? ctx.ownedBeforeCreateModel : ctx.exactTaskUpdateModels[exactHook], exactHook, destination)
            : ownedHook ? ownedLookupUpdateOffer(source, updateLookup, ctx.ownedProjectUpdateModels[ownedHook], ownedHook)
            : owned ? ownedProjectOffer(ctx.ownedProjectModels.TaskCompleted, 'TaskCompleted', source,
            wrongDestination ? projectId : destination, wrongLookup ? foreign : destination)
            : currentUserMessage === 'Before save'
             ? composedOffer(beforeCreateOffer(ctx.beforeCreateModel, projectId), projectId)
             : currentUserMessage === createdUpdateRequest ? createdUpdateOffer(projectId, ctx.createdModel)
             : completedUpdate ? sourceUpdateOffer(personalScope ? source : projectId, ctx.completionUpdateModel, 'TaskCompleted')
             : teamGateOffer(projectId, { TaskBeforeCreate: ctx.beforeCreateModel, TaskBeforeComplete: ctx.beforeCompleteModel,
                 TaskCreated: ctx.createdModel, TaskCompleted: ctx.model }, currentUserMessage === 'Linked gate'));
            if (lowerExact) {
              for (const { args: entries } of args.bindings[createHook].steps) {
                for (const { value } of entries ?? []) {
                  if (value.type === 'TaskId') value.type = 'String';
                  if (value.type === 'ProjectId') value.type = null;
                }
              }
            }
           if (createHook && ctx.currentDraft.revisionId) {
             const binding = args.bindings[createHook];
             binding.domain = { retain: 'saved' };
             const write = binding.steps.at(-1);
             write.args.find(arg => arg.name === 'projectId').value = { retain: 'saved' };
             write.args.find(arg => arg.name === 'title').value.literal = 'Review the revised labels';
             for (const row of args.cases[createHook]) if (row.expect) row.expect.title = 'Review the revised labels';
           }
           assert.equal(tool.strict, true);
           if (!personalScope) args.orderedSequence = null;
           const validate = ajv.compile(tool.parameters ?? tool.input_schema);
           assert.equal(validate(studioWire(wire.tools, args)), true, `${provider}: ${ajv.errorsText(validate.errors)}`);
          const hook = lookupUpdateHook ?? createHook ?? exactHook ?? ownedHook ?? (owned || completedUpdate ? 'TaskCompleted' : currentUserMessage === 'Before save' ? 'TaskBeforeCreate'
            : currentUserMessage === createdUpdateRequest ? 'TaskCreated' : 'TaskBeforeComplete');
          const wrong = structuredClone(args);
          if (owned) {
            assert.ok(ctx.beforeCreateProjects.some(p => p.id === destination));
            assert.ok(ctx.beforeCreateProjects.every(p => p.id !== foreign && p.id !== projectId));
            delete wrong.cases[hook][0].expect.project;
          } else if (!personalScope) {
            assert.equal(ctx.ownedProjectModels, undefined);
            assert.equal(ctx.ownedProjectUpdateModels, undefined);
            assert.equal(ctx.ownedBeforeCreateModel, undefined);
            assert.equal(ctx.exactTaskUpdateModels, undefined);
            assert.equal(ctx.exactTaskCreateModels, undefined);
            assert.equal(ctx.exactTaskLookupUpdateModels, undefined);
          }
          if (exactHook || createHook || lookupUpdateHook) delete wrong.cases[hook][0].referenceTasks[0].dueAt;
           else if (hook === 'TaskCreated' || completedUpdate || ownedHook) delete wrong.cases[hook][0].expect.sourceAfter.dueAt;
          else if (hook === 'TaskBeforeCreate') delete wrong.cases[hook][0].openTitles;
          else if (!owned) wrong.cases[hook][0].openTitles = [];
           assert.equal(validate(studioWire(wire.tools, wrong)), false, `${provider}: invalid ${hook} example`);
          calls++;
          const name = tool.name, id = `offer-${calls}`;
          return Response.json({ usage: { input_tokens: 20, output_tokens: 4 }, ...(openai
             ? { status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(studioWire(wire.tools, args)) }] }
             : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: studioWire(wire.tools, args) }] }) });
        } catch (error) { wireFailure = error; throw error; }
      } });
    try {
      const api = service.sharedCompletion, target = `TEAM:${projectId}`;
      for (const [expectedVersion, [text, hooks]] of [
        ['Field gate', ['TaskBeforeComplete']],
        ['Linked gate', ['TaskCreated', 'TaskBeforeComplete']],
        ['Before save', ['TaskBeforeCreate']],
         [createdUpdateRequest, ['TaskCreated']],
         [completedUpdateRequest(), ['TaskCompleted']],
      ].entries()) {
        await api.turn('maya', target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text }, lease);
         const { conversation } = await api.wait('maya', target, lease);
         if (wireFailure) throw wireFailure;
         if (text === 'Linked gate') {
           assert.equal(conversation.offer, null);
           assert.equal(conversation.canConfirm, false);
           assert.match(conversation.messages.at(-1).text, /could not verify these ordered examples/);
           continue;
         }
         assert.equal(conversation.canConfirm, true, JSON.stringify(conversation.messages.at(-1)));
         assert.deepEqual(conversation.offer.stageHooks, hooks);
         if (text === completedUpdateRequest()) assert.equal(conversation.offer.stages[0].completedUpdate, true);
      }
      const personal = `PERSONAL:${extensionId}`;
      for (const [expectedVersion, text] of ['Owned create', 'Owned foreign lookup', 'Owned Team destination', `Personal: ${completedUpdateRequest()}`,
        ownedLookupUpdateRequest('TaskCreated'), ownedLookupUpdateRequest('TaskCompleted'),
        `${ownedLookupUpdateRequest('TaskCreated')} Foreign lookup.`, `${ownedLookupUpdateRequest('TaskCompleted')} Team lookup.`].entries()) {
        await api.turn('maya', personal, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text }, lease);
        const { conversation } = await api.wait('maya', personal, lease);
        if (wireFailure) throw wireFailure;
        assert.equal(conversation.canConfirm, expectedVersion === 0 || expectedVersion >= 3 && expectedVersion <= 5, JSON.stringify(conversation.messages.at(-1)));
        if (expectedVersion === 0) {
          assert.deepEqual(conversation.offer.stageHooks, ['TaskCompleted']);
          assert.deepEqual(conversation.offer.stages[0].destination, { name: 'Accounts', ref: destination });
        } else if (expectedVersion === 3) {
           assert.deepEqual(conversation.offer.stageHooks, ['TaskCompleted']);
          assert.equal(conversation.offer.stages[0].completedUpdate, true);
        } else if (expectedVersion === 4 || expectedVersion === 5) {
          assert.deepEqual(conversation.offer.stageHooks, [expectedVersion === 4 ? 'TaskCreated' : 'TaskCompleted']);
          assert.deepEqual(conversation.offer.stages[0].conditions.find(c => c.field === 'openMatch').lookupProject,
            { name: 'Accounts', ref: destination });
         } else {
          assert.equal(conversation.offer, null);
          assert.doesNotMatch(JSON.stringify(conversation), new RegExp(`${foreign}|${projectId}`));
        }
      }
      for (const [request, hook] of [[exactReadRequest, 'TaskCreated'], [exactReadRequest, 'TaskCompleted'], [exactReadRequest, 'TaskBeforeCreate'],
        [exactCreateRequest, 'TaskCreated'], [exactCreateRequest, 'TaskCompleted'],
        [exactLookupUpdateRequest, 'TaskCreated'], [exactLookupUpdateRequest, 'TaskCompleted']]) {
        const exactId = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${exactId}`;
        transaction(db, () => lifecycle.admit('maya', { extensionId: exactId, operationId, hash: sharedStudioCreationHash(operationId), name: 'Exact' }, permit));
        await api.turn('maya', target, { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: request(hook) }, lease);
        const { conversation } = await api.wait('maya', target, lease);
        if (wireFailure) throw wireFailure;
        assert.equal(conversation.canConfirm, true, JSON.stringify(conversation.messages.at(-1)));
        const stage = conversation.offer.stages[0];
        assert.deepEqual(conversation.offer.stageHooks, [hook]);
        assert.equal((stage.guard ?? stage).conditions.find(c => c.taskId)?.taskId, referenceId);
         if (request === exactCreateRequest) assert.equal(stage.destination.ref, destination);
         if (request === exactCreateRequest && hook === 'TaskCompleted') {
           const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
             expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease);
           assert.equal(checked.confirmation.eligible, true);
           await api.turn('maya', target, { operationId: randomUUID(), expectedVersion: checked.version,
             expectedDraftVersion: checked.confirmation.draftVersion, text: request(hook) }, lease);
           const { conversation: revised } = await api.wait('maya', target, lease);
            if (wireFailure) throw wireFailure;
            assert.equal(revised.canConfirm, true);
            const { conversation: revisedCheck } = await api.confirm('maya', target, { runId: revised.runId,
              expectedVersion: revised.version, offerDigest: revised.offer.digest }, lease);
            const receipt = revisedCheck.confirmation;
            assert.equal(receipt.eligible, true);
            const original = lifecycle.taskBundleSource('maya', checked.confirmation.revisionId, exactId).bindings[hook];
            const next = lifecycle.taskBundleSource('maya', receipt.revisionId, exactId).bindings[hook];
            assert.notEqual(receipt.revisionId, checked.confirmation.revisionId);
            assert.deepEqual(next.host.pins.modelRef, original.host.pins.modelRef);
            assert.deepEqual(next.write.args.projectId, original.write.args.projectId);
         }
        if (request === exactLookupUpdateRequest) {
          assert.equal(stage.conditions.find(c => c.field === 'noOpenMatch').lookupProject.ref, destination);
          assert.equal(stage.sourcePriority, 'high');
          assert.equal(stage.title, null);
        }
      }
        assert.equal(calls, 22);
      assert.equal(capability.state('maya', projectId).draftVersion, 0);
    } finally { await service.close(); }
  }
  t.diagnostic('Both strict adapters confirmed a Personal rule with plain TaskId and ProjectId operands from exact discovery; retained revision operands stayed fixed.');
});

test('Personal Studio pages owned projects before resolving a duplicate name through both strict wrappers', async t => {
  const db = openData(':memory:'), compiler = createCompiler();
  const lifecycle = createLifecycle(db, { compiler }), tasks = taskService(db), actor = 'maya';
  t.after(() => db.close());
  const make = (owner, name, createdAt, mode = 'PERSONAL') => {
    const { id } = tasks.createProject(owner, { name, mode });
    db.prepare('UPDATE projects SET created_at=? WHERE id=?').run(createdAt, id);
    return id;
  };
  const source = make(actor, 'Source', '2070-01-03T00:00:00.000Z');
  const first = make(actor, 'Accounts', '2070-01-02T00:00:00.000Z');
  for (let i = 0; i < 18; i++) make(actor, `Filler ${i}`, '2070-01-01T00:00:00.000Z');
  const destination = make(actor, 'Accounts', '2069-12-31T00:00:00.000Z');
  const foreign = make('leo', 'Accounts', '2070-01-04T00:00:00.000Z');
  const team = make(actor, 'Accounts', '2070-01-04T00:00:00.000Z', 'TEAM');
  const question = 'Two Personal projects are named Accounts. Which one should receive the follow-up?';
  const reference = await tasks.createTask(actor, { projectId: destination, title: 'Travel receipt', notes: 'Private witness text' },
    { operationId: randomUUID() });
  for (const provider of ['openai', 'anthropic']) {
    const openai = provider === 'openai', ajv = new Ajv();
    const extensionId = randomUUID(), operationId = randomUUID(), target = `PERSONAL:${extensionId}`;
    transaction(db, () => lifecycle.admit(actor, { extensionId, operationId, hash: sharedStudioCreationHash(operationId), name: 'Route' }, permit));
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '10',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    let wireFailure, context, requestText, calls = 0, taskPages = 0;
    const service = createAuthoringService({ db, lifecycle, sharedCompletionCompiler: compiler, config,
      async fetchImpl(_url, { body }) {
        try {
          const wire = JSON.parse(body), last = (wire.input ?? wire.messages).at(-1);
          const part = openai ? last : last.content[0];
          let name, args;
          if (part.type === 'function_call_output' || part.type === 'tool_result') {
            const { ok, result } = JSON.parse(part.output ?? part.content);
            assert.equal(ok, true);
            if (requestText === 'Find the exact receipt.') {
              taskPages++;
              if (taskPages === 1) {
                assert.equal(result.available, true);
                assert.deepEqual(result.items.map(task => task.id), [reference.id]);
                assert.doesNotMatch(JSON.stringify(result), /Private witness text|notesExcerpt/);
              } else {
                assert.deepEqual(result, { available: false, unavailableReason: 'TASKS_UNAVAILABLE' });
              }
              name = taskPages === 3 ? 'ask_clarification' : 'find_personal_tasks';
              args = taskPages === 3 ? { question: 'Which authorized task should I use?' }
                : { projectId: taskPages === 1 ? foreign : team, query: '', after: '' };
            } else {
            assert.equal(result.next, null);
            const projects = [...context.beforeCreateProjects, ...result.projects];
            assert.deepEqual(projects.filter(p => p.name === 'Accounts').map(p => p.id), [first, destination]);
            assert.ok(projects.every(p => p.id !== foreign && p.id !== team));
            if (requestText === 'Send the follow-up to Accounts.') {
              name = 'ask_clarification';
              args = { question };
            } else {
              name = 'offer_proposal';
              const chosen = projects.find(p => p.id === requestText);
              assert.equal(chosen.id, destination);
               args = studioOffer(ownedProjectOffer(context.ownedProjectModels.TaskCompleted, 'TaskCompleted', source, chosen.id));
            }
            }
          } else {
            const input = JSON.parse(openai ? last.content : part.text);
            context = input.currentContext;
            requestText = input.currentUserMessage;
            assert.equal(context.beforeCreateProjects.length, 20);
            assert.ok(context.beforeCreateProjects.some(p => p.id === first));
            assert.ok(context.beforeCreateProjects.every(p => ![destination, foreign, team].includes(p.id)));
            assert.equal(typeof context.beforeCreateProjectsNext, 'string');
            assert.match(wire.instructions ?? wire.system, /A partial list cannot show that a name is missing or unique/);
            name = requestText === 'Find the exact receipt.' ? 'find_personal_tasks' : 'discover_projects';
            args = name === 'discover_projects' ? { before: context.beforeCreateProjectsNext }
              : { projectId: destination, query: 'Travel receipt', after: '' };
          }
          const tool = wire.tools.find(tool => tool.name === name);
          assert.equal(tool.strict, true);
          const validate = ajv.compile(tool.parameters ?? tool.input_schema);
          assert.equal(validate(args), true, ajv.errorsText(validate.errors));
          const id = `call-${++calls}`;
          return Response.json({ usage: { input_tokens: 20, output_tokens: 4 }, ...(openai
            ? { status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }] }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: args }] }) });
        } catch (error) { wireFailure = error; throw error; }
      } });
    try {
      const api = service.sharedCompletion;
      for (const [expectedVersion, text] of ['Send the follow-up to Accounts.', destination, 'Find the exact receipt.'].entries()) {
        await api.turn(actor, target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text }, lease);
        const { conversation } = await api.wait(actor, target, lease);
        if (wireFailure) throw wireFailure;
        assert.equal(conversation.canConfirm, expectedVersion === 1);
        if (expectedVersion === 0) assert.equal(conversation.messages.at(-1).text, question);
        else if (expectedVersion === 1) assert.deepEqual(conversation.offer.stages[0].destination, { name: 'Accounts', ref: destination });
      }
      assert.equal(calls, 8);
      assert.equal(taskPages, 3);
      assert.equal(lifecycle.state(actor, extensionId).draftVersion, 0);
    } finally { await service.close(); }
  }
});

test('Shared Studio sends the same title matching limits to both scopes and saves only a clarification', async t => {
  const question = 'Daymark matches full task titles exactly. Which exact title or other supported condition should I use?';
  for (const scope of ['PERSONAL', 'TEAM']) {
    const f = setup(t, scope, ({ input, instructions }) => {
      assert.equal(JSON.parse(input).hostContext.target.scope, scope);
      assert.match(instructions, /compare the full title for exact, case-sensitive equality/);
      assert.match(instructions, /Prefix, substring, and pattern matching are unsupported\./);
      assert.match(instructions, /Wait for explicit agreement before offering a narrower or different condition\./);
      const scenarioGuidance = /cases\.TaskCompleted\.situations/;
      if (scope === 'PERSONAL') assert.match(instructions, scenarioGuidance);
      else assert.doesNotMatch(instructions, scenarioGuidance);
      return { text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2,
        calls: [{ id: 'clarify-title', name: 'ask_clarification', arguments: { question } }] };
    });
    const snapshot = () => ['tasks', 'extensions', 'extension_revisions', 'extension_approvals', 'extension_selections',
      'team_drafts', 'team_revisions', 'team_approvals', 'team_selections']
      .map(table => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot(), api = f.service().sharedCompletion;
    await api.turn('maya', f.target, { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0,
      text: 'Create a follow-up when a completed task title contains “shipment”.' }, lease);
    const { conversation } = await api.wait('maya', f.target, lease);
    assert.equal(conversation.status, 'AWAITING_USER');
    assert.equal(conversation.messages.at(-1).text, question);
    assert.equal(conversation.offer, null);
    assert.equal(conversation.canConfirm, false);
    assert.equal(conversation.confirmation, null);
    assert.equal(api.review('maya', f.target, lease).token, null);
    assert.deepEqual(f.counters(), { called: 1, compiled: 0 });
    assert.deepEqual(snapshot(), before);
  }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: repairs OR witnesses or a safe compiler diagnostic before offering`, async t => {
  const hook = scope === 'TEAM' ? 'TaskCreated' : 'TaskCompleted';
   const bindingPath = issueTeamCoreBusiness ? `/hooks/${hook}/binding` : `/bindings/${hook}`;
   const issue = scope === 'TEAM' ? { code: 'CAPABILITY_UNKNOWN', path: `${bindingPath}/steps/0/call` }
    : { code: 'OR_WITNESSES_REQUIRED', path: '/cases/TaskCompleted' };
  let correct, wrong = false;
  const f = setup(t, scope, ({ input, instructions, toolResult, tools }) => {
    const reply = argumentsForOffer => ({ text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2,
        calls: [{ id: toolResult ? 'repair' : 'offer', name: 'offer_proposal',
           arguments: studioWire(tools, argumentsForOffer) }] });
    if (toolResult) {
      const { diagnostics, remainingAttempts, saved, next } = JSON.parse(toolResult.output);
      assert.deepEqual({ diagnostics, remainingAttempts, saved }, { diagnostics: [issue], remainingAttempts: 1, saved: false });
      assert.deepEqual(tools.map(tool => tool.name), ['offer_proposal']);
      assert.doesNotMatch(toolResult.output, /privateUnknown|private-synthetic-title|private-unrelated-tag|Check stock/);
      if (scope === 'PERSONAL') {
        assert.match(next, /Condition 1 \(tag\).*Apply example 1 and skip example 3 differ in unrelated facts: title\./);
        assert.match(next, /Condition 2 \(priority\).*Apply example 2 and skip example 3 differ in unrelated facts: tags\./);
      }
      assert.equal(f.service().sharedCompletion.review('maya', f.target, lease).draftVersion, 0);
      return reply(correct);
    }
    const { currentContext: ctx } = JSON.parse(input);
    if (scope === 'TEAM') {
      const created = teamGateOffer(f.projectId, { TaskBeforeCreate: ctx.beforeCreateModel, TaskBeforeComplete: ctx.beforeCompleteModel,
        TaskCreated: ctx.createdModel, TaskCompleted: ctx.model }, true);
      created.bindings.TaskBeforeComplete = created.cases.TaskBeforeComplete = null;
      correct = studioOffer(created);
      correct.orderedSequence = null;
      const invalid = structuredClone(correct);
      invalid.bindings[hook].steps[0].call = 'tasks.privateUnknown';
      return reply(invalid);
    }
    const { domain, fingerprint } = ctx.model;
    const source = { language: 'keir/3', name: 'stock-followup', entrypoint: hook, domain: { ...domain, fingerprint },
      steps: [
        { id: 'task', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
        { id: 'applies', let: cel('"stock" in task.tags || task.priority == "low"') },
        { id: 'followup', call: 'tasks.create', when: 'applies', args: { projectId: cel('task.projectId'), title: { literal: 'Check stock' } } },
      ], return: { record: { status: cel('applies ? "CREATED" : "NO_OP"') } } };
    const expect = { title: 'Check stock', dueAt: null, linked: false, assigneeId: null, project: 'SAME_PROJECT',
      notes: '', tags: [], priority: 'normal' };
    const skip = { title: 'Inspect stock', tags: [], priority: 'normal', openTitles: [], occurredAt, expect: null };
    correct = studioOffer(composedOffer({
      bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCreated: null, [hook]: JSON.stringify(source) },
      cases: [{ ...skip, tags: ['stock'], expect }, { ...skip, priority: 'low', expect }, skip],
    }, f.projectId));
    const first = structuredClone(correct);
    if (wrong) first.cases[hook][0].expect.title = 'Wrong expected title';
    else {
      assert.match(instructions, /Vary only the condition under test; keep every unrelated fact fixed\./);
      first.cases[hook][0].title = 'private-synthetic-title';
      first.cases[hook][1].tags = ['private-unrelated-tag'];
    }
    return reply(first);
  });
  const api = () => f.service().sharedCompletion;
  async function send(expectedVersion, expectedDraftVersion) {
    await api().turn('maya', f.target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion, text: 'Prepare a follow-up.' }, lease);
    const { conversation } = await api().wait('maya', f.target, lease);
    f.assertProvider();
    assert.equal(conversation.canConfirm, true, JSON.stringify(conversation));
    return conversation;
  }
  const confirm = async c => (await api().confirm('maya', f.target, {
    runId: c.runId, expectedVersion: c.version, offerDigest: c.offer.digest,
  }, lease)).conversation.confirmation;
  const offered = await send(0, 0);
  assert.equal(f.counters().called, 2);
  assert.equal(JSON.parse(f.db.prepare('SELECT state FROM authoring_conversations WHERE run_id=?').get(offered.runId).state).offerDiagnostic, undefined);
  assert.doesNotMatch(JSON.stringify(offered), /CAPABILITY_UNKNOWN|OR_WITNESSES_REQUIRED|privateUnknown|private-synthetic-title|unrelated facts/);
  const checked = await confirm(offered);
  assert.equal(checked.passed, true);
  assert.equal(checked.eligible, true);
  await api().decide('maya', f.target, lease, 'approve', api().review('maya', f.target, lease).token);
  await f.restart();
  const review = api().review('maya', f.target, lease);
  assert.equal(review.approved, true);
  assert.equal(review.eligible, true);
  assert.equal(review.on, false);
  assert.equal(f.counters().called, 2);
  if (scope === 'PERSONAL') {
    wrong = true;
    const failed = await confirm(await send(offered.version, checked.draftVersion));
    assert.equal(failed.passed, false);
    assert.equal(failed.eligible, false);
    assert.equal(api().review('maya', f.target, lease).token, null);
    assert.equal(f.counters().called, 3);
  }
});

test('Personal compact grouped OR matches full offers and still requires each independent witness', async t => {
  const hook = 'TaskCompleted', followUp = 'Check stock', title = 'Inspect stock';
  let mode = 'full', fullCases, compactBytes, fullBytes;
  const f = setup(t, 'PERSONAL', ({ input, continuation, toolResult, tools }) => {
    const { model } = JSON.parse(toolResult ? continuation : input).currentContext;
    const source = { language: 'keir/3', name: 'grouped-stock-followup', entrypoint: hook, domain: { ...model.domain, fingerprint: model.fingerprint },
      steps: [
        { id: 'task', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
        { id: 'applies', let: cel(`("stock" in task.tags || task.priority == "low") && task.title == "${title}"`) },
        { id: 'followup', call: 'tasks.create', when: 'applies', args: { projectId: cel('task.projectId'), title: { literal: followUp } } },
      ], return: { record: { status: cel('applies ? "CREATED" : "NO_OP"') } } };
    const expect = { title: followUp, dueAt: null, linked: false, assigneeId: null, project: 'SAME_PROJECT',
      notes: '', tags: [], priority: 'normal' };
    const skip = { title, tags: [], priority: 'normal', openTitles: [], occurredAt, expect: null };
    const offer = studioOffer(composedOffer({
      bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCreated: null, [hook]: JSON.stringify(source) },
      cases: [skip, { ...skip, tags: ['stock'], expect }, { ...skip, priority: 'low', expect },
        { ...skip, tags: ['stock'], title: `${title} later` }],
    }, f.projectId));
    if (mode === 'large') {
      const openTitles = Array.from({ length: 8 }, (_, i) => `${i}${'界'.repeat(119)}`);
      offer.cases[hook] = Array.from({ length: 12 }, (_, i) => ({ ...offer.cases[hook][i % 4], openTitles }));
    }
    fullCases = offer.cases[hook];
    const compact = compactCases(fullCases);
    compactBytes = Buffer.byteLength(JSON.stringify(compact));
    fullBytes = Buffer.byteLength(JSON.stringify(fullCases));
    if (mode !== 'full') {
      offer.cases[hook] = compact;
      if (mode === 'omit') compact.rows.splice(2, 1);
      if (mode === 'wrong') compact.rows[1].expect = { ...expect, title: 'Wrong expected title' };
      if (mode === 'duplicate') compact.rows[1].changes.push({ field: 'tags', value: [] });
    }
    const validate = new Ajv().compile(tools.find(tool => tool.name === 'offer_proposal').parameters);
    assert.ok(validate(offer), JSON.stringify(validate.errors));
    if (toolResult) assert.equal(JSON.parse(toolResult.output).remainingAttempts, 1);
    return { text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2, continuation: input ?? continuation,
      calls: [{ id: toolResult ? 'repair' : 'offer', name: 'offer_proposal', arguments: offer }] };
  });
  const api = f.service().sharedCompletion;
  let expectedVersion = 0, expectedDraftVersion = 0;
  const send = async nextMode => {
    mode = nextMode;
    await api.turn('maya', f.target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion, text: 'Prepare the grouped stock rule.' }, lease);
    const { conversation } = await api.wait('maya', f.target, lease);
    expectedVersion = conversation.version;
    f.assertProvider();
    return conversation;
  };
  const savedOffer = runId => JSON.parse(f.db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(runId).view).proposal.offer;
  const confirm = async ({ runId, version, offer }) => (await api.confirm('maya', f.target,
    { runId, expectedVersion: version, offerDigest: offer.digest }, lease)).conversation.confirmation;
  const full = await send('full');
  const fullOffer = savedOffer(full.runId);
  const compact = await send('compact');
  assert.ok(full.canConfirm && compact.canConfirm);
  assert.ok(compactBytes < fullBytes, `${compactBytes} compact bytes versus ${fullBytes} full`);
  t.diagnostic(`${compactBytes} compact bytes vs ${fullBytes} full for the grouped OR cases`);
  assert.deepEqual(savedOffer(compact.runId), fullOffer);
  assert.deepEqual(savedOffer(compact.runId).cases[hook], fullCases.map((row, i) => ({ ...row, id: `example-${i + 1}` })));
  for (const [variant, code, path] of [
    ['omit', 'OR_WITNESSES_REQUIRED', `/cases/${hook}`],
    ['duplicate', 'DUPLICATE_NAME', `/cases/${hook}/rows/1/changes`],
    ['large', 'INVALID_HOOK_EXAMPLES', '/cases'],
  ]) {
    const blocked = await send(variant);
    assert.equal(blocked.canConfirm, false);
    assert.deepEqual(JSON.parse(f.db.prepare('SELECT state FROM authoring_conversations WHERE run_id=?').get(blocked.runId).state).offerDiagnostic,
      { code, path });
    assert.equal(api.review('maya', f.target, lease).draftVersion, 0);
  }
  const wrong = await confirm(await send('wrong'));
  assert.equal(wrong.passed, false);
  assert.equal(wrong.eligible, false);
  expectedDraftVersion = wrong.draftVersion;
  const checked = await confirm(await send('compact'));
  assert.equal(checked.passed, true);
  assert.equal(checked.eligible, true);
  for (const action of ['approve', 'activate']) await api.decide('maya', f.target, lease, action, api.review('maya', f.target, lease).token);
  for (const [facts, branch] of [
    [{ tags: ['stock'] }, 'CREATED'],
    [{ priority: 'low' }, 'CREATED'],
    [{ tags: ['stocks'] }, 'NO_OP'],
    [{ tags: ['stock'], title: `${title} later` }, 'NO_OP'],
  ]) {
    const task = await f.tasks.createTask('maya', { title, projectId: f.projectId, ...facts }, { operationId: randomUUID() });
    await f.tasks.completeTask('maya', task.id);
    assert.equal(await f.shared.run(f.event(task).id), true);
    const outcome = f.shared.reaction('maya', task.id);
    assert.equal(outcome.outcome.result.status, branch);
    if (branch === 'CREATED') assert.equal(f.tasks.getTask('maya', outcome.receipt.value.id).title, followUp);
  }
});

test('Personal business situations generate fixed native cases and preserve outcomes through program repair', async t => {
  const hook = 'TaskCompleted', path = `/bindings/${hook}`;
  let mode, dropped;
  const f = setup(t, 'PERSONAL', async ({ input, continuation, toolResult, tools, instructions }) => {
    const { model } = JSON.parse(toolResult ? continuation : input).currentContext;
    const variant = mode === 'repair' || mode === 'relabel' ? toolResult ? 'either' : 'dropped' : mode;
    const { wire, source } = personalCompletionScenarios(model, variant);
    if (variant === 'dropped') dropped = JSON.stringify(source);
    const situations = wire.cases[hook].situations;
    if (mode === 'ambiguous') situations.splice(1, 1);
    if (mode === 'conflict') situations.push({ ...situations[1], expect: null });
    if (mode === 'omitted-priority' || mode === 'irrelevant-priority') {
      wire.bindings[hook].steps[1].let = cel('"shift-change" in task.tags || task.priority == "high"');
      for (const situation of situations) {
        const due = situation.facts[1];
        situation.facts[1] = { field: 'priority', value: 'high', matches: !due.matches };
      }
      situations.push({ facts: [situations[2].facts[0]], expect: null,
        irrelevant: mode === 'irrelevant-priority' ? ['priority'] : [] });
    }
    if (mode === 'invalid') situations[1].facts[0].value = ' Not a normalized tag ';
    if (mode === 'unsupported') {
      // The completion status is a fixed hook fact, not a variable this slice sets up.
      wire.bindings[hook].steps[1].let = cel('task.status == "COMPLETED"');
    }
    if (mode === 'relabel' && toolResult) situations[1].expect = null;
    if (toolResult) {
      const result = JSON.parse(toolResult.output);
      assert.deepEqual(result.diagnostics, [{ code: 'BUSINESS_OUTCOME_MISMATCH', path }]);
      assert.equal(result.remainingAttempts, 1);
      assert.match(result.next, /Correct the program without changing/);
    } else {
      const tool = tools.find(tool => tool.name === 'offer_proposal');
      const validate = new Ajv().compile(tool.parameters);
      assert.ok(validate(wire), JSON.stringify(validate.errors));
      const extra = structuredClone(wire);
      extra.cases[hook].situations[0].facts[0].projectId = f.projectId;
      assert.equal(validate(extra), false);
      const misplaced = structuredClone(wire);
      misplaced.cases.TaskCreated = misplaced.cases[hook];
      assert.equal(validate(misplaced), false);
      for (const name of mode === 'either' ? ['openai', 'anthropic'] : []) {
        const config = readAuthoringConfig({ KEIR_AI_PROVIDER: name, KEIR_AI_MAX_USD: '20',
          KEIR_AI_MODEL: name === 'openai' ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
        const provider = createAuthoringProvider(config, { fetchImpl(_url, { body }) {
          const tool = JSON.parse(body).tools.find(item => item.name === 'offer_proposal');
          const validateWire = new Ajv().compile(tool.parameters ?? tool.input_schema);
          assert.equal(tool.strict, true);
          assert.equal(validateWire(wire), true);
          assert.equal(validateWire(extra), false);
          const usage = { input_tokens: 30, output_tokens: 4 };
          return Response.json(name === 'openai'
            ? { status: 'completed', output: [{ type: 'function_call', call_id: 'offer', name: tool.name, arguments: JSON.stringify(wire) }], usage }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'offer', name: tool.name, input: wire }], usage });
        } });
        const reply = await provider.complete({ input, tools, instructions });
        assert.deepEqual(reply.calls, [{ id: 'offer', name: 'offer_proposal', arguments: wire }]);
      }
    }
    return { text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2, continuation: input ?? continuation,
      calls: [{ id: toolResult ? 'repair' : 'offer', name: 'offer_proposal', arguments: wire }] };
  });
  const api = f.service().sharedCompletion;
  let expectedVersion = 0;
  const turn = async next => {
    mode = next;
    const before = f.counters();
    await api.turn('maya', f.target, { operationId: randomUUID(), expectedVersion, expectedDraftVersion: 0, text: 'Prepare the shift handover rule.' }, lease);
    const { conversation } = await api.wait('maya', f.target, lease);
    f.assertProvider();
    expectedVersion = conversation.version;
    return { conversation, compiles: f.counters().compiled - before.compiled, calls: f.counters().called - before.called };
  };
  const offer = () => JSON.parse(f.db.prepare("SELECT view FROM authoring_conversations WHERE status='AWAITING_USER'").get().view).proposal.offer;
  let cases;
  for (const variant of ['either', 'equivalent', 'repair']) {
    const { conversation, compiles, calls } = await turn(variant);
    assert.equal(conversation.canConfirm, true);
    assert.equal(compiles, variant === 'repair' ? 2 : 1);
    assert.equal(calls, variant === 'repair' ? 2 : 1);
    const candidate = offer().cases[hook];
    cases ??= candidate;
    assert.deepEqual(candidate, cases);
  }
  assert.deepEqual(cases.map(row => [row.tags.length > 0, row.sourceDueAt !== null, row.expect !== null]),
    [[false, false, false], [false, true, true], [true, false, true], [true, true, true]]);
  assert.ok(cases.every(row => row.projectId === f.projectId && Object.hasOwn(row, 'sourceDueAt')));
  const wrong = await compileTaskBundle(createCompiler(), 'PERSONAL', 'maya', {
    bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCreated: null, [hook]: dropped },
    cases: { TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCreated: null, [hook]: cases },
  }, permit, undefined, COMPOSED_MANIFEST, TRIGGER_DUE_CHECK);
  const report = await checkTaskBundle(wrong, 'wrong-arm', 'maya', [], permit);
  assert.equal(report.passed, false);
  assert.equal(report.eligible, false);
  assert.deepEqual(report.reports[hook].checks.map(row => row.branch), ['SKIPPED', 'SKIPPED', 'CREATED', 'CREATED']);

  for (const [variant, message] of [
    ['ambiguous', /has a due date.*should Daymark create/], ['conflict', /should Daymark create/],
    ['omitted-priority', /leaves priority open and expects no follow-up where another calls for one.*shift-change.*priority.*should Daymark create/],
    ['irrelevant-priority', /shift-change.*priority.*should Daymark create/],
    ['invalid', /valid task value/], ['unsupported', /cannot set up one of the rule’s checked facts/],
    ['relabel', /could not keep the agreed situations and outcomes/],
  ]) {
    const { conversation, calls } = await turn(variant);
    assert.equal(conversation.offer, null);
    assert.equal(calls, variant === 'relabel' ? 2 : 1);
    assert.match(conversation.messages.at(-1).text, message);
  }
  assert.equal(api.review('maya', f.target, lease).draftVersion, 0);
});

test('Personal business situations expand only bounded native variations for more than three facts', () => {
  const title = 'Open dispatch marker', tags = ['dispatch', 'freight', 'relay'];
  const fields = [...tags.map(value => ({ field: 'tag', value })), { field: 'openTitle', value: title }];
  const effect = { title: 'Check dispatch', dueAt: null, linked: false, assigneeId: null, project: 'SAME_PROJECT',
    notes: '', tags: [], priority: 'normal' };
  const situations = [
    { facts: fields.map(fact => ({ ...fact, matches: false })), irrelevant: [], expect: null },
    ...fields.map(fact => ({ facts: [{ ...fact, matches: true }], irrelevant: ['tag', 'openTitle'], expect: effect })),
  ];
  const rule = { coverage: 'complete', conditions: [...fields.slice(0, 3), { field: 'openMatch', title }],
    action: { capability: 'tasks.create', fields: { projectId: { kind: 'taskField' } } } };
  const { rows } = materializePersonalCompletion({ situations }, rule, 'personal');
  assert.ok(rows.length < 16);
  assert.deepEqual(rows.filter(row => !row.expect).map(row => [row.tags, row.openTitles]), [[[], []]]);
  for (const tag of tags) assert.ok(rows.some(row => row.tags.join() === tag && !row.openTitles.length && row.expect));
  assert.ok(rows.some(row => !row.tags.length && row.openTitles.join() === title && row.expect));
  assert.ok(rows.every(row => row.sourceDueAt === null));
  const contradictory = [...situations, { facts: [{ field: 'priority', value: 'high', matches: true },
    { field: 'priority', value: 'low', matches: true }], irrelevant: ['tag', 'openTitle'], expect: effect }];
  assert.match(materializePersonalCompletion({ situations: contradictory }, rule, 'personal').message, /cannot occur/);
});

test('after-save OR offer and proof both count the open source as an exact lookup match', async t => {
  const hook = 'TaskCreated', title = 'Intake checklist';
  const f = setup(t, 'PERSONAL', ({ input, toolResult }) => {
    assert.equal(toolResult, undefined);
    const { createdModel } = JSON.parse(input).currentContext;
    const offer = sourceUpdateOffer(f.projectId, createdModel, hook);
    const source = JSON.parse(offer.bindings[hook]);
    source.steps.splice(1, 0, { id: 'lookup', call: 'tasks.openMatch',
      args: { projectId: cel('source.projectId'), title: { literal: title } } });
    source.steps[2].let = cel('"intake" in source.tags || lookup.matches || lookup.matches');
    offer.bindings[hook] = JSON.stringify(source);
    const base = { ...offer.cases[hook][2], tags: [] };
    const apply = row => ({ ...row, expect: { sourceAfter: { priority: 'high', dueAt: null, tags: [...row.tags, 'ready'] } } });
    offer.cases[hook] = [
      base,
      apply({ ...base, id: 'tag', tags: ['intake'] }),
      apply({ ...base, id: 'other-open', openTitles: [title] }),
      apply({ ...base, id: 'source-open', title }),
    ];
    return { text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2,
      calls: [{ id: 'offer', name: 'offer_proposal', arguments: studioOffer(offer) }] };
  });
  const api = f.service().sharedCompletion;
  await api.turn('maya', f.target, { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Prepare the intake rule.' }, lease);
  const { conversation } = await api.wait('maya', f.target, lease);
  f.assertProvider();
  assert.equal(conversation.canConfirm, true);
  const checked = await api.confirm('maya', f.target, { runId: conversation.runId, expectedVersion: conversation.version,
    offerDigest: conversation.offer.digest }, lease);
  assert.equal(checked.conversation.confirmation.eligible, true);
  assert.equal(f.counters().called, 1);
});

for (const issuance of [false, true])
test(`Personal grouped owned-project before-save ${issuance ? 'keeps isolated proof and native authority' : 'declines fresh issuance on the reader'}`, async t => {
  const hook = 'TaskBeforeCreate', actor = 'maya', title = 'Receiving paused', tag = 'intake';
  const correction = 'Add a receiving note before saving.';
  const allow = { decision: 'ALLOW', message: '' }, deny = { decision: 'DENY', message: correction };
  const createService = await groupedOwnedAuthoringService(issuance);
  t.diagnostic(createService === createAuthoringService ? 'Using this build’s unmodified authoring service.' : 'Using test-only opposite issuance mode.');
  let model, variant, diagnostic;
  const f = setup(t, 'PERSONAL', ({ input, toolResult }) => {
    if (toolResult) diagnostic = JSON.parse(toolResult.output).diagnostics[0];
    else model = JSON.parse(input).currentContext.ownedBeforeCreateModel;
    const offer = candidate(variant);
    return { text: '', usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2,
      calls: [{ id: toolResult ? 'repair' : 'offer', name: 'offer_proposal', arguments: studioOffer(offer) }] };
  }, createService);
  const index = f.tasks.createProject(actor, { name: 'Receiving index' }).id;
  const other = f.tasks.createProject(actor, { name: 'Other owned index' }).id;
  const foreign = f.tasks.createProject('leo', { name: 'Foreign index' }).id;
  function candidate(kind) {
    const lookup = kind === 'foreign' ? foreign : index;
    const any = `"${tag}" in input.tags ${kind === 'and' ? '&&' : '||'} lookup.matches`;
    const blocked = kind === 'flat' ? 'lookup.matches && !input.hasNotes' : `(${any}) && !input.hasNotes`;
    const source = { language: 'keir/3', entrypoint: hook, name: 'receiving-note', domain: { ...model.domain, fingerprint: model.fingerprint },
      steps: [
        { id: 'lookup', call: 'tasks.openMatch', args: { projectId: { literal: lookup, type: 'ProjectId' }, title: { literal: title } } },
        { id: 'blocked', let: cel(blocked) },
      ],
      return: { record: { decision: cel('blocked ? "DENY" : "ALLOW"'), message: cel(`blocked ? ${JSON.stringify(correction)} : ""`) } } };
    const rows = [
      ['neither', [], false, false, allow],
      ['tag-only', [tag], false, false, deny],
      ['lookup-only', [], true, false, deny],
      ['both', [tag], true, false, deny],
      ['with-notes', [tag], true, true, allow],
    ].filter(([id]) => kind === 'flat' ? ['neither', 'lookup-only'].includes(id) : id !== kind);
    const cases = rows.map(([id, tags, hit, hasNotes, expect]) => ({
      id, projectId: f.projectId, priority: 'normal', tags, hasNotes, hasDueDate: false, expect,
      referenceTasks: [],
      openProjects: [
        { projectId: lookup, titles: [...(hit ? [title] : []), 'Keep this title', 'Another title'] },
        { projectId: other, titles: ['Other title', kind === 'confounded' && id === 'lookup-only' ? title : 'Other checklist'] },
      ],
    }));
    // The tag-only and lookup-only rows must each compare against neither; notes compare against both.
    for (const c of cases) if (['grouped', 'confounded'].includes(kind) && ['tag-only', 'lookup-only', 'with-notes'].includes(c.id)) {
      c.openProjects.reverse();
      for (const project of c.openProjects) project.titles.reverse();
    }
    return { bindings: { TaskBeforeCreate: JSON.stringify(source), TaskCreated: null, TaskBeforeComplete: null, TaskCompleted: null },
      cases: { TaskBeforeCreate: cases, TaskCreated: null, TaskBeforeComplete: null, TaskCompleted: null } };
  }
  const api = f.service().sharedCompletion;
  let version = 0;
  async function offer(kind) {
    variant = kind;
    diagnostic = undefined;
    await api.turn(actor, f.target, { operationId: randomUUID(), expectedVersion: version, expectedDraftVersion: 0,
      text: 'Require a receiving note when this has the intake tag or Receiving paused is open in Receiving index.' }, lease);
    const { conversation } = await api.wait(actor, f.target, lease);
    f.assertProvider();
    version = conversation.version;
    return conversation;
  }
  if (!issuance) {
    const refused = await offer('grouped');
    assert.equal(refused.offer, null);
    assert.equal(refused.canConfirm, false);
    assert.match(refused.messages.at(-1).text, /cannot offer a new before-save rule/);
    assert.equal(f.counters().called, 1);
    assert.equal(diagnostic, undefined);
    assert.equal(api.review(actor, f.target, lease).draftVersion, 0);
    for (const table of ['extension_revisions', 'extension_evidence', 'extension_approvals'])
      assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
    assert.equal(f.lifecycle.bundleSelection(actor)[hook].revisionId, null);
    return;
  }
  for (const kind of ['tag-only', 'lookup-only', 'confounded', 'foreign']) {
    assert.equal((await offer(kind)).canConfirm, false, kind);
    if (kind !== 'foreign') assert.deepEqual(diagnostic, { code: 'BEFORE_SAVE_WITNESSES_REQUIRED', path: `/cases/${hook}` });
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM extension_revisions').get().n, 0);

  const { extensionId } = admitTaskDraft(f.db, f.lifecycle, { owner: actor, name: 'Earlier flat receiving check' });
  const flat = await f.lifecycle.confirmTaskBundle(actor, { extensionId, revisionId: null, draftVersion: 0,
    selections: { [hook]: f.lifecycle.bundleSelection(actor)[hook] }, offer: candidate('flat'), format: COMPOSED_MANIFEST }, permit);
  assert.equal(flat.eligible, true);
  f.lifecycle.approve(actor, { extensionId, ...flat }, permit);
  const storedFlat = () => ['extension_revisions', 'extension_evidence', 'extension_approvals'].map((table, i) =>
    f.db.prepare(`SELECT * FROM ${table} WHERE ${i ? 'revision_id' : 'id'}=?`).all(flat.revisionId));
  const flatBytes = storedFlat();

  const proposal = await offer('grouped');
  assert.equal(proposal.canConfirm, true, JSON.stringify(proposal.messages.at(-1)));
  const beforeSave = proposal.offer.stages[0].guard;
  assert.deepEqual(beforeSave.when.children.map(part => part.op), ['any', undefined]);
  assert.deepEqual(beforeSave.conditions.find(c => c.field === 'openMatch').lookupProject, { ref: index, name: 'Receiving index' });
  const checked = await api.confirm(actor, f.target, { runId: proposal.runId, expectedVersion: version, offerDigest: proposal.offer.digest }, lease);
  const { revisionId, evidenceId, eligible } = checked.conversation.confirmation;
  assert.equal(eligible, true);
  assert.deepEqual(api.review(actor, f.target, lease).behavior.stages[0].guard.when, beforeSave.when);
  const decide = action => api.decide(actor, f.target, lease, action, api.review(actor, f.target, lease).token);
  assert.equal(f.lifecycle.bundleSelection(actor)[hook].revisionId, null);
  await decide('approve');
  assert.equal(f.lifecycle.bundleSelection(actor)[hook].revisionId, null);
  await decide('activate');
  assert.equal(f.lifecycle.bundleSelection(actor)[hook].revisionId, revisionId);
  assert.deepEqual(storedFlat(), flatBytes);
  assert.equal(f.lifecycle.evidence(actor, flat.evidenceId, extensionId).eligible, true);
  assert.equal(f.lifecycle.source(actor, flat.revisionId, extensionId).ruleDescription.guard.when, undefined);

  const bundle = f.lifecycle.taskBundleSource(actor, revisionId, f.extensionId);
  assert.equal(bundle.manifest.harness, GROUPED_OWNED_GUARD_CHECK);
  const submitted = candidate('grouped').cases[hook].map((c, i) => ({ ...c, id: `example-${i + 1}` }));
  assert.deepEqual(bundle.bindings[hook].cases, submitted);
  const report = JSON.parse(f.db.prepare('SELECT payload FROM extension_evidence WHERE id=?').get(evidenceId).payload);
  assert.equal(bundleProofMatches(bundle, revisionId, report), true);
  assert.deepEqual(report.reports[hook].checks.map(c => [c.branch, c.openMatches]), submitted.map((c, i) =>
    [c.expect.decision, [{ projectId: index, title, matches: i >= 2 }]]));
  for (const changed of [{ projectId: other }, { title: title.toLowerCase() }, { matches: false }]) {
    const tampered = structuredClone(report);
    Object.assign(tampered.reports[hook].checks[2].openMatches[0], changed);
    assert.equal(bundleProofMatches(bundle, revisionId, tampered), false);
  }
  for (const kind of ['and', 'tag-only', 'lookup-only', 'confounded']) {
    const mutant = await compileTaskBundle(createCompiler(), 'PERSONAL', actor, candidate(kind), () => {}, undefined,
      COMPOSED_MANIFEST, kind === 'and' ? undefined : GROUPED_OWNED_GUARD_CHECK);
    const result = await checkTaskBundle(mutant, revisionId, actor, [], () => {});
    assert.equal(result.passed, kind !== 'and', kind);
    assert.equal(result.eligible, false, kind);
    if (kind === 'and') assert.deepEqual(result.reports[hook].checks.map(c => c.branch), ['ALLOW', 'ALLOW', 'ALLOW', 'DENY', 'ALLOW']);
  }

  const guard = createTaskCreateGuard({ db: f.db, lifecycle: f.lifecycle, sharedPersonalBinding: f.lifecycle.sharedBeforeCreateBinding,
    commitReserveMs: 100 });
  t.after(() => guard.close());
  const tasks = taskService(f.db, { guard });
  const insert = (projectId, taskTitle, tags = [], notes = '') =>
    tasks.createTask(actor, { projectId, title: taskTitle, tags, notes }, { operationId: randomUUID() });
  const count = () => f.db.prepare('SELECT count(*) n FROM tasks WHERE project_id=?').get(f.projectId).n;
  const owner = f.db.prepare('UPDATE projects SET owner_id=? WHERE id=?');
  const empty = count();
  owner.run('leo', index);
  await assert.rejects(insert(f.projectId, 'Lookup authority withdrawn'), { code: 'CHECK_UNAVAILABLE' });
  assert.equal(count(), empty);
  owner.run(actor, index);
  await insert(other, title);
  await insert(index, title.toLowerCase());
  await insert(f.projectId, 'Neither condition allows save');
  const before = count();
  await assert.rejects(insert(f.projectId, 'Tag only denies save', [tag]), { code: 'RULE_DENIED', message: correction });
  await insert(index, title);
  await assert.rejects(insert(f.projectId, 'Lookup only denies save'), { code: 'RULE_DENIED', message: correction });
  await assert.rejects(insert(f.projectId, 'Both deny save', [tag]), { code: 'RULE_DENIED', message: correction });
  assert.equal(count(), before);
  await insert(f.projectId, 'Notes allow save', [tag], 'Receiving confirmed.');
  assert.equal(count(), before + 1);
  t.diagnostic('Reordered projects and titles qualify for lookup, tag and notes witnesses; saved order is exact. Native ALLOW/DENY/DENY/DENY/ALLOW. Changed decoy, wrong AND, missing witnesses and altered observations rejected.');
});

test('preflight withholds invalid source and does not expose unauthorized teammate identities', async t => {
  const invalid = setup(t, 'PERSONAL'), restricted = setup(t, 'TEAM');
  for (const [f, mode] of [[invalid, 'invalid'], [restricted, 'private-assignee']]) {
    const input = await f.offer(mode);
    const conversation = f.service().sharedCompletion.read('maya', f.target, lease).conversation;
    assert.equal(input.offerDigest, undefined);
    assert.equal(conversation.canConfirm, false);
    assert.doesNotMatch(JSON.stringify(conversation), /"sam"|Sam|Compiler rejects this|TaskCompleted/);
    assert.equal(f.db.prepare('SELECT (SELECT count(*) FROM extension_revisions)+(SELECT count(*) FROM team_revisions) n').get().n, 0);
    assert.equal(f.counters().compiled, mode === 'invalid' ? 2 : 1);
  }
});

test('read-only completion is described as no task change and checks without claiming creation', async t => {
  const f = setup(t, 'PERSONAL'), input = await f.offer('no-effect'), agent = f.service().sharedCompletion;
   const offer = agent.read('maya', f.target, lease).conversation.offer.stages[0];
  assert.equal(offer.title, null);
  assert.equal(offer.readsCompletedTask, true);
  const result = (await agent.confirm('maya', f.target, input, lease)).conversation.confirmation;
  assert.equal(result.status, 'CHECKED');
  assert.equal(result.eligible, true);
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope} NO_OP cannot conceal a guarded read or an unaccounted expression`, async t => {
  for (const mode of ['extra-read', 'read-expression']) {
    const f = setup(t, scope), input = await f.offer(mode), agent = f.service().sharedCompletion;
    const conversation = agent.read('maya', f.target, lease).conversation;
    assert.equal(conversation.offer, null);
    assert.equal(conversation.canConfirm, false);
    assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
    await assert.rejects(agent.confirm('maya', f.target, { ...input, offerDigest: 'sha256:' + '0'.repeat(64) }, lease), { status: 409 });
    assert.equal(f.counters().compiled, 2);
    assert.ok(f.compilerResult().artifact, JSON.stringify(f.compilerResult().diagnostics));
  }
});

test('Confirm does not save if the compiler reply changes the artifact after the offer was reviewed', async t => {
  const f = setup(t, 'TEAM'), input = await f.offer(), agent = f.service().sharedCompletion;
  const row = f.db.prepare("SELECT view FROM authoring_conversations WHERE json_extract(state,'$.targetKey')=?").get(f.target);
  const source = JSON.parse(row.view).proposal.offer.bindings.TaskCompleted.replace('audit-follow-up', 'different-name');
  const wrong = await createCompiler().compile(Buffer.from(source), { definition: sharedCompletionDefinition('TEAM') });
  assert.ok(wrong.artifact);
  f.beforeCompilerReply(() => wrong);
  const result = (await agent.confirm('maya', f.target, input, lease)).conversation.confirmation;
  assert.equal(result.status, 'UNSAVED');
  assert.equal(f.capability.state('maya', f.projectId).draftVersion, 0);
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope} discussion → exact offer → Confirm → separate activation → native effect`, async t => {
  const f = setup(t, scope), team = scope === 'TEAM', actor = team ? 'leo' : 'maya';
  const { db, lifecycle, capability, tasks, shared, projectId, extensionId, target } = f;
  const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const selection = () => team ? capability.state('maya', projectId).selection : lifecycle.state('maya', extensionId).selection;
  const before = selection(), siblings = db.prepare("SELECT * FROM extension_selections WHERE hook_id!='TaskCompleted'").all();
  const input = await f.offer();
  const service = f.service(), api = service.sharedCompletion, conversation = api.read('maya', target, lease).conversation;
  assert.equal(conversation.offer.target, target);
  assert.equal(conversation.confirmation, null);
  assert.deepEqual(conversation.messages.map(row => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(count(team ? 'team_revisions' : 'extension_revisions'), 0);
  assert.deepEqual(f.counters(), { compiled: 1, called: 2 });
  assert.deepEqual(service.allowance(), { estimatedMicros: 4, heldMicros: 0 });
  await assert.rejects(api.confirm('maya', target, { ...input, expectedVersion: 1 }, lease), { status: 409 });
  await assert.rejects(api.confirm('maya', target, { ...input, offerDigest: 'sha256:' + '0'.repeat(64) }, lease), { status: 409 });
  await assert.rejects(api.confirm('maya', target, input, { ...lease, sessionId: 'other-session' }), { status: 409 });
  await assert.rejects(api.confirm('maya', `${team ? 'PERSONAL' : 'TEAM'}:${team ? extensionId : projectId}`, input, lease), { status: team ? 409 : 404 });
  await assert.rejects(api.confirm('leo', target, input, lease), { status: team ? 403 : 404 });
  f.loseReply();
  await assert.rejects(api.confirm('maya', target, input, lease), /lost Confirm reply/);
  await f.restart();
  const current = f.service().sharedCompletion, record = current.read('maya', target, lease).conversation;
  const result = record.confirmation;
  assert.deepEqual(Object.keys(result).sort(), ['draftVersion', 'eligible', 'evidenceId', 'passed', 'revisionId', 'status']);
  assert.equal(result.status, 'CHECKED');
  assert.equal(result.passed, true);
  assert.equal(result.eligible, true);
  assert.equal(result.draftVersion, 1);
  assert.equal(record.offer, null);
  assert.deepEqual((await current.confirm('maya', target, input, lease)).conversation, record);
  assert.deepEqual(record.messages.at(-1).receipt, { offerDigest: input.offerDigest, ...result });
  assert.deepEqual(f.counters(), { compiled: 2, called: 2 });
  assert.equal(count(team ? 'team_revisions' : 'extension_revisions'), 1);
  assert.deepEqual(selection(), before);
  assert.deepEqual(f.service().allowance(), { estimatedMicros: 4, heldMicros: 0 });
  const pre = await f.create(actor, 'Not on yet');
  await tasks.completeTask(actor, pre.id);
  assert.equal(f.event(pre), undefined);
   const { revisionId, draftVersion } = result;
   await current.decide('maya', target, lease, 'approve', current.review('maya', target, lease).token);
   assert.deepEqual(selection(), before);
   await current.decide('maya', target, lease, 'activate', current.review('maya', target, lease).token);
  const source = await f.create(actor, 'Month-end');
  await tasks.completeTask(actor, source.id);
  assert.equal(await shared.run(f.event(source).id), true);
  const receipt = shared.status(actor, source.id).receipt;
  assert.equal(receipt.effect, 'CONFIRMED');
  const task = tasks.getTask(actor, receipt.value.id);
  assert.equal(task.title, 'Month-end audit');
  assert.equal(task.parentTaskId ?? null, team ? source.id : null);
  assert.deepEqual(db.prepare("SELECT * FROM extension_selections WHERE hook_id!='TaskCompleted'").all(), siblings);
  await current.turn('maya', target, { operationId: randomUUID(), expectedVersion: record.version,
    expectedDraftVersion: draftVersion, text: discussion }, lease);
  const history = (await current.wait('maya', target, lease)).conversation;
  assert.equal(history.confirmation, null);
  assert.deepEqual(history.messages.find(row => row.id === `${input.runId}-confirm`).receipt, { offerDigest: input.offerDigest, ...result });
  assert.deepEqual(f.counters(), { compiled: 2, called: 3 });
});

for (const [scope, mode, expected] of [['PERSONAL', 'failed', 'CHECK_FAILED'], ['TEAM', 'normal', 'SAVED_UNCHECKED'],
  ['PERSONAL', 'unsaved', 'UNSAVED'], ['TEAM', 'ineligible', 'CHECKED']]) test(`${scope} Confirm reports ${expected} without retry`, async t => {
  const f = setup(t, scope), input = await f.offer(mode);
  if (mode === 'unsaved') f.beforeCompilerReply(() => { throw new Error('Synthetic compile failure'); });
  if (expected === 'SAVED_UNCHECKED') f.db.exec(`CREATE TEMP TRIGGER unavailable_check BEFORE INSERT ON team_evidence
    BEGIN SELECT RAISE(ABORT,'Synthetic check storage unavailable'); END`);
  const get = () => f.service().sharedCompletion;
  const result = (await get().confirm('maya', f.target, input, lease)).conversation.confirmation;
  assert.equal(result.status, expected);
  assert.equal(result.passed, mode === 'ineligible' ? true : mode === 'failed' ? false : null);
  assert.equal(result.eligible, ['ineligible', 'failed'].includes(mode) ? false : null);
  assert.equal(Boolean(result.revisionId), mode !== 'unsaved');
  assert.equal(Boolean(result.evidenceId), ['ineligible', 'failed'].includes(mode));
  await f.restart();
  assert.deepEqual((await get().confirm('maya', f.target, input, lease)).conversation.confirmation, result);
  assert.deepEqual(f.counters(), { called: 2, compiled: 2 });
});

test('Confirm fences generation before dispatch and rechecks current actor authority after compilation', async t => {
  const f = setup(t, 'TEAM'), input = await f.offer(), agent = f.service().sharedCompletion;
  const bump = generation => f.db.prepare('UPDATE team_selections SET generation=? WHERE project_id=?').run(generation, f.projectId);
  bump(1);
  await assert.rejects(agent.confirm('maya', f.target, input, lease), { status: 409 });
  assert.equal(f.counters().compiled, 1);
  // Restore the isolated fixture so the same offer can demonstrate the in-flight lease fence.
  bump(0);
  let current = true;
  const activeLease = { ...lease, current: () => current };
  f.beforeCompilerReply(() => { current = false; });
  await assert.rejects(agent.confirm('maya', f.target, input, activeLease), { code: 'STALE_CONTEXT' });
  const result = agent.read('maya', f.target, lease).conversation.confirmation;
  assert.equal(result.status, 'UNSAVED');
  assert.equal(f.capability.state('maya', f.projectId).draftVersion, 0);
  assert.deepEqual((await agent.confirm('maya', f.target, input, lease)).conversation.confirmation, result);
  assert.equal(f.counters().compiled, 2);
});

test('unavailable terminal write reports UNKNOWN until restart reads the exact journal, never retries', async t => {
  const f = setup(t, 'PERSONAL'), input = await f.offer('unsaved');
  f.beforeCompilerReply(() => { throw new Error('Synthetic compile failure'); });
  f.db.exec(`CREATE TEMP TRIGGER lose_completion_terminal BEFORE UPDATE OF status ON authoring_conversations
    WHEN NEW.status='BLOCKED' BEGIN SELECT RAISE(ABORT,'Synthetic terminal write unavailable'); END`);
  const current = () => f.service().sharedCompletion;
  await assert.rejects(current().confirm('maya', f.target, input, lease), /terminal write unavailable/);
  const read = current().read('maya', f.target, lease).conversation.confirmation;
  assert.equal(read.status, 'UNKNOWN');
  assert.deepEqual((await current().confirm('maya', f.target, input, lease)).conversation.confirmation, read);
  f.db.exec('DROP TRIGGER lose_completion_terminal');
  await f.restart();
  assert.equal(current().read('maya', f.target, lease).conversation.confirmation.status, 'UNSAVED');
  assert.deepEqual(f.counters(), { compiled: 2, called: 2 });
});

for (const scope of ['PERSONAL', 'TEAM']) {
  test(`${scope}: exact tag is described but an unsupported title inequality in an OR branch is rejected`, async t => {
    const valid = setup(t, scope), invalid = setup(t, scope);
    const exact = await valid.offer(), blocked = await invalid.offer('unrepresentable');
    const api = invalid.service().sharedCompletion;
    const read = api.read('maya', invalid.target, lease).conversation;
    assert.ok(exact.offerDigest);
    assert.equal(blocked.offerDigest, undefined);
    assert.equal(read.canConfirm, false);
     assert.equal(read.code, 'SHARED_OFFER_INVALID');
    await assert.rejects(api.confirm('maya', invalid.target, { ...blocked, offerDigest: exact.offerDigest }, lease), { status: 409 });
    assert.equal(invalid.db.prepare(`SELECT count(*) n FROM ${scope === 'TEAM' ? 'team_revisions' : 'extension_revisions'}`).get().n, 0);
  });
}
