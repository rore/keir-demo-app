import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';
import { createCompiler } from '@keir/authoring/compiler';
import { openData, resetData, taskService } from '../src/data.mjs';
import { digest } from '../src/extension-catalog.mjs';
import { createTaskImpactPreview, manualTaskTagApproval, manualTaskTagSource } from '../src/task-impact-preview.mjs';
import { createTaskImpactRuns } from '../src/task-impact-run.mjs';
import { start } from '../src/server.mjs';
import { openStudio } from './fixtures/scoped-studio.mjs';

test('the manual rule rebuilds to the exact approved artifact', async () => {
  const { modelBytes, sourceBytes } = manualTaskTagSource();
  const { artifact, diagnostics } = await createCompiler({ modelBytes }).compile(sourceBytes);
  assert.deepEqual(diagnostics, []);
  assert.equal(digest(modelBytes), manualTaskTagApproval.modelDigest);
  assert.equal(digest(artifact), manualTaskTagApproval.artifactDigest);
});

test('reconcile the original key after cancellation, lost reply and restart; resume exact remaining tasks once', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-task-impact-test-'));
  const file = join(directory, 'app.sqlite');
  let db = openData(file), studio, calls = 0;
  t.after(async () => {
    await studio?.app.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const reached = Promise.withResolvers(), finish = Promise.withResolvers();
  async function boot(dispatch, writeReply) {
    studio = await openStudio(db, { taskImpactDispatch: dispatch, taskImpactWriteReply: writeReply });
    return studio.login('maya');
  }
  async function restart(dispatch) {
    await studio.app.close();
    db.close();
    db = openData(file);
    return boot(dispatch);
  }
  let maya = await boot(true, async result => {
    if (++calls !== 2) return result;
    reached.resolve();
    await finish.promise;
    return { kind: 'UNKNOWN_COMMIT', effect: 'UNKNOWN' };
  });
  const tasks = taskService(db);
  const projectId = tasks.createProject('maya', { name: 'Review work' }).id;
  const create = title => tasks.createTask('maya', { projectId, title }, { operationId: randomUUID() });
  const selected = [];
  for (let index = 0; index < 6; index++) selected.push((await create(`Review ${index}`)).id);
  const readTags = () => db.prepare('SELECT tags FROM tasks WHERE id=?');
  const resultOf = async (call, path, input, status = 200) => {
    const response = await call(path, input);
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const preview = await resultOf(maya, '/api/task-impact/preview', { kind: 'MANUAL', taskIds: selected,
    criteria: { tag: 'Evidence', terms: ['review'], mode: 'WHOLE_WORD', ignoreCase: true } });
  assert.equal(preview.tag, 'evidence');
  const path = `/api/task-impact/runs/${preview.planId}`;
  const confirmation = resultOf(maya, `${path}/confirm`, {});
  try {
    await Promise.race([reached.promise, confirmation.then(() => assert.fail('Run did not reach its second write'))]);
    assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 2);
    assert.equal((await resultOf(maya, `${path}/confirm`, {})).id, preview.planId);
    await resultOf(maya, `${path}/cancel`, {});
    await resultOf(maya, `${path}/reconcile`, {}, 409);
  } finally { finish.resolve(); }
  const interrupted = await confirmation;
  assert.equal(interrupted.status, 'PAUSED');
  assert.equal(interrupted.tag, 'evidence');
  assert.equal(interrupted.targets[1].effect, 'UNKNOWN');
  const original = db.prepare('SELECT operation_key FROM task_impact_targets WHERE run_id=? AND position=1').get(preview.planId).operation_key;

  maya = await restart(false);
  const sam = await studio.login('sam');
  await resultOf(sam, `${path}/reconcile`, {}, 404);
  assert.equal((await resultOf(maya, `${path}/reconcile`, {})).targets[1].effect, 'CONFIRMED');
  await resultOf(maya, `${path}/resume`, {}, 409);
  assert.equal(db.prepare('SELECT operation_key FROM task_impact_targets WHERE run_id=? AND position=1').get(preview.planId).operation_key, original);

  maya = await restart(true);
  const task = selected[4];
  db.prepare('UPDATE tasks SET title=? WHERE id=?').run('Changed within the same tick', task);
  db.prepare('UPDATE tasks SET title=? WHERE id=?').run('Review 4', task);
  const newcomer = await taskService(db).createTask('maya', { projectId, title: 'Review 7' }, { operationId: randomUUID() });
  const resume = resultOf(maya, `${path}/resume`, {});
  const concurrent = await maya(`${path}/resume`, {});
  assert.ok([200, 409].includes(concurrent.statusCode));
  const done = await resume;
  assert.equal(done.status, 'DONE');
  assert.deepEqual(done.targets.map(({ result }) => result), ['CHANGED', 'CHANGED', 'CHANGED', 'CHANGED', 'STALE', 'CHANGED']);
  const receipts = db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n;
  assert.equal(receipts, 5);
  assert.equal(readTags().get(newcomer.id).tags, '[]');
  assert.equal(readTags().get(task).tags, '[]');
  for (const id of selected.filter(id => id !== task)) assert.equal(readTags().get(id).tags, '["evidence"]');
  assert.equal((await resultOf(maya, `${path}/confirm`, {})).status, 'DONE');
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, receipts);
  await studio.app.close();
  studio = undefined;
  db.close();
  const backup = openData(await resetData(directory, true), { allowUpgrade: false });
  try { assert.equal(backup.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 5); }
  finally { backup.close(); db = openData(file); }
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 0);
});

