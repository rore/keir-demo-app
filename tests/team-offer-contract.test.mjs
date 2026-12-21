import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Ajv from 'ajv';
import { createApp } from '../src/app.mjs';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { checkSharedCompletion, observeNativeTeamBusinessCase } from '../src/shared-completion.mjs';
import { teamProjectService, teamTables } from '../src/team-native.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { TEAM_BUSINESS_CHECK, TEAM_CORE_BUSINESS_CHECK, issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { COMPLETED_UPDATE_CHECK, COMPLETION_GATE_CHECK, CREATED_UPDATE_CHECK, TAG_CHECK, completionCases, sharedHost } from '../src/shared-completion-contract.mjs';
import { sharedCompletionAuthoring } from '../src/shared-completion-authoring.mjs';
import { lowerTeamOfferBinding } from '../src/team-offer-binding.mjs';
import { bundleProofMatches, readTaskBundle, readTeamBusinessPlan } from '../src/shared-task-bundle.mjs';
import { correction } from './fixtures/shared-before-create.mjs';
import { tideGaugeOffer } from './fixtures/team-sequence-issuer.mjs';
import { authoredTaskBundle, sourceUpdateOffer, studioOffer, studioWire, teamGateOffer } from './fixtures/shared-task-bundle.mjs';

const created = 'TaskCreated', gate = 'TaskBeforeComplete', completed = 'TaskCompleted';
const bindingPath = hook => issueTeamCoreBusiness ? `/hooks/${hook}/binding` : `/bindings/${hook}`;
const casesPath = hook => issueTeamCoreBusiness ? `/hooks/${hook}/cases` : `/cases/${hook}`;
const loanRequest = "When someone adds an equipment loan task tagged equipment-loan, create a linked task called Return check assigned to Sam. Don't allow the loan task to close until its own Return check is done. When the loan task itself is completed, create a task called Clean and reshelve in the same project. Don't create it when completing the Return check.";
const compact = rows => {
  const { expect: _expect, ...baseline } = rows[0];
  return { baseline, rows: rows.map(({ expect, ...facts }) => ({ expect,
    changes: Object.entries(facts).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline[key]))
      .map(([field, value]) => ({ field, value })) })) };
};

// Reuse the existing synthetic sequence fixture. Expectations are fixed before compiling.
function equipmentOffer(project, context) {
  const names = new Map([['Inspect the tide gauge', 'Equipment loan'], ['inspect the tide gauge', 'Other task'],
    ['Verify the tide gauge reading', 'Return check'], ['File the verified tide gauge reading', 'Clean and reshelve'],
    ['leo', 'sam'], ['sam', 'leo']]);
  const offer = JSON.parse(JSON.stringify(tideGaugeOffer(project, false, true)), (_, value) => names.get(value) ?? value);
  for (const [hook, model] of [[created, context.createdModel], [gate, context.beforeCompleteModel], [completed, context.model]]) {
    offer.bindings[hook].domain = { ...model.domain, fingerprint: model.fingerprint };
    for (const [index, row] of offer.cases[hook].entries()) {
      row.tags = hook === gate || index !== 1 ? ['equipment-loan'] : ['equipment-loans'];
    }
  }
  offer.bindings[created].steps[1].let.cel = '"equipment-loan" in source.tags';
  offer.bindings[completed].steps[1].let.cel = '"equipment-loan" in task.tags';
  for (const [index, c] of offer.orderedSequence.entries()) c.actions[0].tags = index === 1 ? ['equipment-loans'] : ['equipment-loan'];
  return offer;
}

function semanticLoanOffer(projectId, context) {
  const offer = equipmentOffer(projectId, context);
  for (const row of offer.cases[created]) if (row.expect) Object.assign(row.expect, { notes: '', dueAt: null });
  const [open, , missing] = offer.cases[gate];
  missing.expect = structuredClone(open.expect);
  for (const { actions } of offer.orderedSequence) if (actions[0].effect.kind === 'create')
    Object.assign(actions[0].effect, { notes: '', dueAt: null });
  const binding = hook => ({ name: offer.bindings[hook].name, domain: offer.bindings[hook].domain, tag: 'equipment-loan' });
  const project = { name: 'projectId', value: { ref: 'sourceProjectId' } };
  offer.bindings = { TaskBeforeCreate: null,
    [created]: { ...binding(created), action: 'tasks.create', args: [project,
      { name: 'title', value: { literal: 'Return check' } }, { name: 'parentTaskId', value: { ref: 'triggerTaskId' } },
      { name: 'assigneeId', value: { literal: 'sam' } }] },
    [gate]: { ...binding(gate), comparison: 'ne', status: 'COMPLETED', denial: open.expect.message },
    [completed]: { ...binding(completed), action: 'tasks.create', args: [project,
      { name: 'title', value: { literal: 'Clean and reshelve' } }] },
  };
  return offer;
}

function firstGateWire(tools, offer, anchor = 0, index) {
  const wire = studioWire(tools, offer);
  const pair = wire.hooks[gate];
  if (!pair || !Object.hasOwn(pair.binding, 'comparison')) return wire;
  const compact = !Array.isArray(pair.cases);
  const rows = compact ? pair.cases.rows : pair.cases;
  index ??= rows.length - 1;
  const row = rows[index];
  const tags = compact ? row.changes.find(change => change.field === 'tags')?.value ?? pair.cases.baseline.tags : row.tags;
  pair.cases = { ...(compact && { baseline: pair.cases.baseline }), before: rows.slice(0, index),
    contrast: { from: anchor + 1, tags, expect: row.expect }, after: rows.slice(index + 1) };
  return wire;
}

function asSourceGate(offer, model) {
  offer.bindings[gate] = lowerTeamOfferBinding(gate, offer.bindings[gate], model, () => true,
    (_path, hint) => assert.fail(hint));
}

const expectPath = (hook, field = '', index = 0) => `/cases/${hook}/${index}/expect${field}`;
const rejectedCanary = 'Unretained diagnostic canary';
const mutations = [
  [completed, expectPath(completed, '/title'), /exact trimmed task title/, row => { row.expect.title = `${rejectedCanary} `; }],
  [completed, expectPath(completed, '/dueAt'), /YYYY-MM-DDTHH:mm:ss.sssZ/, row => { row.expect.dueAt = '2026-05-10T12:00:00Z'; }],
  [completed, expectPath(completed, '/tags'), /distinct canonical tags/, row => { row.expect.tags = ['cleanup', 'cleanup']; }],
  [completed, expectPath(completed), /single-field update/, row => { row.expect = { sourceAfter: { priority: 'high', dueAt: null, tags: [] } }; }],
  [completed, expectPath(completed, '/notes'), /at most 4,000 characters/, row => { row.expect.notes = 'n'.repeat(4001); }],
  [created, `/cases/${created}/0/occurredAt`, /YYYY-MM-DDTHH:mm:ss.sssZ/, row => { row.occurredAt = '2026-05-10T12:00:00Z'; }],
  [created, expectPath(created, '/assigneeId'), /exact teammate ID/, row => { row.expect.assigneeId = 'Sam Member'; }],
  [gate, expectPath(gate, '/message'), /empty message for ALLOW.*nonblank message/, row => { row.expect.message = ''; }],
  [gate, expectPath(gate, '/message', 1), /empty message for ALLOW.*nonblank message/, (_row, rows) => { rows[1].expect.message = 'This is not an empty allow message.'; }],
  [created, `/cases/${created}/1/occurredAt`, /YYYY-MM-DDTHH:mm:ss.sssZ/,
    (_row, rows) => { rows[1].occurredAt = '2026-05-10T12:00:00Z'; }],
];

function wirePath(path, input) {
  const [, , hook, index, field, ...rest] = path.split('/');
  const source = input.cases[hook], root = casesPath(hook);
  if (Array.isArray(source)) return [root, index, field, ...rest].join('/');
  if (field === 'expect') return [`${root}/rows/${index}`, field, ...rest].join('/');
  if (index === '0') return `${root}/baseline/${field}`;
  // Fixture row 1 changes title and tags before its changed time.
  return `${root}/rows/1/changes/2/value`;
}

test('Paired example location retains only recognized wire structure', { skip: !issueTeamCoreBusiness }, () => {
  const { handlers } = sharedCompletionAuthoring({});
  assert.equal(handlers('PERSONAL:fixture').offer_proposal.firstExampleLocation, undefined);
  const { firstExampleLocation } = handlers('TEAM:fixture').offer_proposal;
  for (const [path, expected] of [
    ['/hooks', { field: 'CASE_SET' }],
    ['/hooks/TaskCompleted/cases', { hook: completed, field: 'HOOK_CASES' }],
    ['/hooks/TaskCompleted/cases/rows/7', { hook: completed, field: 'ROW' }],
    ['/hooks/TaskCreated/cases/2/occurredAt', { hook: created, field: 'INPUT:occurredAt' }],
    ['/hooks/TaskCreated/cases/baseline/occurredAt', { hook: created, field: 'INPUT:occurredAt' }],
    ['/hooks/TaskBeforeCreate/cases/rows/5/changes/2/value', { hook: 'TaskBeforeCreate', field: 'INPUT_CHANGE' }],
    ['/hooks/TaskBeforeComplete/cases/rows/2/expect/message', { hook: gate, field: 'EXPECT:message' }],
    ['/hooks/TaskCompleted/cases/0/expect/sourceAfter/tags', { hook: completed, field: 'EXPECT:sourceAfter.tags' }],
    ['/hooks/TaskCompleted/cases/0/expect', { hook: completed, field: 'EXPECTATION' }],
    ['/hooks/Unknown/cases/0/expect/title'],
    ['/hooks/TaskCompleted/cases/0/expect/title/extra'],
    ['/hooks/TaskCompleted/cases/0/expect/title\n'],
    ['/hooks/TaskCompleted/cases/rows/0/title'],
    ['/hooks/TaskCompleted/cases/0/expect/unknown'],
    ['/hooks/TaskCompleted/cases/00/expect/title'],
    ['/hooks/TaskCompleted/cases/rows/3/changes/2/value/extra'],
    ['/cases/TaskCompleted/0/expect/title'],
  ]) assert.deepEqual(firstExampleLocation({ code: 'INVALID_HOOK_EXAMPLES', path }), expected, path);
  assert.equal(firstExampleLocation({ code: 'LINKED_SOURCE_WITNESS_REQUIRED', path: '/hooks/TaskBeforeComplete/cases' }), undefined);
});

test('Canonical expectation families differ by discovered event model', t => {
  const row = { id: 'sample', title: 'Equipment loan', tags: [], priority: 'normal',
    sourceDueAt: null, occurredAt: '2026-05-10T12:00:00.417Z', openTitles: [] };
  const expects = { none: null, create: { title: 'Cleanup', project: 'SAME_PROJECT', linked: false, assigneeId: null,
    notes: '', tags: [], priority: 'normal', dueAt: null }, priority: { sourcePriority: 'high' },
    tags: { sourceTags: ['cleanup'] }, due: { sourceDueAt: null },
    update: { sourceAfter: { priority: 'high', tags: [], dueAt: null } } };
  for (const [harness, allowed] of [
    [CREATED_UPDATE_CHECK, ['none', 'create', 'update']],
    [TAG_CHECK, ['none', 'create', 'priority', 'tags', 'due']],
    [COMPLETED_UPDATE_CHECK, ['none', 'create', 'update']],
  ]) {
    const accepted = [];
    for (const [label, expect] of Object.entries(expects)) {
      try { completionCases([{ ...row, expect }], harness); accepted.push(label); }
      catch (error) { assert.equal(error.casePath, '/0/expect'); }
    }
    assert.deepEqual(accepted, allowed);
    t.diagnostic(`${harness}: admitted ${accepted.join(', ')} as shape/value families, before effect-specific checks.`);
  }
});

