import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { openData, taskService } from '../src/data.mjs';
import { daymarkFeasibilityCatalog } from '../src/feasibility-catalog.mjs';
import { daymarkSemantics, requireCompatibleSemantics, semanticsStatus } from '../src/host-semantics.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { readTeamMiniApp } from '../src/mini-app-native-check.mjs';
import { PREPARED_MINI_APP, preparePublishedMiniApp } from '../src/mini-app-preparation.mjs';
import { loadDaymarkPreparationPacket, loadPreparationPacket, readDaymarkPreparationPacket, readPackagedPreparationPacket } from '../src/preparation-packet.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { jvmLotHost } from './fixtures/jvm-lot-host.mjs';
import { savedRows } from './fixtures/retained-work.mjs';
import { openStudio, preparingPacket, settled, studioInput, studioPath, until } from './fixtures/scoped-studio.mjs';

// Every relationship Daymark declares to the assistant is checked here against the real compiler, runtime, services and database.
// Only the assistant's reply is scripted. Each failure case shows what is left when the guarantee does not hold.
const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'synthetic' });
const cel = text => ({ cel: text }), quote = text => ({ literal: text });
const source = { id: 'task', call: 'tasks.get', args: { taskId: cel('input.taskId') } };

function candidate({ snapshot, base, entries, isolation }, programs) {
  const only = programs.length === 1 && programs[0][0] === 'TaskBeforeCreate', team = entries.some(entry => entry.entrypoints.TaskBeforeComplete);
  const args = { title: 'Plain', notes: '', priority: 'normal', tags: [], dueAt: null };
  const quiet = { status: 'OPEN', priority: 'normal', tags: [], dueAt: '', effect: 'NONE', createdTitle: '',
    ...(team && { statusCode: 201, message: '', linked: false }), createdDetails: {} };
  return { snapshot, base, agreement: { outcomes: ['Exercise the declared guarantees.'], exclusions: ['Other tasks stay as they are.'] },
    programs: programs.map(([entrypoint, steps, record]) => {
      const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'guarantee',
        domain: { ...domain, fingerprint: model.digest }, steps, return: { record } }) };
    }),
    cases: [{ id: 'Plain', initial: {}, ...(only ? { actions: [{ id: 'Save', operation: isolation.operations[0].id, args }],
      expected: [{ step: 'Save', facts: { taskSaved: true, statusCode: 201, message: '' } }] }
      : { actions: [{ id: 'Save', operation: 'tasks.save', args }, { id: 'Done', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
        expected: [{ step: 'Save', facts: quiet }, { step: 'Done', facts: { ...quiet, status: 'COMPLETED', ...(team && { statusCode: 200 }) } }] }) }] };
}

