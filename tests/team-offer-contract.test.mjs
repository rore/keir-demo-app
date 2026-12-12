import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Ajv from 'ajv';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { teamProjectService, teamTables } from '../src/team-native.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { TEAM_BUSINESS_CHECK, TEAM_CORE_BUSINESS_CHECK, issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { COMPLETED_UPDATE_CHECK, CREATED_UPDATE_CHECK, TAG_CHECK, completionCases, sharedHost } from '../src/shared-completion-contract.mjs';
import { sharedCompletionAuthoring } from '../src/shared-completion-authoring.mjs';
import { bundleProofMatches, readTaskBundle } from '../src/shared-task-bundle.mjs';
import { tideGaugeOffer } from './fixtures/team-sequence-issuer.mjs';
import { studioWire } from './fixtures/shared-task-bundle.mjs';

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
           const wire = studioWire(request.tools, input);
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
    ['prior-row drift', offer => { offer.cases[gate][0].hasNotes = true; }],
    ['prior-row reorder', offer => { const rows = offer.cases[gate]; [rows[1], rows[2]] = [rows[2], rows[1]]; }],
    ['extra row', offer => { offer.cases[gate].push(structuredClone(offer.cases[gate].at(-1))); }],
    ['no append', offer => { offer.cases[gate].pop(); }],
    ['non-witness', offer => { offer.cases[gate].at(-1).title = 'rejected-only-witness-nonmatch'; }],
    ['unrelated first', () => {}],
    ['wrong expectation', offer => {
      offer.cases[gate].at(-1).linkedStatus = 'COMPLETED';
      offer.cases[gate].at(-1).expect = offer.cases[gate][0].expect;
    }],
  ] : [];
  for (const [mode, mutate] of [['exact witness append', () => {}], ...controls])
    test(`${mode} through strict ${provider} ${form}`, { skip: !issueTeamCoreBusiness }, async t => {
      const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
      const capability = createTeamCapability(db, { compiler });
      const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Offline equipment desk' });
      for (const userId of ['leo', 'sam']) teamProjectService(db).addMember('maya', id, { userId });
      const target = `TEAM:${id}`, lease = { sessionId: 'witness-append', current: () => true };
      const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
        KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
      const protectedTables = ['tasks', 'task_events', ...teamTables.filter(table => !['team_drafts', 'team_evidence', 'team_revisions'].includes(table)),
        'shared_completion_events', 'shared_created_updates'];
      const snapshot = tables => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      const before = snapshot(protectedTables), drafts = ['team_drafts', 'team_evidence', 'team_revisions'];
      const beforeDraft = snapshot(drafts);
      const witnessCode = 'LINKED_SOURCE_WITNESS_REQUIRED';
      const firstCode = mode === 'unrelated first' ? 'INVALID_STRUCTURED_BINDING' : witnessCode;
      let calls = 0, compiles = 0, first, sent, feedback, validate, failure;
      const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
        sharedCompletionCompiler: { compile(...args) { compiles++; return compiler.compile(...args); } },
        async fetchImpl(_, { body }) {
          try {
            const request = JSON.parse(body), last = (request.input ?? request.messages).at(-1);
            const part = openai ? last : last.content[0], repair = ++calls === 2;
            assert.ok(calls <= 2);
            if (repair) {
              assert.equal(part.type, openai ? 'function_call_output' : 'tool_result');
              assert.deepEqual(request.tools.map(tool => tool.name), ['offer_proposal']);
              feedback = JSON.parse(openai ? part.output : part.content);
              assert.equal(feedback.remainingAttempts, 1);
              assert.equal(feedback.diagnostics[0].code, firstCode);
              assert.doesNotMatch(JSON.stringify(feedback), /Equipment loan|Return check|equipment-loan|rejected-only/);
            } else {
              const { currentContext } = JSON.parse(openai ? part.content : part.text);
              first = semanticLoanOffer(id, currentContext);
            }
            const offer = structuredClone(first);
            if (repair) {
              offer.cases[gate].push({ ...offer.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
              mutate(offer);
              sent = structuredClone(offer);
            } else if (mode === 'unrelated first') offer.bindings[created].args.push(offer.bindings[created].args[0]);
            if (compactRows) for (const hook of [created, gate, completed]) offer.cases[hook] = compact(offer.cases[hook]);
            const tool = request.tools.find(item => item.name === 'offer_proposal');
            assert.equal(tool.strict, true);
            validate ??= new Ajv().compile(tool.parameters ?? tool.input_schema);
            const wire = studioWire(request.tools, offer);
            assert.ok(validate(wire), JSON.stringify(validate.errors));
            const usage = { input_tokens: 10, output_tokens: 10 }, call = `append-${calls}`;
            return Response.json(openai
              ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(wire) }], usage }
              : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: wire }], usage });
          } catch (cause) { failure = cause; throw cause; }
        },
      });
      t.after(async () => { await service.close(); await capability.close(); db.close(); });
      const api = service.sharedCompletion;
      const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(), text: loanRequest,
        expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
      const { conversation } = await api.wait('maya', target, lease, start.id);
      if (failure) throw failure;
      assert.equal(calls, 2);
      assert.deepEqual(snapshot(protectedTables), before);
      assert.deepEqual(snapshot(drafts), beforeDraft);
      const journal = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(conversation.runId);
      assert.deepEqual(journal.map(row => [row.kind, row.outcome]), [
        ['provider', 'SUCCESS'], ['tool', 'REJECTED'], ['provider', 'SUCCESS'], ['tool', mode === 'non-witness' ? 'REJECTED' : 'SUCCESS'],
      ]);
      const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(conversation.id);
      if (mode === 'non-witness') {
        assert.equal(conversation.status, 'BLOCKED');
        assert.equal(conversation.offer, null);
        assert.equal(JSON.parse(state).offerDiagnostic.code, witnessCode);
        assert.equal(compiles, 6);
      } else if (mode === 'exact witness append' || mode === 'wrong expectation') {
        assert.equal(conversation.canConfirm, true, JSON.parse(state).repairStop?.reason);
        assert.match(feedback.next, /Append exactly one/);
        assert.deepEqual(sent.bindings, first.bindings);
        assert.deepEqual(sent.orderedSequence, first.orderedSequence);
        assert.deepEqual(sent.cases[gate].slice(0, -1), first.cases[gate]);
        const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
          expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
        const { eligible, revisionId, evidenceId, status } = checked.confirmation;
        const expectedPass = mode === 'exact witness append';
        assert.equal(eligible, expectedPass);
        assert.equal(status, expectedPass ? 'CHECKED' : 'CHECK_FAILED');
        const { report } = capability.evidence('maya', id, evidenceId);
        const { manifest, sourceBundle } = capability.source('maya', id, revisionId);
        assert.equal(manifest.harness, TEAM_CORE_BUSINESS_CHECK);
        assert.equal(report.harness, TEAM_CORE_BUSINESS_CHECK);
        assert.deepEqual(sourceBundle.cases[gate], sent.cases[gate].map((row, i) => ({ ...row, id: `example-${i + 1}` })));
        assert.equal(report.reports[gate].passed, expectedPass);
        assert.ok(report.miniApp.cases.every(row => row.verdict.status === 'PASS'));
        assert.deepEqual(api.review('maya', target, lease).orderedExamples, conversation.offer.orderedExamples);
        assert.deepEqual(snapshot(protectedTables), before);
        assert.equal(calls, 2);
      } else {
        assert.equal(conversation.status, 'AWAITING_USER');
        assert.equal(conversation.offer, null);
        assert.deepEqual(JSON.parse(state).repairStop, { reason: 'HOOK_EXAMPLES_DIFFERED', firstRejectionCode: firstCode });
        assert.equal(compiles, mode === 'unrelated first' ? 0 : 3);
      }
      const transcript = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(conversation.id);
      assert.doesNotMatch(state + view + JSON.stringify(transcript), /rejected-only-witness|remainingAttempts|witnessAppend/);
      assert.equal(service.allowance().heldMicros, 0);
    });
}

