import test from 'node:test';
import assert from 'node:assert/strict';
import { openData } from '../src/data.mjs';
import { createApp } from '../src/app.mjs';
import { TASK_HOOK } from '../src/extension-catalog.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { compileTaskCustomization } from './fixtures/task-customization.mjs';
import { admitTaskDraft } from './fixtures/task-authoring.mjs';

let compiledFixture;
const fixture = () => compiledFixture ??= compileTaskCustomization();
let actual;

function extensionPath(db, suffix = '', owner = 'maya') {
  const items = db.prepare("SELECT id FROM extensions WHERE owner_id=? AND creation_operation_id='api-task-draft'").all(owner);
  assert.equal(items.length, 1, 'The fixture has one exact new task draft per owner.');
  return 'extensions/' + items[0].id + (suffix ? '/' + suffix : '');
}

async function apiHarness(t, compiler) {
  actual = await fixture();
  compiler ??= { compile: async bytes => {
    assert.equal(Buffer.from(bytes).toString(), actual.source);
    return { artifact: actual.artifactBytes, diagnostics: [] };
  } };
  const db = openData(':memory:'), origin = 'http://127.0.0.1:32123';
  for (const owner of ['maya', 'leo']) admitTaskDraft(db, createLifecycle(db), { owner, operationId: 'api-task-draft' });
  const appPromise = createApp({ db, origin, compiler });
  t.after(async () => { const app = await appPromise; await app.close(); db.close(); });
  return appPromise.then(app => {
    let auth = {};
    const call = (url, body, headers = {}) => app.inject({ url: '/api/' + url, method: body === undefined ? 'GET' : 'POST',
      headers: { host: '127.0.0.1:32123', origin, 'content-type': 'application/json', ...auth, ...headers }, ...(body === undefined ? {} : { payload: body }) });
    return { app, db, call, setAuth(value) { auth = value; }, async logout() {
      return app.inject({ url: '/api/session', method: 'DELETE', headers: { host: '127.0.0.1:32123', origin, 'content-type': 'application/json', ...auth }, payload: {} });
    }, async login(userId = 'maya') {
      const bootstrap = (await call('session')).json();
      const response = await call('session', { userId }, { 'x-session-context': bootstrap.contextToken });
      auth = { cookie: response.headers['set-cookie'].split(';')[0], 'x-session-context': response.json().contextToken };
      return response;
    } };
  });
}