async function daymark(t, mode) {
  const db = openData(':memory:'), service = taskService(db);
  const projectId = mode === 'TEAM' ? service.createProject('maya', { name: 'Guarantees', mode }).id : service.listProjects('maya').find(project => project.mode === mode).id;
  let programs, current = daymarkSemantics;
  const open = authoring => openStudio(db, { semantics: scope => current(scope), authoring: { config, ...authoring } });
  let { app, login } = await open({ preparation: preparingPacket, async fetchImpl(_, { body }) {
    const { currentContext } = JSON.parse(JSON.parse(body).input.find(item => item.role === 'user').content);
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
      name: 'prepare_candidate', arguments: JSON.stringify({ candidate: JSON.stringify(candidate(currentContext, programs)) }) }] });
  } });
  t.after(async () => { await app.close(); db.close(); });
  let call = await login('maya');
  let offlineProviderCalls = 0;
  const reopenWithoutPreparation = async () => {
    await app.close();
    ({ app, login } = await open({ preparation: null, fetchImpl() {
      offlineProviderCalls++;
      assert.fail('Saved rules do not need a provider request.');
    } }));
    call = await login('maya');
  };
  const post = async (path, body, status = 200) => {
    const response = await call(path, body);
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const check = async (next, previous) => {
    programs = next;
    const path = previous?.path ?? studioPath(mode === 'TEAM' ? `TEAM:${projectId}` : `PERSONAL:${(await post('/api/shared-studio/new-personal', { operationId: randomUUID() })).extensionId}`);
    const { conversation: before } = (await call(path)).json();
    await post(path + '/turn', studioInput({ expectedVersion: before?.version ?? 0, expectedDraftVersion: previous ? previous.draft ?? 1 : 0 }));
    const { runId, version, offer } = await settled(call, path, 'AWAITING_USER');
    const checked = await post(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest });
    assert.equal(checked.conversation.confirmation.eligible, true, JSON.stringify(checked));
    return { path, revisionId: checked.conversation.confirmation.revisionId, token: checked.review.token };
  };
  const turnOn = async (next, previous) => {
    const checked = await check(next, previous), { review } = await post(checked.path + '/approve', { token: checked.token });
    assert.equal((await post(checked.path + '/activate', { token: review.token })).review.on, true);
    return checked;
  };
  const rows = title => db.prepare('SELECT * FROM tasks WHERE project_id=? AND title=? ORDER BY created_at,id').all(projectId, title);
  const settle = (id, trigger) => until(async () => {
    const response = await call(`/api/tasks/${id}/reaction?trigger=${trigger}`);
    return response.statusCode !== 200 || !['PENDING', 'STARTED'].includes(response.json()?.state);
  }, 'The task event');
  const save = async (title, tags = [], status = 201) => {
    const response = await app.inject({ url: '/api/tasks', method: 'POST', headers: { ...call.headers, 'x-task-create-id': randomUUID() }, payload: { projectId, title, tags } });
    assert.equal(response.statusCode, status, response.body);
    if (status === 201) await settle(response.json().id, 'TaskCreated');
    return response.json();
  };
  const complete = async (id, status = 200) => {
    const body = await post(`/api/tasks/${id}/complete`, {}, status);
    if (status === 200) await settle(id, 'TaskCompleted');
    return body;
  };
  return { db, get app() { return app; }, call: (...args) => call(...args), post, check, turnOn, rows, save, complete,
    reopenWithoutPreparation, get offlineProviderCalls() { return offlineProviderCalls; }, change: next => { current = next; } };
}

test('Daymark describes everything it offers in both scopes', async () => {
  const { readHostSemantics } = await loadPreparationPacket(await readPackagedPreparationPacket());
  for (const target of ['TEAM:x', 'PERSONAL:x']) {
    const { entries } = daymarkFeasibilityCatalog({ target }), described = readHostSemantics(daymarkSemantics({ target }), entries);
    assert.equal(described.problem, undefined, JSON.stringify(described.problem));
    assert.deepEqual(described.undescribed, { events: [], operations: [], fields: [] });
    assert.deepEqual(described.entries, entries);
  }
});

test('Daymark shows a later effect only for a later event and the same task title and project', async () => {
  const { reviewPrograms } = await loadPreparationPacket(await readPackagedPreparationPacket());
  const project = value => ({ literal: value, type: 'ProjectId' }), status = { status: quote('NO_OP') };
  for (const target of ['TEAM:x', 'PERSONAL:x']) {
    const { entries } = daymarkFeasibilityCatalog({ target }), semantics = daymarkSemantics({ target });
    const later = programs => {
      const { rules, problem } = reviewPrograms(programs.map(([entrypoint, steps, record]) => {
        const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
        return { entrypoint, model: model.digest, source: JSON.stringify({ domain, name: 'later', steps, return: { record } }) };
      }), entries, semantics);
      assert.equal(problem, undefined, JSON.stringify(problem));
      return Object.fromEntries(rules.map(rule => [rule.entrypoint, rule.actions.flatMap(action => action.later.map(item => item.in))]));
    };
    const update = { id: 'set', call: 'tasks.update', args: { addTag: quote('seen') } }, saved = ['TaskCreated', [source, update], status], done = ['TaskCompleted', [source, update], status];
    for (const programs of [[saved, done], [done, saved]]) assert.deepEqual(later(programs), { TaskCreated: ['After a task is completed'], TaskCompleted: [] });
    const decision = { decision: cel("open.matches ? 'DENY' : 'ALLOW'"), message: quote('') };
    const create = (title, from) => ['TaskCompleted', [source, { id: 'next', call: 'tasks.create', args: { projectId: from, title: quote(title) } }], status];
    const check = ['TaskBeforeCreate', [{ id: 'open', call: 'tasks.openMatch', args: { projectId: project('one'), title: quote('Next') } }], decision];
    const effects = (title, from) => later([create(title, from), check]).TaskCompleted.length;
    assert.deepEqual([effects('Next', project('one')), effects('Other', project('one')), effects('Next', project('two')), effects('Next', cel('task.projectId'))], [1, 0, 0, 0]);
  }
});

