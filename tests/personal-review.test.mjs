import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import model from '../extensions/personal-review/dcm.json' with { type: 'json' };
import { comparePersonalReviewCollections, evaluatePersonalReview, evaluatePersonalReviewCollection, evaluatePersonalReviewPair,
  personalReviewReader, unavailableReviewProject } from '../src/personal-review.mjs';
import { personalReviewIsolation, validatePersonalMiniAppPlan } from '../src/mini-app-native-check.mjs';
import { createApp } from '../src/app.mjs';
import { openData, taskService } from '../src/data.mjs';
import { mentionedPersonalReviewProjects } from '../src/feasibility-catalog.mjs';
import { personalReviewDefinition } from '../src/extension-catalog.mjs';

const sections = [{ id: 'tags', label: 'Missing tags' }, { id: 'due', label: 'Missing due date' }];
const task = (id, title, fields = {}) => ({
  id, title, projectName: 'Work', projectId: 'work', tags: [], status: 'open', priority: 'normal', hasDueDate: false, ...fields,
});
const snapshot = { truncated: false, tasks: [
  task('b', 'Send proposal', { notes: 'Not passed to the evaluator' }), task('a', 'Send proposal'), task('due', 'Review proposals', { tags: ['work'] }),
  task('hidden', 'Done', { status: 'completed' }), task('failed', 'Invalid result'),
  task('malformedHidden', 'Hidden with placement'), task('expired', 'Could not finish'),
  task('unscanned', 'Not yet reached'),
] };

test('the read-only host groups once in reviewed order and never counts failure or expiry as hidden', async () => {
  let time = 1;
  const deadline = { clock: { nowMs: () => time }, expiresAtMs: 10 };
  const calls = [];
  const result = await evaluatePersonalReview({ snapshot, sections, deadline, authorize: () => {}, evaluate: async (id, facts, bound) => {
    calls.push(id);
    assert.equal(bound, deadline);
    assert.deepEqual(Object.keys(facts).sort(), Object.keys(model.types.TaskReviewInput.fields).sort());
    if (facts.status === 'COMPLETED') return { visible: false, sectionId: '', reason: '' };
    if (id === 'failed') return { visible: true, sectionId: 'not-reviewed', reason: 'No tags' };
    if (id === 'malformedHidden') return { visible: false, sectionId: 'tags', reason: '' };
    if (id === 'expired') time = deadline.expiresAtMs;
    return facts.tags.length ? { visible: true, sectionId: 'due', reason: 'No due date' }
      : { visible: true, sectionId: 'tags', reason: 'No tags' };
  } });
  assert.deepEqual(calls, ['b', 'a', 'due', 'hidden', 'failed', 'malformedHidden', 'expired']);
  assert.deepEqual(result, { scanned: 7, shown: 3, hidden: 1, failed: 3, truncated: true, sections: [
    { ...sections[0], tasks: ['a', 'b'].map(id => ({ id, title: 'Send proposal', projectName: 'Work', reason: 'No tags' })) },
    { ...sections[1], tasks: [{ id: 'due', title: 'Review proposals', projectName: 'Work', reason: 'No due date' }] },
  ] });
});

test('an expired authorization or cancelled request cannot disclose even a partial review', async () => {
  for (const cancelled of [false, true]) {
    let valid = true;
    const controller = new AbortController(), noLongerAllowed = new Error('Read is no longer authorized');
    const oneTask = { ...snapshot, tasks: snapshot.tasks.slice(0, 1) };
    await assert.rejects(evaluatePersonalReview({ snapshot: oneTask, sections,
      deadline: { clock: { nowMs: () => 0 }, expiresAtMs: 10 }, signal: controller.signal,
      authorize: () => { if (!valid) throw noLongerAllowed; },
      evaluate: async () => {
        if (cancelled) controller.abort(noLongerAllowed);
        else valid = false;
        return { visible: true, sectionId: 'tags', reason: 'No tags' };
      },
    }), noLongerAllowed);
  }
});