test('Team /12 presentation budget preserves the complete first Send and saved evidence', { skip: !issueTeamCoreBusiness }, async t => {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  const { id } = taskService(db).createProject('maya', { mode: 'TEAM', name: 'Equipment loan qualification for the shared research workspace' });
  for (const userId of ['sam', 'leo']) teamProjectService(db).addMember('maya', id, { userId });
  const target = `TEAM:${id}`, lease = { sessionId: 'presentation-budget', current: () => true };
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '20', OPENAI_API_KEY: 'offline' });
  const metrics = {};
  let size, fixture, calls = 0, mode = 'fresh', failure, fullCurrent, fullPrior;
  const service = createAuthoringService({ db, lifecycle, teamCapability: capability, config,
    sharedCompletionCompiler: compiler, fetchImpl: scripted });
  async function scripted(_, { body }) {
    try {
      const request = JSON.parse(body), last = request.input.at(-1);
      assert.notEqual(last.type, 'function_call_output');
      const { currentContext, renewedContext } = JSON.parse(last.content);
      const context = currentContext ?? renewedContext?.currentContext;
      assert.ok(context);
      const usage = { input_tokens: 10, output_tokens: 10 };
      const call = `presentation-${++calls}`;
      if (mode !== 'fresh') {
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
        const title = 'Clean and return to storage';
        fixture.bindings[completed].args.find(arg => arg.name === 'title').value.literal = title;
        for (const row of fixture.cases[completed]) if (row.expect) row.expect.title = title;
        for (const { actions } of fixture.orderedSequence) for (const { effect } of actions)
          if (effect.title === 'Clean and reshelve') effect.title = title;
      } else {
        fixture = semanticLoanOffer(id, context);
        fixture.cases[gate].push({ ...fixture.cases[gate][0], tags: [], expect: { decision: 'ALLOW', message: '' } });
        const variant = (seed, i) => ({ ...seed, title: `Equipment ${i}: ${'research lab shelf record '.repeat(4).trimEnd()}`,
          tags: [seed.tags[0], ...Array.from({ length: 7 }, (_, j) => `shelf-${j}-equipment-catalog-${i}`)] });
        for (const hook of [created, completed]) for (let i = 1; i <= size; i++)
          fixture.cases[hook].push(variant(fixture.cases[hook][i % 2], i));
        if (size > 18) fixture.cases[gate].push(variant(fixture.cases[gate][0], 1));
      }
      const tool = request.tools.find(item => item.name === 'offer_proposal');
      const wire = studioWire(request.tools, fixture), ajv = new Ajv(), valid = ajv.compile(tool.parameters);
      assert.equal(tool.strict, true);
      assert.ok(valid(wire), ajv.errorsText(valid.errors));
      return Response.json({ status: 'completed', output: [{ type: 'function_call', call_id: call,
        name: tool.name, arguments: JSON.stringify(wire) }], usage });
    } catch (error) { failure = error; throw error; }
  }
  t.after(async () => { await service.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion;
  async function send(expectedDraftVersion) {
    const count = calls;
    const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(), text: loanRequest,
      expectedVersion: 0, expectedDraftVersion }, lease, { discussionId: 'new' });
    const result = await api.wait('maya', target, lease, start.id);
    if (failure) throw failure;
    assert.equal(calls - count, 1);
    return result;
  }
  const storedOffer = id => db.prepare(`SELECT sequence,payload FROM authoring_messages
    WHERE conversation_id=? AND json_type(payload,'$.offer')='object'`).get(id);
  const studioBytes = snapshot => bytes({ ...snapshot, review: api.review('maya', target, lease),
    ...service.team.savedWork('maya', id, lease) });

  size = 0;
  const { conversation: small } = await send(0);
  assert.equal(small.canConfirm, true);
  const smallRow = storedOffer(small.id);
  const smallPayload = JSON.parse(smallRow.payload);
  const { offer: smallOffer } = smallPayload;
  const smallView = small.messages.find(message => message.offer).offer;
  assert.ok(bytes(smallView.stages) < 24000);
  assert.equal(smallOffer.presentationDigest, digest(json(smallView)));
  assert.equal(small.offer.digest, digest(json(smallOffer)));

  size = 22;
  const { conversation: oversized } = await send(0);
  assert.equal(oversized.status, 'AWAITING_USER');
  assert.equal(oversized.code, null);
  assert.equal(oversized.offer, null);
  assert.equal(oversized.canConfirm, false);
  assert.equal(JSON.parse(storedOffer(oversized.id).payload).offer.description, null);
  assert.equal(capability.state('maya', id).draftVersion, 0);

  size = 18;
  const pending = await send(0), { conversation } = pending;
  assert.equal(conversation.canConfirm, true);
  const row = storedOffer(conversation.id), payload = JSON.parse(row.payload);
  const posted = conversation.messages.find(message => message.offer).offer;
  metrics.cases = bytes(payload.offer.offer.cases);
  metrics.presentation = bytes(posted.stages);
  assert.ok(metrics.cases <= 32000 && metrics.presentation > 24000 && metrics.presentation <= 32000);
  assert.equal(payload.offer.presentationDigest, digest(json(posted)));
  assert.equal(conversation.offer.digest, digest(json(payload.offer)));
  const event = { result: { status: 'AWAITING_USER' }, terminal: { status: 'AWAITING_USER', message: payload.text, proposal: payload.offer } };
  metrics.agentEvent = bytes(event);
  metrics.pendingStudio = studioBytes(pending);
  assert.ok(metrics.agentEvent < 131072 && metrics.pendingStudio < 262144);
  const confirmation = { runId: conversation.runId, expectedVersion: conversation.version, offerDigest: conversation.offer.digest };
  const { conversation: checked } = await api.confirm('maya', target, confirmation, lease, undefined, conversation.id);
  const { report } = capability.evidence('maya', id, checked.confirmation.evidenceId);
  assert.equal(checked.confirmation.status, 'CHECKED', JSON.stringify({
    hooks: Object.fromEntries(Object.entries(report.reports).map(([hook, result]) =>
      [hook, { passed: result.passed, verdicts: result.checks.map(({ branch, classification }) => [branch, classification]) }])),
    ordered: report.sequence.passed,
  }));
  assert.equal(checked.confirmation.eligible, true);
  const saved = capability.source('maya', id, checked.confirmation.revisionId);
  assert.equal(saved.manifest.harness, TEAM_CORE_BUSINESS_CHECK);
  for (const hook of [created, gate, completed])
    assert.deepEqual(saved.sourceBundle.cases[hook], fixture.cases[hook].map((item, i) => ({ ...item, id: `example-${i + 1}` })));
  const reopened = api.read('maya', target, lease, conversation.id), review = api.review('maya', target, lease);
  assert.equal(review.eligible, true);
  assert.equal(review.on, false);
  assert.deepEqual(review.behavior, posted);
  assert.deepEqual(review.orderedExamples, conversation.offer.orderedExamples);
  assert.deepEqual(reopened.conversation.messages.find(message => message.offer).offer, posted);
  assert.equal(reopened.conversation.confirmation.eligible, true);
  const page = api.older('maya', target, reopened.conversation.messages.at(-1).sequence, lease, conversation.id);
  assert.deepEqual(page.messages.find(message => message.offer).offer, posted);
  metrics.historyPage = bytes(page);
  metrics.savedStudio = studioBytes(reopened);
  assert.ok(metrics.historyPage < 65536 && metrics.savedStudio < 262144);

  const writeMessage = db.prepare('UPDATE authoring_messages SET payload=? WHERE conversation_id=? AND sequence=?');
  for (const changed of [{ qualification: TEAM_BUSINESS_CHECK }, { orderedSequence: null }, { target: 'TEAM:unrelated' }]) {
    writeMessage.run(JSON.stringify({ ...payload, offer: { ...payload.offer, ...changed } }), conversation.id, row.sequence);
    const invalid = api.read('maya', target, lease, conversation.id).conversation;
    assert.ok(!invalid.messages.some(message => message.offer));
  }
  writeMessage.run(row.payload, conversation.id, row.sequence);
  writeMessage.run(JSON.stringify({ ...smallPayload, offer: { ...smallOffer, qualification: TEAM_BUSINESS_CHECK } }), small.id, smallRow.sequence);
  assert.deepEqual(api.read('maya', target, lease, small.id).conversation.messages.find(message => message.offer).offer, smallView);
  writeMessage.run(smallRow.payload, small.id, smallRow.sequence);
  async function continueDiscussion(discussion, draftVersion, text) {
    const sent = await api.turn('maya', target, { operationId: randomUUID(), text, expectedVersion: discussion.version,
      expectedDraftVersion: draftVersion }, lease, { discussionId: discussion.id });
    const { conversation: result } = await api.wait('maya', target, lease, sent.conversation.id);
    if (failure) throw failure;
    return result;
  }
  fullCurrent = posted;
  mode = 'revision';
  const revised = await continueDiscussion(checked, 1, 'Change the cleanup task title to Clean and return to storage.');
  assert.equal(revised.canConfirm, true, JSON.stringify({ code: revised.code, metrics }));
  assert.equal(calls, 5);
  assert.ok(metrics.revisionRequest < 131072 && metrics.renewedRequest < 131072);
  const revisedOffer = { runId: revised.runId, expectedVersion: revised.version, offerDigest: revised.offer.digest };
  const { conversation: checkedRevision } = await api.confirm('maya', target, revisedOffer, lease, undefined, revised.id);
  assert.equal(checkedRevision.confirmation.status, 'CHECKED');
  assert.equal(checkedRevision.confirmation.eligible, true);
  const { sourceBundle } = capability.source('maya', id, checkedRevision.confirmation.revisionId);
  for (const hook of [created, gate, completed])
    assert.deepEqual(sourceBundle.cases[hook], fixture.cases[hook].map((item, i) => ({ ...item, id: `example-${i + 1}` })));
  assert.deepEqual(sourceBundle.cases[created], saved.sourceBundle.cases[created]);
  assert.deepEqual(sourceBundle.cases[gate], saved.sourceBundle.cases[gate]);
  const expectedOrder = structuredClone(saved.sourceBundle.orderedSequence);
  for (const { actions } of expectedOrder.cases) for (const { effect } of actions)
    if (effect.title === 'Clean and reshelve') effect.title = 'Clean and return to storage';
  assert.deepEqual(sourceBundle.orderedSequence, expectedOrder);
  const updatedReview = api.review('maya', target, lease);
  assert.deepEqual(updatedReview.orderedExamples, revised.offer.orderedExamples);
  assert.notDeepEqual(updatedReview.orderedExamples, review.orderedExamples);
  assert.deepEqual(api.read('maya', target, lease, revised.id).conversation.messages.filter(message => message.offer).at(-1).offer,
    updatedReview.behavior);
  fullCurrent = updatedReview.behavior;
  fullPrior = smallView;
  mode = 'distinct';
  // The small pending offer belongs to a different discussion in the same Team.
  const distinct = await continueDiscussion(small, 2, 'Read the prior and current rules.');
  assert.equal(distinct.status, 'IDLE');
  assert.ok(metrics.distinctRequest < 131072);
  mode = 'oversized distinct';
  // Restore the earlier complete offer in the isolated store against the new saved rule.
  const newest = db.prepare(`SELECT sequence FROM authoring_messages WHERE conversation_id=?
    AND json_type(payload,'$.offer')='object' ORDER BY sequence DESC LIMIT 1`).get(revised.id);
  writeMessage.run(JSON.stringify({ ...payload, offer: payload.offer }), revised.id, newest.sequence);
  const blocked = await continueDiscussion(checkedRevision, 2, 'Read both large rules.');
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.code, 'CONTEXT_LIMIT');
  assert.equal(blocked.offer, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM authoring_dispatches WHERE run_id=?').get(blocked.runId).n, 0);
  assert.equal(calls, 6);
  assert.equal(capability.state('maya', id).draftVersion, 2);
  assert.equal(capability.state('maya', id).selection.revisionId, null);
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
