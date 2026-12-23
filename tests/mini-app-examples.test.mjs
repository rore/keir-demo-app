import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { openData, taskService } from '../src/data.mjs';
import { daymarkExampleWords } from '../src/feasibility-catalog.mjs';
import { personalMiniAppIsolation, teamEventIsolation } from '../src/mini-app-native-check.mjs';
import { compileInTurn } from '../src/mini-app-preparation.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { openStudio, studioInput, studioPath, until } from './fixtures/scoped-studio.mjs';

// The published packet, compiler, isolated checks and database are real. Only the assistant's replies are scripted.
const { KEIR_PREPARATION_PACKET: directory, KEIR_PREPARATION_MANIFEST_DIGEST: manifestDigest } = process.env;
const skip = !directory && 'Stage the Core preparation packet.';
const cel = text => ({ cel: text }), refusal = 'Add notes for a rush order.';

function reply({ snapshot, base, entries }, projectId, { rule = 'input.priority == "high" && "order" in input.tags && !input.hasNotes', project, examples }) {
  const entrypoint = 'TaskBeforeCreate', { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
  return { snapshot, base, agreement: { outcomes: ['Refuse a rush order without notes.'], exclusions: ['Other tasks can be saved.'] },
    programs: [{ entrypoint, model: model.digest, source: JSON.stringify({ domain, name: 'rush-order-notes',
      steps: [...(project ? [{ id: 'project', let: { literal: projectId, type: 'ProjectId' } }] : []), { id: 'blocked', let: cel(rule) }],
      return: { record: { decision: cel('blocked ? "DENY" : "ALLOW"'), message: { literal: refusal } } } }) }],
    cases: examples.map(([id, priority, tags, notes, refused]) => ({ id, initial: {},
      actions: [{ id: 'Save', operation: 'tasks.add', args: { title: id, priority, tags, notes, dueAt: null } }],
      expected: [{ step: 'Save', facts: { statusCode: refused ? 422 : 201, taskSaved: !refused, message: refused ? refusal : '' } }] })) };
}
const refused = ['RushOrder', 'high', ['order'], '', true], withNotes = ['WithNotes', 'high', ['order'], 'Packed.', false];
const normal = ['NormalOrder', 'normal', ['order'], '', false], otherTask = ['OtherTask', 'high', [], '', false];
const complete = [refused, withNotes, normal, otherTask];

// Sends one request and answers each provider call with the next scripted proposal.
async function propose(t, replies, revise = []) {
  const bytes = path => readFileSync(join(directory, path)), db = openData(':memory:'), requests = [];
  const projectId = taskService(db).createProject('maya', { name: 'Orders', mode: 'TEAM' }).id;
  const { app, login } = await openStudio(db, { authoring: {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'synthetic' }),
    preparation: { manifestDigest, manifestBytes: bytes('docs/agents/keir-authoring-skill-v3.json'), skillBytes: bytes('docs/agents/keir-authoring-skill-v3.md'),
      referenceBytes: bytes('docs/specs/language.md'), toolBytes: bytes('authoring/prepare-candidate-v3.mjs'),
      semanticsBytes: bytes('authoring/host-semantics.mjs'), reviewBytes: bytes('authoring/review.mjs') },
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body), { currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const next = [...replies, ...revise][requests.push(request) - 1];
      assert.ok(next, 'The assistant was asked once more than expected.');
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
        name: 'prepare_candidate', arguments: JSON.stringify(candidateArgs(reply(currentContext, projectId, next), requestTool(request))) }] });
    } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya'), path = studioPath(`TEAM:${projectId}`);
  const send = async input => {
    assert.equal((await call(path + '/turn', input)).statusCode, 200);
    return until(async () => {
      const { conversation: value } = (await call(path)).json();
      return !['RUNNING', 'CANCELLING'].includes(value.status) && value;
    });
  };
  let conversation = await send(studioInput());
  assert.equal(requests.length, replies.length);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
  if (revise.length) {
    const { runId, version, offer } = conversation;
    const { review } = (await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest })).json();
    assert.equal(review.eligible, true);
    const { version: expectedVersion } = (await call(path)).json().conversation;
    conversation = await send(studioInput({ expectedVersion, expectedDraftVersion: review.draftVersion, text: 'Normal orders need notes too.' }));
    assert.equal(requests.length, replies.length + revise.length);
    requests.splice(0, replies.length);
  }
  const told = requests.slice(1).map(({ input }) => JSON.parse(input.findLast(item => item.type === 'function_call_output').output));
  return { conversation, told, offered: conversation.offer?.miniApp, path, call, projectId };
}
const ids = offered => offered.cases.map(({ id }) => id);

