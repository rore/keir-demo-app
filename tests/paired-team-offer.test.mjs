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
import { sharedCompletionAuthoring } from '../src/shared-completion-authoring.mjs';
import { teamBusinessModule, legacyLinkedModule, flatOfferModule } from './fixtures/legacy-linked-authoring.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { teamProjectService, teamTables } from '../src/team-native.mjs';
import { studioWire } from './fixtures/shared-task-bundle.mjs';
import { tideGaugeOffer, tideGaugeRequest } from './fixtures/team-sequence-issuer.mjs';

const changed = 'Rejected-only marker';
const hook = 'TaskCompleted';
const scenarios = [
  ['missing cases', wire => { wire.hooks[hook].cases = null; }, `/hooks/${hook}/cases`],
  ['missing binding', wire => { wire.hooks[hook].binding = null; }, `/hooks/${hook}/binding`],
  ['incomplete pair', wire => { delete wire.hooks[hook].cases; }, `/hooks/${hook}/cases`],
  ['foreign field', wire => { wire.hooks[hook][changed] = true; }, `/hooks/${hook}`],
  ['missing maps', wire => { delete wire.hooks; }, '/hooks'],
  ['extra root field', wire => { wire[changed] = true; }, '/hooks'],
];

test('paired wire applies only to the active Team business profile', async () => {
  const { tools } = sharedCompletionAuthoring({});
  const offer = scope => tools(`${scope}:fixture`).find(item => item.name === 'offer_proposal').parameters;
  assert.deepEqual(offer('PERSONAL').required, ['bindings', 'cases']);
  assert.deepEqual(offer('TEAM').required, issueTeamCoreBusiness ? ['hooks', 'orderedSequence'] : ['bindings', 'cases', 'orderedSequence']);
  for (const profile of [
    await teamBusinessModule(false, 'shared-completion-authoring'),
    await legacyLinkedModule('shared-completion-authoring'),
    await flatOfferModule('shared-completion-authoring'),
  ]) {
    const schema = profile.sharedCompletionAuthoring({}).tools('TEAM:fixture').find(item => item.name === 'offer_proposal').parameters;
    assert.ok(schema.properties.bindings);
    assert.ok(schema.properties.cases);
    assert.equal(schema.properties.hooks, undefined);
  }
});