test('scoped lifecycle API enforces exact shapes, session, draft/selection versions and real evidence', async t => {
  const { db, call, login, setAuth } = await apiHarness(t);
  await login();
  const initial = (await call(extensionPath(db))).json();
  assert.equal((await call('extensions?owner=leo')).statusCode, 400);
  assert.equal((await call('authoring/example')).statusCode, 404);
  assert.equal((await call('extensions', { operationId: 'retired', source: actual.source })).statusCode, 404);
  assert.equal((await call(extensionPath(db, 'draft'), { templateId: 'pending', draftVersion: 0 })).statusCode, 404);
  assert.equal((await call('tasks/example/advice', {})).statusCode, 404);
  for (const operation of ['compile', 'scenarios', 'restart'])
    assert.equal((await call(extensionPath(db, operation), { hookId: TASK_HOOK, source: actual.source, draftVersion: 0 })).statusCode, 409);
  assert.equal((await call(extensionPath(db, 'compile'), { hookId: TASK_HOOK, source: actual.source, draftVersion: 0 }, { origin: 'http://invalid.local' })).statusCode, 403);
  const extensionId = extensionPath(db).split('/').at(-1), save = createLifecycle(db, { compiler: { compile: async () => ({ artifact: actual.artifactBytes, diagnostics: [] }) } });
  let state = await save.compile('maya', { extensionId, hookId: TASK_HOOK, source: actual.source, draftVersion: 0 }, () => {});
  state = await save.proposeScenarios('maya', { extensionId, revisionId: state.draft.id, draftVersion: state.draftVersion, cases: actual.cases }, () => {});
  const input = { revisionId: state.draft.id, draftVersion: state.draftVersion };
  assert.equal((await call(extensionPath(db, 'approve'), { ...input, evidenceId: 'forged' })).statusCode, 404);
  const proofResponse = await call(extensionPath(db, 'simulate'), input);
  assert.equal(proofResponse.statusCode, 200); state = proofResponse.json();
  assert.equal(state.evidence.passed, true);
  const checked = (await call(extensionPath(db, `evidence/${state.evidence.id}`))).json();
  assert.equal(checked.reports.length, 6);
  assert.equal(checked.reports.find(row => row.id === 'missing-task').report.scenario.task.projectId, undefined, 'Unavailable reads remain inspectable without invented project data.');
  const activation = { ...input, generation: initial.selection.generation };
  const activatePath = extensionPath(db, 'activate');
  assert.equal((await call(activatePath, { ...activation, evidenceId: state.evidence.id })).statusCode, 409);
  assert.equal((await call(extensionPath(db, 'approve'), { ...input, evidenceId: state.evidence.id, passed: true })).statusCode, 400);
  state = (await call(extensionPath(db, 'approve'), { ...input, evidenceId: state.evidence.id })).json();
  assert.equal(state.approved, true);
  const approvedId = state.evidence.id;
  state = (await call(extensionPath(db, 'simulate'), input)).json();
  assert.notEqual(state.evidence.id, approvedId);
  assert.equal(state.approvedEvidenceId, approvedId);
  assert.equal((await call(extensionPath(db, `evidence/${approvedId}`))).json().id, approvedId);
  state = (await call(extensionPath(db, 'approve'), { ...input, evidenceId: state.evidence.id })).json();
  assert.equal(state.approvedEvidenceId, state.evidence.id);
  assert.equal(state.draft.id, activation.revisionId);
  assert.equal(state.draftVersion, activation.draftVersion);
  assert.equal(state.selection.generation, activation.generation);
  const selections = () => db.prepare('SELECT * FROM extension_selections ORDER BY owner_id, hook_id').all();
  const history = () => db.prepare('SELECT * FROM extension_history ORDER BY id').all();
  const approvals = () => db.prepare('SELECT * FROM extension_approvals ORDER BY owner_id, revision_id').all();
  const before = { selections: selections(), history: history(), approvals: approvals() };
  const native = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const approvedActivation = { ...activation, evidenceId: state.approvedEvidenceId };
  for (const bad of [activation, { ...activation, evidenceId: '../proof' }, { ...activation, evidenceId: 1 },
    { ...approvedActivation, owner: 'leo' }])
    assert.equal((await call(activatePath, bad)).statusCode, 400);
  assert.equal((await call(activatePath, approvedActivation, { origin: 'http://invalid.local' })).statusCode, 403);
  assert.equal((await call(activatePath, approvedActivation, { 'x-session-context': 'wrong' })).statusCode, 401);
  assert.equal((await call(activatePath, { ...activation, evidenceId: null })).statusCode, 409);
  assert.equal((await call(activatePath, { ...activation, evidenceId: approvedId })).statusCode, 409,
    'Replacing approval on the same revision conflicts with an activation of the previously displayed proof');
  assert.deepEqual({ selections: selections(), history: history(), approvals: approvals() }, before);
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY id').all(), native);
  const activated = await call(activatePath, approvedActivation);
  assert.equal(activated.statusCode, 200);
  assert.equal(activated.json().selection.revision.id, input.revisionId);
  assert.equal(activated.json().selection.approvedEvidenceId, state.approvedEvidenceId);
  assert.equal(activated.json().selection.generation, initial.selection.generation + 1);
  const historyAfter = history();
  assert.equal(historyAfter.length, before.history.length + 1);
  assert.deepEqual(historyAfter.slice(0, -1), before.history);
  const { owner_id, revision_id, generation, operation } = historyAfter.at(-1);
  assert.deepEqual({ owner_id, revision_id, generation, operation },
    { owner_id: 'maya', revision_id: activation.revisionId, generation: activation.generation + 1, operation: 'activate' });
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY id').all(), native, 'Activation never executes or replays a task.');
  assert.equal((await call(extensionPath(db, 'disable'), { generation: initial.selection.generation })).statusCode, 409);
  assert.equal((await call(extensionPath(db, 'history?before=-1'))).statusCode, 400);
  assert.equal((await call(extensionPath(db, 'history?owner=leo'))).statusCode, 400);
  const proofId = approvedId;
  await login('leo');
  assert.equal((await call(activatePath, approvedActivation)).statusCode, 404);
  assert.equal((await call(extensionPath(db, `evidence/${proofId}`))).statusCode, 404);
  assert.equal((await call(extensionPath(db, 'rollback'), { revisionId: input.revisionId, generation: 0 })).statusCode, 404);
  const leoCompiled = await save.compile('leo', { extensionId: extensionPath(db, '', 'leo').split('/').at(-1), hookId: TASK_HOOK, source: actual.source, draftVersion: 0 }, () => {});
  assert.equal(leoCompiled.selection.generation, 0);
  db.prepare('UPDATE extension_revisions SET identity=? WHERE id=?').run(JSON.stringify({ invalid: 'x'.repeat(263000) }), leoCompiled.draft.id);
  assert.equal((await call(extensionPath(db, '', 'leo'))).statusCode, 413, 'Oversized state is rejected rather than silently truncated');
  setAuth({});
  assert.equal((await call(extensionPath(db))).statusCode, 401);
});