test('examples that show every part are offered at once, with what the rule does', { skip }, async t => {
  const { offered, conversation, call, path } = await propose(t, [{ examples: complete }]);
  assert.deepEqual(offered.review.gaps, []);
  const text = JSON.stringify(offered.review.rules);
  assert.ok(text.includes(refusal) && text.includes('order'), text);
  const { runId, version, offer } = conversation;
  const { review } = (await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest })).json();
  assert.equal(review.eligible, true);
  // The saved draft shows the same description as the proposal.
  assert.deepEqual(review.behavior.miniApp.review, offered.review);
});

test('the assistant is told once what the examples do not show, and may only add examples', { skip }, async t => {
  const { offered, told } = await propose(t, [{ examples: [withNotes, normal, otherTask] }, { examples: [withNotes, normal, otherTask, refused] }]);
  assert.match(told[0].next, /nothing shows this happening[^]*Add examples after the existing ones/);
  assert.deepEqual(ids(offered), ['WithNotes', 'NormalOrder', 'OtherTask', 'RushOrder']);
  assert.deepEqual(offered.review.gaps, []);
});

test('the person reads names, and the provider receives only identities', { skip }, async t => {
  const rule = 'input.projectId == project && !input.hasNotes';
  const { offered, told, projectId } = await propose(t, [{ rule, project: true, examples: [refused, withNotes] },
    { rule, project: true, examples: [refused, withNotes, ['Same', 'low', [], 'Packed.', false]] }]);
  assert.match(offered.review.gaps[0].what, /Orders/, JSON.stringify(offered.review));
  assert.ok(told[0].next.includes(projectId) && !told[0].next.includes('Orders'), told[0].next);
});