test('each comparison side uses its own outcome and an ordering key independent of row position', async () => {
  let time = 1;
  const deadline = { clock: { nowMs: () => time }, expiresAtMs: 10 };
  const item = task('a', 'Send proposal');
  const shown = { visible: true, sectionId: 'tags', reason: 'No tags' };
  const live = personalReviewReader(sections, async () => shown);
  const draft = personalReviewReader(sections, async () => { time = 10; return shown; });
  assert.deepEqual(await live(item, deadline), { state: 'SHOWN', sectionId: 'tags', reason: 'No tags', sortKey: ['Send proposal', 'a'] });
  assert.deepEqual(await draft(item, deadline), { state: 'FAILED' });
  let invoked = false;
  const notReached = personalReviewReader(sections, () => { invoked = true; });
  assert.deepEqual(await notReached(item, deadline), { state: 'UNPROCESSED' });
  assert.equal(invoked, false);
});

test('a paired read uses one snapshot and marks each side it could not evaluate', async () => {
  let time = 1;
  const calls = [];
  const deadline = { clock: { nowMs: () => time }, expiresAtMs: 10 };
  const evaluate = side => async (id, input) => {
    calls.push({ side, id, input });
    if (side === 'draft') time = 10;
    return { visible: true, sectionId: 'tags', reason: 'No tags' };
  };
  const result = await evaluatePersonalReviewPair({
    snapshot: { tasks: [task('first', 'First'), task('second', 'Second')], truncated: false },
    live: { sections, evaluate: evaluate('live') }, draft: { sections, evaluate: evaluate('draft') },
    authorize() {}, deadline,
  });
  assert.deepEqual(calls.map(({ side, id }) => [side, id]), [['live', 'first'], ['draft', 'first']]);
  assert.deepEqual(calls[0].input, calls[1].input);
  assert.deepEqual(result, { truncated: true, pairs: [
    { id: 'first', live: { state: 'SHOWN', sectionId: 'tags', reason: 'No tags', sortKey: ['First', 'first'] }, draft: { state: 'FAILED' } },
    { id: 'second', live: { state: 'UNPROCESSED' }, draft: { state: 'UNPROCESSED' } },
  ] });
});

test('a collection uses actual Daymark date metadata without expanding evaluation inputs', async () => {
  const sections = [{ id: 'next', label: 'Next tasks' }];
  const dated = (id, priority, dueAt) => task(id, 'Same title', { priority, dueAt, hasDueDate: dueAt !== null });
  const tasks = [
    dated('later', 'high', '2027-01-02T00:00:00.000Z'),
    dated('normal', 'normal', '2027-01-01T00:00:00.000Z'),
    dated('undated', 'high', null),
    dated('b', 'high', '2027-01-01T00:00:00.000Z'),
    dated('a', 'high', '2027-01-01T00:00:00.000Z'),
    dated('low', 'low', '2027-01-01T00:00:00.000Z'),
  ];
  const result = await evaluatePersonalReviewCollection({
    snapshot: { tasks, truncated: false }, view: { sections, collection: {
      groupBy: null, limit: null, order: ['priority', 'dueAt'].map(field => ({ field, direction: 'asc', missing: 'last' })),
    } }, authorize() {}, assertCurrent() {}, deadline: { clock: { nowMs: () => 0 }, expiresAtMs: 1000 },
    evaluate(_id, input) {
      assert.deepEqual(Object.keys(input).sort(), Object.keys(model.types.TaskReviewInput.fields).sort());
      return { visible: true, sectionId: 'next', reason: 'Open' };
    },
  });
  assert.equal(result.definitive, true);
  assert.deepEqual(result.groups[0].shown, ['a', 'b', 'later', 'undated', 'normal', 'low']);
});