test('the published domains are reused within a kind of scope and never cross to the other', () => {
  const [team, personal] = ['TEAM:a', 'PERSONAL:a'].map(target => daymarkSemantics({ target }).domains);
  assert.notDeepEqual(team, personal);
  for (const [target, domains] of [['TEAM:b', team], ['PERSONAL:b', personal], ['TEAM:a', team]]) {
    assert.equal(daymarkSemantics({ target }).domains, domains);
    const published = daymarkFeasibilityCatalog({ target }).entries.map(({ domain: { id, version } }) => `${id}/${version}`);
    assert.deepEqual(domains.map(({ id, version }) => `${id}/${version}`), [...new Set(published)]);
  }
  assert.throws(() => team.push({}), TypeError);
  assert.throws(() => { team[0].id = 'other'; }, TypeError);
});

test('a Team before-save rule also checks tasks that a rule creates, and a created task starts no event', async t => {
  const f = await daymark(t, 'TEAM');
  await f.turnOn([
    ['TaskBeforeCreate', [{ id: 'blocked', let: cel("'blocked' in input.tags") }],
      { decision: cel("blocked ? 'DENY' : 'ALLOW'"), message: cel("blocked ? 'Blocked.' : ''") }],
    ['TaskCreated', [source, { id: 'make', let: cel("'make' in task.tags || task.title == 'Check'") },
      { id: 'child', call: 'tasks.create', when: 'make', args: { projectId: cel('task.projectId'), parentTaskId: cel('input.taskId'),
        title: quote('Check'), tagsText: cel("'bad' in task.tags ? 'blocked' : ''") } }], { status: cel("make ? 'CREATED' : 'NO_OP'") }],
    // This would refuse the child if completing it started the event.
    ['TaskBeforeComplete', [{ id: 'covered', let: cel("'make' in input.tags") },
      { id: 'linked', call: 'tasks.linkedTask', when: 'covered', args: { parentTaskId: cel('input.taskId'), originEventId: cel('input.creationEventId') } },
      { id: 'allow', let: cel("covered ? linked.status == 'COMPLETED' : input.title != 'Check'") }],
    { decision: cel("allow ? 'ALLOW' : 'DENY'"), message: cel("allow ? '' : 'Finish the check first.'") }],
    ['TaskCompleted', [source, { id: 'report', let: cel("'make' in task.tags || task.title == 'Check'") },
      { id: 'done', call: 'tasks.create', when: 'report', args: { projectId: cel('task.projectId'), title: quote('Report') } }],
    { status: cel("report ? 'CREATED' : 'NO_OP'") }],
  ]);
  // A denied save leaves nothing, so TaskCreated has nothing to run for.
  await f.save('Refused', ['make', 'blocked'], 422);
  assert.equal(f.rows('Refused').length + f.rows('Check').length, 0);

  const parent = await f.save('Parent', ['make']);
  const [child, ...others] = f.rows('Check');
  assert.equal(others.length, 0, 'The created task did not start TaskCreated.');
  assert.equal(child.parent_task_id, parent.id);
  // OPEN: the linked task holds the parent back, and TaskCompleted does not run for the refused completion.
  assert.match(JSON.stringify(await f.complete(parent.id, 422)), /Finish the check first/);
  assert.equal(f.rows('Parent')[0].status, 'open');
  assert.equal(f.rows('Report').length, 0);
  // Completing the created task starts neither TaskBeforeComplete, which would refuse it, nor TaskCompleted, which would report.
  await f.complete(child.id);
  assert.equal(f.rows('Report').length, 0);
  // COMPLETED: the parent is now free.
  await f.complete(parent.id);
  assert.equal(f.rows('Report').length, 1);

  // Failure: the before-save rule refuses the created task. The source stays saved, nothing is linked, and the lookup
  // fails instead of reporting MISSING, so the source cannot be completed.
  const bad = await f.save('Bad', ['make', 'bad']);
  assert.equal(f.rows('Bad').length, 1);
  assert.equal(f.rows('Check').length, 1);
   assert.deepEqual(await f.complete(bad.id, 503), {
     code: 'CHECK_UNAVAILABLE',
     message: 'Daymark could not verify the completion rule. The task is still open.',
   });
  assert.equal(f.rows('Bad')[0].status, 'open');
  // A task that the rules do not cover is unaffected.
  await f.complete((await f.save('Unrelated')).id);
  assert.equal(f.rows('Report').length, 1);
});