for (const provider of ['openai', 'anthropic']) test(`paired Team offers through strict ${provider}`,
  { skip: !issueTeamCoreBusiness }, async t => {
    const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
    const capability = createTeamCapability(db, { compiler }), tasks = taskService(db), team = teamProjectService(db);
    const { id } = tasks.createProject('maya', { mode: 'TEAM', name: 'Offline pairing fixture' }), target = `TEAM:${id}`;
    for (const userId of ['sam', 'leo']) team.addMember('maya', id, { userId });
    const lease = { sessionId: 'offline-pairing', current: () => true };
    const openai = provider === 'openai';
    const config = readAuthoringConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MAX_USD: '20',
      KEIR_AI_MODEL: openai ? 'gpt-5.6-terra' : 'claude-haiku-5-5', OPENAI_API_KEY: 'offline', ANTHROPIC_API_KEY: 'offline' });
    const fixed = tideGaugeOffer(id, false, true);
    let mutate, calls = 0, fetchError, schemaPin, maxBytes = 0, expectedPath, flatControl = false;
    const options = { db, lifecycle, teamCapability: capability, config, sharedCompletionCompiler: compiler,
      async fetchImpl(_, { body }) {
        try {
          const request = JSON.parse(body);
          maxBytes = Math.max(maxBytes, Buffer.byteLength(body));
          const tool = request.tools.find(item => item.name === 'offer_proposal');
          assert.equal(tool.strict, true);
          const schema = tool.parameters ?? tool.input_schema;
          if (flatControl) {
            assert.equal(new Ajv().compile(schema)(fixed), true);
            const call = `flat-${++calls}`, usage = { input_tokens: 10, output_tokens: 10 };
            return Response.json(openai
              ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(fixed) }], usage }
              : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: fixed }], usage });
          }
          assert.match(tool.description, /binding and independent cases together/);
          assert.match(request.instructions ?? request.system, /Set each unused hook to null/);
          assert.doesNotMatch(request.instructions ?? request.system, /Use null in both bindings and cases|Set both bindings and cases to null/);
          assert.deepEqual(schema.required, ['hooks', 'orderedSequence']);
          assert.deepEqual(schema.properties.hooks.required, ['TaskBeforeComplete', 'TaskBeforeCreate', 'TaskCompleted', 'TaskCreated']);
           const { TaskBeforeComplete: gate, ...ordinaryHooks } = schema.properties.hooks.properties;
           const stockGate = sharedCompletionAuthoring({}).tools(target).find(item => item.name === 'offer_proposal')
             .parameters.properties.hooks.properties.TaskBeforeComplete.anyOf[0];
           const [source, semantic, absent] = gate.anyOf;
           assert.equal(gate.anyOf.length, 3);
           assert.deepEqual(source, { ...stockGate, properties: { ...stockGate.properties, binding: { $ref: '#/$defs/program' } } });
           assert.deepEqual(absent, { type: 'null' });
           assert.equal(semantic.additionalProperties, false);
           assert.deepEqual(semantic.required, ['binding', 'cases']);
           assert.deepEqual(semantic.properties.binding, { $ref: '#/$defs/linked-binding' });
           assert.deepEqual(semantic.properties.cases.anyOf.map(form => form.required), [
             ['before', 'contrast', 'after'], ['baseline', 'before', 'contrast', 'after'],
           ]);
           for (const { anyOf: [pair, empty] } of Object.values(ordinaryHooks)) {
            assert.deepEqual(empty, { type: 'null' });
            assert.equal(pair.additionalProperties, false);
            assert.deepEqual(pair.required, ['binding', 'cases']);
            for (const field of Object.values(pair.properties)) assert.ok(field.anyOf.every(choice => choice.type !== 'null'));
          }
          schemaPin ??= digest(json(schema));
          assert.equal(digest(json(schema)), schemaPin);
          const wire = studioWire(request.tools, structuredClone(fixed));
          const validate = new Ajv().compile(schema);
          assert.equal(validate(wire), true);
          wire.hooks[hook].binding.name = mutate ? changed : wire.hooks[hook].binding.name;
          mutate?.(wire);
          assert.equal(validate(wire), !mutate, expectedPath);
          assert.equal(validate(fixed), false);
          const call = `paired-${++calls}`, usage = { input_tokens: 10, output_tokens: 10 };
          return Response.json(openai
            ? { status: 'completed', output: [{ type: 'function_call', call_id: call, name: tool.name, arguments: JSON.stringify(wire) }], usage }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: call, name: tool.name, input: wire }], usage });
        } catch (cause) { fetchError = cause; throw cause; }
      },
    };
    const service = createAuthoringService(options);
    t.after(async () => { await service.close(); await capability.close(); db.close(); });
    const api = service.sharedCompletion;
    const snapshot = () => ['tasks', 'task_events', ...teamTables, 'shared_completion_events', 'shared_created_updates']
      .map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const confirmed = ({ revisionId, evidenceId }) => {
      const saved = capability.source('maya', id, revisionId);
      const { report } = capability.evidence('maya', id, evidenceId);
      return { saved: [saved.manifest, saved.sourceBundle, saved.artifacts], harness: report.harness, miniApp: report.miniApp,
        native: report.sequence.rows.map(({ human, effect, capture }) => [human, effect, capture.kind]) };
    };
    let pairedResult;
    for (const [label, mutation, path] of [...scenarios, ['flat fallback', wire => {
      delete wire.hooks;
      Object.assign(wire, fixed);
    }, '/hooks'], ['clean', null, null]]) {
      [mutate, expectedPath] = [mutation, path];
      const before = snapshot(), used = calls;
      const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(),
        text: tideGaugeRequest, expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
      const { conversation } = await api.wait('maya', target, lease, start.id);
      if (fetchError) throw fetchError;
      assert.equal(calls - used, 1);
      assert.deepEqual(snapshot(), before);
      assert.equal(service.allowance().heldMicros, 0);
      if (mutation) {
        assert.equal(conversation.status, 'BLOCKED', label);
        assert.equal(conversation.offer, null);
        const { state, view } = db.prepare('SELECT state,view FROM authoring_conversations WHERE id=?').get(conversation.id);
        assert.equal(JSON.parse(view).code, 'SHARED_OFFER_INVALID');
        assert.equal(JSON.parse(state).offerDiagnostic.path, path, label);
        const journal = db.prepare('SELECT kind,outcome FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(conversation.runId);
        assert.deepEqual(journal.map(row => [row.kind, row.outcome]), [['provider', 'SUCCESS'], ['tool', 'REJECTED']]);
        const messages = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=?').all(conversation.id);
        assert.doesNotMatch(state + view + json(messages), /Rejected-only marker/);
      } else {
        assert.equal(conversation.canConfirm, true);
        const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
          expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
        assert.equal(checked.confirmation.eligible, true);
        pairedResult = confirmed(checked.confirmation);
        const { report } = capability.evidence('maya', id, checked.confirmation.evidenceId);
        assert.equal(report.harness, 'daymark.shared-task-bundle-check/12');
        assert.ok(report.miniApp.cases.every(c => c.verdict.status === 'PASS'));
        assert.deepEqual(report.sequence.rows.slice(0, 4).map(row => row.capture.kind),
          ['settled', 'not-performed', 'generated-task', 'settled']);
        assert.equal(report.sequence.rows[3].effect.title, 'File the verified tide gauge reading');
        assert.equal(capability.state('maya', id).selection.revisionId, null);
        assert.deepEqual(snapshot()[0], before[0]);
        assert.equal(calls - used, 1);
      }
    }
    flatControl = true;
    const { createAuthoringService: makeFlat } = await flatOfferModule();
    const flat = makeFlat(options);
    try {
      const api = flat.sharedCompletion;
      const { conversation: start } = await api.turn('maya', target, { operationId: randomUUID(), text: tideGaugeRequest,
        expectedVersion: 0, expectedDraftVersion: 1 }, lease, { discussionId: 'new' });
      const { conversation } = await api.wait('maya', target, lease, start.id);
      if (fetchError) throw fetchError;
      const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
        expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
      assert.equal(checked.confirmation.eligible, true);
      assert.deepEqual(confirmed(checked.confirmation), pairedResult);
    } finally { await flat.close(); }
    assert.ok(maxBytes < 131072);
    t.diagnostic(`${schemaPin}; max strict request ${maxBytes} bytes; seven malformed offers stopped without retry; paired and flat non-loan /12 proofs match`);
  });