test('Team semantic offers repair inside the accounted host tool on both native adapters', async t => {
  for (const provider of ['openai', 'anthropic']) await t.test(provider, async t => {
    const openai = provider === 'openai', db = openData(':memory:');
    const compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
    const tasks = taskService(db), teams = teamProjectService(db);
    const { id } = tasks.createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
    const foreign = tasks.createProject('maya', { mode: 'TEAM', name: 'Other team' }).id;
    db.prepare('INSERT INTO users VALUES (?, ?)').run('outsider', 'Other Team Member');
    teams.addMember('maya', foreign, { userId: 'outsider' });
    for (const userId of ['sam', 'leo']) teams.addMember('maya', id, { userId });
    const target = `TEAM:${id}`, lease = { sessionId: 'semantic-offer-test', current: () => true };
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    const personal = sharedHost('PERSONAL', CREATED_UPDATE_CHECK);
    const foreignModel = { ...JSON.parse(personal.dcmBytes).domain, fingerprint: personal.pins.modelDigest };
    const snapshot = () => ['tasks', 'task_events', ...teamTables, 'shared_completion_events', 'shared_created_updates']
      .map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const journal = runId => db.prepare(`SELECT kind,outcome,reserved_micros,estimated_micros FROM authoring_dispatches
      WHERE run_id=? ORDER BY ordinal`).all(runId).map(row => Object.values(row));
    const providerSuccess = micros => ['provider', 'SUCCESS', config.reserveMicros, micros];
    const toolResult = outcome => ['tool', outcome, 0, null];
    const estimates = openai ? [30, 67] : [2, 3];
    const expectedJournal = [providerSuccess(estimates[0]), toolResult('REJECTED'), providerSuccess(estimates[1]), toolResult('SUCCESS')];
    const idRepairs = ['case-id', 'case-id-alternate', 'case-id-other-id', 'case-id-changed-outcome', 'case-id-changed-actor',
      'case-id-reordered', 'case-id-dropped-case', 'case-id-changed-fact', 'case-id-changed-hook', 'case-id-changed-name', 'case-id-changed-program'];
    const caseControls = ['case-id-collision', 'case-id-duplicate', 'case-id-ambiguous', 'case-id-inferred-ref', 'case-id-second-fault'];
    let mode, fixed, direct, feedback, failure, calls = 0, bytes = 0, compiles = 0;
    const artifactsBySource = new Map(), ajv = new Ajv();
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
      sharedCompletionCompiler: { async compile(source, options) {
        compiles++;
        const program = JSON.parse(source);
        if (mode === 'compiler' && compiles === 1) {
          assert.equal(program.entrypoint, created);
          // Exercise compiler feedback after lowering with the actual compiler's checked-expression diagnostic.
          program.return.record.status.cel = 'notDeclared';
          return compiler.compile(Buffer.from(JSON.stringify(program)), options);
        }
        const result = await compiler.compile(source, options);
        if (result.artifact) artifactsBySource.set(source.toString(), result.artifact);
        return result;
      } },
      async fetchImpl(_, { body }) {
        try {
          const request = JSON.parse(body);
          bytes = Math.max(bytes, Buffer.byteLength(body));
          const last = openai ? request.input.at(-1) : request.messages.at(-1).content[0];
          const repair = ['function_call_output', 'tool_result'].includes(last.type);
          if (repair) {
            assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
            feedback = JSON.parse(openai ? last.output : last.content);
          } else {
            const { currentContext: context } = JSON.parse(openai ? last.content : last.text);
            assert.ok(context.members.some(member => member.id === 'sam'));
            assert.ok(context.members.every(member => member.id !== 'outsider'));
            direct = equipmentOffer(id, context);
            const save = direct.bindings[created];
            save.steps[2].args = save.steps[2].args.filter(({ name }) => !['notes', 'dueAt'].includes(name));
            for (const row of direct.cases[created]) if (row.expect) Object.assign(row.expect, { notes: '', dueAt: null });
            const message = 'Finish the linked check before completing this task.';
            const before = direct.bindings[gate];
            before.steps[1].let.cel = '"equipment-loan" in input.tags && checkTask.status != "COMPLETED"';
            before.return.find(row => row.name === 'message').value.cel = `hold ? ${JSON.stringify(message)} : ""`;
            const [open, , missing] = direct.cases[gate];
            missing.expect = structuredClone(open.expect);
            direct.cases[gate].push({ ...missing, tags: [], expect: { decision: 'ALLOW', message: '' } });
            for (const { actions } of direct.orderedSequence) if (actions[0].effect.kind === 'create')
              Object.assign(actions[0].effect, { notes: '', dueAt: null });
            const part = (hook, tag) => ({ name: direct.bindings[hook].name, domain: direct.bindings[hook].domain, tag });
            const projectArg = { name: 'projectId', value: { ref: 'sourceProjectId' } };
            fixed = { ...direct, bindings: { TaskBeforeCreate: null,
              [created]: { ...part(created, 'equipment-loan'), action: 'tasks.create', args: [
                projectArg, { name: 'title', value: { literal: 'Return check' } },
                { name: 'parentTaskId', value: { ref: 'triggerTaskId' } }, { name: 'assigneeId', value: { literal: 'sam' } },
              ] },
              [gate]: { ...part(gate, 'equipment-loan'), comparison: 'ne', status: 'COMPLETED', denial: message },
              [completed]: { ...part(completed, 'equipment-loan'), action: 'tasks.create', args: [
                projectArg, { name: 'title', value: { literal: 'Clean and reshelve' } },
              ] },
            } };
          }
          const tool = request.tools.find(item => item.name === 'offer_proposal');
          assert.equal(request.tools.filter(item => item.name === 'offer_proposal').length, 1);
          assert.equal(tool.strict, true);
          assert.match(request.instructions ?? request.system, /prefer a semantic binding/);
          assert.match(request.instructions ?? request.system, /existing source form.*saved model\/operand references/);
          const schema = tool.parameters ?? tool.input_schema;
          const { items: ordered } = schema.$defs['business-sequence'];
          assert.match(ordered.properties.id.description, /lowercase ASCII letter/);
          assert.match(ordered.properties.actors.description, /2–4 distinct.*admin/);
          assert.match(request.instructions ?? request.system, /actor IDs and new root refs must be unique within each case/);
          const validate = ajv.compile(schema);
           assert.equal(validate(studioWire(request.tools, direct)), true, ajv.errorsText(validate.errors));
          const input = structuredClone(mode === 'direct' || mode === 'retain' ? direct : fixed);
          if (mode === 'retain') {
            input.bindings[completed].domain = { retain: 'saved' };
            input.bindings[completed].steps[2].args.find(({ name }) => name === 'projectId').value = { retain: 'saved' };
          }
          if (!repair || ['model', 'member', 'host'].includes(mode)) {
            const binding = input.bindings[created];
            if (mode === 'model') binding.domain = foreignModel;
            if (mode === 'member') binding.args.find(({ name }) => name === 'assigneeId').value.literal = 'outsider';
            if (mode === 'host') binding.args.push({ name: 'actorId', value: { literal: 'maya' } });
            if (mode === 'repair' || mode === 'changed-examples') binding.args.push(structuredClone(binding.args[0]));
          }
          const [first, second] = input.orderedSequence;
          if (!repair && (idRepairs.includes(mode) || caseControls.includes(mode))) {
            first.id = first.id.toUpperCase();
            if (mode === 'case-id-collision') second.id = first.id.toLowerCase();
            if (mode === 'case-id-duplicate') {
              first.id = fixed.orderedSequence[0].id;
              Object.assign(second, { id: first.id, name: ' ' });
            }
            if (mode === 'case-id-ambiguous') first.actions[1].ref = 'unknown-reference-control';
            if (mode === 'case-id-inferred-ref') second.actions[1].ref = 'unknown-reference-control';
            if (mode === 'case-id-second-fault') first.actions[0].tags = ['Noncanonical Probe Tag'];
          }
          if (repair) {
            if (mode === 'case-id-alternate') first.id = 'different-case-control';
            if (mode === 'case-id-other-id') second.id = 'different-case-control';
            if (mode === 'case-id-changed-actor') first.actions[1].actor = 'creator';
            if (mode === 'case-id-reordered') input.orderedSequence.reverse();
            if (mode === 'case-id-dropped-case') input.orderedSequence.pop();
            if (mode === 'case-id-changed-fact') first.actions[0].notes = 'Changed input control';
            if (mode === 'case-id-changed-hook') input.cases[completed][0].expect.title = 'Changed hook control';
            if (mode === 'case-id-changed-name') first.name = 'Changed name control';
            if (mode === 'case-id-changed-program') input.bindings[created].tag = 'changed-program-control';
            if (mode === 'changed-examples' || mode === 'case-id-changed-outcome') first.actions[0].effect.title = 'Changed effect control';
          }
           const wire = !repair && issueTeamCoreBusiness ? firstGateWire(request.tools, input, 2) : studioWire(request.tools, input);
           assert.equal(validate(wire), true, ajv.errorsText(validate.errors));
          const callId = `semantic-${++calls}`, usage = repair ? { input_tokens: 17, output_tokens: 2 } : { input_tokens: 7, output_tokens: 1 };
          return Response.json(openai
             ? { status: 'completed', output: [{ type: 'function_call', call_id: callId, name: tool.name, arguments: JSON.stringify(wire) }], usage }
             : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: callId, name: tool.name, input: wire }], usage });
        } catch (error) { failure = error; throw error; }
      } });
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const api = service.sharedCompletion;
    const errors = {
      repair: '/args/4/name', 'changed-examples': '/args/4/name', model: '/domain',
      member: '/args/3/value', host: '/args/4/name', compiler: '',
    };
    let expectedSpend = 0, proven, cleanReport;
    for (mode of ['clean', ...idRepairs, ...caseControls, 'repair', 'model', 'member', 'host', 'changed-examples', 'compiler', 'direct', 'retain']) {
      const before = snapshot(), used = calls;
      compiles = 0;
      feedback = undefined;
      const { conversation: sent } = await api.turn('maya', target, { operationId: randomUUID(), text: loanRequest,
        expectedVersion: 0, expectedDraftVersion: capability.state('maya', id).draftVersion }, lease, { discussionId: 'new' });
      const { conversation } = await api.wait('maya', target, lease, sent.id);
      if (failure) throw failure;
      assert.deepEqual(snapshot(), before);
      const sequenceRetry = idRepairs.includes(mode) || caseControls.includes(mode);
      const failed = sequenceRetry ? mode !== 'case-id' : ['model', 'member', 'host', 'changed-examples'].includes(mode);
      const retry = sequenceRetry || Object.hasOwn(errors, mode);
      const rows = retry ? expectedJournal.map(row => [...row]) : [providerSuccess(estimates[0]), toolResult('SUCCESS')];
      if (['model', 'member', 'host'].includes(mode)) rows[3][1] = 'REJECTED';
      if (sequenceRetry) {
        const spelledId = idRepairs.includes(mode) || mode === 'case-id-second-fault';
        const path = spelledId ? '/0/id' : mode === 'case-id-duplicate' ? '/1' : '/0';
        assert.deepEqual(feedback.diagnostics, [{ code: 'TEAM_EXAMPLE_SEQUENCE_INVALID', path: `/orderedSequence${path}` }]);
        assert.equal(feedback.remainingAttempts, 1);
        assert.equal(feedback.saved, false);
        assert.equal(feedback.next.includes('ASCII lowercase'), spelledId);
        assert.doesNotMatch(JSON.stringify(feedback), /EXACT|Noncanonical Probe Tag|unknown-reference-control|Return check/);
      } else if (retry) {
        const code = mode === 'compiler' ? 'BINDING_DID_NOT_COMPILE' : 'INVALID_STRUCTURED_BINDING';
         assert.deepEqual(feedback.diagnostics, [{ code, path: `${bindingPath(created)}${errors[mode]}` }]);
        assert.equal(feedback.remainingAttempts, 1);
        assert.equal(feedback.saved, false);
        assert.doesNotMatch(JSON.stringify(feedback), /\/steps|\/return|input\.taskId|Return check|outsider/);
      }
      assert.deepEqual(journal(conversation.runId), rows);
      assert.equal(calls - used, retry ? 2 : 1);
      expectedSpend += estimates[0] + (retry ? estimates[1] : 0);
      assert.deepEqual(service.allowance(), { estimatedMicros: expectedSpend, heldMicros: 0 });
      if (failed) {
        if (!sequenceRetry) assert.equal(compiles, 0);
        assert.equal(conversation.offer, null);
        assert.equal(conversation.canConfirm, false);
        if (mode === 'changed-examples') {
          assert.match(conversation.messages.at(-1).text, /could not keep the agreed ordered examples/);
          const { state } = db.prepare('SELECT state FROM authoring_conversations WHERE run_id=?').get(conversation.runId);
          assert.deepEqual(JSON.parse(state).repairStop, { reason: 'ORDERED_EXAMPLES_NOT_PRESERVED',
            firstRejectionCode: 'INVALID_STRUCTURED_BINDING' });
          assert.doesNotMatch(JSON.stringify(conversation), /repairStop|INVALID_STRUCTURED_BINDING|\/args\/4\/name/);
        }
        if (sequenceRetry) {
          const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE run_id=?').get(conversation.runId);
          const transcript = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(conversation.id);
          assert.deepEqual(JSON.parse(state).repairStop, {
            reason: mode === 'case-id-ambiguous' ? 'ORIGINAL_ACTION_AMBIGUOUS'
              : mode === 'case-id-changed-hook' ? 'HOOK_EXAMPLES_DIFFERED' : 'ORDERED_EXAMPLES_NOT_PRESERVED',
            firstRejectionCode: 'TEAM_EXAMPLE_SEQUENCE_INVALID',
          });
          assert.doesNotMatch(state + view + JSON.stringify(transcript), /Noncanonical Probe Tag|unknown-reference-control|different-case-control|Changed (input|effect|hook|name) control|changed-program-control|ASCII lowercase|caseIdSyntaxIndex/);
        }
        continue;
      }
      assert.equal(conversation.canConfirm, true, JSON.stringify(conversation.messages.at(-1)));
      const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
        expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
      const { eligible, revisionId, evidenceId } = checked.confirmation;
      assert.equal(eligible, true);
      const saved = capability.source('maya', id, revisionId), { report } = capability.evidence('maya', id, evidenceId);
      const { sources, cases, orderedSequence } = saved.sourceBundle;
      assert.equal(saved.manifest.harness, issueTeamCoreBusiness ? TEAM_CORE_BUSINESS_CHECK : TEAM_BUSINESS_CHECK);
      for (const hook of [created, gate, completed]) {
        assert.deepEqual(cases[hook], fixed.cases[hook].map((row, index) => ({ ...row, id: `example-${index + 1}` })));
        assert.equal(report.reports[hook].passed, true);
      }
      assert.deepEqual(api.review('maya', target, lease).orderedExamples, conversation.offer.orderedExamples);
      const artifacts = Object.fromEntries(Object.entries(saved.manifest.hooks).filter(([, pin]) => pin)
        .map(([hook, pin]) => [hook, Buffer.from(saved.artifacts[pin.artifactDigest])]));
      for (const [hook, artifact] of Object.entries(artifacts))
        assert.deepEqual(artifact, artifactsBySource.get(sources[hook]));
      const bundle = readTaskBundle('TEAM', id, sources, artifacts, cases, saved.manifest, undefined, undefined, orderedSequence);
      assert.equal(bundleProofMatches(bundle, revisionId, report), true);
      assert.equal(report.sequence.rows[0].effect.assigneeId, 'sam');
      assert.equal(report.sequence.rows[3].effect.title, 'Clean and reshelve');
      const checkedPins = { sources, cases, orderedSequence, manifest: saved.manifest, artifacts };
      if (mode === 'clean') proven = checkedPins;
      else assert.deepEqual(checkedPins, proven);
      const nativeOutcomes = report.sequence.rows.map(({ scenario, index, actor, human, effect, capture }) =>
        ({ scenario, index, actor, human, effect, capture: capture.kind, status: capture.outcome?.result?.status }));
      if (mode === 'clean') cleanReport = { miniApp: report.miniApp, nativeOutcomes };
      if (mode === 'case-id') assert.deepEqual({ miniApp: report.miniApp, nativeOutcomes }, cleanReport);
      const [parent, held, child, closed] = report.sequence.rows;
      assert.equal(parent.target, held.target);
      assert.equal(held.target, closed.target);
      assert.equal(held.human.statusCode, 422);
      assert.equal(child.target, parent.receipt.result.value.id);
      assert.equal(child.capture.kind, 'generated-task');
      assert.deepEqual(child.effect, { kind: 'none' });
      assert.ok(nativeOutcomes.some(row => row.status === 'NO_OP' && row.human.statusCode === 200));
      assert.deepEqual(cases[gate].map(row => [row.linkedStatus, row.expect.decision]), [
        ['OPEN', 'DENY'], ['COMPLETED', 'ALLOW'], ['MISSING', 'DENY'], ['MISSING', 'ALLOW'],
      ]);
      assert.equal(capability.state('maya', id).selection.revisionId, null);
      assert.deepEqual(snapshot()[0], before[0]);
      assert.equal(calls - used, retry ? 2 : 1);
    }
    t.diagnostic(`${provider}: uppercase-only repair matched the clean canonical /12 and native outcomes; ${idRepairs.length + caseControls.length - 1} mixed or invalid retries stopped.`);
    t.diagnostic(`${provider}: same-turn repair settled ${estimates[0] + estimates[1]} micros with zero held; all controls settled ${expectedSpend} micros. Largest strict request ${bytes} bytes. Source, retained revision and semantic offers have identical saved pins.`);
  });
});

