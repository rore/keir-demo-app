import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openData, schemaVersion, taskService } from '../src/data.mjs';
import { createApp } from '../src/app.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { ownedProjectDefinition } from '../src/extension-catalog.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { createSharedCompletion } from '../src/shared-completion.mjs';
import { sharedCompletionAuthoring } from '../src/shared-completion-authoring.mjs';
import { COMPOSED_MANIFEST } from '../src/shared-task-bundle.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { createTeamRuntime } from '../src/team-runtime.mjs';
import { ownedProjectOffer, ownedProjectTitle } from './fixtures/shared-task-bundle.mjs';
import { admitTaskDraft } from './fixtures/task-authoring.mjs';
import { restoreEventSelectionSchema } from './fixtures/task-effect-schema.mjs';

const gone = { status: 404 };
const tables = db => Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name<>'projects' ORDER BY name").all()
  .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all()]));

test('only an admin deletes a Team project; it disappears for every member and nothing else changes', async t => {
  const db = openData(':memory:'), team = createTeamRuntime({ db }), tasks = taskService(db, { team }), teams = teamProjectService(db);
  t.after(async () => { await team.close(); db.close(); });
  const make = (actor, projectId, title) => tasks.createTask(actor, { projectId, title }, { operationId: randomUUID() });
  const doomed = tasks.createProject('maya', { name: 'Trial', mode: 'TEAM' }), kept = tasks.createProject('maya', { name: 'Kept', mode: 'TEAM' });
  for (const { id } of [doomed, kept]) teams.addMember('maya', id, { userId: 'leo' });
  const task = await make('leo', doomed.id, 'Open work'), other = await make('leo', kept.id, 'Stays');
  const before = tables(db);
  assert.throws(() => tasks.deleteProject('leo', doomed.id), { status: 403 });
  assert.throws(() => tasks.deleteProject('sam', doomed.id), gone);
  let checks = 0;
  assert.throws(() => tasks.deleteProject('maya', doomed.id, () => { if (++checks === 2) throw new Error('session changed'); }), /session changed/);
  assert.equal(tasks.listProjects('leo').length, 3);

  assert.equal(tasks.deleteProject('maya', doomed.id).id, doomed.id);
  for (const actor of ['maya', 'leo']) {
    assert.deepEqual(tasks.listProjects(actor).filter(p => p.mode === 'TEAM').map(p => p.id), [kept.id]);
    for (const use of [() => tasks.listTasks(actor, doomed.id), () => tasks.getTask(actor, task.id), () => teams.members(actor, doomed.id),
      () => tasks.renameProject(actor, doomed.id, { name: 'Back' }), () => tasks.deleteProject(actor, doomed.id)]) assert.throws(use, gone);
    await assert.rejects(async () => make(actor, doomed.id, 'Too late'), gone);
    await assert.rejects(async () => tasks.completeTask(actor, task.id), gone);
  }
  assert.equal(tasks.getTask('leo', other.id).title, 'Stays');
  assert.deepEqual(tables(db), before);
});

test('a Team project cannot be deleted while the assistant is working in it', t => {
  const db = openData(':memory:'), tasks = taskService(db);
  t.after(() => db.close());
  const [busy, idle] = ['Busy', 'Idle'].map(name => tasks.createProject('maya', { name, mode: 'TEAM' }).id);
  const id = randomUUID();
  db.prepare(`INSERT INTO authoring_conversations(id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
    VALUES (?,'maya',?,0,?,'RUNNING',0,0,?,'[]','{}',0)`).run(id, randomUUID(), randomUUID(), JSON.stringify({ targetKey: 'TEAM:' + busy }));
  assert.throws(() => tasks.deleteProject('maya', busy), { status: 409, message: /assistant is still working/ });
  tasks.deleteProject('maya', idle);
  db.prepare("UPDATE authoring_conversations SET status='IDLE' WHERE id=?").run(id);
  tasks.deleteProject('maya', busy);
  assert.deepEqual(tasks.listProjects('maya').filter(p => p.mode === 'TEAM'), []);
});