test('the final paired guard preserves denial and rejects definitive comparison at the deadline', async () => {
  const side = {
    sections,
    evaluate: async () => ({ visible: true, sectionId: 'tags', reason: 'No tags' }),
  };
  for (const tasks of [[], [task('a', 'Send proposal')]]) {
    for (const expireDuring of ['freshness', 'authority']) {
      let now = 0, freshnessChecks = 0;
      const options = {
        snapshot: { tasks, truncated: false },
        deadline: { clock: { nowMs: () => now }, expiresAtMs: 10 },
        async assertCurrent() {
          await Promise.resolve();
          if (++freshnessChecks === 3 && expireDuring === 'freshness') now = 10;
        },
        async authorize() {
          await Promise.resolve();
          if (freshnessChecks === 3 && expireDuring === 'authority') now = 10;
        },
      };
      const result = await comparePersonalReviewCollections(options, side, side);
      assert.equal(result.left.definitive, true);
      assert.equal(result.right.definitive, true);
      assert.equal(result.definitive, false, expireDuring);
    }
  }

  for (const stop of ['stale', 'unauthorized', 'cancelled']) {
    let now = 0, freshnessChecks = 0;
    const controller = new AbortController();
    const cancelled = new Error('Comparison cancelled');
    const options = {
      snapshot: { tasks: [], truncated: false },
      deadline: { clock: { nowMs: () => now }, expiresAtMs: 10 },
      signal: controller.signal,
      assertCurrent() {
        if (++freshnessChecks !== 3) return;
        now = 10;
        if (stop === 'stale') return false;
      },
      async authorize() {
        if (freshnessChecks !== 3) return;
        if (stop === 'unauthorized') return false;
        controller.abort(cancelled);
      },
    };
    const reason = { stale: /no longer current/, unauthorized: /no longer authorized/, cancelled };
    await assert.rejects(comparePersonalReviewCollections(options, side, side), reason[stop]);
  }

  for (const lateReading of [4, 5.5, -Infinity]) {
    let now = 5, freshnessChecks = 0;
    await assert.rejects(comparePersonalReviewCollections({
      snapshot: { tasks: [], truncated: false },
      deadline: { clock: { nowMs: () => now }, expiresAtMs: 10 },
      assertCurrent() { if (++freshnessChecks === 3) now = lateReading; },
      authorize() {},
    }, side, side), /Invalid comparison clock/);
  }
});

test('unavailable reviewed sections fail before any item evaluation', async () => {
  for (const unavailable of [[], Array(17).fill(sections[0]), [sections[0], sections[0]], [{ id: 'tags', label: ' ' }]]) {
    await assert.rejects(evaluatePersonalReview({ snapshot, sections: unavailable,
      evaluate: () => assert.fail('an unavailable section list cannot admit a read'),
    }), /Review sections are unavailable/);
  }
});

test('a Personal review example requires the projected input and all three expected output fields', () => {
  const operation = personalReviewIsolation.operations[0];
  const programs = operation.entrypoints.map(entrypoint => ({ entrypoint }));
  const view = { entrypoint: 'PersonalReview', sectionField: 'sectionId', sections };
  const args = { projectId: 'work', status: 'OPEN', tags: ['work'], hasDueDate: false, priority: 'normal' };
  const facts = { visible: true, sectionId: 'due', reason: 'No due date' };
  const scenario = (input, output) => ({
    initial: {}, actions: [{ id: 'example', operation: operation.id, args: input }],
    expected: [{ step: 'example', facts: output }],
  });
  assert.doesNotThrow(() => validatePersonalMiniAppPlan(programs, [scenario(args, facts)], view));
  assert.throws(() => validatePersonalMiniAppPlan(programs, [scenario({ ...args, title: 'Private label' }, facts)], view),
    { code: 'OPERATION_ARGUMENTS_INVALID' });
  assert.throws(() => validatePersonalMiniAppPlan(programs, [scenario(args, { visible: true, sectionId: 'due' })], view),
    { code: 'TYPE_MISMATCH' });
  assert.throws(() => validatePersonalMiniAppPlan(programs, [scenario(args, { ...facts, visible: false })], view),
    { code: 'TYPE_MISMATCH' });
  assert.throws(() => validatePersonalMiniAppPlan(programs, [scenario(args, { ...facts, sectionId: 'unknown' })], view),
    { code: 'TYPE_MISMATCH' });
  assert.throws(() => validatePersonalMiniAppPlan(programs, [scenario(args, facts)], { ...view, sectionField: 'reason' }),
    { code: 'TYPE_MISMATCH' });
  assert.throws(() => validatePersonalMiniAppPlan([...programs, { entrypoint: 'TaskCreated' }], [scenario(args, facts)], view),
    { code: 'CASE_COVERAGE_UNAVAILABLE' });
});