for (const provider of ['openai', 'anthropic']) for (const form of ['full', 'compact']) {
  const openai = provider === 'openai';
  const compactRows = form === 'compact';
  const controls = form === (openai ? 'full' : 'compact') ? [
    ['binding drift', offer => { offer.bindings[created].name = 'rejected-only-witness-binding'; }],
    ['ordered drift', offer => { offer.orderedSequence[0].name = 'rejected-only-witness-order'; }],
    ['other-hook drift', offer => { offer.cases[created][0].title = 'rejected-only-witness-title'; }],
    ['expected-assignee drift', offer => { offer.cases[created][0].expect.assigneeId = 'rejected-only-witness-assignee'; }],
    ['prior-row drift', offer => { offer.cases[gate][0].hasNotes = true; }],
    ['prior-row reorder', offer => { const rows = offer.cases[gate]; [rows[1], rows[2]] = [rows[2], rows[1]]; }],
    ['extra row', offer => { offer.cases[gate].push(structuredClone(offer.cases[gate].at(-1))); }],
    ['no append', offer => { offer.cases[gate].pop(); }],
    ['inactive anchor', () => {}],
    ['same decision', () => {}],
    ['invalid anchor', () => {}],
    ['unchanged membership', () => {}],
    ['unrelated first', () => {}],
    ['wrong expectation', offer => { offer.cases[gate].at(-1).expect = { decision: 'DENY', message: 'Wrong denial message' }; }],
  ] : [];
  const nonmemberHook = openai && form === 'full' ? created : !openai && compactRows ? completed : null;
  const nonmember = nonmemberHook ? [['terminal expected-assignee refusal', () => {}, nonmemberHook]] : [];
  const incompatible = nonmemberHook ? [['terminal create expectation refusal', () => {}]] : [];
  const nearPair = openai && !compactRows ? [['confounded witness append', () => {}]] : [];
  const firstContrast = form === (openai ? 'full' : 'compact');
  const opening = firstContrast ? [
    ['first gate contrast', () => {}], ['rejected gate contrast', () => {}],
    ...(openai ? [['source gate first offer', () => {}], ['wrong gate contrast expectation', () => {}]] : []),
  ] : [];
  const additionControls = !openai && compactRows ? [
    ['add witness tag', () => {}], ['ninth witness tag', () => {}], ['equals predicate', () => {}],
    ['no viable anchor', () => {}], ['no room for witness', () => {}],
  ] : [];
  const comparisonControls = [['comparison-only repair', () => {}],
    ...(openai && !compactRows ? [['repeated comparison', () => {}], ['injected comparison', () => {}],
      ['partial comparison reversal', () => {}], ['comparison with wrong denial', () => {}]] : []),
    ...(!openai && compactRows ? [['valid comparison equals', () => {}]] : [])];
  for (const [mode, mutate, invalidAssigneeHook] of [['exact witness append', () => {}], ...nearPair, ...controls, ...nonmember,
    ...incompatible, ...opening, ...additionControls, ...comparisonControls])
    test(`${mode} through strict ${provider} ${form}`, { skip: !issueTeamCoreBusiness }, async t => {
       const db = openData(':memory:'), compiler = createCompiler();
      const capability = createTeamCapability(db, { compiler });
      const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
      for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', id, { userId });
       const target = `TEAM:${id}`, origin = 'http://127.0.0.1:4317', path = `/api/shared-studio/${encodeURIComponent(target)}`;
      const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
        KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
      const protectedTables = ['tasks', 'task_events', ...teamTables.filter(table => !['team_drafts', 'team_evidence', 'team_revisions'].includes(table)),
        'shared_completion_events', 'shared_created_updates'];
      const snapshot = tables => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      const before = snapshot(protectedTables), drafts = ['team_drafts', 'team_evidence', 'team_revisions'];
       const beforeDraft = snapshot(drafts);
       const witnessCode = 'LINKED_SOURCE_WITNESS_REQUIRED';
       const comparisonCode = 'LINKED_GATE_COMPARISON_CONFLICT', comparisonPath = `${bindingPath(gate)}/comparison`;
       const comparisonRepair = mode === 'comparison-only repair';
       const rejectedComparison = ['repeated comparison', 'injected comparison'].includes(mode);
       const comparisonRetry = comparisonRepair || rejectedComparison;
       const validEquals = mode === 'valid comparison equals';
       const unrepairableComparison = ['partial comparison reversal', 'comparison with wrong denial'].includes(mode);
       const firstCode = comparisonRetry ? comparisonCode : mode === 'unrelated first' ? 'INVALID_STRUCTURED_BINDING' : witnessCode;
      const confounded = mode === 'confounded witness append';
      const incompatibleExpectation = mode === 'terminal create expectation refusal';
      const terminalRefusal = invalidAssigneeHook || incompatibleExpectation;
       const firstPositive = validEquals || unrepairableComparison || mode === 'first gate contrast'
         || mode === 'wrong gate contrast expectation' || mode === 'source gate first offer';
      const structural = mode === 'rejected gate contrast';
      const sourceGate = confounded || mode === 'source gate first offer';
       const addTag = ['add witness tag', 'ninth witness tag', 'wrong expectation'].includes(mode);
       const validAppend = mode === 'exact witness append' || mode === 'add witness tag' || confounded;
       const excludedAnchor = ['invalid anchor', 'inactive anchor', 'ninth witness tag'].includes(mode);
       const invalidRetry = excludedAnchor || mode === 'unchanged membership';
       const noRetry = ['no viable anchor', 'no room for witness'].includes(mode);
       const sameDecision = mode === 'same decision' || mode === 'equals predicate';
        const rowReply = comparisonRetry || validAppend || addTag || sameDecision || invalidRetry;
       const injected = !rowReply && !noRetry && !terminalRefusal && !firstPositive && !structural && mode !== 'unrelated first';
      const hint = 'Examples 1 and 4 (one-based) have the same link state and different expected decisions. The tags condition changes, but other facts change too.';
      const stock = sharedCompletionAuthoring({}), stockProposal = stock.tools(target).find(item => item.name === 'offer_proposal');
      const stockTool = openai ? { type: 'function', name: stockProposal.name, description: stockProposal.description,
        parameters: stockProposal.parameters, strict: true } : { name: stockProposal.name, description: stockProposal.description,
        input_schema: stockProposal.parameters, strict: true };
       let calls = 0, compiles = 0, first, sent, feedback, firstWire, failure, contrastAnchor = 0, contrastIndex;
       const compiledSources = new Map();
        const app = await createApp({ db, origin, compiler: { compile(...args) {
          compiles++;
          if (comparisonRetry) {
            const source = args[0].toString(), { entrypoint } = JSON.parse(source);
            if (calls === 1) compiledSources.set(entrypoint, source);
            else {
              const original = compiledSources.get(entrypoint);
              assert.equal(source, entrypoint === gate ? original.replace('checkTask.status ==', 'checkTask.status !=') : original);
            }
          }
          return compiler.compile(...args);
        } },
         authoring: { config,
        async fetchImpl(_, { body }) {
          try {
            const request = JSON.parse(body), last = (request.input ?? request.messages).at(-1);
            const part = openai ? last : last.content[0], repair = ++calls === 2;
            assert.ok(calls <= 2);
            if (repair) {
              assert.ok(!terminalRefusal && !firstPositive && !structural && !noRetry, 'This control must settle on the first dispatch.');
              assert.equal(part.type, openai ? 'function_call_output' : 'tool_result');
              assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
              feedback = JSON.parse(openai ? part.output : part.content);
              assert.equal(feedback.remainingAttempts, 1);
              assert.equal(feedback.diagnostics[0].code, firstCode);
               if (comparisonRetry) {
                 assert.deepEqual(feedback.diagnostics, [{ code: comparisonCode, path: comparisonPath }]);
                 assert.match(feedback.next, /Reconsider only comparison/);
                 assert.doesNotMatch(feedback.next, /\b(?:eq|ne|COMPLETED)\b/);
               } else if (confounded) {
                assert.deepEqual(feedback.diagnostics, [{ code: witnessCode, path: casesPath(gate) }]);
                assert.ok(feedback.next.endsWith(` ${hint}`));
               } else if (addTag) assert.match(feedback.next, /Examples 1 and 5 .*other facts change too/);
               else assert.doesNotMatch(feedback.next ?? '', /\(one-based\)|other facts change too/);
              assert.doesNotMatch(JSON.stringify(feedback), /equipment loan|Return check|equipment-loan|rejected-only/i);
            } else {
               const { currentContext } = JSON.parse(openai ? part.content : part.text);
               first = semanticLoanOffer(id, currentContext);
               if (mode === 'equals predicate') {
                 Object.assign(first.bindings[gate], { comparison: 'eq', status: 'OPEN' });
                 first.cases[gate][2].expect = { decision: 'ALLOW', message: '' };
               }
               if (mode === 'exact witness append') {
                 for (const row of first.cases[gate]) row.tags = ['lab', 'equipment-loan', 'north'];
               }
              if (sourceGate) asSourceGate(first, currentContext.beforeCompleteModel);
              if (invalidAssigneeHook) first.cases[invalidAssigneeHook][0].expect.assigneeId = 'rejected-only-witness-assignee';
              if (incompatibleExpectation) {
                const row = first.cases[created][0];
                assert.equal(row.expect.linked, true);
                assert.ok(Object.hasOwn(row, 'sourceDueAt'));
                row.expect = { sourceAfter: { priority: row.priority, dueAt: row.sourceDueAt, tags: row.tags } };
              }
               if (comparisonRetry || validEquals || unrepairableComparison) {
                 Object.assign(first.bindings[gate], { comparison: 'eq', status: validEquals ? 'OPEN' : 'COMPLETED' });
                 const missing = first.cases[gate].find(row => row.linkedStatus === 'MISSING');
                 if (validEquals || mode === 'partial comparison reversal') missing.expect = { decision: 'ALLOW', message: '' };
                 if (mode === 'comparison with wrong denial') missing.expect = { decision: 'DENY', message: 'Different denial' };
                 first.cases[gate].push({ ...first.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
               } else if (confounded) first.cases[gate].push({ ...first.cases[gate][0], title: 'Alternate equipment loan',
                tags: [], expect: { decision: 'ALLOW', message: '' } });
              else if (mode === 'source gate first offer') {
                first.bindings[gate].steps[1].let.cel = 'checkTask.status == "OPEN"';
                first.cases[gate][2].expect = { decision: 'ALLOW', message: '' };
              } else if (firstPositive) {
                const rows = first.cases[gate];
                if (mode === 'wrong gate contrast expectation') {
                  contrastAnchor = 1;
                  rows.push({ ...rows[contrastAnchor], tags: [], expect: rows[0].expect });
                } else {
                  const separate = { ...rows[0], title: 'Separate equipment loan' };
                  const untagged = { ...separate, tags: [], expect: { decision: 'ALLOW', message: '' } };
                  // Exercise both anchor orientations and keep the independent state group in order.
                  rows.push(openai ? separate : untagged, openai ? untagged : separate, ...rows.slice(0, 3));
                  contrastAnchor = 3;
                  contrastIndex = 4;
                }
               } else if (invalidAssigneeHook !== completed && !structural) {
                 // A well-shaped but ineffective contrast still needs the real witness repair.
                  first.cases[gate].push(structuredClone(first.cases[gate][0]));
                  if (addTag) first.cases[gate].push({ ...first.cases[gate][0], title: 'Independent open task',
                    tags: [...'abcdefgh'.slice(mode === 'ninth witness tag' ? 0 : 1)], expect: { decision: 'ALLOW', message: '' } });
                  if (mode === 'no viable anchor') {
                    for (const row of first.cases[gate]) {
                      row.tags = [...'abcdefgh'];
                      row.expect = { decision: 'ALLOW', message: '' };
                    }
                  }
                  if (mode === 'no room for witness') first.cases[gate].push(...structuredClone(first.cases[gate]));
               }
            }
             const offer = structuredClone(first);
             if (repair && comparisonRetry) offer.bindings[gate].comparison = 'ne';
             else if (repair || invalidAssigneeHook === completed) {
               const anchor = addTag ? offer.cases[gate].at(-1) : offer.cases[gate][0];
               offer.cases[gate].push(addTag
                 ? { ...anchor, tags: [...anchor.tags, 'equipment-loan'], expect: offer.cases[gate][0].expect }
                  : { ...anchor, tags: anchor.tags.filter(tag => tag !== 'equipment-loan'),
                    expect: sameDecision ? anchor.expect : { decision: 'ALLOW', message: '' } });
            }
            if (repair) {
              mutate(offer);
              sent = structuredClone(offer);
            } else if (mode === 'unrelated first') offer.bindings[created].args.push(offer.bindings[created].args[0]);
             if (compactRows) for (const hook of [created, gate, completed]) offer.cases[hook] = compact(offer.cases[hook]);
             if (compactRows && mode === 'exact witness append') {
               const gateCases = offer.cases[gate];
               for (const row of gateCases.rows) {
                 if (!row.changes.some(change => change.field === 'tags'))
                   row.changes.push({ field: 'tags', value: gateCases.baseline.tags });
               }
               gateCases.baseline.tags = ['baseline-only'];
             }
            const tool = request.tools.find(item => item.name === 'offer_proposal');
            assert.equal(tool.strict, true);
            const fullWire = studioWire([stockTool], offer);
             if (!repair) firstWire = structural && openai ? fullWire : firstGateWire([tool], offer, contrastAnchor, addTag ? 3 : contrastIndex);
             const rows = fullWire.hooks[gate].cases;
             const row = (compactRows ? rows.rows : rows).at(-1);
             const narrowed = repair && mode !== 'unrelated first';
              const retryRow = comparisonRetry ? { comparison: mode === 'repeated comparison' ? 'eq' : 'ne' } : sourceGate ? row : {
                from: addTag || mode === 'invalid anchor' ? 5 : mode === 'inactive anchor' ? 2 : 1,
               present: addTag || mode === 'unchanged membership', expect: row.expect,
             };
              const wire = !repair ? firstWire : mode === 'injected comparison' ? { ...retryRow, hooks: fullWire.hooks }
                : !narrowed ? fullWire : injected
               ? mode === 'prior-row drift' ? { ...retryRow, hooks: fullWire.hooks } : fullWire : retryRow;
             const schema = tool.parameters ?? tool.input_schema;
             if (mode === 'first gate contrast') {
               function assertBareReferences(node) {
                 if (node === null || typeof node !== 'object') return;
                 if (Object.hasOwn(node, '$ref')) assert.deepEqual(Object.keys(node), ['$ref']);
                 for (const child of Object.values(node)) assertBareReferences(child);
               }
               assertBareReferences(schema);
               const linked = schema.properties.hooks.properties[gate].anyOf.find(
                 branch => branch.properties?.binding.$ref === '#/$defs/linked-binding');
               const forms = linked.properties.cases.anyOf;
               assert.deepEqual(forms.map(form => Object.hasOwn(form.properties, 'baseline')), [false, true]);
               for (const form of forms) {
                 assert.deepEqual(form.properties.contrast.properties.tags, {
                   ...schema.$defs['fact-tags'],
                   description: 'Complete replacement tags. Change whether the gate tag is present.',
                 });
               }
             }
             const validate = new Ajv().compile(schema);
            if (narrowed) {
              assert.equal(schema.additionalProperties, false);
               assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(retryRow).sort());
                if (comparisonRetry) assert.deepEqual(schema.properties.comparison.enum, ['eq', 'ne']);
                else if (!sourceGate) assert.deepEqual(schema.properties.from.enum, mode === 'equals predicate' ? [1, 4]
                 : addTag && mode !== 'ninth witness tag' ? [1, 3, 4, 5] : [1, 3, 4]);
              assert.equal(validate(fullWire), false);
              assert.equal(part[openai ? 'call_id' : 'tool_use_id'], 'append-1');
              const originalCall = openai ? request.input.at(-2) : request.messages.at(-2).content[0];
              assert.equal(originalCall[openai ? 'call_id' : 'id'], 'append-1');
              assert.deepEqual(openai ? JSON.parse(originalCall.arguments) : originalCall.input, firstWire);
            } else if (repair) assert.deepEqual(tool, stockTool);
            if (structural && !openai) wire.hooks[gate].cases.contrast.title = 'rejected-only-witness-override';
              assert.equal(validate(wire), !(structural || narrowed && (injected || excludedAnchor || mode === 'injected comparison')),
                JSON.stringify(validate.errors));
            if (mode === 'first gate contrast') {
              assert.equal(validate(fullWire), false);
              const read = stock.firstOffer(target).readArguments;
              for (const from of [0, 1.5, contrastIndex + 1]) {
                const mutated = structuredClone(wire);
                mutated.hooks[gate].cases.contrast.from = from;
                assert.throws(() => read(mutated), { code: 'INVALID_TOOL_ARGUMENTS', stopRepair: true });
              }
              const tooMany = [...first.cases[gate], first.cases[gate][0]].map((example, index) =>
                ({ ...example, id: `example-${index + 1}` }));
              assert.equal(tooMany.length, 9);
              assert.throws(() => completionCases(tooMany, COMPLETION_GATE_CHECK), { status: 400 });
            }
            if (validAppend && narrowed) {
              const bytes = value => Buffer.byteLength(JSON.stringify(value));
              const fullRequest = bytes({ ...request, tools: [stockTool] }), rowRequest = Buffer.byteLength(body);
               assert.ok(bytes(retryRow) < bytes(fullWire) && rowRequest < fullRequest && rowRequest <= 131072);
               t.diagnostic(`UTF-8 retry: ${bytes(fullWire)} → ${bytes(retryRow)} argument bytes; ${fullRequest} → ${rowRequest} request bytes`);
            }
            const usage = { input_tokens: 10, output_tokens: 10 }, call = `append-${calls}`;
            return Response.json(openai
              ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(wire) }], usage }
              : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: wire }], usage });
          } catch (cause) { failure = cause; throw cause; }
        },
       } });
       t.after(async () => { await app.close(); await capability.close(); db.close(); });
       let cookie, token;
       async function request(method, url, payload) {
         const response = await app.inject({ method, url, headers: { host: new URL(origin).host, origin,
           ...(cookie && { cookie }), ...(token && { 'x-session-context': token }) }, payload });
         assert.equal(response.statusCode, 200, `${method} ${url.split('?')[0]}`);
         if (method === 'POST' && url === '/api/session') cookie = response.headers['set-cookie'].split(';')[0];
         return response.json();
       }
       token = (await request('GET', '/api/session')).contextToken;
       token = (await request('POST', '/api/session', { userId: 'maya' })).contextToken;
       const blank = await request('GET', path + '?discussion=new');
       assert.equal(blank.conversation, null);
       assert.equal(blank.review.draftVersion, 0);
       const { conversation: start } = await request('POST', path + '/turn?discussion=new', { operationId: randomUUID(), text: loanRequest,
         expectedVersion: 0, expectedDraftVersion: 0 });
       const read = () => request('GET', path + '?discussion=' + start.id);
       let { conversation } = await read();
       const deadline = Date.now() + 15000;
       while (conversation.status === 'RUNNING' && Date.now() < deadline) {
         await delay(25);
         ({ conversation } = await read());
       }
      if (failure) throw failure;
       assert.equal(calls, terminalRefusal || firstPositive || structural || noRetry ? 1 : 2);
      assert.deepEqual(snapshot(protectedTables), before);
      assert.deepEqual(snapshot(drafts), beforeDraft);
      const journal = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(conversation.runId);
      assert.deepEqual(journal.map(row => [row.kind, row.outcome]), [
        ['provider', 'SUCCESS'], ['tool', firstPositive ? 'SUCCESS' : 'REJECTED'],
          ...(terminalRefusal || firstPositive || structural || noRetry ? [] : [['provider', 'SUCCESS'], ['tool',
             sameDecision || injected || invalidRetry || rejectedComparison ? 'REJECTED' : 'SUCCESS']]),
      ]);
      const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(conversation.id);
      if (terminalRefusal) {
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
        assert.equal(conversation.canConfirm, false);
        assert.equal(conversation.offer, null);
        assert.equal(conversation.confirmation, null);
        assert.deepEqual(JSON.parse(view), { code: 'SHARED_OFFER_INVALID' });
        const [hook, field] = incompatibleExpectation ? [created, 'sourceAfter'] : [invalidAssigneeHook, 'assigneeId'];
        assert.deepEqual(JSON.parse(state).offerDiagnostic, { code: 'INVALID_HOOK_EXAMPLES',
          path: `/hooks/${hook}/cases/${compactRows ? 'rows/' : ''}0/expect/${field}` });
         assert.deepEqual((await read()).conversation, conversation);
        assert.equal(compiles, 3);
      } else if (structural) {
        assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
        assert.equal(conversation.offer, null);
        assert.equal(conversation.canConfirm, false);
        assert.equal(compiles, 0);
         } else if (injected || invalidRetry || rejectedComparison) {
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
        assert.equal(conversation.offer, null);
        assert.equal(conversation.canConfirm, false);
        assert.deepEqual(JSON.parse(view), { code: 'SHARED_OFFER_INVALID' });
         assert.deepEqual(JSON.parse(state).offerDiagnostic, rejectedComparison ? { code: comparisonCode, path: comparisonPath }
           : { code: 'INVALID_HOOK_EXAMPLES', path: casesPath(gate) });
        assert.equal(compiles, 3);
        } else if (noRetry || sameDecision) {
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.offer, null);
        assert.equal(JSON.parse(state).offerDiagnostic.code, witnessCode);
         assert.equal(compiles, noRetry ? 3 : 6);
       } else if (validAppend || mode === 'wrong expectation' || firstPositive || comparisonRepair) {
        assert.equal(conversation.canConfirm, true, JSON.parse(state).repairStop?.reason);
        if (firstPositive) sent = first;
         else if (!comparisonRepair) assert.match(feedback.next, /Append exactly one/);
         const expectedBindings = structuredClone(first.bindings);
         if (comparisonRepair) expectedBindings[gate].comparison = 'ne';
         assert.deepEqual(sent.bindings, expectedBindings);
         assert.deepEqual(sent.orderedSequence, first.orderedSequence);
         if (comparisonRepair) assert.deepEqual(sent.cases, first.cases);
         else if (!firstPositive) assert.deepEqual(sent.cases[gate].slice(0, -1), first.cases[gate]);
         const { conversation: checked } = await request('POST', path + '/confirm?discussion=' + conversation.id, { runId: conversation.runId,
           expectedVersion: conversation.version, offerDigest: conversation.offer.digest });
        const { eligible, revisionId, evidenceId, status } = checked.confirmation;
         const expectedPass = !unrepairableComparison && mode !== 'wrong expectation' && mode !== 'wrong gate contrast expectation';
        assert.equal(eligible, expectedPass);
        assert.equal(status, expectedPass ? 'CHECKED' : 'CHECK_FAILED');
        const { report } = capability.evidence('maya', id, evidenceId);
        const { manifest, sourceBundle, artifacts } = capability.source('maya', id, revisionId);
        assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
        assert.equal(report.harness, TEAM_CORE_BUSINESS_CHECK);
        for (const hook of [created, gate, completed])
          assert.deepEqual(sourceBundle.cases[hook], sent.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
        const offer = JSON.parse(view).proposal;
        assert.deepEqual(sourceBundle.orderedSequence, offer.orderedSequence);
        const artifactBytes = Object.fromEntries(Object.keys(sourceBundle.sources).map(hook =>
          [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
        const bundle = readTaskBundle('TEAM', id, sourceBundle.sources, artifactBytes, sourceBundle.cases, manifest,
          undefined, undefined, sourceBundle.orderedSequence);
        assert.equal(offer.artifactDigest, bundle.executableIdentity);
        assert.equal(bundleProofMatches(bundle, revisionId, report), expectedPass);
        assert.equal(report.reports[gate].passed, expectedPass);
         assert.equal(report.miniApp.cases.every(row => row.verdict.status === 'PASS'), !unrepairableComparison);
         const reopened = await read();
         assert.equal(reopened.review.on, false);
         assert.deepEqual(reopened.review.orderedExamples, conversation.offer.orderedExamples);
         assert.deepEqual(reopened.conversation.confirmation, checked.confirmation);
          if (mode === 'first gate contrast' || mode === 'exact witness append' || comparisonRepair) {
          const create = (ref, tag) => ({ op: 'create', actor: 'member', ref, title: 'Independent loan', tags: [tag],
            priority: 'low', notes: '', dueAt: null });
          const complete = (ref, actor = 'admin') => ({ op: 'complete', actor, ref });
          const now = () => Math.floor(performance.now()), expires = now() + 15000;
          const proofLease = { now, remaining: () => expires - now(), signal: AbortSignal.timeout(15000) };
          const observed = await observeNativeTeamBusinessCase(bundle, revisionId, { id: 'independent', actors: [
            { id: 'member', userId: 'sam', role: 'MEMBER' }, { id: 'admin', userId: 'maya', role: 'ADMIN' },
          ], actions: [
            create('first', 'equipment-loan'), create('second', 'equipment-loan'), complete('first'),
            complete('second.child', 'member'), complete('first'), complete('first.child', 'member'), complete('first'),
            create('miss', 'equipment-loans'), complete('miss'),
          ] }, () => proofLease.signal.throwIfAborted(), proofLease);
          assert.deepEqual(observed.map(({ human, effect }) => [human.statusCode, effect.kind, effect.title, effect.linked, effect.assigneeId]), [
            [201, 'create', 'Return check', true, 'sam'], [201, 'create', 'Return check', true, 'sam'],
            [422, 'none', undefined, undefined, undefined], [200, 'none', undefined, undefined, undefined],
            [422, 'none', undefined, undefined, undefined], [200, 'none', undefined, undefined, undefined],
            [200, 'create', 'Clean and reshelve', false, null], [201, 'none', undefined, undefined, undefined],
            [200, 'none', undefined, undefined, undefined],
          ]);
        }
        if (confounded) {
          assert.equal(report.reports[gate].checks.length, 5);
          assert.equal(report.sequence.passed, true);
        }
        assert.deepEqual(snapshot(protectedTables), before);
        assert.equal(calls, firstPositive ? 1 : 2);
      } else {
        assert.equal(conversation.status, 'AWAITING_USER');
        assert.equal(conversation.offer, null);
        assert.deepEqual(JSON.parse(state).repairStop, { reason: 'HOOK_EXAMPLES_DIFFERED', firstRejectionCode: firstCode });
        assert.equal(compiles, mode === 'unrelated first' ? 0 : 3);
      }
      const transcript = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(conversation.id);
      assert.doesNotMatch(state + view + JSON.stringify(transcript),
        /rejected-only-witness|remainingAttempts|witnessAppend|one-based|other facts change too|Return only the new row|"contrast"\s*:/);
      if (incompatibleExpectation) assert.doesNotMatch(state + view + JSON.stringify(transcript), /"sourceAfter"\s*:/);
       const { allowance } = await request('GET', '/api/authoring/setup');
       assert.equal(allowance.heldMicros, 0);
    });
}

for (const repairField of ['linked witness', 'comparison'])
test(`Team /12 same-discussion revision repairs only its ${repairField}`, { skip: !issueTeamCoreBusiness }, async t => {
  const comparison = repairField === 'comparison';
  const db = openData(':memory:'), compiler = createCompiler(), capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
  for (const userId of ['sam', 'leo']) teamProjectService(db).addMember('maya', id, { userId });
  const origin = 'http://127.0.0.1:4317', target = `TEAM:${id}`, path = `/api/shared-studio/${encodeURIComponent(target)}`;
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '3.096576', OPENAI_API_KEY: 'offline' });
  const title = 'Clean and stow', renamed = value => JSON.parse(JSON.stringify(value).replaceAll('Clean and reshelve', title));
  let original, revised, revisionWire, calls = 0, failure;
  const witness = { from: 1, present: false, expect: { decision: 'ALLOW', message: '' } };
  const app = await createApp({ db, origin, compiler, authoring: { config, async fetchImpl(_, { body }) {
    try {
      const request = JSON.parse(body), last = request.input.at(-1);
      const tool = request.tools.find(item => item.name === 'offer_proposal');
      assert.equal(tool.strict, true);
      let args;
      if (++calls === 1 || calls === 4) {
        const { currentContext } = JSON.parse(last.content);
        original = semanticLoanOffer(id, currentContext);
        original.cases[gate].push({ ...original.cases[gate][0], tags: [], expect: witness.expect });
        args = firstGateWire(request.tools, original);
      } else if (calls === 2 || calls === 5) {
        const { currentContext } = JSON.parse(last.content);
        assert.equal(currentContext.currentDraft.draftVersion, calls === 2 ? 1 : 2);
        assert.deepEqual(tool.parameters, sharedCompletionAuthoring({}).tools(target).find(item => item.name === tool.name).parameters);
        revised = renamed(original);
        if (comparison) revised.bindings[gate].comparison = 'eq';
        else revised.cases[gate].pop();
        const cases = { ...revised.cases, [gate]: compact(revised.cases[gate]) };
        revisionWire = args = studioWire(request.tools, { ...revised, cases });
      } else {
        assert.ok(calls === 3 || calls === 6);
        assert.deepEqual(request.tools.map(item => item.name), ['offer_proposal']);
        assert.equal(last.call_id, `revision-${calls - 1}`);
        assert.deepEqual(JSON.parse(request.input.at(-2).arguments), revisionWire);
        const feedback = JSON.parse(last.output);
        assert.deepEqual(feedback.diagnostics, [comparison
          ? { code: 'LINKED_GATE_COMPARISON_CONFLICT', path: `${bindingPath(gate)}/comparison` }
          : { code: 'LINKED_SOURCE_WITNESS_REQUIRED', path: casesPath(gate) }]);
        assert.equal(feedback.remainingAttempts, 1);
        if (calls === 6) {
          assert.deepEqual(tool.parameters.required, ['hooks', 'orderedSequence']);
          return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 }, output: [] });
        }
        if (comparison) {
          assert.equal(calls, 3);
          assert.deepEqual(tool.parameters.required, ['comparison']);
          args = { comparison: 'ne' };
        } else {
          assert.deepEqual(tool.parameters.required, ['from', 'present', 'expect']);
          assert.deepEqual(tool.parameters.properties.from.enum, [1, 3]);
          args = witness;
        }
      }
      const validate = new Ajv().compile(tool.parameters);
      assert.ok(validate(args), JSON.stringify(validate.errors));
      return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
        output: [{ type: 'function_call', call_id: `revision-${calls}`, name: tool.name, arguments: JSON.stringify(args) }] });
    } catch (error) { failure = error; throw error; }
  } } });
  t.after(async () => { await app.close(); await capability.close(); db.close(); });
  let cookie, token;
  async function request(method, url, payload) {
    const response = await app.inject({ method, url, headers: { host: new URL(origin).host, origin,
      ...(cookie && { cookie }), ...(token && { 'x-session-context': token }) }, payload });
    assert.equal(response.statusCode, 200, `${method} ${url}`);
    if (method === 'POST' && url === '/api/session') cookie = response.headers['set-cookie'].split(';')[0];
    return response.json();
  }
  token = (await request('GET', '/api/session')).contextToken;
  token = (await request('POST', '/api/session', { userId: 'maya' })).contextToken;
  const read = discussion => request('GET', `${path}?discussion=${discussion}`);
  async function turn(discussion, expectedVersion, expectedDraftVersion, text) {
    let { conversation } = await request('POST', `${path}/turn?discussion=${discussion}`,
      { operationId: randomUUID(), expectedVersion, expectedDraftVersion, text });
    const deadline = Date.now() + 15000;
    while (conversation.status === 'RUNNING' && Date.now() < deadline) {
      await delay(25);
      ({ conversation } = await read(conversation.id));
    }
    if (failure) throw failure;
    return conversation;
  }
  const confirm = ({ id, runId, version, offer }) => request('POST', `${path}/confirm?discussion=${id}`,
    { runId, expectedVersion: version, offerDigest: offer.digest });
  const tables = ['team_revisions', 'team_evidence', 'team_drafts'];
  const snapshot = names => names.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const protectedTables = ['tasks', 'task_events', ...teamTables.filter(table => !tables.includes(table))];
  const protectedBefore = snapshot(protectedTables);
  const empty = snapshot(tables);
  assert.equal((await read('new')).conversation, null);
  const v1 = await turn('new', 0, 0, loanRequest);
  assert.equal(v1.canConfirm, true);
  assert.deepEqual(snapshot(tables), empty);
  const { conversation: checkedV1 } = await confirm(v1);
  const oldReceipt = checkedV1.confirmation;
  assert.equal(oldReceipt.eligible, true);
  assert.equal(oldReceipt.draftVersion, 1);
  const old = capability.source('maya', id, oldReceipt.revisionId);
  const oldProof = capability.evidence('maya', id, oldReceipt.evidenceId);
  assert.equal(old.manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  const before = snapshot(tables);
  const v2 = await turn(v1.id, checkedV1.version, 1, `Change the cleanup task title to ${title}.`);
  assert.equal(v2.id, v1.id);
  assert.equal(v2.canConfirm, true);
  assert.deepEqual(snapshot(tables), before);
  const dispatches = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(v2.runId);
  assert.deepEqual(dispatches.map(({ kind, outcome }) => [kind, outcome]), [
    ['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS'], ['tool', 'SUCCESS'],
  ]);
  const { conversation: checkedV2 } = await confirm(v2);
  const receipt = checkedV2.confirmation;
  assert.equal(receipt.status, 'CHECKED');
  assert.equal(receipt.eligible, true);
  assert.equal(receipt.draftVersion, 2);
  assert.deepEqual(capability.source('maya', id, oldReceipt.revisionId), old);
  assert.deepEqual(capability.evidence('maya', id, oldReceipt.evidenceId), oldProof);
  const { manifest, sourceBundle, artifacts } = capability.source('maya', id, receipt.revisionId);
  assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  assert.deepEqual(sourceBundle, renamed(old.sourceBundle));
  assert.equal(sourceBundle.cases[gate].length, 4);
  const bytes = Object.fromEntries(Object.keys(sourceBundle.sources).map(hook => [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
  const bundle = readTaskBundle('TEAM', id, sourceBundle.sources, bytes, sourceBundle.cases, manifest, undefined, undefined, sourceBundle.orderedSequence);
  const { report } = capability.evidence('maya', id, receipt.evidenceId);
  assert.ok(bundleProofMatches(bundle, receipt.revisionId, report));
  assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
  const now = () => Math.floor(performance.now()), expires = now() + 15000;
  const lease = { now, remaining: () => expires - now(), signal: AbortSignal.timeout(15000) };
  const create = (ref, tag) => ({ op: 'create', actor: 'member', ref, title: 'Independent loan', tags: [tag], priority: 'low', notes: '', dueAt: null });
  const complete = (ref, actor = 'admin') => ({ op: 'complete', actor, ref });
  const observed = await observeNativeTeamBusinessCase(bundle, receipt.revisionId, { id: 'independent', actors: [
    { id: 'member', userId: 'sam', role: 'MEMBER' }, { id: 'admin', userId: 'maya', role: 'ADMIN' },
  ], actions: [
    create('match', 'equipment-loan'), complete('match.child', 'member'), complete('match'),
    create('miss', 'equipment-loans'), complete('miss'),
  ] }, () => lease.signal.throwIfAborted(), lease);
  assert.deepEqual(observed.map(({ human, effect }) => [human.statusCode, effect.kind, effect.title]), [
    [201, 'create', 'Return check'], [200, 'none', undefined], [200, 'create', title],
    [201, 'none', undefined], [200, 'none', undefined],
  ]);
  const reopened = await read(v1.id);
  assert.deepEqual(reopened.conversation.confirmation, receipt);
  assert.deepEqual(reopened.review.orderedExamples, v2.offer.orderedExamples);
  assert.equal(reopened.review.on, false);
  assert.deepEqual(snapshot(protectedTables), protectedBefore);
  const saved = snapshot(tables);
  const unrelated = await turn('new', 0, 2, loanRequest);
  assert.notEqual(unrelated.id, v1.id);
  assert.equal(unrelated.canConfirm, true);
  const unrelatedRevision = await turn(unrelated.id, unrelated.version, 2, `Change the cleanup task title to ${title}.`);
  if (comparison) {
    assert.equal(unrelatedRevision.canConfirm, true);
    assert.equal(calls, 5);
  } else {
    assert.equal(unrelatedRevision.code, 'SHARED_OFFER_INVALID');
    assert.equal(unrelatedRevision.offer, null);
    assert.equal(unrelatedRevision.canConfirm, false);
    assert.equal(calls, 6);
  }
  assert.deepEqual(snapshot(tables), saved);
  assert.deepEqual(snapshot(protectedTables), protectedBefore);
});

for (const provider of ['openai', 'anthropic'])
test(`Team /12 semantic event conjunction through strict ${provider}`, { skip: !issueTeamCoreBusiness }, async t => {
  const openai = provider === 'openai', db = openData(':memory:'), compiler = createCompiler();
  const lifecycle = createLifecycle(db, { compiler }), capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline intake desk' });
  teamProjectService(db).addMember('maya', id, { userId: 'sam' });
  const target = `TEAM:${id}`, lease = { sessionId: 'event-conjunction', current: () => true };
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '3.096576',
    KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
  const text = 'When someone adds a task tagged intake, set its priority to high, clear its due date, and add the ready tag.'
    + ' When that same intake task is completed, create a task called Archive receipt in the same project only if it has the ready tag.';
  const dueAt = '2026-05-16T09:45:00.000Z';
  const tags = ['intake', 'ready'], near = ['intakes', 'ready'];
  const snapshot = tables => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const drafts = ['team_drafts', 'team_evidence', 'team_revisions'];
  const protectedTables = ['tasks', 'task_events', 'shared_completion_events', 'shared_created_updates',
    ...teamTables.filter(table => !drafts.includes(table))];
  const before = snapshot(protectedTables), beforeDraft = snapshot(drafts);
  const compactBinding = ({ name, domain, steps }, tag) => {
    const action = steps.at(-1);
    return { name, domain, tag, action: action.call, args: action.args.map(({ name, value }) => ({
      name, value: name === 'projectId' ? { ref: 'sourceProjectId' } : { literal: value.literal },
    })) };
  };
  const stock = sharedCompletionAuthoring({});
  const stockProposal = stock.tools(target).find(item => item.name === 'offer_proposal');
  let calls, invalid, repairMode, firstWire, expected, failure, compiles = 0;
  const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
    sharedCompletionCompiler: { compile(...args) { compiles++; return compiler.compile(...args); } },
    async fetchImpl(_, { body }) {
      try {
        const request = JSON.parse(body), last = openai ? request.input.at(-1) : request.messages.at(-1).content[0];
        const tool = request.tools.find(item => item.name === 'offer_proposal');
        assert.equal(tool.strict, true);
        const usage = { input_tokens: 10, output_tokens: 10 };
        const reply = wire => Response.json(openai
          ? { status: 'completed', usage, output: [{ type: 'function_call', call_id: `conjunction-${calls}`, name: tool.name, arguments: JSON.stringify(wire) }] }
          : { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `conjunction-${calls}`, name: tool.name, input: wire }] });
        if (++calls === 2) {
          assert.equal(last.type, openai ? 'function_call_output' : 'tool_result');
          assert.deepEqual(request.tools.map(item => item.name), ['offer_proposal']);
          const schema = tool.parameters ?? tool.input_schema;
          const feedback = JSON.parse(openai ? last.output : last.content);
          assert.equal(feedback.remainingAttempts, 1);
          if (repairMode) {
            assert.equal(compiles, 2);
            assert.equal(feedback.saved, false);
            assert.deepEqual(feedback.diagnostics, [{ code: 'TEAM_SEQUENCE_REQUIRED', path: '/orderedSequence' }]);
            assert.match(feedback.next, /Return only orderedSequence/);
            const earlier = openai ? request.input.at(-2) : request.messages.at(-2).content[0];
            assert.deepEqual(openai ? JSON.parse(earlier.arguments) : earlier.input, firstWire);
            assert.equal(openai ? last.call_id : last.tool_use_id, 'conjunction-1');
            assert.deepEqual(schema.required, ['orderedSequence']);
            assert.deepEqual(Object.keys(schema.properties), ['orderedSequence']);
            assert.equal(schema.additionalProperties, false);
            const valid = { orderedSequence: expected.orderedSequence };
            const changedHooks = structuredClone(firstWire.hooks);
            changedHooks[completed].binding.tag = 'ready';
            const candidates = { exact: valid, missing: {}, null: { orderedSequence: null },
              empty: { orderedSequence: [] }, injected: { ...valid, hooks: changedHooks } };
            const validate = new Ajv().compile(schema);
            assert.ok(validate(valid));
            for (const mode of ['missing', 'null', 'injected']) assert.equal(validate(candidates[mode]), false);
            return reply(candidates[repairMode]);
          }
          assert.ok(invalid);
          assert.deepEqual(schema, stockProposal.parameters);
          assert.equal(tool.description, stockProposal.description);
          assert.deepEqual(feedback.diagnostics, [{ code: 'INVALID_STRUCTURED_BINDING', path: `${bindingPath(completed)}/tag` }]);
          return Response.json(openai ? { status: 'completed', usage, output: [] }
            : { stop_reason: 'end_turn', usage, content: [] });
        }
        assert.equal(calls, 1);
        const { currentContext } = JSON.parse(openai ? last.content : last.text);
        const source = sourceUpdateOffer(id, currentContext.createdModel, created);
        const archive = authoredTaskBundle(id, { TaskBeforeCreate: currentContext.beforeCreateModel,
          TaskCreated: currentContext.createdModel, TaskCompleted: currentContext.model });
        const completion = JSON.parse(archive.bindings[completed]);
        completion.steps[1].let.cel = '"intake" in source.tags && "ready" in source.tags';
        source.bindings[completed] = JSON.stringify(completion);
        const [hit, miss] = archive.cases[completed];
        source.cases[completed] = [{ ...hit, tags }, { ...miss, tags: ['intake'] }, { ...miss, tags: near }];
        if (!openai) source.cases[completed].forEach((row, index) => { row.title += ` ${index + 1}`; });
        const sequence = (id, inputTags, match) => ({ id, name: id,
          actors: [{ id: 'creator', userId: 'sam' }, { id: 'admin', userId: 'maya' }],
          actions: [{ op: 'create', actor: 'creator', ref: 'record', title: 'File intake', tags: inputTags, priority: 'low',
            notes: '', dueAt, occurredAt: hit.occurredAt, expect: { result: 'saved', message: null },
            effect: match ? { kind: 'update', fields: [{ name: 'priority', value: 'high' }, { name: 'dueAt', value: null },
              { name: 'tags', value: tags }] } : { kind: 'none' } },
          { op: 'complete', actor: 'admin', ref: 'record', expect: { result: 'completed', message: null },
            effect: match ? { kind: 'create', title: 'Archive receipt', notes: 'Keep the intake record.',
              tags: [], priority: 'normal', dueAt: null, linked: false, assigneeId: null } : { kind: 'none' } }] });
        const offer = { ...studioOffer(source), orderedSequence: [sequence('matching', ['intake'], true), sequence('near', near, false)] };
        expected = offer;
        const schema = tool.parameters ?? tool.input_schema;
        for (const hook of [created, completed]) {
          assert.deepEqual(schema.properties.hooks.properties[hook], stockProposal.parameters.properties.hooks.properties[hook]);
        }
        const validate = new Ajv().compile(schema);
        assert.ok(validate(studioWire(request.tools, offer)), 'Existing source form must still validate');
        const semantic = { ...offer, bindings: { ...offer.bindings,
          [created]: compactBinding(offer.bindings[created], 'intake'),
          [completed]: compactBinding(offer.bindings[completed], invalid ?? tags) } };
        if (repairMode && !openai) semantic.cases = { ...offer.cases, [created]: compact(offer.cases[created]), [completed]: compact(offer.cases[completed]) };
        const wire = firstWire = studioWire(request.tools, repairMode ? { ...semantic, orderedSequence: null } : semantic);
        assert.ok(validate(wire), JSON.stringify(validate.errors));
        const malformed = structuredClone(wire);
        malformed.hooks[completed].binding.tag = ['intake', { tag: 'ready' }];
        assert.equal(validate(malformed), false);
        return reply(wire);
      } catch (error) { failure = error; throw error; }
    },
  });
  t.after(async () => { await service.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion;
  const ledger = runId => db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal')
    .all(runId).map(({ kind, outcome }) => [kind, outcome]);
  async function send(invalidTags, mode) {
    invalid = invalidTags; repairMode = mode; calls = 0; compiles = 0;
    const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(), text,
      expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
    const { conversation } = await api.wait('maya', target, lease, start.id);
    if (failure) throw failure;
    assert.deepEqual(snapshot(protectedTables), before);
    assert.deepEqual(snapshot(drafts), beforeDraft);
    assert.equal(service.allowance().heldMicros, 0);
    return conversation;
  }
  for (const invalidTags of openai ? [['intake', 'intake'], ['intake', 'ready', 'other']] : [['intake', 'Ready']]) {
    const stopped = await send(invalidTags);
    assert.equal(calls, 2);
    assert.equal(compiles, 0);
    assert.equal(stopped.code, 'SHARED_OFFER_INVALID');
    assert.equal(stopped.offer, null);
    assert.deepEqual(ledger(stopped.runId), [['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS']]);
  }
  const readProposal = conversation => JSON.parse(db.prepare('SELECT view FROM authoring_conversations WHERE id=?').get(conversation.id).view).proposal;
  const direct = await send();
  assert.equal(calls, 1);
  assert.equal(compiles, 2);
  assert.equal(direct.canConfirm, true);
  assert.deepEqual(ledger(direct.runId), [['provider', 'SUCCESS'], ['tool', 'SUCCESS']]);
  const original = readProposal(direct);
  for (const [mode, code] of [['missing', 'REQUIRED_FIELD'], ['null', 'WRONG_FIELD_TYPE'],
    ['empty', 'TEAM_EXAMPLE_SEQUENCE_INVALID'], ['injected', 'UNEXPECTED_FIELD']]) {
    const stopped = await send(undefined, mode);
    assert.equal(calls, 2);
    assert.equal(compiles, mode === 'empty' ? 4 : 2);
    assert.equal(stopped.code, 'SHARED_OFFER_INVALID');
    assert.equal(stopped.canConfirm, false);
    assert.equal(stopped.offer, null);
    assert.deepEqual(ledger(stopped.runId), [['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS'], ['tool', 'REJECTED']]);
    const { state } = db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(stopped.id);
    assert.equal(JSON.parse(state).offerDiagnostic.code, code);
  }
  const conversation = await send(undefined, 'exact');
  assert.equal(calls, 2);
  assert.equal(compiles, 4);
  assert.equal(conversation.canConfirm, true);
  assert.deepEqual(ledger(conversation.runId), [['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS'], ['tool', 'SUCCESS']]);
  const offer = readProposal(conversation);
  assert.deepEqual(offer.offer, original.offer);
  assert.deepEqual(offer.orderedSequence, original.orderedSequence);
  assert.equal(offer.artifactDigest, original.artifactDigest);
  const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
    expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
  const { status, eligible, revisionId, evidenceId } = checked.confirmation;
  assert.equal(status, 'CHECKED');
  assert.equal(eligible, true);
  const { manifest, sourceBundle, artifacts } = capability.source('maya', id, revisionId);
  const { report } = capability.evidence('maya', id, evidenceId);
  assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  for (const hook of [created, completed])
    assert.deepEqual(sourceBundle.cases[hook], expected.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
  assert.deepEqual(sourceBundle.orderedSequence, offer.orderedSequence);
  const bytes = Object.fromEntries([created, completed].map(hook => [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
  const bundle = readTaskBundle('TEAM', id, sourceBundle.sources, bytes, sourceBundle.cases, manifest,
    undefined, undefined, sourceBundle.orderedSequence);
  assert.equal(offer.artifactDigest, bundle.executableIdentity);
  assert.ok(bundleProofMatches(bundle, revisionId, report));
  assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
  const now = () => Math.floor(performance.now()), expires = now() + 15000;
  const proofLease = { now, remaining: () => expires - now(), signal: AbortSignal.timeout(15000) };
  const observed = await observeNativeTeamBusinessCase(bundle, revisionId, { id: 'independent-intake', actors: [
    { id: 'member', userId: 'sam', role: 'MEMBER' }, { id: 'admin', userId: 'maya', role: 'ADMIN' },
  ], actions: [
    { op: 'create', actor: 'member', ref: 'record', title: 'Independent intake', tags: ['intake'], priority: 'low', notes: '', dueAt },
    { op: 'complete', actor: 'admin', ref: 'record' },
  ] }, () => proofLease.signal.throwIfAborted(), proofLease);
  assert.deepEqual(observed.map(({ human, effect }) => [human.statusCode, effect]), [
    [201, { kind: 'update', fields: { priority: 'high', dueAt: null, tags } }],
    [200, { kind: 'create', title: 'Archive receipt', notes: 'Keep the intake record.', tags: [], priority: 'normal',
      dueAt: null, linked: false, assigneeId: null }],
  ]);
  assert.equal(observed[0].receipt.result.value.id, observed[1].target);
  const binding = bundle.bindings[completed], [same] = binding.cases;
  const independent = await checkSharedCompletion({ ...binding, cases: [
    { ...same, id: 'same-intake-ready' },
    { ...same, id: 'same-without-ready', tags: ['intake'], expect: null },
    { ...same, id: 'same-non-intake-ready', tags: near, expect: null },
  ] }, revisionId, 'maya', ['sam'], () => {}, bundle);
  assert.deepEqual(independent.checks.map(({ status, effect, branch }) => [status, effect, branch]), [
    ['CREATED', 'CONFIRMED', 'CREATED'], ['NO_OP', 'NONE', 'SKIPPED'], ['NO_OP', 'NONE', 'SKIPPED'],
  ]);
  assert.ok(independent.checks.slice(1).every(({ observed }) => observed === null));
  const review = api.review('maya', target, lease);
  assert.equal(review.on, false);
  assert.deepEqual(review.orderedExamples, conversation.offer.orderedExamples);
  assert.deepEqual(review.behavior, conversation.messages.findLast(row => row.offer).offer);
  assert.deepEqual(api.read('maya', target, lease, conversation.id).conversation.confirmation, checked.confirmation);
  assert.deepEqual(snapshot(protectedTables), before);
});

test('Team /12 verifies a save effect followed by a nonlinked completion gate', { skip: !issueTeamCoreBusiness }, async t => {
  const db = openData(':memory:'), compiler = createCompiler(), capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Public intake desk' });
  teamProjectService(db).addMember('maya', id, { userId: 'sam' });
  const origin = 'http://127.0.0.1:4317', path = `/api/shared-studio/${encodeURIComponent(`TEAM:${id}`)}`;
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '3.096576', OPENAI_API_KEY: 'offline' });
  const deny = 'Add notes before completing this task.', none = { kind: 'none' };
  const fields = { priority: 'high', dueAt: null, tags: ['intake', 'ready'] };
  const actors = [{ id: 'creator', userId: 'sam' }, { id: 'admin', userId: 'maya' }];
  const scenario = (id, tags, notes, result) => ({ id, name: id, actors, actions: [
    { op: 'create', actor: 'creator', ref: 'task', title: 'File intake', priority: 'low', tags, notes,
      dueAt: '2026-05-16T09:45:00.000Z', occurredAt: '2026-05-10T12:00:00.417Z',
      expect: { result: 'saved', message: null }, effect: tags[0] === 'intake'
        ? { kind: 'update', fields: Object.entries(fields).map(([name, value]) => ({ name, value })) } : none },
    { op: 'complete', actor: 'admin', ref: 'task', expect: { result, message: result === 'denied' ? deny : null }, effect: none },
  ] });
  const orderedSequence = [scenario('without-notes', ['intake'], '', 'denied'),
    scenario('with-notes', ['intake'], 'Checked intake.', 'completed'),
    scenario('near-miss', ['intakes'], '', 'completed')];
  let calls = 0, input, failure;
  const app = await createApp({ db, origin, compiler, authoring: { config, async fetchImpl(_, { body }) {
    try {
      assert.equal(++calls, 1);
      const request = JSON.parse(body), tool = request.tools.find(({ name }) => name === 'offer_proposal');
      const { currentContext } = JSON.parse(request.input.at(-1).content);
      input = sourceUpdateOffer(id, currentContext.createdModel, created);
      const check = teamGateOffer(id, { [gate]: currentContext.beforeCompleteModel });
      input.bindings[gate] = check.bindings[gate];
      input.cases[gate] = check.cases[gate];
      const wire = studioWire(request.tools, { ...studioOffer(input), orderedSequence });
      const validate = new Ajv().compile(tool.parameters);
      assert.equal(tool.strict, true);
      assert.ok(validate(wire), JSON.stringify(validate.errors));
      return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
        output: [{ type: 'function_call', call_id: 'intake-gate', name: tool.name, arguments: JSON.stringify(wire) }] });
    } catch (error) { failure = error; throw error; }
  } } });
  t.after(async () => { await app.close(); await capability.close(); db.close(); });
  const domainCounts = () => ['tasks', 'team_admissions', 'team_approvals', 'team_activations']
    .map(table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const before = domainCounts();
  let cookie, token;
  async function request(method, url, payload) {
    const response = await app.inject({ method, url, headers: { host: new URL(origin).host, origin,
      ...(cookie && { cookie }), ...(token && { 'x-session-context': token }) }, payload });
    assert.equal(response.statusCode, 200, `${method} ${url}`);
    if (url === '/api/session' && method === 'POST') cookie = response.headers['set-cookie'].split(';')[0];
    return response.json();
  }
  token = (await request('GET', '/api/session')).contextToken;
  token = (await request('POST', '/api/session', { userId: 'maya' })).contextToken;
  const { conversation: sent } = await request('POST', `${path}/turn?discussion=new`, {
    operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0,
    text: 'After saving intake tasks, set high priority, add ready and clear the due date. Require notes before completing high-priority tasks.',
  });
  const discussion = `?discussion=${sent.id}`;
  let conversation = sent;
  const deadline = Date.now() + 15000;
  while (conversation.status === 'RUNNING' && Date.now() < deadline) {
    await delay(25);
    ({ conversation } = await request('GET', path + discussion));
  }
  if (failure) throw failure;
  assert.equal(conversation.canConfirm, true, conversation.code);
  assert.equal(capability.state('maya', id).draftVersion, 0);
  const { confirmation: receipt } = (await request('POST', `${path}/confirm${discussion}`, {
    runId: conversation.runId, expectedVersion: conversation.version, offerDigest: conversation.offer.digest,
  })).conversation;
  assert.equal(receipt.status, 'CHECKED');
  assert.equal(receipt.eligible, true);
  assert.equal(receipt.draftVersion, 1);
  const { manifest, sourceBundle, artifacts } = capability.source('maya', id, receipt.revisionId);
  assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  assert.equal(manifest.hooks[completed], null);
  for (const hook of [created, gate]) {
    assert.deepEqual(JSON.parse(sourceBundle.sources[hook]), JSON.parse(input.bindings[hook]));
    assert.deepEqual(sourceBundle.cases[hook], input.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
  }
  const { sources, cases, orderedSequence: plan } = sourceBundle;
  const bytes = Object.fromEntries(Object.keys(sources).map(hook => [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
  const bundle = readTaskBundle('TEAM', id, sources, bytes, cases, manifest, undefined, undefined, plan);
  const { report } = capability.evidence('maya', id, receipt.evidenceId);
  assert.ok(bundleProofMatches(bundle, receipt.revisionId, report));
  assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
  assert.deepEqual(report.sequence.rows.map(({ human, effect }) => [human.statusCode, effect]), [
    [201, { kind: 'update', fields }], [422, none], [201, { kind: 'update', fields }], [200, none], [201, none], [200, none],
  ]);
  for (const [i, expected] of orderedSequence.entries()) {
    const actual = plan.cases[i];
    assert.equal(actual.id, expected.id);
    assert.equal(actual.name, expected.name);
    assert.deepEqual(actual.actors, actors.map(actor => ({ ...actor, role: actor.id === 'creator' ? 'MEMBER' : 'ADMIN' })));
    const [save, finish] = expected.actions;
    const { result } = finish.expect, denied = result === 'denied';
    assert.deepEqual(actual.actions, [
      { ...save, expect: { statusCode: 201, status: 'open' }, effect: i < 2 ? { kind: 'update', fields } : none },
      { ...finish, expect: denied ? { statusCode: 422, status: 'open', decision: 'DENY', message: deny }
        : { statusCode: 200, status: 'completed', decision: 'ALLOW' } },
    ]);
  }
  const reopened = await request('GET', path + discussion);
  assert.deepEqual(reopened.conversation.confirmation, receipt);
  assert.deepEqual(reopened.conversation.messages.findLast(({ offer }) => offer).offer, reopened.review.behavior);
  assert.deepEqual(reopened.review.orderedExamples, conversation.offer.orderedExamples);
  assert.equal(reopened.review.on, false);
  assert.equal(calls, 1);
  assert.deepEqual(domainCounts(), before);

  const [denied, allowed, noOp] = plan.cases;
  const admits = (example, hooks = manifest.hooks, harness = manifest.harness) =>
    readTeamBusinessPlan({ ...plan, cases: [example] }, hooks, false, harness);
  assert.ok(admits(denied), '422 alone can witness the gate');
  assert.ok(admits(allowed), '200 alone can witness the gate');
  assert.equal(admits(noOp), null);
  assert.equal(admits(allowed, { ...manifest.hooks, [gate]: null }), null);
  const [save, finish] = allowed.actions;
  assert.equal(admits(allowed, manifest.hooks, TEAM_BUSINESS_CHECK), null);
  for (const effect of [{ kind: 'update', fields: {} },
    { kind: 'create', linked: false, title: 'Other task', assigneeId: null, notes: '', priority: 'normal', tags: [], dueAt: null }]) {
    assert.equal(admits({ ...allowed, actions: [{ ...save, effect }, finish] }), null);
  }
  for (const statusCode of [403, 503]) {
    assert.equal(admits({ ...allowed, actions: [save, { ...finish,
      expect: { statusCode, status: 'open', decision: 'BLOCKED' } }] }), null);
  }
  assert.equal(admits({ ...allowed, actions: [save, { ...noOp.actions[0], ref: 'other' }, { ...finish, ref: 'other' }] }), null);
});

test('Team /12 verifies a before-save guard and follow-up on the same save', { skip: !issueTeamCoreBusiness }, async t => {
  const db = openData(':memory:'), compiler = createCompiler(), capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Public receipt desk' });
  teamProjectService(db).addMember('maya', id, { userId: 'sam' });
  const guard = 'TaskBeforeCreate', target = `TEAM:${id}`, origin = 'http://127.0.0.1:4317';
  const path = `/api/shared-studio/${encodeURIComponent(target)}`;
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
    KEIR_AI_MAX_USD: '3.096576', OPENAI_API_KEY: 'offline' });
  const actors = [{ id: 'creator', userId: 'sam' }, { id: 'admin', userId: 'maya' }];
  const followup = { kind: 'create', title: 'Check receipt', notes: 'Keep the intake record.', tags: [],
    priority: 'normal', dueAt: null, assigneeId: null, linked: false };
  const none = { kind: 'none' };
  const example = (name, tags, notes, effect) => ({ id: name, name, actors, actions: [
    { op: 'create', actor: 'creator', ref: 'receipt', title: 'File the receipt', priority: 'normal', tags, notes,
      dueAt: null, occurredAt: '2026-05-10T12:00:00.417Z',
      expect: notes ? { result: 'saved', message: null } : { result: 'denied', message: correction }, effect },
  ] });
  const orderedSequence = [example('missing-notes', ['receipt'], '', none),
    example('with-notes', ['receipt'], 'Receipt checked.', followup), example('near-miss', ['receipts'], 'Receipt checked.', none)];
  let calls = 0, input, failure;
  const app = await createApp({ db, origin, compiler, authoring: { config, async fetchImpl(_, { body }) {
    try {
      assert.equal(++calls, 1);
      const request = JSON.parse(body), tool = request.tools.find(({ name }) => name === 'offer_proposal');
      const { currentContext } = JSON.parse(request.input.at(-1).content);
      input = authoredTaskBundle(id, { [guard]: currentContext.beforeCreateModel,
        [created]: currentContext.createdModel, [completed]: currentContext.model });
      input.bindings[completed] = input.cases[completed] = input.cases[gate] = null;
      const wire = studioWire(request.tools, { ...studioOffer(input), orderedSequence });
      const validate = new Ajv().compile(tool.parameters);
      assert.equal(tool.strict, true);
      assert.ok(validate(wire), JSON.stringify(validate.errors));
      return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
        output: [{ type: 'function_call', call_id: 'same-save', name: tool.name, arguments: JSON.stringify(wire) }] });
    } catch (error) { failure = error; throw error; }
  } } });
  t.after(async () => { await app.close(); await capability.close(); db.close(); });
  const counts = () => ['tasks', 'team_admissions', 'team_approvals', 'team_activations']
    .map(table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const before = counts();
  let cookie, token;
  async function request(method, url, payload) {
    const response = await app.inject({ method, url, headers: { host: new URL(origin).host, origin,
      ...(cookie && { cookie }), ...(token && { 'x-session-context': token }) }, payload });
    assert.equal(response.statusCode, 200, `${method} ${url}`);
    if (url === '/api/session' && method === 'POST') cookie = response.headers['set-cookie'].split(';')[0];
    return response.json();
  }
  token = (await request('GET', '/api/session')).contextToken;
  token = (await request('POST', '/api/session', { userId: 'maya' })).contextToken;
  const { conversation: sent } = await request('POST', `${path}/turn?discussion=new`, {
    operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0,
    text: 'Require notes before saving normal undated tasks. After saving an exact receipt tag, create a check in the same project.',
  });
  const discussion = `?discussion=${sent.id}`;
  let conversation = sent;
  const deadline = Date.now() + 15000;
  while (conversation.status === 'RUNNING' && Date.now() < deadline) {
    await delay(25);
    ({ conversation } = await request('GET', path + discussion));
  }
  if (failure) throw failure;
  assert.equal(conversation.canConfirm, true, conversation.code);
  assert.equal(capability.state('maya', id).draftVersion, 0);
  const { confirmation: receipt } = (await request('POST', `${path}/confirm${discussion}`, {
    runId: conversation.runId, expectedVersion: conversation.version, offerDigest: conversation.offer.digest,
  })).conversation;
  assert.deepEqual([receipt.status, receipt.eligible, receipt.draftVersion], ['CHECKED', true, 1]);
  const { manifest, sourceBundle, artifacts } = capability.source('maya', id, receipt.revisionId);
  const { sources, cases, orderedSequence: plan } = sourceBundle;
  assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  assert.deepEqual(Object.keys(sources).sort(), [guard, created]);
  for (const hook of [guard, created]) {
    assert.deepEqual(JSON.parse(sources[hook]), JSON.parse(input.bindings[hook]));
    assert.deepEqual(cases[hook], input.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
  }
  const bytes = Object.fromEntries(Object.keys(sources).map(hook => [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
  const bundle = readTaskBundle('TEAM', id, sources, bytes, cases, manifest, undefined, undefined, plan);
  const { report } = capability.evidence('maya', id, receipt.evidenceId);
  assert.ok(bundleProofMatches(bundle, receipt.revisionId, report));
  assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
  const denied = { statusCode: 422, status: 'not-created', message: correction };
  const saved = { statusCode: 201, status: 'open' };
  assert.deepEqual(report.sequence.rows.map(({ human, effect }) => [human.statusCode, effect]),
    [[422, none], [201, followup], [201, none]]);
  assert.deepEqual(plan.cases, orderedSequence.map(({ actions, ...scenario }, i) => ({
    ...scenario, actors: actors.map(actor => ({ ...actor, role: actor.id === 'creator' ? 'MEMBER' : 'ADMIN' })),
    initialTasks: [], fault: 'NONE', actions: actions.map(action => ({ ...action, expect: i === 0 ? denied : saved })),
  })));
  const reopened = await request('GET', path + discussion);
  assert.deepEqual(reopened.conversation.confirmation, receipt);
  assert.deepEqual(reopened.conversation.messages.findLast(({ offer }) => offer).offer, reopened.review.behavior);
  assert.deepEqual(reopened.review.orderedExamples, conversation.offer.orderedExamples);
  assert.equal(reopened.review.on, false);
  assert.equal(calls, 1);
  assert.deepEqual(counts(), before);

  const [deniedCase, successfulCase, nearMiss] = plan.cases;
  const admits = (cases, hooks = manifest.hooks, harness = manifest.harness) =>
    readTeamBusinessPlan({ ...plan, cases }, hooks, false, harness);
  assert.ok(admits([successfulCase]));
  assert.equal(admits([deniedCase, nearMiss]), null);
  assert.equal(admits([successfulCase], { ...manifest.hooks, [guard]: null, [completed]: true }), null);
  assert.equal(admits([successfulCase], { ...manifest.hooks, [completed]: true }), null);
  assert.equal(admits([successfulCase], manifest.hooks, TEAM_BUSINESS_CHECK), null);
  const update = fields => ({ ...successfulCase, actions: [
    { ...successfulCase.actions[0], effect: { kind: 'update', fields } },
  ] });
  assert.ok(admits([update({ priority: 'high' })]));
  assert.equal(admits([update({})]), null);
});

test('Team /12 linked gate may add only a missing ordered sequence in one retry', { skip: !issueTeamCoreBusiness }, async t => {
  const stop = 'Daymark could not verify these ordered examples. Use current teammates and include a task that stays open until its own linked child is completed. No proposal was made and no draft was saved.';
  for (const mode of ['exact', 'compact', 'binding', 'gate', 'input', 'outcome', 'still null', 'invalid retry',
    'witnessless retry', 'no source contrast', 'invalid original']) await t.test(mode, async t => {
    const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
    const capability = createTeamCapability(db, { compiler });
    const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
    for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', id, { userId });
    const target = `TEAM:${id}`, lease = { sessionId: 'missing-linked-sequence', current: () => true };
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MAX_USD: '20',
      KEIR_AI_MODEL: 'gpt-5.6-terra', OPENAI_API_KEY: 'offline' });
    const tables = ['tasks', 'task_events', ...teamTables, 'shared_completion_events', 'shared_created_updates'];
    const snapshot = names => names.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot(tables);
    let calls = 0, compiles = 0, fixed, failure;
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
      sharedCompletionCompiler: { compile(...args) { compiles++; return compiler.compile(...args); } },
      async fetchImpl(_, { body }) {
        try {
          const request = JSON.parse(body), last = request.input.at(-1);
          const retry = ++calls === 2;
          assert.ok(calls <= 2);
          if (retry) {
            assert.equal(last.type, 'function_call_output');
            assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
            const feedback = JSON.parse(last.output);
            assert.deepEqual(feedback.diagnostics, [{ code: mode === 'invalid original'
              ? 'TEAM_EXAMPLE_ACTOR_UNAVAILABLE' : 'TEAM_SEQUENCE_REQUIRED',
            path: mode === 'invalid original' ? '/orderedSequence/0/actors/0/userId' : '/orderedSequence' }]);
            assert.equal(feedback.remainingAttempts, 1);
            assert.equal(feedback.saved, false);
            if (mode !== 'invalid original') assert.match(feedback.next, /same task stays open until its own linked child is completed/);
          } else {
             const { currentContext } = JSON.parse(last.content);
             fixed = semanticLoanOffer(id, currentContext);
             if (mode !== 'no source contrast')
               fixed.cases[gate].push({ ...fixed.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
             else asSourceGate(fixed, currentContext.beforeCompleteModel);
          }
          const offer = structuredClone(fixed);
          if (!retry && mode === 'invalid original') offer.orderedSequence[0].actors[0].userId = 'unavailable-actor';
          else if (!retry || mode === 'still null') offer.orderedSequence = null;
          if (retry) {
            if (mode === 'compact') for (const hook of [created, gate, completed]) offer.cases[hook] = compact(offer.cases[hook]);
            if (mode === 'binding') offer.bindings[completed].name = 'renamed-cleanup-rule';
            if (mode === 'gate') offer.bindings[gate] = offer.cases[gate] = null;
            if (mode === 'input') offer.cases[created][0].title = 'Other equipment input';
            if (mode === 'outcome') offer.cases[completed][0].expect.title = 'Other equipment outcome';
            if (mode === 'invalid retry') offer.orderedSequence[0].actors[0].userId = 'unavailable-actor';
            if (mode === 'witnessless retry') offer.orderedSequence = offer.orderedSequence.filter(c => c.id === 'case-miss');
          }
           const tool = request.tools.find(item => item.name === 'offer_proposal');
           const wire = retry ? studioWire(request.tools, offer) : firstGateWire(request.tools, offer);
          const validate = new Ajv().compile(tool.parameters);
          assert.equal(tool.strict, true);
          assert.ok(validate(wire), JSON.stringify(validate.errors));
          return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
            output: [{ type: 'function_call', call_id: `missing-${calls}`, name: tool.name, arguments: JSON.stringify(wire) }] });
        } catch (error) { failure = error; throw error; }
      },
    });
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const api = service.sharedCompletion;
    const { conversation: sent } = await api.turn('maya', target, { operationId: randomUUID(), text: loanRequest,
      expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
    const { conversation } = await api.wait('maya', target, lease, sent.id);
    if (failure) throw failure;
    assert.deepEqual(snapshot(tables), before);
    assert.equal(calls, mode === 'no source contrast' ? 1 : 2);
    assert.equal(service.allowance().heldMicros, 0);
    const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(sent.id);
    if (['exact', 'compact'].includes(mode)) {
      assert.equal(conversation.canConfirm, true, JSON.stringify(JSON.parse(state).offerDiagnostic));
      const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
        expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, sent.id);
      assert.equal(checked.confirmation.status, 'CHECKED');
      assert.equal(checked.confirmation.eligible, true);
      const { sourceBundle, manifest } = capability.source('maya', id, checked.confirmation.revisionId);
      const { report } = capability.evidence('maya', id, checked.confirmation.evidenceId);
      assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
      assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
      assert.ok(Object.values(report.reports).every(result => result.passed));
      for (const hook of [created, gate, completed])
        assert.deepEqual(sourceBundle.cases[hook], fixed.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
      assert.equal(capability.state('maya', id).selection.revisionId, null);
      assert.equal(calls, 2);
    } else {
      assert.equal(conversation.canConfirm, false);
      assert.equal(conversation.offer, null);
      assert.doesNotMatch(state + view + JSON.stringify(conversation.messages), /Other equipment input|Other equipment outcome|unavailable-actor|renamed-cleanup-rule/);
      if (mode === 'no source contrast') assert.equal(conversation.messages.at(-1).text, stop);
      if (['binding', 'gate', 'input', 'outcome', 'still null', 'invalid original'].includes(mode))
        assert.equal(compiles, mode === 'invalid original' ? 0 : 3);
    }
  });
});

test('Team /12 own-parent repair preserves the entire offer except the missing link', { skip: !issueTeamCoreBusiness }, async t => {
  const stop = 'The completion rule checks this task’s own linked child, but the after-save rule does not create that link. No proposal was made and no draft was saved.';
  const modes = [
    ['exact', true],
    ['changed binding', true, offer => { offer.bindings[completed].name = 'changed-cleanup'; }],
    ['changed example', true, offer => { offer.cases[created][0].title = 'Changed input'; }],
    ['compact rewrite', true, offer => { offer.cases[created] = compact(offer.cases[created]); }],
    ['changed ordered case', true, offer => { offer.orderedSequence[0].name = 'Changed case'; }],
    ['missing ordered evidence', false, offer => { offer.orderedSequence = null; }],
    ['missing source contrast', false, offer => { offer.cases[gate].pop(); }],
    ['unmatched linked states', false, offer => {
      offer.cases[gate].find(row => row.linkedStatus === 'MISSING').title = 'Different source';
    }],
    ['unlinked hook expectation', false, offer => { offer.cases[created][0].expect.linked = false; }],
    ['wrong ordered child', false, offer => { offer.orderedSequence[2].actions[0].effect.title = 'Other check'; }],
    ['mixed ordered placements', false, offer => { offer.orderedSequence[2].actions[0].effect.linked = false; }],
    ['contradictory gate decision', false, offer => { offer.cases[gate][0].expect = { decision: 'ALLOW', message: '' }; }],
    ['contradictory ordered denial', false, offer => { offer.orderedSequence[2].actions[1].expect.message = 'Other denial'; }],
  ];
  for (const [mode, repair, mutate] of modes) await t.test(mode, async t => {
    const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
    const capability = createTeamCapability(db, { compiler });
    const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Equipment desk' });
    for (const userId of ['sam', 'leo']) teamProjectService(db).addMember('maya', id, { userId });
    const target = `TEAM:${id}`, lease = { sessionId: 'own-parent-repair', current: () => true };
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '20', OPENAI_API_KEY: 'offline' });
    const draftTables = ['team_drafts', 'team_revisions', 'team_evidence'];
    const protectedTables = ['tasks', 'task_events', 'shared_completion_events', 'shared_created_updates',
      ...teamTables.filter(table => !draftTables.includes(table))];
    const snapshot = tables => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot(protectedTables), draftBefore = snapshot(draftTables);
    let fixed, calls = 0, compiles = 0, failure;
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
      sharedCompletionCompiler: { compile(...args) { compiles++; return compiler.compile(...args); } },
      async fetchImpl(_, { body }) {
        try {
          const request = JSON.parse(body), last = request.input.at(-1), retry = ++calls === 2;
          assert.ok(calls <= 2);
          if (retry) {
            assert.equal(repair, true);
            assert.equal(last.type, 'function_call_output');
            assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
            const feedback = JSON.parse(last.output);
            assert.deepEqual(feedback.diagnostics, [{ code: 'OWN_PARENT_LINK_REQUIRED', path: '/hooks/TaskCreated/binding/args' }]);
            assert.equal(feedback.saved, false);
            assert.equal(feedback.remainingAttempts, 1);
            assert.match(feedback.next, /\{"name":"parentTaskId","value":\{"ref":"triggerTaskId"\}\}/);
            assert.doesNotMatch(last.output, /Return check|Clean and reshelve|equipment-loan/);
          } else {
             const { currentContext } = JSON.parse(last.content);
             fixed = semanticLoanOffer(id, currentContext);
             if (mode === 'missing source contrast') asSourceGate(fixed, currentContext.beforeCompleteModel);
            fixed.cases[gate].push({ ...fixed.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
            const args = fixed.bindings[created].args, linkIndex = args.findIndex(({ name }) => name === 'parentTaskId');
            args.push(...args.splice(linkIndex, 1));
          }
          const offer = structuredClone(fixed);
          if (!retry) offer.bindings[created].args.pop();
          if (repair ? retry : !retry) mutate?.(offer);
           const tool = request.tools.find(item => item.name === 'offer_proposal');
           const wire = retry ? studioWire(request.tools, offer) : firstGateWire(request.tools, offer);
          assert.equal(tool.strict, true);
          assert.ok(new Ajv().compile(tool.parameters)(wire));
          return Response.json({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
            output: [{ type: 'function_call', call_id: `own-parent-${calls}`, name: tool.name, arguments: JSON.stringify(wire) }] });
        } catch (error) { failure = error; throw error; }
      },
    });
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const api = service.sharedCompletion;
    const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(), text: loanRequest,
      expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
    const { conversation } = await api.wait('maya', target, lease, start.id);
    if (failure) throw failure;
    assert.equal(calls, repair ? 2 : 1);
    assert.equal(compiles, mode === 'exact' ? 6 : 3);
    assert.deepEqual(snapshot(draftTables), draftBefore);
    assert.deepEqual(snapshot(protectedTables), before);
    assert.equal(service.allowance().heldMicros, 0);

    if (mode !== 'exact') {
      assert.equal(conversation.canConfirm, false);
      assert.equal(conversation.offer, null);
      if (repair) {
        assert.equal(conversation.code, 'SHARED_OFFER_INVALID');
        const { code } = db.prepare(`SELECT json_extract(state, '$.offerDiagnostic.code') AS code
          FROM authoring_conversations WHERE run_id=?`).get(start.runId);
        assert.equal(code, 'OWN_PARENT_LINK_REPAIR_CHANGED');
      } else {
        assert.equal(conversation.status, 'AWAITING_USER');
        assert.equal(conversation.messages.at(-1).text, stop);
      }
      return;
    }

    assert.equal(conversation.canConfirm, true);
    const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
      expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, start.id);
    const { status, eligible, revisionId, evidenceId } = checked.confirmation;
    assert.equal(status, 'CHECKED');
    assert.equal(eligible, true);
    const { sourceBundle, manifest, artifacts } = capability.source('maya', id, revisionId);
    const { report } = capability.evidence('maya', id, evidenceId);
    const bytes = Object.fromEntries(Object.keys(sourceBundle.sources).map(hook =>
      [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
    const bundle = readTaskBundle('TEAM', id, sourceBundle.sources, bytes, sourceBundle.cases, manifest,
      undefined, undefined, sourceBundle.orderedSequence);
    assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
    assert.ok(bundleProofMatches(bundle, revisionId, report));
    assert.ok(report.sequence.passed && report.miniApp.cases.every(({ verdict }) => verdict.status === 'PASS'));
    for (const hook of [created, gate, completed])
      assert.deepEqual(sourceBundle.cases[hook], fixed.cases[hook].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
    const review = api.review('maya', target, lease);
    assert.equal(review.on, false);
    assert.equal(review.eligible, true);
    assert.deepEqual(review.orderedExamples, conversation.offer.orderedExamples);
    assert.deepEqual(api.read('maya', target, lease, start.id).conversation.confirmation, checked.confirmation);
    assert.deepEqual(snapshot(protectedTables), before);
    assert.equal(calls, 2);
  });
});

test('Team /12 presentation budget preserves the complete first Send and saved evidence', { skip: !issueTeamCoreBusiness }, async t => {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const db = openData(':memory:'), compiler = createCompiler();
  const capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Q'.repeat(69) });
  for (const userId of ['sam', 'leo']) teamProjectService(db).addMember('maya', id, { userId });
  const origin = 'http://127.0.0.1:4317', path = `/api/shared-studio/${encodeURIComponent('TEAM:' + id)}`;
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '20', OPENAI_API_KEY: 'offline' });
  const metrics = {};
  let wide = false, creationHeavy = false, extraByte = false, fixture, calls = 0, mode = 'fresh', failure, fullCurrent, fullPrior;
  const app = await createApp({ db, origin, compiler, authoring: { config, fetchImpl: scripted } });
  let cookie, token;
  async function request(method, url, payload) {
    const response = await app.inject({ method, url, headers: { host: new URL(origin).host, origin,
      ...(cookie && { cookie }), ...(token && { 'x-session-context': token }) }, payload });
    if (method === 'POST' && url === '/api/session') cookie = response.headers['set-cookie']?.split(';')[0];
    assert.equal(response.statusCode, 200, `${method} ${url.split('?')[0]}: ${response.statusCode}`);
    return response.json();
  }
  async function scripted(_, { body }) {
    try {
      const request = JSON.parse(body), last = request.input.at(-1);
      const repair = last.type === 'function_call_output';
      const { currentContext, renewedContext } = repair ? {} : JSON.parse(last.content);
      const context = currentContext ?? renewedContext?.currentContext;
      const usage = { input_tokens: 10, output_tokens: 10 };
      const call = `presentation-${++calls}`;
      if (repair) {
        assert.ok(wide && mode === 'fresh');
        const feedback = JSON.parse(last.output);
        assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
        assert.equal(feedback.remainingAttempts, 1);
        assert.equal(feedback.diagnostics[0].code, 'LINKED_SOURCE_WITNESS_REQUIRED');
        assert.match(feedback.next, /Append exactly one/);
        fixture.cases[gate].push({ ...fixture.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
      } else if (mode !== 'fresh') {
        const { priorOffer, currentRule } = context;
        const { orderedSequence, ...behavior } = currentRule;
        assert.ok(orderedSequence.length > 0);
        assert.deepEqual(behavior, fullCurrent);
        if (mode === 'distinct') {
          const { orderedSequence: priorSequence, ...priorBehavior } = priorOffer;
          assert.deepEqual(priorBehavior, fullPrior);
          assert.equal(priorSequence.length, orderedSequence.length);
          assert.notDeepEqual(priorSequence, orderedSequence);
          metrics.distinctRequest = Buffer.byteLength(body);
          return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Ready.' }] }], usage });
        }
        assert.equal(mode, 'revision');
        assert.equal(priorOffer.samePresentedContentAs, 'currentRule');
        assert.match(priorOffer.meaning, /separate identity, approval and authority/);
        if (!renewedContext) {
          metrics.revisionContext = bytes(context);
          metrics.revisionRequest = Buffer.byteLength(body);
          // The opaque continuation forces native preflight to renew discovery.
          return Response.json({ status: 'completed', output: [
            { type: 'reasoning', encrypted_content: 'x'.repeat(48000) },
            { type: 'function_call', call_id: call, name: 'discover_catalog', arguments: '{}' },
          ], usage });
        }
        assert.equal(renewedContext.lastTool.name, 'discover_catalog');
        metrics.renewedContext = bytes(context);
        metrics.renewedRequest = Buffer.byteLength(body);
        const title = 'Clean and stow';
        fixture.bindings[completed].args.find(arg => arg.name === 'title').value.literal = title;
        for (const row of fixture.cases[completed]) if (row.expect) row.expect.title = title;
        for (const { actions } of fixture.orderedSequence) for (const { effect } of actions)
          if (effect.title === 'Clean and reshelve') effect.title = title;
      } else {
         fixture = semanticLoanOffer(id, context);
         if (!wide) fixture.cases[gate].push({ ...fixture.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
         else asSourceGate(fixture, context.beforeCompleteModel);
        const variant = (seed, i) => ({ ...seed, title: `Equipment ${i}: ${'research lab shelf record '.repeat(4).trimEnd()}`,
          tags: [seed.tags[0], ...Array.from({ length: 7 }, (_, j) => `shelf-${j}-equipment-catalog-${i}`)] });
        if (wide) for (const hook of creationHeavy ? [created] : [created, completed]) for (let i = 1; i <= 22; i++)
          fixture.cases[hook].push(variant(fixture.cases[hook][i % 2], i));
        if (wide) {
          // Add 37 UTF-8 bytes to unrelated synthetic titles to reach the decorated limit.
          for (const row of fixture.cases[created].slice(-9)) row.title += 'éé';
          fixture.cases[created][0].title += extraByte ? 'xx' : 'x';
          if (creationHeavy) fixture.cases[created].push(structuredClone(fixture.cases[created].at(-1)));
        }
      }
      const tool = request.tools.find(item => item.name === 'offer_proposal');
      const cases = Object.fromEntries(Object.entries(fixture.cases).map(([hook, rows]) => [hook, rows && compact(rows)]));
      const wire = repair ? cases[gate].rows.at(-1) : mode === 'fresh'
        ? firstGateWire(request.tools, { ...fixture, cases }) : studioWire(request.tools, { ...fixture, cases });
      const ajv = new Ajv(), valid = ajv.compile(tool.parameters);
      assert.equal(tool.strict, true);
      assert.ok(valid(wire), ajv.errorsText(valid.errors));
      return Response.json({ status: 'completed', output: [{ type: 'function_call', call_id: call,
        name: tool.name, arguments: JSON.stringify(wire) }], usage });
    } catch (error) { failure = error; throw error; }
  }
  t.after(async () => { await app.close(); await capability.close(); db.close(); });
  token = (await request('GET', '/api/session')).contextToken;
  token = (await request('POST', '/api/session', { userId:'maya' })).contextToken;
  const read = id => request('GET', path + '?discussion=' + id);
  async function turn(id, expectedVersion, expectedDraftVersion, text) {
    let result = await request('POST', path + '/turn?discussion=' + id, {
      operationId: randomUUID(), text, expectedVersion, expectedDraftVersion,
    });
    for (let remaining = 600; result.conversation.status === 'RUNNING' && remaining > 0; remaining--) {
      await delay(25);
      result = await read(result.conversation.id);
    }
    if (failure) throw failure;
    assert.notEqual(result.conversation.status, 'RUNNING');
    return result;
  }
  const confirm = ({ id, runId, version, offer }) => request('POST', path + '/confirm?discussion=' + id, {
    runId, expectedVersion: version, offerDigest: offer.digest,
  });
  async function send(expectedDraftVersion) {
    const count = calls;
    const result = await turn('new', 0, expectedDraftVersion, loanRequest);
    assert.equal(calls - count, wide ? 2 : 1);
    return result;
  }
  const storedOffer = id => db.prepare(`SELECT sequence,payload FROM authoring_messages
    WHERE conversation_id=? AND json_type(payload,'$.offer')='object'`).get(id);
  const { conversation: small } = await send(0);
  assert.equal(small.canConfirm, true);
  const smallRow = storedOffer(small.id);
  const smallPayload = JSON.parse(smallRow.payload);
  const { offer: smallOffer } = smallPayload;
  const smallView = small.messages.find(message => message.offer).offer;
  assert.ok(bytes(smallView.stages) < 24000);
  assert.equal(smallOffer.presentationDigest, digest(json(smallView)));
  assert.equal(small.offer.digest, digest(json(smallOffer)));

  wide = true;
  creationHeavy = true;
  const { conversation: eventHeavy } = await send(0);
  assert.equal(eventHeavy.canConfirm, true);
  const eventBehavior = eventHeavy.messages.find(message => message.offer).offer;
  metrics.wideCreationStage = bytes(eventBehavior.stages[eventBehavior.stageHooks.indexOf(created)]);
  assert.ok(metrics.wideCreationStage > 16384 && bytes(eventBehavior) <= 32768);
  assert.equal(eventHeavy.offer.digest, digest(json(JSON.parse(storedOffer(eventHeavy.id).payload).offer)));
  assert.equal(capability.state('maya', id).draftVersion, 0);

  creationHeavy = false;
  extraByte = true;
  const { conversation: oversized } = await send(0);
  assert.equal(oversized.status, 'AWAITING_USER');
  assert.equal(oversized.code, null);
  assert.equal(oversized.offer, null);
  assert.equal(oversized.canConfirm, false);
  assert.equal(JSON.parse(storedOffer(oversized.id).payload).offer.description, null);
  assert.equal(capability.state('maya', id).draftVersion, 0);
  const oversizedFixture = fixture;

  extraByte = false;
  const pending = await send(0), { conversation } = pending;
  assert.equal(conversation.canConfirm, true);
  const row = storedOffer(conversation.id), payload = JSON.parse(row.payload);
  const posted = conversation.messages.find(message => message.offer).offer;
  metrics.cases = bytes(payload.offer.offer.cases);
  metrics.presentation = bytes(posted);
  metrics.stages = posted.stages.map(bytes);
  assert.equal(metrics.presentation, 32768);
  const oneOver = structuredClone(fixture);
  oneOver.cases[created][0].title += 'x';
  assert.deepEqual(oversizedFixture, oneOver);
  const projectedOver = structuredClone(posted);
  const overExample = projectedOver.stages[posted.stageHooks.indexOf(created)].examples[0];
  assert.equal(overExample.title, fixture.cases[created][0].title);
  overExample.title += 'x';
  metrics.overPresentation = bytes(projectedOver);
  assert.equal(metrics.overPresentation, 32769);
  assert.ok(metrics.cases + 1 <= 32000 && projectedOver.stages.every(stage => bytes(stage) <= 16384));
  for (const sent of [oversized, conversation]) {
    const dispatches = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(sent.runId);
    assert.deepEqual(dispatches.map(({ kind, outcome }) => [kind, outcome]), [
      ['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS'], ['tool', 'SUCCESS'],
    ]);
  }
  assert.equal(payload.offer.presentationDigest, digest(json(posted)));
  assert.equal(conversation.offer.digest, digest(json(payload.offer)));
  // The host persists the agent event's terminal message and raw proposal.
  const agentEventBytes = ({ text, offer }) => bytes({ result: { status: 'AWAITING_USER' },
    terminal: { status: 'AWAITING_USER', message: text, proposal: offer } });
  metrics.agentEvent = agentEventBytes(payload);
  const stored = db.prepare(`SELECT length(CAST(view AS BLOB)) AS view,
    length(CAST(state AS BLOB))+length(CAST(view AS BLOB))+length(CAST(operations AS BLOB)) AS total
    FROM authoring_conversations WHERE id=?`);
  const storage = stored.get(conversation.id);
  metrics.storedView = storage.view;
  metrics.storedState = storage.total;
  metrics.storedMessage = Buffer.byteLength(row.payload);
  metrics.pendingStudio = bytes(pending);
  assert.ok(metrics.agentEvent <= 131072 && metrics.storedView <= 131072 && metrics.storedMessage <= 131072 && metrics.pendingStudio <= 262144);
  assert.ok(metrics.storedState <= 262144);
  const { conversation: checked, review } = await confirm(conversation);
  const { report } = capability.evidence('maya', id, checked.confirmation.evidenceId);
  assert.equal(checked.confirmation.status, 'CHECKED', JSON.stringify({
    hooks: Object.fromEntries(Object.entries(report.reports).map(([hook, result]) =>
      [hook, { passed: result.passed, verdicts: result.checks.map(({ branch, classification }) => [branch, classification]) }])),
    ordered: report.sequence.passed,
  }));
  assert.equal(checked.confirmation.eligible, true);
  const saved = capability.source('maya', id, checked.confirmation.revisionId);
  assert.equal(saved.manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  for (const hook of [created, gate, completed]) {
    assert.deepEqual(saved.sourceBundle.cases[hook], fixture.cases[hook].map((item, i) => ({ ...item, id: `example-${i + 1}` })));
    assert.equal(report.reports[hook].passed, true);
  }
  assert.ok(report.sequence.passed && report.miniApp.cases.every(item => item.verdict.status === 'PASS'));
  const reopened = await read(conversation.id);
  assert.equal(review.eligible, true);
  assert.equal(review.on, false);
  assert.deepEqual(review.behavior, posted);
  assert.deepEqual(review.orderedExamples, conversation.offer.orderedExamples);
  assert.deepEqual(reopened.conversation.messages.find(message => message.offer).offer, posted);
  assert.equal(reopened.conversation.confirmation.eligible, true);
  const page = await request('GET', path + `/history?discussion=${conversation.id}&before=${reopened.conversation.messages.at(-1).sequence}`);
  assert.ok(!page.messages.some(message => message.receipt), 'The matching receipt is outside this page.');
  const historical = page.messages.find(message => message.offer);
  assert.deepEqual(historical.offer, posted);
  assert.deepEqual(historical.orderedExamples, review.orderedExamples);
  assert.deepEqual(historical.offerCheck, { status: 'CHECKED', eligible: true });
  metrics.historyPage = bytes(page);
  metrics.savedStudio = bytes(reopened);
  assert.ok(metrics.historyPage <= 65536 && metrics.savedStudio <= 262144);

  const writeMessage = db.prepare('UPDATE authoring_messages SET payload=? WHERE conversation_id=? AND sequence=?');
  const confirmSequence = reopened.conversation.messages.at(-1).sequence;
  const savedMessage = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND sequence=?')
    .get(conversation.id, confirmSequence).payload;
  const failedMessage = JSON.parse(savedMessage);
  Object.assign(failedMessage.receipt, { status: 'CHECK_FAILED', passed: false, eligible: false });
  writeMessage.run(JSON.stringify(failedMessage), conversation.id, confirmSequence);
  const failedPage = await request('GET', path + `/history?discussion=${conversation.id}&before=${confirmSequence}`);
  assert.deepEqual(failedPage.messages.find(message => message.offer).offerCheck, { status: 'CHECK_FAILED', eligible: false });
  writeMessage.run(savedMessage, conversation.id, confirmSequence);
  writeMessage.run(JSON.stringify({ ...payload, offer: { ...payload.offer, artifactDigest: `sha256:${'0'.repeat(64)}` } }),
    conversation.id, row.sequence);
  const otherOffer = (await read(conversation.id)).conversation.messages.find(message => message.offer);
  assert.deepEqual(otherOffer.orderedExamples, historical.orderedExamples);
  assert.equal(otherOffer.offerCheck, undefined, 'A receipt for a different offer digest cannot mark these examples as checked.');
  for (const changed of [{ qualification: TEAM_BUSINESS_CHECK }, { orderedSequence: null }, { target: 'TEAM:unrelated' }]) {
    writeMessage.run(JSON.stringify({ ...payload, offer: { ...payload.offer, ...changed } }), conversation.id, row.sequence);
    const { conversation: invalid } = await read(conversation.id);
    assert.ok(!invalid.messages.some(message => message.offer));
  }
  writeMessage.run(row.payload, conversation.id, row.sequence);
  writeMessage.run(JSON.stringify({ ...smallPayload, offer: { ...smallOffer, qualification: TEAM_BUSINESS_CHECK } }), small.id, smallRow.sequence);
  assert.deepEqual((await read(small.id)).conversation.messages.find(message => message.offer).offer, smallView);
  writeMessage.run(smallRow.payload, small.id, smallRow.sequence);
  const continueDiscussion = (discussion, draftVersion, text) => turn(discussion.id, discussion.version, draftVersion, text);
  const approved = await request('POST', path + '/approve?discussion=' + checked.id, { token: review.token });
  const active = await request('POST', path + '/activate?discussion=' + checked.id, { token: approved.review.token });
  assert.equal(active.review.activeTeam.status, 'on');
  fullCurrent = posted;
  mode = 'revision';
  const revision = await continueDiscussion(checked, 1, 'Change the cleanup task title to Clean and stow.');
  const { conversation: revised } = revision;
  assert.equal(revised.canConfirm, true, JSON.stringify({ code: revised.code, metrics }));
  assert.equal(calls, 9);
  for (const key of ['revisionContext','revisionRequest','renewedContext','renewedRequest']) assert.ok(metrics[key] <= 131072);
  assert.deepEqual(revision.review.behavior, posted);
  assert.deepEqual(revision.review.activeTeam.behavior, posted);
  assert.deepEqual(revision.review.checked, review.checked);
  assert.deepEqual(revision.review.orderedExamples, review.orderedExamples);
  metrics.pendingRevisionStudio = bytes(revision);
  assert.ok(metrics.pendingRevisionStudio <= 262144);
  const revisedRow = db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=?
    AND json_type(payload,'$.offer')='object' ORDER BY sequence DESC LIMIT 1`).get(revised.id);
  const revisedPayload = JSON.parse(revisedRow.payload);
  const revisedBehavior = revised.messages.findLast(message => message.offer).offer;
  assert.equal(revisedPayload.offer.presentationDigest, digest(json(revisedBehavior)));
  assert.equal(revised.offer.digest, digest(json(revisedPayload.offer)));
  const revisedStorage = stored.get(revised.id);
  metrics.revisedEvent = agentEventBytes(revisedPayload);
  metrics.revisedView = revisedStorage.view;
  metrics.revisedState = revisedStorage.total;
  metrics.revisedMessage = Buffer.byteLength(revisedRow.payload);
  assert.ok(metrics.revisedEvent <= 131072 && metrics.revisedView <= 131072
    && metrics.revisedMessage <= 131072 && metrics.revisedState <= 262144);
  const { conversation: checkedRevision, review: updatedReview } = await confirm(revised);
  assert.equal(checkedRevision.confirmation.status, 'CHECKED');
  assert.equal(checkedRevision.confirmation.eligible, true);
  const { sourceBundle } = capability.source('maya', id, checkedRevision.confirmation.revisionId);
  for (const hook of [created, gate, completed])
    assert.deepEqual(sourceBundle.cases[hook], fixture.cases[hook].map((item, i) => ({ ...item, id: `example-${i + 1}` })));
  assert.deepEqual(sourceBundle.cases[created], saved.sourceBundle.cases[created]);
  assert.deepEqual(sourceBundle.cases[gate], saved.sourceBundle.cases[gate]);
  const expectedOrder = structuredClone(saved.sourceBundle.orderedSequence);
  for (const { actions } of expectedOrder.cases) for (const { effect } of actions)
    if (effect.title === 'Clean and reshelve') effect.title = 'Clean and stow';
  assert.deepEqual(sourceBundle.orderedSequence, expectedOrder);
  assert.deepEqual(updatedReview.orderedExamples, revised.offer.orderedExamples);
  assert.notDeepEqual(updatedReview.orderedExamples, review.orderedExamples);
  const reopenedRevision = await read(revised.id);
  assert.deepEqual(reopenedRevision.conversation.messages.findLast(message => message.offer).offer, updatedReview.behavior);
  assert.deepEqual(reopenedRevision.review, updatedReview);
  metrics.savedRevisionStudio = bytes(reopenedRevision);
  assert.ok(metrics.savedRevisionStudio <= 262144);
  fullCurrent = updatedReview.behavior;
  fullPrior = smallView;
  mode = 'distinct';
  // The small pending offer belongs to a different discussion in the same Team.
  const { conversation: distinct } = await continueDiscussion(small, 2, 'Read the prior and current rules.');
  assert.equal(distinct.status, 'IDLE');
  assert.ok(metrics.distinctRequest < 131072);
  mode = 'oversized distinct';
  // Restore the earlier complete offer in the isolated store against the new saved rule.
  const newest = db.prepare(`SELECT sequence FROM authoring_messages WHERE conversation_id=?
    AND json_type(payload,'$.offer')='object' ORDER BY sequence DESC LIMIT 1`).get(revised.id);
  writeMessage.run(JSON.stringify({ ...payload, offer: payload.offer }), revised.id, newest.sequence);
  const { conversation: blocked } = await continueDiscussion(checkedRevision, 2, 'Read both large rules.');
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.code, 'CONTEXT_LIMIT');
  assert.equal(blocked.offer, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM authoring_dispatches WHERE run_id=?').get(blocked.runId).n, 0);
  assert.equal(calls, 10);
  assert.equal(capability.state('maya', id).draftVersion, 2);
  assert.equal(capability.state('maya', id).selection.revisionId, checked.confirmation.revisionId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks WHERE project_id=?').get(id).n, 0);
  t.diagnostic(JSON.stringify(metrics));
});

test('Team offers give exact hook-example feedback and preserve outcomes through repair on both adapters', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
  const projectTasks = () => db.prepare('SELECT count(*) AS count FROM tasks WHERE project_id=?').get(id).count;
  for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', id, { userId });
  const target = `TEAM:${id}`, lease = { sessionId: 'first-send-audit', current: () => true };
  const services = [];
  t.after(async () => { for (const service of services) await service.close(); await capability.close(); db.close(); });
  for (const provider of ['openai', 'anthropic']) {
    const openai = provider === 'openai';
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
     let mode, form, original, rejectedInput, calls = 0, compileCalls = 0, failure, feedback, validate;
    const stringIssue = { code: 'NOMINAL_MISMATCH', path: `${bindingPath(created)}/steps/2/args/1/value/type`,
      parameter: 'title', expectedType: 'String' };
    const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
      sharedCompletionCompiler: { compile(...args) { compileCalls++; return compiler.compile(...args); } },
         async fetchImpl(_, { body }) {
           try {
             assert.doesNotMatch(body, /firstExampleLocation|EXPECT:title/);
             const request = JSON.parse(body), tool = request.tools.find(item => item.name === 'offer_proposal');
          const last = (request.input ?? request.messages).at(-1), part = openai ? last : last.content[0];
          const repair = ['function_call_output', 'tool_result'].includes(part.type);
           if (repair) {
            assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
            feedback = JSON.parse(openai ? part.output : part.content);
           } else {
             assert.doesNotMatch(body, /Unretained diagnostic canary|\/hooks\/TaskCompleted\/cases|remainingAttempts/);
             if (mode === 'continue') return Response.json(openai
               ? { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ready.' }] }],
                 usage: { input_tokens: 10, output_tokens: 10 } }
               : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 10, output_tokens: 10 } });
             const { currentContext } = JSON.parse(openai ? part.content : part.text);
            assert.ok(currentContext.members.some(user => user.id === 'sam' && user.role === 'MEMBER'));
            original = equipmentOffer(id, currentContext);
          }
          const instructions = request.instructions ?? request.system;
          assert.match(instructions, /expect SAME_PROJECT/);
          assert.match(instructions, /For updates using createdModel or completionUpdateModel, supply sourceDueAt in every example\. Expect \{sourceAfter:/);
          assert.match(instructions, /default TaskCompleted model.*sourcePriority.*sourceDueAt.*sourceTags.*not sourceAfter\.\s+For a sourceDueAt expectation, also supply the starting sourceDueAt input \(timestamp or null\)/);
          assert.doesNotMatch(instructions, /For every update example supply sourceDueAt/);
          assert.match(instructions, /ALLOW with an empty message/);
          const input = structuredClone(original);
          if (!repair && Array.isArray(mode)) {
            const rows = input.cases[mode[0]];
            mode[3](rows[0], rows);
          }
          if (!repair && mode === 'program') input.bindings[created].return[0].value.cel = 'unknownStatus';
          const stringAnnotation = mode === 'string-annotation' || mode === 'repeat-string-annotation';
          if (stringAnnotation) {
            const args = input.bindings[created].steps[2].args;
            const [title] = args.splice(args.findIndex(arg => arg.name === 'title'), 1);
            args.splice(1, 0, title);
            if (!repair || mode === 'repeat-string-annotation') title.value.type = 'String';
            if (repair && mode === 'string-annotation') {
              const expected = structuredClone(rejectedInput.bindings);
              expected[created].steps[2].args[1].value.type = null;
              assert.deepEqual(input.bindings, expected);
              assert.deepEqual(input.orderedSequence, rejectedInput.orderedSequence);
            }
          }
          const useCompact = stringAnnotation && repair ? form === 'full' : form === 'compact';
          if (useCompact) for (const hook of [created, gate, completed]) input.cases[hook] = compact(input.cases[hook]);
          if (!repair) rejectedInput = input;
          assert.equal(tool.strict, true);
          validate ??= new Ajv().compile(tool.parameters ?? tool.input_schema);
           const wire = studioWire(request.tools, input);
           assert.equal(validate(wire), true, JSON.stringify(validate.errors));
          const call = `audit-${++calls}`;
          return Response.json(openai
             ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(wire) }],
              usage: { input_tokens: 10, output_tokens: 10 } }
             : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: wire }],
              usage: { input_tokens: 10, output_tokens: 10 } });
        } catch (error) { failure = error; throw error; }
      } });
    services.push(service);
    const api = service.sharedCompletion;
    async function send() {
      feedback = undefined;
      const sent = await api.turn('maya', target, { operationId: randomUUID(), text: 'Check the equipment loan, hold it for its return check, then clean and reshelve.',
        expectedVersion: 0, expectedDraftVersion: capability.state('maya', id).draftVersion }, lease, { discussionId: 'new' });
      const { conversation } = await api.wait('maya', target, lease, sent.conversation.id);
      if (failure) throw failure;
      return conversation;
    }
     let closed;
     for (form of ['full', 'compact']) for (mode of mutations) {
      const before = calls, compilerBefore = compileCalls, draft = capability.state('maya', id).draftVersion;
      const result = await send();
      assert.deepEqual(feedback.diagnostics, [{ code: 'INVALID_HOOK_EXAMPLES', path: wirePath(mode[1], rejectedInput) }]);
      assert.equal(feedback.remainingAttempts, 1);
      assert.equal(feedback.saved, false);
      assert.match(feedback.next, mode[2]);
      assert.match(feedback.next, /Retry offer_proposal once only if you can preserve the same agreed inputs and independent outcomes\. Otherwise, do not submit a replacement offer\./);
      assert.doesNotMatch(feedback.next, /clarif/i);
      assert.doesNotMatch(JSON.stringify(feedback), /Equipment loan|Clean and reshelve|Sam Member|2026-05-10T12:00:00Z|This is not an empty allow message/);
      assert.equal(calls - before, 2);
      assert.equal(compileCalls, compilerBefore);
       assert.equal(result.offer, null);
       assert.match(result.messages.at(-1).text, /could not keep the agreed ordered examples/);
       if (mode === mutations[0]) {
         const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(result.id);
         const messages = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(result.id);
         const dispatches = db.prepare('SELECT * FROM authoring_dispatches WHERE conversation_id=?').all(result.id);
         assert.deepEqual(JSON.parse(state).repairStop, {
           reason: 'HOOK_EXAMPLES_DIFFERED', firstRejectionCode: 'INVALID_HOOK_EXAMPLES',
           ...(issueTeamCoreBusiness && { firstExampleLocation: { hook: completed, field: 'EXPECT:title' } }),
         });
         assert.doesNotMatch(state + view + JSON.stringify({ messages, dispatches }), /Unretained diagnostic canary|\/hooks\/TaskCompleted\/cases|exact trimmed task title|remainingAttempts/);
         const reopened = api.read('maya', target, lease, result.id);
         assert.doesNotMatch(JSON.stringify({ result, reopened }), /firstExampleLocation|EXPECT:title|Unretained diagnostic canary/);
         closed = result;
       }
      assert.equal(capability.state('maya', id).draftVersion, draft);
      assert.equal(capability.state('maya', id).selection.revisionId, null);
      assert.equal(projectTasks(), 0);
     }
     t.diagnostic(`${provider}: ${mutations.length * 2} strict-schema-valid malformed cases reached canonical validation, then blocked correction before compile. Paths matched across full/compact wire forms.`);
     mode = 'continue';
     const continued = await api.turn('maya', target, { operationId: randomUUID(), text: 'What can I check next?',
       expectedVersion: closed.version, expectedDraftVersion: capability.state('maya', id).draftVersion }, lease, { discussionId: closed.id });
     const { conversation: next } = await api.wait('maya', target, lease, continued.conversation.id);
     if (failure) throw failure;
     assert.equal(next.messages.at(-1).text, 'Ready.');

    function checkStringFeedback() {
      assert.deepEqual(feedback.diagnostics, [stringIssue]);
      assert.equal(feedback.remainingAttempts, 1);
      assert.equal(feedback.saved, false);
      assert.match(feedback.next, /Keep the exact literal text and set its required type field to null\. Do not omit the field\./);
      assert.match(feedback.next, /Retry offer_proposal once only if you can preserve the same value, behavior, and all per-hook and ordered expectations\. Otherwise, do not submit a replacement offer\.$/);
      assert.doesNotMatch(JSON.stringify(feedback), /Return check|equipment-loan|input\.taskId/);
    }

    form = openai ? 'full' : 'compact';
    mode = 'repeat-string-annotation';
    const beforeRejected = calls;
    const draftBeforeRejected = capability.state('maya', id).draftVersion;
    const rejected = await send();
    checkStringFeedback();
    assert.equal(calls - beforeRejected, 2);
    assert.equal(rejected.offer, null);
    const { state, view, status } = db.prepare('SELECT state,view,status FROM authoring_conversations WHERE run_id=?')
      .get(rejected.runId);
    assert.equal(status, 'BLOCKED');
    assert.equal(JSON.parse(view).code, 'SHARED_OFFER_INVALID');
    assert.deepEqual(JSON.parse(state).offerDiagnostic, stringIssue);
    assert.doesNotMatch(state + view, /Return check|equipment-loan|input\.taskId/);
    assert.equal(capability.state('maya', id).draftVersion, draftBeforeRejected);
    assert.equal(capability.state('maya', id).selection.revisionId, null);
    assert.equal(projectTasks(), 0);

    for (mode of [null, 'program', 'string-annotation']) {
      const before = calls;
      const result = await send();
      assert.equal(calls - before, mode ? 2 : 1);
      if (mode === 'program') {
         assert.deepEqual(feedback.diagnostics, [{ code: 'DATAFLOW_UNAVAILABLE', path: `${bindingPath(created)}/return/0/value/cel` }]);
        assert.equal(feedback.remainingAttempts, 1);
        assert.match(feedback.next, /same Boolean let.*NO_OP/);
        assert.deepEqual(rejectedInput.orderedSequence, original.orderedSequence);
      }
      if (mode === 'string-annotation') checkStringFeedback();
      assert.equal(result.canConfirm, true, JSON.stringify(result.messages.at(-1)));
      const { conversation } = await api.confirm('maya', target, { runId: result.runId, expectedVersion: result.version,
        offerDigest: result.offer.digest }, lease, undefined, result.id);
      const { eligible, revisionId, evidenceId } = conversation.confirmation;
      assert.equal(eligible, true);
      const saved = capability.source('maya', id, revisionId);
      assert.equal(saved.manifest.harness, issueTeamCoreBusiness ? TEAM_CORE_BUSINESS_CHECK : TEAM_BUSINESS_CHECK);
      for (const hook of [created, gate, completed]) {
        assert.deepEqual(saved.sourceBundle.cases[hook], original.cases[hook].map((row, index) => ({ ...row, id: `example-${index + 1}` })));
      }
      const proof = capability.evidence('maya', id, evidenceId).report;
      assert.deepEqual(proof.sequence.rows.slice(0, 4).map(row => row.effect.kind), ['create', 'none', 'none', 'create']);
      assert.deepEqual(proof.sequence.rows.slice(0, 4).map(row => row.capture.kind), ['settled', 'not-performed', 'generated-task', 'settled']);
      assert.equal(proof.sequence.rows[0].effect.assigneeId, 'sam');
      assert.equal(proof.sequence.rows[3].effect.title, 'Clean and reshelve');
      assert.deepEqual(api.review('maya', target, lease).orderedExamples, result.offer.orderedExamples);
      assert.equal(capability.state('maya', id).selection.revisionId, null);
      assert.equal(projectTasks(), 0);
      assert.equal(calls - before, mode ? 2 : 1);
      const variation = mode === 'string-annotation' ? `annotation-only repair (${form} to ${openai ? 'compact' : 'full'})`
        : mode === 'program' ? `${form} program-only repair` : `${form} clean first scripted offer`;
      t.diagnostic(`${provider}: ${variation} reached eligible Confirm with fixed examples and verified native sequence; selection off.`);
    }
  }
});