test('closing an absent original receipt fences a delayed worker without replacing that intent', async t => {
  const db = openData(':memory:');
  t.after(() => db.close());
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  const worker = createTaskImpactRuns({ db, dispatchEnabled: true, async beforeWrite() {
    reached.resolve();
    await release.promise;
  } });
  const recovery = createTaskImpactRuns({ db });
  const authorize = () => {};
  const tasks = taskService(db), projectId = tasks.createProject('maya', { name: 'Fence check' }).id;
  const task = await tasks.createTask('maya', { projectId, title: 'Add evidence' }, { operationId: randomUUID() });
  const preview = createTaskImpactPreview({ db, remember: worker.remember });
  const result = await preview('maya', { kind: 'MANUAL', taskIds: [task.id],
    criteria: { tag: 'evidence', terms: [], mode: 'WHOLE_WORD', ignoreCase: true } }, authorize);
  const run = worker.confirm('maya', result.planId, authorize);
  try {
    await Promise.race([reached.promise, run.then(() => assert.fail('The native transaction was not reached'))]);
    const closed = recovery.reconcile('maya', result.planId, authorize);
    assert.equal(closed.targets[0].effect, 'NONE');
    assert.equal(closed.targets[0].result, 'SKIPPED');
  } finally { release.resolve(); }
  assert.equal((await run).status, 'DONE');
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 0);
  assert.equal(db.prepare('SELECT tags FROM tasks WHERE id=?').get(task.id).tags, '[]');
});

test('expiry and access revocation block tag changes and preserve original-key recovery', async t => {
  const db = openData(':memory:');
  t.after(() => db.close());
  let now = 1000, allowed = true;
  const owner = 'maya';
  const runs = createTaskImpactRuns({ db, dispatchEnabled: true, now: () => now, beforeWrite() { allowed = false; } });
  const preview = createTaskImpactPreview({ db, remember: runs.remember });
  const authorize = () => { if (!allowed) throw new Error('Access revoked'); };
  const tasks = taskService(db), projectId = tasks.createProject(owner, { name: 'Expire or revoke' }).id;
  const task = await tasks.createTask(owner, { projectId, title: 'Review the task' }, { operationId: randomUUID() });
  const input = { kind: 'MANUAL', taskIds: [task.id], criteria: { tag: 'evidence', terms: [], mode: 'WHOLE_WORD', ignoreCase: true } };
  const expired = await preview(owner, input, authorize);
  now += 5 * 60 * 1000;
  await assert.rejects(runs.confirm(owner, expired.planId, authorize), { code: 'TAG_RUN_NOT_ADMITTED' });
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_runs').get().n, 0);
  const abandoned = await preview(owner, input, authorize);
  await assert.rejects(runs.confirm(owner, abandoned.planId, () => false), /access is unavailable/);
  assert.equal(runs.checkConfirmation(owner, abandoned.planId, authorize).status, 'NOT_ADMITTED');
  await assert.rejects(runs.confirm(owner, abandoned.planId, authorize), /unavailable/);
  const revoked = await preview(owner, input, authorize);
  await assert.rejects(runs.confirm(owner, revoked.planId, authorize), /Access revoked/);
  assert.throws(() => runs.reconcile(owner, revoked.planId, authorize), /Access revoked/);
  allowed = true;
  assert.equal(runs.read(owner, revoked.planId, authorize).targets[0].effect, 'UNKNOWN');
  now += 5 * 60 * 1000;
  const { expired: pastDeadline, canDispatch, canReconcile } = runs.read(owner, revoked.planId, authorize);
  assert.equal(pastDeadline, true);
  assert.equal(canDispatch, false);
  assert.equal(canReconcile, true);
  assert.equal(runs.reconcile(owner, revoked.planId, authorize).targets[0].effect, 'NONE');
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 0);
});