test('review authoring resolves only uniquely named, available owned Personal projects', t => {
  const db = openData(':memory:'), tasks = taskService(db);
  t.after(() => db.close());
  const someday = tasks.createProject('maya', { name: 'Someday' });
  const duplicate = tasks.createProject('maya', { name: 'someday' });
  const deleted = tasks.createProject('maya', { name: 'Lost' });
  const team = tasks.createProject('maya', { name: 'Shared', mode: 'TEAM' });
  const other = tasks.createProject('leo', { name: 'Foreign' });
  tasks.deleteProject('maya', deleted.id);
  const resolve = text => mentionedPersonalReviewProjects(db, 'maya', text);
  assert.deepEqual(resolve('Exclude Someday, Lost, Foreign, Shared, and Missing.'), { matched: [], ambiguous: ['someday'] });
  tasks.deleteProject('maya', duplicate.id);
  assert.deepEqual(resolve('Exclude someday, Lost, Foreign, Shared, and Missing.'), {
    matched: [{ name: 'Someday', projectId: someday.id }], ambiguous: [],
  });
  assert.deepEqual(resolve('Exclude Somedayish.'), { matched: [], ambiguous: [] });

  const programs = literal => [{ source: JSON.stringify({ steps: [{ let: { type: 'ProjectId', literal } }] }) }];
  const cases = projectId => [{ actions: [{ args: { projectId } }] }];
  assert.equal(unavailableReviewProject(db, 'maya', programs(someday.id), cases('example-personal-project')), null);
  for (const id of [deleted.id, team.id, other.id, 'invented']) {
    assert.equal(unavailableReviewProject(db, 'maya', programs(id), []), '/programs/0/source/steps/0/let/literal');
    assert.equal(unavailableReviewProject(db, 'maya', [], cases(id)), '/cases/0/actions/0/args/projectId');
  }
  assert.equal(unavailableReviewProject(db, 'maya', programs('example-personal-project'), []), '/programs/0/source/steps/0/let/literal');
});

test('saved review pins survive a compatible installed runtime metadata change', async () => {
  const saved = personalReviewDefinition();
  const savedPins = JSON.parse(JSON.stringify(saved.pins));
  const url = new URL('../src/extension-catalog.mjs?runtime-metadata-upgrade', import.meta.url);
  const before = readFileSync(url, 'utf8');
  const upgradedIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  const source = before.replace(/^const installedIntegrity = .*;$/m, `const installedIntegrity = '${upgradedIntegrity}';`);
  assert.notEqual(source, before);
  const hook = registerHooks({
    load(location, context, next) {
      return location === url.href ? { format: 'module', source, shortCircuit: true } : next(location, context);
    },
  });
  try {
    const catalog = await import(url.href);
    const reopened = catalog.readDefinitionForPins(savedPins);
    assert.deepEqual(reopened, saved);
    assert.throws(() => catalog.readDefinitionForPins({ ...saved.pins, packageIntegrity: upgradedIntegrity }), /Host definition mismatch/);
  } finally { hook.deregister(); }
});