test('a refusal that no example shows is never offered', { skip }, async t => {
  const without = { examples: [withNotes, normal, otherTask] };
  const { conversation } = await propose(t, [without, { examples: [...without.examples, ['Again', 'low', [], '', false]] }]);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

for (const [name, second] of [
  ['adds nothing that shows it', { examples: [refused, withNotes, normal, ['Low', 'low', ['order'], '', false]] }],
  ['changes an expected result', { examples: [refused, withNotes, ['NormalOrder', 'normal', ['order'], '', true], otherTask] }],
  ['changes the rule', { rule: 'input.priority == "high" && !input.hasNotes', examples: [refused, withNotes, normal, otherTask] }],
]) test(`a condition that no example tests is shown to the person when the second reply ${name}`, { skip }, async t => {
  const { offered } = await propose(t, [{ examples: [refused, withNotes, normal] }, second]);
  assert.equal(offered.review.gaps.length, 1);
  assert.equal(offered.review.gaps[0].kind, 'condition');
  assert.equal(offered.review.gaps[0].checked, true);
  assert.deepEqual(ids(offered).slice(0, 3), ['RushOrder', 'WithNotes', 'NormalOrder']);
  assert.ok(offered.programs[0].source.includes('order'));
});

const wrong = 'input.priority != "low" && "order" in input.tags && !input.hasNotes';
test('a rule that fails its own example is corrected once, and its expected results stay as they are', { skip }, async t => {
  const { offered, told } = await propose(t, [{ rule: wrong, examples: complete }, { examples: complete }]);
  assert.match(told[0].next, /Example NormalOrder, action Save: expected .*statusCode 201, got 422/);
  assert.deepEqual(offered.review.gaps, []);
});

test('an expected result cannot be changed to match a wrong rule', { skip }, async t => {
  const { conversation } = await propose(t, [{ rule: wrong, examples: complete },
    { rule: wrong, examples: [refused, withNotes, ['NormalOrder', 'normal', ['order'], '', true], otherTask] }]);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

// The saved version refuses only high-priority orders. The revision also refuses normal ones, so the saved NormalOrder contradicts it.
const nowRefused = ['NormalOrder', 'normal', ['order'], '', true], low = ['LowOrder', 'low', ['order'], '', false];
const revised = [refused, withNotes, nowRefused, otherTask, low];
const changedOrder = [{ id: 'NormalOrder', kept: true, changes: [
  { step: 1, part: 'facts', name: 'message', before: '', after: refusal },
  { step: 1, part: 'facts', name: 'statusCode', before: 201, after: 422 },
  { step: 1, part: 'facts', name: 'taskSaved', before: true, after: false }] }];
const byName = examples => examples?.map(item => ({ ...item, changes: item.changes.toSorted((a, b) => a.name < b.name ? -1 : 1) }));

test('a saved example that contradicts the request can be replaced once, and the person sees the change', { skip }, async t => {
  const { offered, told, conversation, call, path } = await propose(t, [{ examples: complete }], [{ rule: wrong, examples: [...complete, low] }, { rule: wrong, examples: revised }]);
  assert.match(told[0].next, /unchanged from the saved version: NormalOrder/);
  assert.deepEqual(byName(offered.review.examples), changedOrder);
  const { runId, version, offer } = conversation;
  const { review } = (await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest })).json();
  assert.equal(review.eligible, true);
  assert.deepEqual(review.behavior.miniApp.review, offered.review);
});

test('a revision that updates or drops a saved example at once shows that too', { skip }, async t => {
  const { offered } = await propose(t, [{ examples: complete }], [{ rule: wrong, examples: [refused, withNotes, nowRefused, low, ['Other', 'high', [], '', false]] }]);
  assert.deepEqual(byName(offered.review.examples), [...changedOrder, { id: 'OtherTask', kept: false, changes: [] }]);
});

test('a revision that keeps every saved example says nothing about changes', { skip }, async t => {
  const { offered } = await propose(t, [{ examples: complete }], [{ examples: complete }]);
  assert.equal(offered.review.examples, undefined);
});

test('a wrong rule is corrected against the saved examples', { skip }, async t => {
  const { offered } = await propose(t, [{ examples: complete }], [{ rule: wrong, examples: complete }, { examples: complete }]);
  assert.equal(offered.review.examples, undefined);
  assert.ok(offered.programs[0].source.includes('== \\"high'));
});

for (const [name, first, second] of [
  ['a new example', { rule: wrong, examples: [refused, withNotes, otherTask, ['NewOrder', 'normal', ['order'], '', false]] },
    { rule: wrong, examples: [refused, withNotes, otherTask, ['NewOrder', 'normal', ['order'], '', true]] }],
  ['the rule together with a saved example', { rule: wrong, examples: [...complete, low] }, { rule: 'input.priority != "low" && !input.hasNotes', examples: revised }],
  ['another example', { rule: wrong, examples: [...complete, low] }, { rule: wrong, examples: [refused, withNotes, nowRefused, otherTask, ['LowOrder', 'low', ['order'], '', true]] }],
]) test(`a revision may not change the expected result of ${name}`, { skip }, async t => {
  const { conversation } = await propose(t, [{ examples: complete }], [first, second]);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('an added example that fails withdraws the earlier proposal', { skip }, async t => {
  const first = { rule: wrong, examples: [refused, withNotes, otherTask] };
  const added = { rule: wrong, examples: [...first.examples, normal] };
  const { conversation, told } = await propose(t, [first, added, added]);
  assert.match(told[1].next, /Example NormalOrder/);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('one compiler does one job at a time, and a failed job does not stop the next', async () => {
  let running = 0;
  const compiler = { async compile(source) {
    assert.equal(++running, 1);
    await new Promise(setImmediate);
    running--;
    if (source === 'bad') throw new Error('failed');
    return source;
  } };
  assert.deepEqual((await Promise.allSettled(['a', 'bad', 'b'].map(source => compileInTurn(compiler, source)))).map(({ value, reason }) => value ?? reason.message),
    ['a', 'failed', 'b']);
});

test('every action, field and fixed value that an example can show has a readable name', () => {
  const db = openData(':memory:'), { id } = taskService(db).createProject('maya', { name: 'Orders', mode: 'TEAM' });
  const words = daymarkExampleWords(db, { actor: 'maya', target: `TEAM:${id}` });
  assert.equal(words.values.by.maya, 'Maya');
  const check = (schema, prefix = '') => {
    for (const [name, value] of Object.entries(schema.properties)) {
      assert.ok(words.fields[prefix + name], prefix + name);
      for (const item of value.enum ?? []) assert.ok(words.values[prefix + name]?.[item], `${prefix}${name} ${item}`);
      for (const part of value.anyOf ?? []) check(part, `${prefix}${name}.`);
    }
  };
  for (const { operations } of [personalMiniAppIsolation, teamEventIsolation]) for (const { id: operation, input, observation } of operations) {
    assert.ok(words.operations[operation], operation);
    check(input);
    check(observation);
  }
  db.close();
});