test('each person keeps one Personal project, and a deleted one stays deleted after reopening', t => {
  const directory = mkdtempSync(join(tmpdir(), 'project-deletion-')), path = join(directory, 'app.sqlite');
  let db = openData(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  let tasks = taskService(db);
  const [first] = tasks.listProjects('maya');
  assert.throws(() => tasks.deleteProject('maya', first.id), { status: 409, message: 'Keep at least one Personal project.' });
  tasks.createProject('maya', { name: 'A Team does not count', mode: 'TEAM' });
  assert.throws(() => tasks.deleteProject('maya', first.id), { status: 409 });
  const second = tasks.createProject('maya', { name: 'Second' });
  assert.throws(() => tasks.deleteProject('leo', second.id), gone);
  tasks.deleteProject('maya', first.id);
  db.close(); db = openData(path); tasks = taskService(db);
  assert.deepEqual(tasks.listProjects('maya').filter(p => p.mode === 'PERSONAL').map(p => p.id), [second.id]);
  assert.throws(() => tasks.deleteProject('maya', second.id), { status: 409 });
});

test('a database from the previous version gains deletion without changing saved rows', t => {
  const directory = mkdtempSync(join(tmpdir(), 'project-deletion-upgrade-')), path = join(directory, 'app.sqlite');
  let db = openData(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  taskService(db).createProject('maya', { name: 'Saved Team', mode: 'TEAM' });
  restoreEventSelectionSchema(db);
  db.exec('ALTER TABLE projects DROP COLUMN deleted_at; PRAGMA user_version=24');
  const before = tables(db), projects = db.prepare('SELECT * FROM projects').all();
  db.close(); db = openData(path);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
  const { task_impact_versions: versions, ...saved } = tables(db);
  assert.deepEqual(saved, { ...before, personal_review_selections: [],
    task_impact_receipts: [], task_impact_runs: [], task_impact_targets: [] });
  assert.deepEqual(new Map(versions.map(row => [row.task_id, row.version])),
    new Map(before.tasks.map(row => [row.id, 1])));
  assert.deepEqual(db.prepare('SELECT * FROM projects').all().map(row => ({ ...row })), projects.map(row => ({ ...row, deleted_at: null })));
});

test('a Personal rule stops acting in deleted projects but stays readable', async t => {
  const db = openData(':memory:'), actor = 'maya', permit = () => actor, hook = 'TaskCompleted', compiler = createCompiler();
  t.after(() => db.close());
  const lifecycle = createLifecycle(db, { compiler }), shared = createSharedCompletion({ db, lifecycle, clock: () => 0 });
  const tasks = taskService(db, { sharedCompletion: shared });
  const [source, ledger] = ['Accounts', 'Ledger'].map(name => tasks.createProject(actor, { name }).id);
  const definition = ownedProjectDefinition(hook), model = { ...JSON.parse(definition.dcmBytes), fingerprint: definition.pins.modelDigest };
  const { extensionId } = admitTaskDraft(db, lifecycle, { owner: actor }), selection = lifecycle.bundleSelection(actor)[hook];
  const proof = await lifecycle.confirmTaskBundle(actor, { extensionId, revisionId: null, draftVersion: 0,
    selections: { [hook]: selection }, offer: ownedProjectOffer(model, hook, source, ledger), format: COMPOSED_MANIFEST }, permit);
  const input = { extensionId, ...proof };
  lifecycle.approve(actor, input, permit);
  lifecycle.activateTaskBundle(actor, { ...input, generations: { [hook]: selection.generation } }, permit);
  const complete = async () => {
    const task = await tasks.createTask(actor, { projectId: source, title: 'Reconcile', tags: ['invoices'] }, { operationId: randomUUID() });
    await tasks.completeTask(actor, task.id);
    return { task, run: async () => { await shared.run(shared.reaction(actor, task.id, false, hook).eventId); } };
  };
  const created = () => db.prepare('SELECT count(*) AS n FROM tasks WHERE title=?').get(ownedProjectTitle).n;
  const studio = sharedCompletionAuthoring({ db, lifecycle, teamCapability: createTeamCapability(db, { compiler }), live: new Map(), assertLease() {} });
  const names = () => {
    const [stage] = studio.review(actor, 'PERSONAL:' + extensionId, { sessionId: 'test' }).behavior.stages;
    return [stage.destination.name, stage.examples[0].project];
  };
  assert.deepEqual(names(), ['Ledger', 'Accounts']);
  const finished = await complete(), pending = await complete();
  await finished.run();
  assert.equal(created(), 1);
  const child = db.prepare('SELECT id FROM tasks WHERE title=?').get(ownedProjectTitle).id;
  await tasks.completeTask(actor, child);

  tasks.deleteProject(actor, ledger);
  assert.deepEqual(names(), ['Ledger (deleted)', 'Accounts']);
  await pending.run();
  // The source is still there, so the rule runs and its missing destination is refused.
  assert.equal(shared.reaction(actor, pending.task.id, false, hook).receipt, null);
  const last = await complete(), { eventId } = shared.reaction(actor, last.task.id, false, hook);
  tasks.deleteProject(actor, source);
  assert.deepEqual(names(), ['Ledger (deleted)', 'Accounts (deleted)']);
  const saved = tables(db);
  assert.equal(await shared.run(eventId), false);
  assert.deepEqual(tables(db), saved);
  assert.equal(created(), 1);
});

test('DELETE needs the current session and this app as its origin', async t => {
  const db = openData(':memory:'), origin = 'http://127.0.0.1:32124', directory = mkdtempSync(join(tmpdir(), 'project-deletion-api-'));
  const app = await createApp({ db, origin, staticRoot: directory, authoring: { config: readAuthoringConfig({}) } });
  t.after(async () => { await app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const call = (headers, method, url, payload) => app.inject({ method, url,
    headers: { host: '127.0.0.1:32124', origin, 'content-type': 'application/json', ...headers }, ...(payload && { payload }) });
  const first = await call({}, 'GET', '/api/session');
  const login = await call({ 'x-session-context': first.json().contextToken }, 'POST', '/api/session', { userId: 'maya' });
  const maya = { cookie: `keir_demo_session=${login.cookies[0].value}`, 'x-session-context': login.json().contextToken };
  const { id } = (await call(maya, 'POST', '/api/projects', { name: 'Remove me' })).json(), url = '/api/projects/' + id;
  assert.equal((await call({}, 'DELETE', url, {})).statusCode, 401);
  assert.equal((await call({ ...maya, origin: 'http://example.test' }, 'DELETE', url, {})).statusCode, 403);
  const deleted = await call(maya, 'DELETE', url, {});
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().id, id);
  assert.equal((await call(maya, 'DELETE', url, {})).statusCode, 404);
  assert.equal((await call(maya, 'GET', '/api/projects')).json().some(p => p.id === id), false);
});