test('review routes only admit the signed-in person’s own review and never create a selection by reading', async t => {
  const origin = 'http://127.0.0.1:32123', db = openData(':memory:');
  const app = await createApp({ db, origin, compiler: null });
  t.after(async () => { await app.close(); db.close(); });
  const call = (url, session = {}, payload) => app.inject({ url, method: payload ? 'POST' : 'GET',
    headers: { host: new URL(origin).host, origin, 'content-type': 'application/json', ...session }, ...(payload && { payload }) });
  const signIn = async userId => {
    const { contextToken } = (await call('/api/session')).json();
    const response = await call('/api/session', { 'x-session-context': contextToken }, { userId });
    assert.equal(response.statusCode, 200);
    return { cookie: response.headers['set-cookie'].split(';')[0], 'x-session-context': response.json().contextToken };
  };
  const list = '/api/personal-review';
  const own = await signIn('maya'), other = await signIn('leo');
   const existing = () => db.prepare('SELECT * FROM extension_selections ORDER BY rowid').all();
  const selections = existing();
  assert.equal((await call(list)).statusCode, 401);
   assert.equal((await call(`${list}/absent/revisions/absent`)).statusCode, 401);
  assert.equal((await call(list + '?owner=maya', other)).statusCode, 400);
   assert.deepEqual((await call(list, own)).json(), { views: [] });
   const create = (operationId, name) => call('/api/shared-studio/new-personal', own, { operationId, kind: 'personal-review', name });
   const creation = await create('maya-review', 'Weekly review');
  assert.equal(creation.statusCode, 200);
  const { extensionId } = creation.json();
   const repeated = await create('maya-review', ' Weekly review ');
   assert.deepEqual(repeated.json(), { extensionId });
   assert.equal((await create('maya-review', 'High priority')).statusCode, 409);
   const second = (await create('another-review', 'High priority')).json().extensionId;
   assert.notEqual(second, extensionId);
   const listed = await call(list, own);
   assert.equal(listed.headers['cache-control'], 'no-store');
   assert.deepEqual(listed.json().views.sort((a, b) => a.name.localeCompare(b.name)), [
     { id: second, name: 'High priority', live: false }, { id: extensionId, name: 'Weekly review', live: false },
   ]);
   assert.deepEqual((await call(list, other)).json(), { views: [] });
   assert.deepEqual((await call(`${list}/${extensionId}`, own)).json(), { extensionId, versions: [] });
   assert.equal((await call(`${list}/${extensionId}`, other)).statusCode, 404);
   assert.equal((await call(`${list}/${extensionId}/revisions/${second}`, own)).statusCode, 404);
   assert.equal(db.prepare('SELECT count(*) AS count FROM personal_review_selections WHERE revision_id IS NULL AND binding_pins IS NULL AND generation=0').get().count, 2);
  const duplicate = (await create('weekly-copy', 'Weekly review')).json().extensionId;
  const exact = (await create('explicit-title', 'Untitled customization')).json().extensionId;
  const numbered = (await create('numbered-title', 'Weekly review (1)')).json().extensionId;
  const { views } = (await call(list, own)).json();
  const names = new Map(views.map(view => [view.id, view.name]));
  assert.deepEqual(new Set([names.get(extensionId), names.get(duplicate)]), new Set(['Weekly review (2)', 'Weekly review (3)']));
  assert.equal(names.get(exact), 'Untitled customization');
  assert.equal(names.get(numbered), 'Weekly review (1)');
  for (const id of [extensionId, duplicate, exact, numbered]) {
    const { review } = (await call(`/api/shared-studio/PERSONAL:${id}`, own)).json();
    assert.equal(review.name, names.get(id));
    assert.equal(review.unnamed, undefined);
  }
  const { items } = (await call('/api/extensions', own)).json();
  assert.deepEqual(new Map(items.map(item => [item.extension.id, item.displayName])), names);
  assert.equal(items.find(item => item.extension.id === exact).unused, undefined);
  assert.equal(db.prepare('SELECT name FROM extensions WHERE id=?').get(duplicate).name, 'Weekly review');
  assert.deepEqual(existing(), selections);
});