test('a confirmed tag write remains a change when the runtime rejects its malformed result', async t => {
  const db = openData(':memory:');
  t.after(() => db.close());
  const owner = 'maya';
  const runs = createTaskImpactRuns({ db, dispatchEnabled: true,
    writeReply: result => ({ ...result, value: { changed: 'invalid boolean' } }) });
  const preview = createTaskImpactPreview({ db, remember: runs.remember });
  const authorize = () => {};
  const tasks = taskService(db), projectId = tasks.createProject(owner, { name: 'Report the committed change' }).id;
  const task = await tasks.createTask(owner, { projectId, title: 'Review the task' }, { operationId: randomUUID() });
  const { planId } = await preview(owner, { kind: 'MANUAL', taskIds: [task.id],
    criteria: { tag: 'evidence', terms: [], mode: 'WHOLE_WORD', ignoreCase: true } }, authorize);
  const { targets } = await runs.confirm(owner, planId, authorize);
  assert.equal(targets[0].result, 'CHANGED_WITH_ERROR');
  assert.equal(targets[0].effect, 'CONFIRMED');
  assert.equal(db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n, 1);
  assert.equal(db.prepare('SELECT tags FROM tasks WHERE id=?').get(task.id).tags, '["evidence"]');
});

test('a reviewed run exceeding ten seconds completes over real HTTP', { timeout: 25_000 }, async t => {
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(tmpdir(), 'daymark-impact-http-'));
  const host = await start({ directory, port, taskImpactDispatch: true });
  t.after(async () => { await host.close(); rmSync(directory, { recursive: true, force: true }); });
  const owner = 'maya', tasks = taskService(host.db), projectId = tasks.createProject(owner, { name: 'HTTP run' }).id;
  const taskIds = [];
  for (let index = 0; index < 43; index++) taskIds.push((await tasks.createTask(owner,
    { projectId, title: `Selected task ${index}` }, { operationId: randomUUID() })).id);
  const session = await (await fetch(`${host.origin}/api/session`)).json();
  const headers = { origin: host.origin, 'X-Session-Context': session.contextToken, 'Content-Type': 'application/json' };
  const login = await fetch(`${host.origin}/api/session`, { method: 'POST', headers, body: JSON.stringify({ userId: owner }) });
  assert.equal(login.status, 200);
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  headers['X-Session-Context'] = (await login.json()).contextToken;
  async function post(path, body) {
    const response = await fetch(`${host.origin}/api/task-impact/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  }
  const { planId } = await post('preview', { kind: 'MANUAL', taskIds,
    criteria: { tag: 'evidence', terms: [], mode: 'WHOLE_WORD', ignoreCase: true } });
  const started = performance.now();
  const run = await post(`runs/${planId}/confirm`, {});
  assert.ok(performance.now() - started > 10_000);
  assert.equal(run.status, 'DONE');
  assert.equal(run.targets.filter(({ result }) => result === 'CHANGED').length, 43);
});