for (const mode of ['TEAM', 'PERSONAL']) test(`${mode}: later events see a confirmed update, and none of a failed one`, async t => {
  const f = await daymark(t, mode), due = '2027-01-02T03:04:05.000Z';
  await f.turnOn([
    ['TaskCreated', [source, { id: 'mark', let: cel("'mark' in task.tags") },
      { id: 'update', call: 'tasks.update', when: 'mark', args: { addTag: quote('marked'), priority: quote('high'), dueAt: cel(`timestamp("${due}")`) } }],
    { status: cel("mark ? 'UPDATED' : 'NO_OP'") }],
    ...(mode === 'TEAM' ? [['TaskBeforeComplete', [{ id: 'allow', let: cel("!('mark' in input.tags) || ('marked' in input.tags && input.priority == 'high' && input.hasDueDate)") }],
      { decision: cel("allow ? 'ALLOW' : 'DENY'"), message: cel("allow ? '' : 'The update is not there.'") }]] : []),
    ['TaskCompleted', [source, { id: 'seen', let: cel("'marked' in task.tags && task.priority == 'high' && has(task.dueAt)") },
      { id: 'saw', call: 'tasks.create', when: 'seen', args: { projectId: cel('task.projectId'), title: quote('Saw the update') } }],
    { status: cel("seen ? 'CREATED' : 'NO_OP'") }],
  ]);
  const marked = await f.save('Marked', ['mark']);
  assert.deepEqual(JSON.parse(f.rows('Marked')[0].tags), ['mark', 'marked']);
  await f.complete(marked.id);
  assert.equal(f.rows('Saw the update').length, 1);
  // Failure: a ninth tag is rejected, so the task stays saved without any part of the update.
  const full = ['mark', ...Array.from({ length: 7 }, (_, index) => `tag${index}`)], task = await f.save('Full', full);
  const [row] = f.rows('Full');
  assert.deepEqual([JSON.parse(row.tags), row.priority, row.due_at], [full, 'normal', null]);
  await f.complete(task.id, mode === 'TEAM' ? 422 : 200);
  assert.equal(f.rows('Saw the update').length, 1);
});

for (const mode of ['TEAM', 'PERSONAL']) test(`${mode}: an open-title check sees a created task only while it is open`, async t => {
  const f = await daymark(t, mode), blocked = [{ id: 'blocked', let: cel("'blocked' in input.tags") }];
  const guard = ['TaskBeforeCreate', blocked, { decision: cel("blocked ? 'DENY' : 'ALLOW'"), message: cel("blocked ? 'Blocked.' : ''") }];
  const rule = ['TaskCreated', [source, { id: 'open', call: 'tasks.openMatch', args: { projectId: cel('task.projectId'), title: quote('Shared') } },
    { id: 'make', let: cel("'make' in task.tags && !open.matches") },
    { id: 'create', call: 'tasks.create', when: 'make', args: { projectId: cel('task.projectId'), title: quote('Shared'), tagsText: cel("'bad' in task.tags ? 'blocked' : ''") } }],
  { status: cel("make ? 'CREATED' : 'NO_OP'") }];
  // Personal customizations keep the before-save rule separate. It still checks what the other one creates.
  if (mode === 'PERSONAL') await f.turnOn([guard]);
  await f.turnOn(mode === 'TEAM' ? [guard, rule] : [rule]);
  await f.save('Bad', ['make', 'bad']);
  assert.equal(f.rows('Shared').length, 0, 'The refused create leaves nothing to match.');
  await f.save('First', ['make']);
  await f.save('Second', ['make']);
  assert.equal(f.rows('Shared').length, 1);
  await f.complete(f.rows('Shared')[0].id);
  await f.save('Third', ['make']);
  assert.equal(f.rows('Shared').length, 2);
});

