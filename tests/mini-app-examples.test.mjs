import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { openData, taskService } from '../src/data.mjs';
import { daymarkExampleWords, daymarkFeasibilityCatalog } from '../src/feasibility-catalog.mjs';
import { daymarkSemantics } from '../src/host-semantics.mjs';
import { loadDaymarkPreparationPacket, readDaymarkPreparationPacket } from '../src/preparation-packet.mjs';
import { ruleChanges } from '../src/web/rule-changes.ts';
import { followUpCandidate } from './fixtures/shared-studio-host.mjs';
import { personalMiniAppIsolation, teamEventIsolation } from '../src/mini-app-native-check.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { compileInTurn } from '../src/mini-app-preparation.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { openStudio, studioInput, studioPath, until } from './fixtures/scoped-studio.mjs';

// The published packet, compiler, isolated checks and database are real. Only the assistant's replies are scripted.
const preparation = await readDaymarkPreparationPacket();
assert.ok(preparation, 'The installed authoring SDK must supply the preparation packet.');
const cel = text => ({ cel: text }), refusal = 'Add notes for a rush order.';

function reply({ snapshot, base, entries }, projectId, { rule = 'input.priority == "high" && "order" in input.tags && !input.hasNotes', project, inline, examples }) {
  const entrypoint = 'TaskBeforeCreate', { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
  return { snapshot, base, agreement: { outcomes: ['Refuse a rush order without notes.'], exclusions: ['Other tasks can be saved.'] },
    programs: [{ entrypoint, model: model.digest, source: JSON.stringify({ domain, name: 'rush-order-notes',
      steps: [...(project ? [{ id: 'project', let: { literal: projectId, type: 'ProjectId' } }] : []), inline ? { id: 'ready', let: { literal: true } } : { id: 'blocked', let: cel(rule) }],
      return: { record: { decision: cel(`${inline ? rule : 'blocked'} ? "DENY" : "ALLOW"`), message: { literal: refusal } } } }) }],
    cases: examples.map(([id, priority, tags, notes, refused]) => ({ id, initial: {},
      actions: [{ id: 'Save', operation: 'tasks.add', args: { title: id, priority, tags, notes, dueAt: null } }],
      expected: [{ step: 'Save', facts: { statusCode: refused ? 422 : 201, taskSaved: !refused, message: refused ? refusal : '' } }] })) };
}
const refused = ['RushOrder', 'high', ['order'], '', true], withNotes = ['WithNotes', 'high', ['order'], 'Packed.', false];
const normal = ['NormalOrder', 'normal', ['order'], '', false], otherTask = ['OtherTask', 'high', [], '', false];
const complete = [refused, withNotes, normal, otherTask];

// Sends one request and answers each provider call with the next scripted proposal.
async function propose(t, replies, revise = [], compiler, exampleClock = () => 0) {
  const db = openData(':memory:'), requests = [];
  const projectId = taskService(db).createProject('maya', { name: 'Orders', mode: 'TEAM' }).id;
  let semantics = replies[0].semantics ?? daymarkSemantics;
  const { app, login } = await openStudio(db, { ...(compiler && { compiler }), semantics: scope => semantics(scope), authoring: {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'synthetic' }),
    preparation, exampleClock,
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body), { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const next = [...replies, ...revise][requests.push(request) - 1];
      assert.ok(next, 'The assistant was asked once more than expected.');
      await next.before?.({ call, path });
      const tool = requestTool(request);
      const args = candidateArgs((next.write ?? reply)(currentContext, projectId, next), tool);
      if (tool.parameters.required.includes('change')) {
        const { kind, id } = currentContext.editSource;
        args.change = { kind, id, quote: currentUserMessage, change: currentUserMessage,
          includeProjects: [], excludeProjects: [], changeDefaults: false };
      }
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
        name: 'prepare_candidate', arguments: JSON.stringify(args) }] });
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
  assert.equal(requests.length, replies.length, JSON.stringify({
    expectedCalls: replies.length, calls: requests.length, status: conversation.status,
    code: conversation.code, diagnostic: conversation.offerDiagnostic,
  }));
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
  if (revise.length) {
    const { runId, version, offer } = conversation;
    const { review } = (await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest })).json();
    assert.equal(review.eligible, true);
    const { version: expectedVersion } = (await call(path)).json().conversation;
    semantics = revise[0].semantics ?? daymarkSemantics;
    conversation = await send(studioInput({ expectedVersion, expectedDraftVersion: review.draftVersion, text: 'Normal orders need notes too.' }));
    assert.equal(requests.length, replies.length + revise.length);
    requests.splice(0, replies.length);
  }
  const told = requests.slice(1).map(({ input }) => JSON.parse(input.findLast(item => item.type === 'function_call_output').output));
  return { conversation, told, offered: conversation.offer?.miniApp, path, call, projectId, db, send, requests };
}
const ids = offered => offered.cases.map(({ id }) => id);