test('Personal: completing a rule-created task starts TaskCompleted only without a TaskCreated program', async t => {
  const steps = [source, { id: 'go', let: cel("'go' in task.tags") },
    { id: 'next', call: 'tasks.create', when: 'go', args: { projectId: cel('task.projectId'), title: quote('Next'), tagsText: quote('go') } }];
  const program = entrypoint => [entrypoint, steps, { status: cel("go ? 'CREATED' : 'NO_OP'") }];
  const alone = await daymark(t, 'PERSONAL');
  await alone.turnOn([program('TaskCompleted')]);
  await alone.complete((await alone.save('First', ['go'])).id);
  assert.equal(alone.rows('Next').length, 1);
  await alone.complete(alone.rows('Next')[0].id);
  assert.equal(alone.rows('Next').length, 2);

  const both = await daymark(t, 'PERSONAL');
  await both.turnOn([program('TaskCreated'), program('TaskCompleted')]);
  const first = await both.save('First', ['go']);
  assert.equal(both.rows('Next').length, 1, 'The created task did not start TaskCreated.');
  await both.complete(both.rows('Next')[0].id);
  assert.equal(both.rows('Next').length, 1);
  await both.complete(first.id);
  assert.equal(both.rows('Next').length, 2);
});

const changed = (version, declared) => scope => ({ ...daymarkSemantics(scope), version, compatibleWith: [], incompatibleWith: [], ...declared });
test('a semantic version is compatible only when Daymark says so', () => {
  const document = { version: 3, compatibleWith: [2], incompatibleWith: [1] };
  for (const [version, status] of [[3, 'SAME'], [2, 'COMPATIBLE'], [1, 'INCOMPATIBLE'], [undefined, 'UNKNOWN'], [4, 'UNKNOWN']]) {
    const saved = version === undefined ? {} : { semantics: { version } };
    assert.equal(semanticsStatus(saved, document), status);
    if (['SAME', 'COMPATIBLE'].includes(status)) requireCompatibleSemantics(saved, document);
    else assert.throws(() => requireCompatibleSemantics(saved, document), { status: 409, code: 'SEMANTICS_CHANGED' });
  }
  assert.equal(semanticsStatus({}, undefined), 'UNKNOWN');
  const malformed = { ...document, compatibleWith: '2' };
  assert.equal(semanticsStatus({ semantics: { version: 3 } }, malformed), 'UNKNOWN');
  assert.throws(() => requireCompatibleSemantics({ semantics: { version: 2 } }, malformed), { status: 409, code: 'SEMANTICS_CHANGED' });
  // Work saved before versions were recorded keeps running under the first version.
  assert.equal(semanticsStatus({}, daymarkSemantics({ target: 'TEAM:x' })), 'COMPATIBLE');
});