test('examples that show every part are offered at once, with what the rule does', async t => {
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

test('an expired native example cannot offer proof', async t => {
  let now = 0;
  const { conversation, offered, db } = await propose(t, [{ examples: complete }], [], undefined, () => {
    const sampled = now;
    now += 1000;
    return sampled;
  });
  assert.ok(now >= 2000, 'The isolated native save sampled the fixture clock.');
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(offered, undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_evidence').get().n, 0);
});

test('the assistant is told once what the examples do not show, and may only add examples', async t => {
  const { offered, told } = await propose(t, [{ examples: [withNotes, normal, otherTask] }, { examples: [withNotes, normal, otherTask, refused] }]);
  assert.match(told[0].next, /nothing shows this happening[^]*Add examples after the existing ones/);
  assert.deepEqual(ids(offered), ['WithNotes', 'NormalOrder', 'OtherTask', 'RushOrder']);
  assert.deepEqual(offered.review.gaps, []);
});

test('negating either tag leaves two separate negative conditions in both scopes', async () => {
  const packet = await loadDaymarkPreparationPacket(preparation);
  for (const [target, isolation] of [['PERSONAL:x', personalMiniAppIsolation], ['TEAM:x', teamEventIsolation]]) {
    const { entries, semantics } = packet.readHostSemantics(daymarkSemantics({ target }), daymarkFeasibilityCatalog({ target }).entries);
    const { programs } = followUpCandidate({ entries, isolation }, 'Follow up');
    const source = JSON.parse(programs[0].source);
    source.steps[1].let.cel = '! ("client" in source.tags || "due-soon" in source.tags)';
    programs[0].source = JSON.stringify(source);
    assert.deepEqual(packet.reviewPrograms(programs, entries, semantics).rules[0].actions[0].when,
      { all: ['this task is not tagged “client”', 'this task is not tagged “due-soon”'] });
  }
});

test('two checks with identical words retry only the untested occurrence', async t => {
  const rule = '("order" in input.tags && input.priority == "high") || ("order" in input.tags && input.priority == "low")';
  const examples = [refused, normal, otherTask, ['LowOrder', 'low', ['order'], '', true]];
  const batches = [], real = createCompiler();
  const compiler = { compile: real.compile, compileBatch(jobs, options) {
    batches.push(jobs.map(job => JSON.parse(job.source).steps[0].let.cel));
    return real.compileBatch(jobs, options);
  } };
  const { offered, told } = await propose(t, [{ rule, examples }, { rule, examples: [...examples, ['LowOther', 'low', [], '', false]] }], [], compiler);
  assert.match(told[0].next, /this task is tagged “order”/);
  assert.deepEqual(batches[1], ['("order" in input.tags && input.priority == "high") || (true && input.priority == "low")']);
  assert.deepEqual(offered.review.gaps, []);
});

test('a title edit compares the exact draft in current words and preserves its original review', async t => {
  const old = scope => {
    const doc = structuredClone(daymarkSemantics(scope));
    doc.fields['tasks.get.tags'].contains = { true: '{#item} is one of the task’s tags', false: '{#item} is not one of the task’s tags' };
    return doc;
  };
  let unavailable = false;
  const { offered, call, path, db, projectId } = await propose(t,
    [{ semantics: old, write: context => followUpCandidate(context, 'Original') }],
    [{ semantics: scope => unavailable ? old(scope) : daymarkSemantics(scope), write: context => followUpCandidate(context, 'Revised') }]);
  const read = async () => (await call(path)).json();
  const saved = (await read()).review.behavior.miniApp;
  assert.equal(saved.review.rules[0].actions[0].when, '“ready” is one of the task’s tags');
  assert.equal(offered.comparison.version, 1);
  assert.equal(offered.comparison.rules[0].actions[0].when, 'this task is tagged “ready”');
  assert.deepEqual(ruleChanges({ programs: saved.programs, rules: offered.comparison.rules }, { programs: offered.programs, rules: offered.review.rules }),
    [{ event: 'After a task is completed', label: 'Create a task, title', part: 'Create a task', field: 'title', before: '“Original”', after: '“Revised”' }]);
  unavailable = true;
  const { conversation } = await read();
  assert.equal(conversation.offer, null);
  assert.equal(conversation.offerStale, true);
  unavailable = false;
  assert.equal((await read()).conversation.canConfirm, true);
  db.prepare('UPDATE team_drafts SET draft_version=draft_version+1 WHERE project_id=?').run(projectId);
  const stale = (await read()).conversation;
  assert.equal(stale.offer, null);
  assert.equal(stale.offerStale, true);
});

test('the person reads names, and the provider receives only identities', async t => {
  const rule = 'input.projectId == project && !input.hasNotes';
  const { offered, told, projectId } = await propose(t, [{ rule, project: true, examples: [refused, withNotes] },
    { rule, project: true, examples: [refused, withNotes, ['Same', 'low', [], 'Packed.', false]] }]);
  assert.match(offered.review.gaps[0].what, /Orders/, JSON.stringify(offered.review));
  assert.ok(told[0].next.includes(projectId) && !told[0].next.includes('Orders'), told[0].next);
});

test('a refusal that no example shows is never offered', async t => {
  const without = { examples: [withNotes, normal, otherTask] };
  const { conversation } = await propose(t, [without, { examples: [...without.examples, ['Again', 'low', [], '', false]] }]);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

for (const [name, second] of [
  ['adds nothing that shows it', { examples: [refused, withNotes, normal, ['Low', 'low', ['order'], '', false]] }],
  ['changes an expected result', { examples: [refused, withNotes, ['NormalOrder', 'normal', ['order'], '', true], otherTask] }],
  ['changes the rule', { rule: 'input.priority == "high" && !input.hasNotes', examples: [refused, withNotes, normal, otherTask] }],
]) test(`a condition that no example tests is shown to the person when the second reply ${name}`, async t => {
  const { offered } = await propose(t, [{ examples: [refused, withNotes, normal] }, second]);
  assert.equal(offered.review.gaps.length, 1);
  assert.equal(offered.review.gaps[0].kind, 'condition');
  assert.equal(offered.review.gaps[0].checked, true);
  assert.deepEqual(ids(offered).slice(0, 3), ['RushOrder', 'WithNotes', 'NormalOrder']);
  assert.ok(offered.programs[0].source.includes('order'));
});

const wrong = 'input.priority != "low" && "order" in input.tags && !input.hasNotes';
test('adding only missing examples replaces the exact gapped suggestion without saving', async t => {
  const short = { examples: [refused, withNotes, normal] };
  const script = [short, short];
  const { conversation, call, path, send, db, requests } = await propose(t, script);
  const preview = async ({ runId, version, offer }) => {
    const query = new URLSearchParams({ runId, version: String(version), offerDigest: offer.digest });
    const response = await call(`${path}/suggestion-preview?${query}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const original = conversation.offer;
  assert.equal(original.miniApp.review.gaps.length, 1);
  const unchecked = await preview(conversation);
  assert.equal(unchecked.eligible, false);
  assert.equal(unchecked.token, undefined);
  assert.equal(unchecked.outcomes.length, 3);
  assert.ok(unchecked.outcomes.every(outcome => outcome.status === 'PASS'));

  const append = ({ version, offer }) => send(studioInput({ expectedVersion: version, text: 'Add only the missing examples.',
    shown: { kind: 'proposal', id: offer.digest, offerDigest: offer.digest } }));
  script.push({ examples: [[...refused.slice(0, -1), false], withNotes, normal, otherTask] });
  const changedExpectation = await append(conversation);
  assert.equal(changedExpectation.offer.digest, original.digest);
  script.push({ examples: [withNotes, refused, normal, otherTask] });
  const changedOrder = await append(changedExpectation);
  assert.equal(changedOrder.offer.digest, original.digest);
  script.push({ examples: complete });
  const next = await append(changedOrder);
  assert.equal(requests.length, 5);
  assert.notEqual(next.offer?.digest, original.digest, 'the checked append must replace the incomplete suggestion');
  assert.deepEqual(next.offer.miniApp.programs, original.miniApp.programs);
  assert.deepEqual(next.offer.miniApp.agreement, original.miniApp.agreement);
  assert.deepEqual(next.offer.miniApp.cases.slice(0, 3), original.miniApp.cases);
  assert.equal(next.offer.miniApp.cases.length, 4);
  assert.deepEqual(next.offer.miniApp.review.gaps, []);
  const checked = await preview(next);
  assert.equal(checked.eligible, true);
  assert.ok(checked.token);
  script.push({ examples: [...complete, ['OtherAgain', 'high', [], '', false]] });
  const alreadyComplete = await append(next);
  assert.equal(alreadyComplete.offer.digest, next.offer.digest, 'a complete proposal still rejects an examples-only no-op');
  assert.equal(requests.length, 6);
  assert.equal(db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
});

test('a rule that fails its own example is not offered, and no second request is made to fit one to the other', async t => {
  const { conversation, requests } = await propose(t, [{ rule: wrong, examples: complete }]);
  assert.equal(requests.length, 1);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

// A copy is the original with one part changed. This compiler behaves differently for the copy that never refuses, and only for that one.
const forNever = change => {
  const compiler = createCompiler(), seen = [];
  return { seen, compile: compiler.compile, async compileBatch(jobs, options) {
    const sent = jobs.map(job => {
      const program = JSON.parse(job.source), decision = program.return?.record.decision?.cel;
      if (!/\? 'ALLOW' : "ALLOW"$/.test(decision ?? '')) return job;
      seen.push(decision);
      return change(program) ? { ...job, source: Buffer.from(JSON.stringify(program)) } : null;
    });
    const results = await compiler.compileBatch(sent.filter(Boolean), options);
    return sent.map(job => job ? results.shift() : { artifact: null, diagnostics: [{ code: 'SYNTAX_INVALID', path: '/source', message: 'Unavailable.' }] });
  } };
};
for (const [name, change] of [
  ['does not compile', () => false],
  // Past the last supported date the rule fails, so nobody can tell what it would have decided.
  ['gives an unknown result', program => program.steps.unshift({ id: 'late', let: cel('timestamp("9999-12-31T23:59:59.999Z") + duration("1s") == timestamp("2026-01-01T00:00:00.000Z")') })],
]) test(`a refusal is not offered when the copy without it ${name}`, async t => {
  const compiler = forNever(change), { conversation, requests } = await propose(t, [{ examples: complete }], [], compiler);
  assert.equal(compiler.seen.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('any other part that could not be tested is shown as such', async t => {
  const real = createCompiler(), compiler = { compile: real.compile, compileBatch: async (jobs, options) => (await real.compileBatch(jobs, options))
    .map((result, at) => String(jobs[at].source).includes("'DENY'") ? { artifact: null, diagnostics: [] } : result) };
  const { offered, requests } = await propose(t, [{ examples: complete }], [], compiler);
  assert.equal(requests.length, 1, 'More examples cannot help here.');
  assert.deepEqual(offered.review.gaps.map(({ kind, checked }) => [kind, checked]), [['always', false]]);
});

test('when the copies cannot be compiled at all, no example counts as proof and nothing is offered', async t => {
  const real = createCompiler(), compiler = { compile: real.compile, async compileBatch() { throw new Error('The run was incomplete.'); } };
  const { conversation, requests } = await propose(t, [{ examples: complete }], [], compiler);
  assert.equal(requests.length, 1);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('a condition written in place leaves the same gap as a named one', async t => {
  const examples = [refused, withNotes, normal], again = [...examples, ['Low', 'low', ['order'], '', false]];
  const gaps = [];
  for (const inline of [false, true]) gaps.push((await propose(t, [{ inline, examples }, { inline, examples: again }])).offered.review.gaps);
  assert.equal(gaps[0].length, 1);
  assert.deepEqual(gaps[1], gaps[0]);
});

test('an action that always runs is proved by its effect, also when the rule keeps reporting it', async t => {
  const write = ({ snapshot, base, entries }) => {
    const entrypoint = 'TaskCreated', { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
    return { snapshot, base, agreement: { outcomes: ['Tag every new task.'], exclusions: [] },
      programs: [{ entrypoint, model: model.digest, source: JSON.stringify({ domain, name: 'tag-all',
        steps: [{ id: 'tag', call: 'tasks.update', args: { addTag: { literal: 'new' } } }], return: { record: { status: { literal: 'UPDATED' } } } }) }],
      cases: [{ id: 'Any', initial: {}, actions: [{ id: 'Save', operation: 'tasks.save', args: { title: 'Any', notes: '', priority: 'low', tags: [], dueAt: null } }],
        expected: [{ step: 'Save', facts: { status: 'OPEN', statusCode: 201, message: '', priority: 'low', tags: ['new'], dueAt: '', effect: 'UPDATED', createdTitle: '', linked: false, createdDetails: {} } }] }] };
  };
  const { offered } = await propose(t, [{ write }]);
  assert.deepEqual(offered.review.gaps, []);
  assert.equal(offered.review.rules[0].startedBy, 'A person adding a task.');
});

test('one message makes at most two requests, and the next message has its own two', async t => {
  const short = { examples: [refused, withNotes, normal] }, still = { examples: [...short.examples, ['Low', 'low', ['order'], '', false]] };
  const script = [short, still], { conversation, requests, send, db, call } = await propose(t, script);
  const providers = runId => db.prepare("SELECT outcome,reserved_micros AS held FROM authoring_dispatches WHERE run_id=? AND kind='provider'").all(runId);
  assert.deepEqual(providers(conversation.runId).map(({ outcome }) => outcome), ['SUCCESS', 'SUCCESS']);
  const { heldMicros } = (await call('/api/authoring/setup')).json().allowance;
  assert.equal(heldMicros, 0);
  script.push(short, still);
  const next = await send(studioInput({ expectedVersion: conversation.version, text: 'Again, please.',
    edit: { kind: 'proposal', id: conversation.offer.digest } }));
  assert.equal(requests.length, 4);
  assert.notEqual(next.runId, conversation.runId);
  assert.equal(providers(next.runId).length, 2);
  assert.ok(next.offer);
});

test('while a person waits, the app says which step is running and for how long', async t => {
  const seen = [], real = createCompiler();
  let read;
  const look = async () => { seen.push((await read()).json().conversation.progress); };
  const before = async ({ call, path }) => { read = () => call(path); await look(); };
  const compiler = { compile: real.compile, async compileBatch(...args) { await look(); return real.compileBatch(...args); } };
  const { conversation } = await propose(t, [{ before, examples: [refused, withNotes, normal] }, { before, examples: complete }], [], compiler);
  assert.deepEqual(seen.map(({ step }) => step), ['WRITING', 'CHECKING', 'FIXING', 'RECHECKING']);
  assert.ok(seen.every(({ elapsedMs }, at) => elapsedMs >= (seen[at - 1]?.elapsedMs ?? 0)));
  assert.ok(conversation.offer);
  assert.equal(conversation.progress, undefined);
});

test('Stop during the follow-up keeps one hold, offers nothing and repeats nothing', async t => {
  let runId;
  const stop = async ({ call, path }) => {
    const { conversation } = (await call(path)).json();
    runId = conversation.runId;
    assert.equal((await call(path + '/cancel', { runId, expectedVersion: conversation.version })).statusCode, 200);
  };
  const { conversation, requests, db } = await propose(t, [{ examples: [refused, withNotes, normal] }, { before: stop, examples: complete }]);
  assert.equal(conversation.status, 'CANCELLED');
  assert.equal(conversation.offer ?? null, null);
  assert.equal(requests.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE run_id=? AND kind='provider'").get(runId).n, 2);
});

// The saved version refuses only high-priority orders. The revision also refuses normal ones, so the saved NormalOrder contradicts it.
const nowRefused = ['NormalOrder', 'normal', ['order'], '', true], low = ['LowOrder', 'low', ['order'], '', false];
const revised = [refused, withNotes, nowRefused, otherTask, low];
const changedOrder = [{ id: 'NormalOrder', kept: true, changes: [
  { step: 1, part: 'facts', name: 'message', before: '', after: refusal },
  { step: 1, part: 'facts', name: 'statusCode', before: 201, after: 422 },
  { step: 1, part: 'facts', name: 'taskSaved', before: true, after: false }] }];
const byName = examples => examples?.map(item => ({ ...item, changes: item.changes.toSorted((a, b) => a.name < b.name ? -1 : 1) }));

test('a saved example that contradicts the request can be replaced once, and the person sees the change', async t => {
  const { offered, told, conversation, call, path } = await propose(t, [{ examples: complete }], [{ rule: wrong, examples: [...complete, low] }, { rule: wrong, examples: revised }]);
  assert.match(told[0].next, /unchanged from the saved version: NormalOrder/);
  assert.deepEqual(byName(offered.review.examples), [...changedOrder, { id: 'LowOrder', kept: true, added: true, changes: [] }]);
  const { runId, version, offer } = conversation;
  const { review } = (await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest })).json();
  assert.equal(review.eligible, true);
  assert.deepEqual(review.behavior.miniApp.review, offered.review);
});

test('an unknown second action prevents replacing a saved example with a known mismatch', async t => {
  const write = (...args) => {
    const candidate = reply(...args), scenario = candidate.cases.find(item => item.id === 'NormalOrder');
    const first = scenario.actions[0];
    scenario.actions.push({ ...first, id: 'Later', args: { ...first.args, priority: 'low' } });
    scenario.expected.push({ ...scenario.expected[0], step: 'Later' });
    if (args[2].rule) {
      const program = JSON.parse(candidate.programs[0].source);
      program.steps.unshift({ id: 'late', let: cel('input.priority == "low" ? timestamp("9999-12-31T23:59:59.999Z") + duration("1s") : timestamp("2026-01-01T00:00:00.000Z")') });
      candidate.programs[0].source = JSON.stringify(program);
    }
    return candidate;
  };
  const { conversation, requests } = await propose(t, [{ write, examples: complete }], [{ write, rule: wrong, examples: complete }]);
  assert.equal(requests.length, 1);
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('a revision that updates or drops a saved example at once shows that too', async t => {
  const { offered } = await propose(t, [{ examples: complete }], [{ rule: wrong, examples: [refused, withNotes, nowRefused, low, ['Other', 'high', [], '', false]] }]);
  assert.deepEqual(byName(offered.review.examples), [...changedOrder, { id: 'OtherTask', kept: false, changes: [] }, { id: 'LowOrder', kept: true, added: true, changes: [] }, { id: 'Other', kept: true, added: true, changes: [] }]);
});

test('a revision that keeps every saved example says nothing about changes', async t => {
  const { offered } = await propose(t, [{ examples: complete }], [{ examples: complete }]);
  assert.equal(offered.review.examples, undefined);
});


for (const [name, first, second] of [
  ['a new example', { rule: wrong, examples: [refused, withNotes, otherTask, ['NewOrder', 'normal', ['order'], '', false]] }],
  ['a saved example by changing the rule instead', { rule: wrong, examples: complete }, { examples: complete }],
  ['the rule together with a saved example', { rule: wrong, examples: [...complete, low] }, { rule: 'input.priority != "low" && !input.hasNotes', examples: revised }],
  ['another example', { rule: wrong, examples: [...complete, low] }, { rule: wrong, examples: [refused, withNotes, nowRefused, otherTask, ['LowOrder', 'low', ['order'], '', true]] }],
]) test(`a revision may not change the expected result of ${name}`, async t => {
  const { conversation } = await propose(t, [{ examples: complete }], [first, second].filter(Boolean));
  assert.equal(conversation.status, 'BLOCKED');
  assert.equal(conversation.offer, null);
});

test('a failed added example blocks a provisional proposal in the same Send', async t => {
  const first = { rule: wrong, examples: [refused, withNotes, otherTask] };
  const added = { rule: wrong, examples: [...first.examples, normal] };
  const { conversation } = await propose(t, [first, added]);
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