for (const mode of ['TEAM', 'PERSONAL']) test(`${mode}: saved task rules honor semantics without the shared preparation packet`, async t => {
  const f = await daymark(t, mode);
  const rule = tag => ['TaskCreated', 'TaskCompleted'].map(entrypoint => [entrypoint, [source, { id: 'yes', let: cel("'yes' in task.tags") },
    { id: 'mark', call: 'tasks.update', when: 'yes', args: { addTag: quote(`${tag}-${entrypoint.toLowerCase()}`) } }], { status: cel("yes ? 'UPDATED' : 'NO_OP'") }]);
  const inUse = () => f.app.semanticsInUse().map(({ revisionId, use, version, status }) => ({ revisionId, use, version, status }));
  const first = await f.turnOn(rule('first'));
  const old = await f.save('Old work', ['yes']);
  const second = await f.turnOn(rule('second'), first);
  const version = mode === 'TEAM' ? 2 : 1;
  const states = status => [{ revisionId: first.revisionId, use: 'EXISTING_WORK', version, status }, { revisionId: second.revisionId, use: 'ON', version, status }];
  const sorted = items => items.sort((a, b) => a.use.localeCompare(b.use));
  assert.deepEqual(sorted(inUse()), states('SAME'));
  // A deleted project's work no longer counts. A Personal selection covers every project, so it stays.
  const setDeleted = value => f.db.prepare("UPDATE projects SET deleted_at=? WHERE id=(SELECT project_id FROM tasks WHERE id=?)").run(value, old.id);
  setDeleted(1);
  assert.deepEqual(inUse(), mode === 'TEAM' ? [] : states('SAME').slice(1));
  setDeleted(null);
  for (const [declared, status] of [[{}, 'UNKNOWN'], [{ incompatibleWith: [version] }, 'INCOMPATIBLE'], [{ compatibleWith: [version] }, 'COMPATIBLE']]) {
    f.change(changed(version + 1, declared));
    assert.deepEqual(sorted(inUse()), states(status));
  }
  f.change(daymarkSemantics);
  const third = await f.check(rule('third'), { ...second, draft: 2 });
  const read = async () => {
    const response = await f.call(third.path);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const beforeReopen = savedRows(f.db);
  await f.reopenWithoutPreparation();
  const offline = await read();
  assert.equal(offline.availability.available, false);
  assert.deepEqual([offline.review.draftVersion, offline.review.eligible, offline.review.approved, offline.review.on], [3, true, false, false]);
  assert.equal(offline.review.editVersions.draft, third.revisionId);
  assert.ok(offline.review.token);
  assert.deepEqual(savedRows(f.db), beforeReopen);

  // Tokens obtained in this session must stop working when the declaration changes.
  const compatible = changed(version + 1, { compatibleWith: [version] });
  const refuse = async (action, token) => {
    const before = savedRows(f.db);
    for (const declaration of [{}, { incompatibleWith: [version] }]) {
      f.change(changed(version + 1, declaration));
      const { review } = await read();
      assert.deepEqual([review.semanticsChanged, review.eligible, review.token], [true, false, null]);
      const refused = await f.call(`${third.path}/${action}`, { token });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual(savedRows(f.db), before);
    }
    f.change(compatible);
  };
  await refuse('approve', offline.review.token);
  // The older version keeps serving its open task even while the declaration is incompatible.
  f.change(changed(version + 1, { incompatibleWith: [version] }));
  await f.complete(old.id);
  assert.deepEqual(JSON.parse(f.rows('Old work')[0].tags), ['yes', 'first-taskcreated', 'first-taskcompleted']);
  assert.deepEqual(inUse(), states('INCOMPATIBLE').slice(1));
  f.change(compatible);
  const { review: ready } = await read();
  assert.ok(ready.token);
  const { review } = await f.post(third.path + '/approve', { token: ready.token });
  assert.ok(review.token);
  await refuse('activate', review.token);
  assert.deepEqual(inUse(), states('COMPATIBLE').slice(1));
  assert.equal((await f.post(third.path + '/activate', { token: review.token })).review.on, true);
  assert.deepEqual(inUse(), [{ revisionId: third.revisionId, use: 'ON', version, status: 'COMPATIBLE' }]);
  const afterDecisions = savedRows(f.db);
  const next = await f.save('New work', ['yes']);
  await f.complete(next.id);
  assert.deepEqual(JSON.parse(f.rows('New work')[0].tags), ['yes', 'third-taskcreated', 'third-taskcompleted']);
  const afterExecution = savedRows(f.db);
  for (const table of ['extension_revisions', 'extension_evidence', 'team_revisions', 'team_evidence'])
    assert.equal(afterExecution[table], beforeReopen[table], table);
  for (const table of ['extension_approvals', 'extension_selections', 'team_approvals', 'team_activations', 'team_selections'])
    assert.equal(afterExecution[table], afterDecisions[table], table);
  assert.equal(f.offlineProviderCalls, 0);
});

test('an operation Daymark has not described is not offered to the assistant and cannot be used', async t => {
  const packet = await readDaymarkPreparationPacket();
  assert.ok(await loadDaymarkPreparationPacket(packet));
  const db = openData(':memory:'), requests = [], projectId = taskService(db).createProject('maya', { name: 'Partial', mode: 'TEAM' }).id;
  const uses = [['TaskCreated', [source, { id: 'open', call: 'tasks.openMatch', args: { projectId: cel('task.projectId'), title: quote('Shared') } }],
    { status: cel("open.matches ? 'NO_OP' : 'NO_OP'") }]];
  const undescribed = scope => {
    const { operations: { 'tasks.openMatch': hidden, ...operations }, relationships, ...rest } = daymarkSemantics(scope);
    assert.ok(hidden);
    return { ...rest, operations, relationships: relationships.filter(item => !JSON.stringify([item.from, item.to]).includes('tasks.openMatch')) };
  };
  const { app, login } = await openStudio(db, { semantics: undescribed, authoring: { config, preparation: packet, async fetchImpl(_, { body }) {
    const request = JSON.parse(body), { currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
    requests.push(currentContext);
    const reply = candidate(currentContext, uses);
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
      name: 'prepare_candidate', arguments: JSON.stringify(candidateArgs(reply, requestTool(request))) }] });
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya'), path = studioPath(`TEAM:${projectId}`);
  assert.equal((await call(path + '/turn', studioInput())).statusCode, 200);
  const conversation = await until(async () => {
    const { conversation: value } = (await call(path)).json();
    return !['RUNNING', 'CANCELLING'].includes(value.status) && value;
  });
  assert.equal(conversation.offer ?? null, null);
  assert.equal(requests[0].status, 'PARTIAL');
  assert.equal(JSON.stringify(requests[0].entries).includes('tasks.openMatch'), false);
  assert.ok(requests[0].entries.length > 0);
  assert.equal(requests.length, 1, 'A forbidden operation is not a repairable mistake.');
  const { readHostSemantics, undescribedUse } = await loadDaymarkPreparationPacket(packet), scope = { target: `TEAM:${projectId}` }, { entries } = daymarkFeasibilityCatalog(scope);
  const visible = readHostSemantics(undescribed(scope), entries).entries, all = readHostSemantics(daymarkSemantics(scope), entries).entries;
  const { programs } = candidate({ entries, isolation: {} }, uses);
  assert.equal(undescribedUse(programs, visible), '/programs/0/source/steps');
  assert.equal(undescribedUse(programs, all), null);
});

test('the inventory host blocks a marked lot, and a lot whose mark is missing leaves', async t => {
  const { KEIR_JVM_LOT_FIXTURE: directory, KEIR_JVM_RUNTIME_JAR: runtimeJar } = process.env;
  if (!directory && !runtimeJar) return t.skip('Stage the Core JVM lot fixture and runtime JAR.');
  const normal = jvmLotHost({ directory, runtimeJar }), { entries, snapshot } = normal.discover();
  const at = '2026-06-21T12:00:00.000Z', receive = (lot, labels) => ({ id: `Receive${lot}`, operation: 'lots.receive', args: { lot, labels, receivedAt: at } });
  const release = lot => ({ id: `Release${lot}`, operation: 'lots.release', args: { lot } });
  const program = (entrypoint, steps, record) => {
    const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
    return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'hold-damaged',
      domain: { ...domain, fingerprint: model.digest }, steps, return: { record } }) };
  };
  const programs = [
    program('LotReceived', [{ id: 'damaged', let: { literal: 'damaged', type: 'Label' } }, { id: 'flagged', let: cel('damaged in input.labels') },
      { id: 'mark', when: 'flagged', call: 'lot.mark', args: { lot: cel('input.lot'), at: cel('input.receivedAt') } }], { flagged: cel('flagged') }),
    program('BeforeLotRelease', [{ id: 'policy', call: 'policy.get', args: {} }], { decision: cel("policy.restricted ? 'DENY' : 'ALLOW'") }),
  ];
  const actions = [receive('A', ['damaged']), receive('B', []), release('A'), release('B')];
  const expected = actions.map(({ id, args: { lot }, operation }) => ({ step: id, facts: { lot, native: 'RECEIVED', result: operation === 'lots.receive' ? 'NOT_DISPATCHED' : 'ALLOWED', policyRead: 'NOT_READ' } }));
  const cases = [{ id: 'Lots', initial: {}, actions, expected }], agreement = { outcomes: ['Hold damaged lots.'], exclusions: ['Other lots leave.'] };
  const { artifacts } = await preparePublishedMiniApp({ snapshot, base: 'fixture', programs, cases, agreement }, { compiler: createCompiler(), check() {}, useHostRegistry: true,
    resolveDefinition: (model, entrypoint) => normal.resolveDefinition({ model, entrypoint }), validatePlan: () => {} });
  const bundle = readTeamMiniApp('x', { parameters: { kind: PREPARED_MINI_APP, hostId: normal.id }, programs, cases, agreement }, artifacts, undefined, normal);
  const observe = async host => (await host.observeCase({ actor: 'maya', initial: {}, actions, caseDigest: `sha256:${'0'.repeat(64)}`,
    manifestBytes: bundle.manifestBytes, artifacts })).rows.map(({ facts }) => [facts.lot, facts.native, facts.result]);
  assert.deepEqual(await observe(normal), [['A', 'MARKED', 'CONFIRMED'], ['B', 'RECEIVED', 'NOT_DISPATCHED'], ['A', 'MARKED', 'DENIED'], ['B', 'RELEASED', 'ALLOWED']]);
  // Failure: without a mark on the damaged lot, the same rules let it leave.
  assert.deepEqual((await observe(jvmLotHost({ directory, runtimeJar, mode: 'without-marker' })))[2], ['A', 'RELEASED', 'ALLOWED']);
});
