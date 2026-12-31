import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONFIGURED_REVIEW_PACKET_PIN, REVIEW_TEXT_PACKET_PIN } from '@keir/authoring/preparation-packet';
import { readAuthoringConfig, readSetupConfig, LEGACY_OPENAI_RESERVE_MICROS, REPRICED_OPENAI_RESERVE_MICROS } from '../src/authoring-config.mjs';
import { createAuthoringSettings } from '../src/authoring-settings.mjs';
import { createAuthoringProvider } from '../src/authoring-provider.mjs';
import { openData, resetData, taskService } from '../src/data.mjs';
import { PERSONAL_REVIEW_SAMPLE_PROJECT, PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT } from '../src/personal-review.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { openStudio, settled, studioInput, studioPath, textReply, until } from './fixtures/scoped-studio.mjs';
import { hiddenRankedFacts, rankedFacts, rankedReply, rankedRequest, rankedTitles, rankingCriteria } from './fixtures/ranked-review.mjs';

const config = (maxUsd = '2', key = 'synthetic-key') => readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
  KEIR_AI_MAX_USD: maxUsd, OPENAI_API_KEY: key });
const allowance = async call => (await call('/api/authoring/setup')).json().allowance;
function settingsLocation(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  for (const name of ['private', 'public']) mkdirSync(join(directory, name));
  return { directory, authoringSettingsFile: join(directory, 'private', 'ai-authoring.json'), staticRoot: join(directory, 'public') };
}
const createTeam = (db, name) => taskService(db).createProject('maya', { name, mode: 'TEAM' }).id;
async function createPersonal(call) {
  const response = await call('/api/shared-studio/new-personal', { operationId: randomUUID() });
  assert.equal(response.statusCode, 200, response.body);
  return `PERSONAL:${response.json().extensionId}`;
}
async function send(call, target, fields) {
  const response = await call(studioPath(target) + '/turn', studioInput(fields));
  assert.equal(response.statusCode, 200, response.body);
  return response.json().conversation;
}

for (const failure of ['malformed usage', 'lost reply', 'incomplete reply'])
test(`Personal and Team share one durable allowance and keep an unsettled hold (${failure})`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-allowance-')), path = join(directory, 'app.sqlite');
  const authoring = { config: config('0.6') };
  let db = openData(path), studio, call, sent = 0, failing = false;
  t.after(async () => { await studio?.app.close(); db?.close(); rmSync(directory, { recursive: true, force: true }); });
  authoring.fetchImpl = async () => {
    sent++;
    assert.ok(db.prepare('SELECT reserved_micros n FROM authoring_budget').get().n >= authoring.config.reserveMicros);
    if (failing && failure === 'lost reply') throw new Error('synthetic lost reply');
    if (failing && failure === 'incomplete reply') return Response.json({ status: 'incomplete', id: 'private-reply-canary', output: [],
      usage: { input_tokens: 100, output_tokens: 10 } });
    return textReply('Ready.', { input_tokens: 100, output_tokens: 10,
      input_tokens_details: { cached_tokens: failing ? 101 : 10, cache_write_tokens: 20 } });
  };
  const boot = async () => { studio = await openStudio(db, { authoring }); call = await studio.login('maya'); };
  const reopen = async () => { await studio.app.close(); studio = null; db.close(); db = openData(path); await boot(); };
  const team = `TEAM:${createTeam(db, 'Allowance team')}`;
  await boot();
  const personal = await createPersonal(call);
  for (const target of [personal, team]) { await send(call, target); await settled(call, studioPath(target), 'IDLE'); }
  assert.equal(sent, 2, 'The cap is smaller than two full holds, yet both turns finish.');
  const estimatedMicros = 2 * 312;
  assert.deepEqual(await allowance(call), { estimatedMicros, heldMicros: 0 });
  await reopen();
  assert.deepEqual(await allowance(call), { estimatedMicros, heldMicros: 0 });

  failing = true;
  await send(call, team, { expectedVersion: 1 });
  const stopped = await settled(call, studioPath(team), failure === 'malformed usage' ? 'IDLE' : 'BLOCKED');
  assert.equal(stopped.code, { 'malformed usage': null, 'lost reply': 'PROVIDER_UNAVAILABLE', 'incomplete reply': 'PROVIDER_REPLY_INCOMPLETE' }[failure]);
  assert.doesNotMatch(JSON.stringify([stopped, db.prepare('SELECT state,view FROM authoring_conversations').all()]), /private-reply-canary/);
  const last = db.prepare("SELECT outcome,estimated_micros FROM authoring_dispatches WHERE kind='provider' ORDER BY rowid DESC LIMIT 1").get();
  assert.deepEqual({ ...last }, { outcome: failure === 'malformed usage' ? 'SUCCESS' : 'UNKNOWN', estimated_micros: null });
  assert.deepEqual(await allowance(call), { estimatedMicros, heldMicros: authoring.config.reserveMicros });

  const other = `TEAM:${createTeam(db, 'No allowance left')}`;
  const blocked = await call(studioPath(other) + '/turn', studioInput());
  const outcome = blocked.statusCode === 200 ? (await settled(call, studioPath(other), 'BLOCKED')).code : blocked.json().code;
  assert.equal(outcome ?? 'SPEND_LIMIT', 'SPEND_LIMIT');
  assert.equal(sent, 3, 'An unsettled hold still blocks another paid request.');
  await studio.app.close(); studio = null; db.close(); db = null;
  await resetData(directory, true);
  db = openData(path); await boot();
  const afterReset = await allowance(call);
  assert.equal(afterReset.estimatedMicros, estimatedMicros, 'Deleting history cannot reclassify settled spend.');
  assert.ok(afterReset.heldMicros >= authoring.config.reserveMicros);
});

test('an older OpenAI hold keeps its surcharge, stays unmodified and still counts against new Sends', async t => {
  const db = openData(':memory:'), current = readSetupConfig({ provider: 'openai', model: 'gpt-5.6-terra', apiKey: 'synthetic-key', maxUsd: '0.706560' });
  // The retained row shape and amount from the first OpenAI price table.
  const team = createTeam(db, 'Earlier hold');
  db.prepare('INSERT INTO authoring_conversations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('earlier', 'maya', 'earlier-operation', 1, 'earlier-run', 'IDLE', 0,
    0, JSON.stringify({ definitionId: 'daymark.team-authoring/1', projectId: team }), '[]', '{}', 0);
  db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run('earlier', 'maya', 'earlier-operation', 'sha256:' + '0'.repeat(64), 'earlier-run', 1);
  db.prepare('INSERT INTO authoring_dispatches VALUES (?,?,?,?,?,?,?,NULL,NULL)').run('earlier', 'maya', 'earlier-run', 1, 'provider', null, LEGACY_OPENAI_RESERVE_MICROS);
  db.prepare('UPDATE authoring_budget SET reserved_micros=? WHERE id=1').run(LEGACY_OPENAI_RESERVE_MICROS);
  let sent = 0;
  const { app, login } = await openStudio(db, { authoring: { config: current, async fetchImpl() { sent++; return textReply(); } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya'), receipt = db.prepare('SELECT * FROM authoring_dispatches').all();
  assert.deepEqual(await allowance(call), { estimatedMicros: 0, heldMicros: REPRICED_OPENAI_RESERVE_MICROS });
  const response = await call(studioPath(`TEAM:${team}`) + '/turn', studioInput());
  if (response.statusCode === 200) assert.equal((await settled(call, studioPath(`TEAM:${team}`), 'BLOCKED')).code, 'SPEND_LIMIT');
  assert.equal(sent, 0, 'The raw old hold plus a new one fits; the corrected old hold does not.');
  assert.deepEqual(db.prepare('SELECT * FROM authoring_dispatches').all(), receipt);
});

test('only a proven local busy rejection releases a hold, never one replayed by fetch', async t => {
  const db = openData(':memory:'), target = `TEAM:${createTeam(db, 'Busy provider')}`;
  const configWithCap = config('0.5'), { status, provider, model, apiKey } = configWithCap;
  let fetched = 0, replayed;
  const studio = await openStudio(db, { authoring: { config: configWithCap, async fetchImpl() { fetched++; throw replayed; } } });
  t.after(async () => { await studio.app.close(); db.close(); });
  const call = await studio.login('maya');
  const blocked = Promise.withResolvers();
  const native = createAuthoringProvider({ status, provider, model, apiKey }, { fetchImpl: () => blocked.promise });
  const request = { input: 'Temporary slot holder', instructions: 'fixture', tools: [] };
  const slots = [native.complete(request), native.complete(request)];
  try {
    await assert.rejects(native.complete(request), error => {
      replayed = error;
      return error.code === 'AI_BUSY';
    });
    const fields = { operationId: randomUUID() };
    const turn = await send(call, target, fields);
    assert.equal((await settled(call, studioPath(target), 'BLOCKED')).code, 'AI_BUSY');
    assert.equal(fetched, 0);
    assert.deepEqual(await allowance(call), { estimatedMicros: 0, heldMicros: 0 });
    const dispatch = db.prepare('SELECT outcome,reserved_micros FROM authoring_dispatches WHERE run_id=?').get(turn.runId);
    assert.deepEqual({ ...dispatch }, { outcome: 'REJECTED', reserved_micros: configWithCap.reserveMicros });
    assert.equal((await send(call, target, fields)).runId, turn.runId);
    assert.equal(fetched, 0);
  } finally {
    blocked.resolve(textReply());
    await Promise.allSettled(slots);
  }
  const turn = await send(call, target, { expectedVersion: 1 });
  assert.equal((await settled(call, studioPath(target), 'BLOCKED')).code, 'PROVIDER_UNAVAILABLE');
  assert.equal(fetched, 1, 'The same cap admitted a real dispatch.');
  assert.deepEqual(await allowance(call), { estimatedMicros: 0, heldMicros: configWithCap.reserveMicros });
  assert.equal(db.prepare('SELECT outcome FROM authoring_dispatches WHERE run_id=?').get(turn.runId).outcome, 'UNKNOWN');
});

test('provider failures stay private and belong to the exact failed request', async t => {
  const db = openData(':memory:'), target = `TEAM:${createTeam(db, 'Diagnostics')}`, base = studioPath(target);
  let calls = 0;
  const settings = config('2', 'private-header-canary');
  const { app, login } = await openStudio(db, { authoring: { config: settings, async fetchImpl() {
    calls++;
    if (calls === 1) return new Response('private-response-canary', { status: 400, headers: { 'x-request-id': 'private-id-canary' } });
    if (calls === 2) throw new TypeError('private-transport-canary');
    return textReply();
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya');
  const run = async (discussion, expectedVersion, status) => {
    const response = await call(`${base}/turn?discussion=${discussion}`, studioInput({ expectedVersion }));
    assert.equal(response.statusCode, 200, response.body);
    const { id } = response.json().conversation, result = await settled(call, `${base}?discussion=${id}`, status);
    assert.doesNotMatch(JSON.stringify(result), /providerFailure|private-\w+-canary/);
    return result;
  };
  const saved = id => JSON.parse(db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(id).state);
  for (const diagnostic of [{ kind: 'HTTP', status: 400 }, { kind: 'TRANSPORT' }]) {
    const { id, runId, code, canConfirm } = await run('new', 0, 'BLOCKED');
    assert.deepEqual([code, canConfirm], ['PROVIDER_UNAVAILABLE', false]);
    assert.deepEqual(saved(id).providerFailure, { runId, ordinal: 1, ...diagnostic });
    assert.doesNotMatch(JSON.stringify(saved(id)), /private-\w+-canary/);
    assert.deepEqual(db.prepare('SELECT kind,outcome,estimated_micros e FROM authoring_dispatches WHERE run_id=?').all(runId).map(row => ({ ...row })),
      [{ kind: 'provider', outcome: 'UNKNOWN', e: null }]);
    if (diagnostic.kind === 'TRANSPORT') {
      assert.deepEqual(await allowance(call), { estimatedMicros: 0, heldMicros: 2 * settings.reserveMicros });
      assert.notEqual((await run(id, 1, 'IDLE')).runId, runId);
      assert.deepEqual(saved(id).providerFailure, { runId, ordinal: 1, ...diagnostic });
    }
  }
  assert.equal(calls, 3);
});

test('Studio sends explain-only without preparation and binds its options to replay', async t => {
  const db = openData(':memory:'), base = studioPath(`TEAM:${createTeam(db, 'Inspection')}`);
  const requests = [];
  const { app, login } = await openStudio(db, { authoring: { config: config(), async fetchImpl(_url, { body }) {
    requests.push(JSON.parse(body));
    return textReply('This discussion has no proposal in use.');
  } } });
  t.after(async () => { await app.close(); db.close(); });

  const maya = await login('maya'), path = `${base}/turn`;
  const input = studioInput({ explainOnly: true });
  assert.equal((await maya(path, { ...input, edit: { kind: 'draft', id: randomUUID() } })).statusCode, 400);
  assert.equal((await maya(path, { ...input, explainOnly: false, edit: { kind: 'live', id: randomUUID() } })).statusCode, 409);
  assert.equal((await login('leo').then(leo => leo(path, input))).statusCode, 404);
  assert.equal(requests.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM authoring_operations').get().n, 0);

  assert.equal((await maya(path, input)).statusCode, 200);
  const inspected = await settled(maya, base, 'IDLE');
  assert.equal(inspected.offer, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools.some(tool => tool.name === 'prepare_candidate'), false);
  const payload = JSON.parse(requests[0].input.find(message => message.role === 'user').content);
  assert.equal(payload.currentContext.explainOnly, true);
  assert.equal((await maya(path, input)).json().conversation.runId, inspected.runId);
  assert.equal((await maya(path, { ...input, explainOnly: false })).statusCode, 409);
  const ordinary = studioInput({ expectedVersion: inspected.version });
  assert.equal((await maya(path, ordinary)).statusCode, 200);
  const next = await settled(maya, base, 'IDLE');
  assert.equal((await maya(path, { ...ordinary, explainOnly: false })).json().conversation.runId, next.runId);
  assert.equal(requests.length, 2);
});

test('Studio checks and applies latest completions, and Tasks only opens displayed members', async t => {
  const nextRequest = 'Show my open tasks in High, Normal, then Low priority. Within each priority, put the earliest due date first and undated tasks last. Do not show completed tasks.';
  const latestRequest = 'Show the latest ten completed tasks in each Personal project. Sort by newest completion time first, then by title if the completion times tie. Don’t show open tasks.';
  const db = openData(':memory:'), tasks = taskService(db);
  const seeded = db.prepare('SELECT id FROM projects WHERE owner_id=?').get('maya');
  const work = tasks.createProject('maya', { name: 'Work' }).id;
  const home = tasks.createProject('maya', { name: 'Home' }).id;
  tasks.deleteProject('maya', seeded.id);
  const add = async (projectId, title, day, owner = 'maya') => {
    const { id } = await tasks.createTask(owner, { projectId, title }, { operationId: randomUUID() });
    if (day !== undefined) {
      await tasks.completeTask(owner, id);
      db.prepare('UPDATE tasks SET completed_at=? WHERE id=?').run(new Date(Date.UTC(2027, 0, day)).toISOString(), id);
    }
    return id;
  };
  const workIds = [];
  for (let day = 1; day <= 12; day++) workIds.push(await add(work, `Work ${day}`, day === 10 ? 11 : day));
  const homeIds = [];
  for (let day = 1; day <= 3; day++) homeIds.push(await add(home, `Home ${day}`, day));
  const openId = await add(home, 'Open task');
  let dispatches = 0;
  let ignoreExclusions = true;
  const { app, login } = await openStudio(db, { authoring: { config: config(), async fetchImpl(_url, { body }) {
    dispatches++;
    const request = JSON.parse(body);
    const { currentUserMessage, currentContext: { entries: [entry], base, snapshot, isolation, semantics } } =
      JSON.parse(request.input.find(message => message.role === 'user').content);
    const entrypoint = 'PersonalReview';
    assert.equal(isolation.collection.entrypoint, entrypoint);
    assert.match(isolation.facts.operations, /With view\.collection, every case must include collectionExpected and every action must use tasks\.reviewCollection/);
    assert.match(isolation.facts.operations, /Without view\.collection, use tasks\.review and omit collectionExpected/);
    const next = currentUserMessage === nextRequest;
    assert.match(semantics.limits.join(' '), /all requested collection sort keys tie, Daymark automatically uses ascending task ID/);
    assert.match(semantics.limits.join(' '), /Sort keys order tasks only within a section or project group\. Leave out a key already fixed there/);
    assert.match(semantics.limits.join(' '), /grouped by project uses exactly one section/);
    assert.match(semantics.limits.join(' '), /projects with matching tasks, by ascending project name, then ascending project ID/);
    assert.match(semantics.limits.join(' '), /check up to 250 available Personal tasks, including completed tasks/);
    assert.match(semantics.limits.join(' '), /Every completed task has a completion time\. Only open tasks lack one/);
    assert.match(isolation.facts.completionTime, /supply a completion time for every completed task\. Use null only for open tasks/);
    assert.match(semantics.fields['PersonalReview.params.excludedProjects'].means,
      /Make visibility use the editable exclusion list, even when it starts empty/);
    assert.match(isolation.facts.collection, /reversing that key alone changes the displayed order within one group or section/);
    assert.match(isolation.facts.collection, /only project groups with matches, by ascending group ID/);
    assert.match(isolation.facts.collection, /all sections in declared order, including empty sections/);
    const section = next ? { id: 'next', label: 'Next tasks' } : { id: 'done', label: 'Completed' };
    const visible = { visible: true, sectionId: section.id, reason: next ? 'Open task' : 'Completed task' };
    const hidden = { visible: false, sectionId: '', reason: '' };
    const action = (id, projectId, label, day) => ({ id, operation: 'tasks.reviewCollection', args: {
      projectId, status: day ? 'COMPLETED' : 'OPEN', tags: [], hasDueDate: false, priority: 'normal',
      collection: { group: { id: projectId, label }, keys: {
        priority: 1, title: id, dueAt: null, completedAt: day ? Date.UTC(2027, 0, day) : null,
      } },
    } });
    const dated = (id, priority, dueAt) => {
      const item = action(id, home, 'Home');
      item.args.priority = priority;
      item.args.hasDueDate = dueAt !== null;
      Object.assign(item.args.collection.keys, { priority: ['high', 'normal', 'low'].indexOf(priority), dueAt });
      return item;
    };
    const actions = next ? [dated('Normal', 'normal', 1), dated('Late', 'high', 3), dated('Undated', 'high', null),
      dated('B', 'high', 2), dated('A', 'high', 2), dated('Low', 'low', 1), action('Done', home, 'Home', 1)]
      : [...Array.from({ length: 12 }, (_, i) => action(`Work${i + 1}`, PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT, 'Work', i === 9 ? 11 : i + 1)),
      ...[1, 2, 3].map(day => action(`Home${day}`, PERSONAL_REVIEW_SAMPLE_PROJECT, 'Home', day)),
      action('Open', PERSONAL_REVIEW_SAMPLE_PROJECT, 'Home')];
    const model = entry.model.digest;
    const source = JSON.stringify({ language: 'keir/4', domain: { ...entry.domain, fingerprint: model }, entrypoint,
      name: next ? 'next-tasks' : 'latest-completions', params: { type: entry.params, defaults: { excludedProjects: [] } },
      steps: [...(ignoreExclusions ? [] : [{ id: 'included', let: { cel: '!(input.projectId in params.excludedProjects)' } }]),
        { id: 'shown', let: { cel: `input.status == "${next ? 'OPEN' : 'COMPLETED'}"${ignoreExclusions ? '' : ' && included'}` } }],
      return: { record: { visible: { cel: 'shown' }, sectionId: { cel: `shown ? "${section.id}" : ""` },
        reason: { cel: `shown ? "${visible.reason}" : ""` } } },
    });
    const candidate = { base, snapshot, programs: [{ model, entrypoint, source }],
      agreement: { outcomes: [currentUserMessage], exclusions: [next ? 'Hide completed tasks.' : 'Hide open tasks.'] },
      view: { entrypoint, sectionField: 'sectionId', sections: [section],
        collection: next ? { groupBy: null, limit: null,
          order: ['priority', 'dueAt'].map(field => ({ field, direction: 'asc', missing: 'last' })),
        } : { groupBy: 'project', order: [{ field: 'completedAt', direction: 'desc', missing: 'last' },
          { field: 'title', direction: 'asc', missing: 'last' }], limit: 10 } },
      cases: [{ id: 'Cutoff', initial: {}, actions,
        expected: actions.map(({ id }) => ({ step: id, facts: id === (next ? 'Done' : 'Open') ? hidden : visible })),
        collectionExpected: next ? { hidden: 1, belowCutoff: 0, groups: [
          { id: 'next', matched: 6, shown: ['A', 'B', 'Late', 'Undated', 'Normal', 'Low'] },
        ] } : { hidden: 1, belowCutoff: 2, groups: [
          { id: PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT, matched: 12,
            shown: ['Work12', 'Work10', 'Work11', 'Work9', 'Work8', 'Work7', 'Work6', 'Work5', 'Work4', 'Work3'] },
          { id: PERSONAL_REVIEW_SAMPLE_PROJECT, matched: 3, shown: ['Home3', 'Home2', 'Home1'] },
        ] } }],
    };
    if (!next) candidate.cases.push({
      id: 'NoMatchingProject', initial: {}, actions: [actions.at(-1)],
      expected: [{ step: 'Open', facts: hidden }],
      collectionExpected: { hidden: 1, belowCutoff: 0, groups: [] },
    });
    const wire = candidateArgs(candidate, requestTool(request));
    for (const example of wire.candidate.cases) for (const action of example.actions) {
      assert.equal(typeof action.facts, 'object');
      action.facts = { ...action.facts, clientRank: null };
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call',
      name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(wire) }] });
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const maya = await login('maya');
  const get = async (path, payload) => {
    const response = await maya(path, payload);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const unwired = await get('/api/shared-studio/new-personal', {
    operationId: randomUUID(), kind: 'personal-review', name: 'Unwired exclusions',
  });
  const unwiredPath = studioPath(`PERSONAL:${unwired.extensionId}`);
  await get(`${unwiredPath}/turn`, studioInput({ text: latestRequest }));
  const refused = await settled(maya, unwiredPath, 'BLOCKED');
  const { offerDiagnostic } = JSON.parse(db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(refused.id).state);
  assert.deepEqual(offerDiagnostic, { code: 'EXAMPLES_FAILED', path: '/cases' }, JSON.stringify(refused));
  assert.ok(!refused.offer);
  ignoreExclusions = false;

  const { extensionId } = await get('/api/shared-studio/new-personal', {
    operationId: randomUUID(), kind: 'personal-review', name: 'Latest completions',
  });
  const path = studioPath(`PERSONAL:${extensionId}`), review = `/api/personal-review/${extensionId}`;
  const before = db.prepare('SELECT * FROM tasks ORDER BY rowid').all();
  await get(`${path}/turn`, studioInput({ text: latestRequest }));
  const { runId, version, offer } = await settled(maya, path, 'AWAITING_USER');
  const query = new URLSearchParams({ runId, version, offerDigest: offer.digest });
  const preview = await get(`${path}/suggestion-preview?${query}`);
  assert.equal(preview.canApply, true, JSON.stringify(preview));
  const ids = result => result.sections.map(({ id, matched, tasks }) => [id, matched, tasks.map(task => task.id)]);
  const workOrder = [11, 9, 10, 8, 7, 6, 5, 4, 3, 2].map(index => workIds[index]);
  const expected = [[home, 3, homeIds.toReversed()], [work, 12, workOrder]];
  assert.deepEqual(ids(preview.results), expected);
  assert.deepEqual([preview.results.shown, preview.results.hidden, preview.results.belowCutoff], [13, 1, 2]);
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY rowid').all(), before);
  await get(`${path}/apply-suggestion`, { token: preview.token, operationId: randomUUID(),
    runId, expectedVersion: version, offerDigest: offer.digest });
  const { versions: [{ id, kind }] } = await get(review);
  assert.equal(kind, 'live');
  const { sourceBundle, artifacts } = await get(`/api/extensions/${extensionId}/revisions/${id}`);
  assert.equal(sourceBundle.preparation, CONFIGURED_REVIEW_PACKET_PIN);
  const live = `${review}/revisions/${id}`;
  assert.deepEqual(ids(await get(live)), expected);
  assert.equal((await get(`${live}/tasks/${workIds[2]}`)).id, workIds[2]);
  for (const taskId of [...workIds.slice(0, 2), openId]) {
    assert.equal((await maya(`${live}/tasks/${taskId}`)).statusCode, 404);
  }
  const settings = await get(`${review}/settings`);
  const changed = await get(`${review}/settings-preview`, { revisionId: id, draftVersion: settings.draftVersion,
    generation: settings.generation, excludedProjects: [home] });
  assert.equal(changed.canApply, true, JSON.stringify(changed));
  assert.deepEqual(ids(changed.results), expected.filter(([project]) => project === work));
  assert.deepEqual([changed.collectionChanges.newlyHidden, changed.collectionChanges.unchanged], [3, 10]);
  const decision = { token: changed.token, operationId: randomUUID() };
  const revisions = () => db.prepare('SELECT count(*) AS count FROM extension_revisions').get().count;
  const beforeSave = revisions();
  const [firstSave, duplicateSave, wrongToken] = await Promise.all([
    get(`${review}/settings-save`, decision),
    get(`${review}/settings-save`, decision),
    maya(`${review}/settings-save`, { ...decision, token: randomUUID() }),
  ]);
  assert.equal(wrongToken.statusCode, 409);
  assert.deepEqual(duplicateSave, firstSave);
  assert.equal(revisions(), beforeSave + 1);
  const { versions: saved } = await get(review);
  const draftId = saved.find(item => item.kind === 'draft').id;
  const draft = await get(`/api/extensions/${extensionId}/revisions/${draftId}`);
  assert.deepEqual(draft.artifacts, artifacts);
  assert.equal(draft.sourceBundle.preparation, CONFIGURED_REVIEW_PACKET_PIN);
  assert.ok(draft.sourceBundle.cases.some(scenario => scenario.actions.some(action =>
    action.args.projectId === home && scenario.expected.some(row => row.step === action.id && row.facts.visible === false))));
  const comparison = await get(`${review}/compare/${id}/${draftId}`);
  assert.deepEqual([comparison.counts.newlyHidden, comparison.counts.reordered, comparison.counts.unchanged], [3, 0, 13]);
  async function expireOnSnapshotRead(readNumber, operation) {
    let now = performance.now(), reads = 0;
    const prepare = db.prepare.bind(db);
    const clock = t.mock.method(performance, 'now', () => now);
    const statements = t.mock.method(db, 'prepare', sql => {
      if (sql.includes('FROM tasks JOIN projects ON projects.id=tasks.project_id') && ++reads === readNumber) now += 1000;
      return prepare(sql);
    });
    try {
      const result = await operation();
      assert.ok(reads >= readNumber, `Only ${reads} native snapshot reads`);
      return result;
    } finally {
      statements.mock.restore();
      clock.mock.restore();
    }
  }
  // Initial capture, two projection fences, then the final paired freshness check.
  const expiredComparison = await expireOnSnapshotRead(4, () => get(`${review}/compare/${id}/${draftId}`));
  assert.equal(expiredComparison.truncated, true);
  assert.deepEqual(expiredComparison.rows, []);
  assert.ok(Object.values(expiredComparison.counts).every(count => count === 0));
  const newest = await add(work, 'Late winner', 13);
  assert.equal((await maya(`${live}/tasks/${workIds[2]}`)).statusCode, 404);
  assert.equal((await get(`${live}/tasks/${newest}`)).id, newest);
  const newProject = tasks.createProject('maya', { name: 'New project' }).id;
  const newCompletion = await add(newProject, 'New project completion', 14);
  const foreignProject = tasks.createProject('leo', { name: 'Foreign project' }).id;
  const foreign = await add(foreignProject, 'Newest foreign completion', 15, 'leo');
  assert.equal((await maya(`${live}/tasks/${foreign}`)).statusCode, 404);

  const addOpen = async (title, priority, dueAt) => (await tasks.createTask('maya', {
    projectId: work, title, priority, ...(dueAt && { dueAt }),
  }, { operationId: randomUUID() })).id;
  const early = '2027-01-01T00:00:00.000Z', later = '2027-01-02T00:00:00.000Z';
  const low = await addOpen('Low', 'low', early), normal = await addOpen('Normal', 'normal', early);
  const highLate = await addOpen('High late', 'high', later), highNoDate = await addOpen('High undated', 'high');
  const highTied = [await addOpen('High A', 'high', early), await addOpen('High B', 'high', early)].sort();
  const { extensionId: nextId } = await get('/api/shared-studio/new-personal', {
    operationId: randomUUID(), kind: 'personal-review', name: 'Next tasks',
  });
  const nextPath = studioPath(`PERSONAL:${nextId}`);
  await get(`${nextPath}/turn`, studioInput({ text: nextRequest }));
  const nextOffer = await settled(maya, nextPath, 'AWAITING_USER');
  const nextQuery = new URLSearchParams({
    runId: nextOffer.runId, version: nextOffer.version, offerDigest: nextOffer.offer.digest,
  });
  const beforeSuggestion = revisions();
  const nextPreview = await get(`${nextPath}/suggestion-preview?${nextQuery}`);
  assert.equal(nextPreview.canApply, true, JSON.stringify(nextPreview));
  assert.deepEqual(ids(nextPreview.results), [['next', 7, [...highTied, highLate, highNoDate, normal, openId, low]]]);
  const expiredSuggestion = await expireOnSnapshotRead(4, () => get(`${nextPath}/apply-suggestion`, {
    token: nextPreview.token, operationId: randomUUID(),
    runId: nextOffer.runId, expectedVersion: nextOffer.version, offerDigest: nextOffer.offer.digest,
  }));
  assert.equal(expiredSuggestion.closedDecision?.reason, 'CHECK_OUTDATED', JSON.stringify(expiredSuggestion));
  assert.equal(revisions(), beforeSuggestion);
  const nextReady = await get(`${nextPath}/suggestion-preview?${nextQuery}`);
  await get(`${nextPath}/apply-suggestion`, { token: nextReady.token, operationId: randomUUID(),
    runId: nextOffer.runId, expectedVersion: nextOffer.version, offerDigest: nextOffer.offer.digest });
  const nextReview = `/api/personal-review/${nextId}`;
  const nextLive = (await get(nextReview)).versions.find(item => item.kind === 'live');
  assert.deepEqual(ids(await get(`${nextReview}/revisions/${nextLive.id}`)), ids(nextPreview.results));
  const finalGroups = expected.map(([project, count, ordered]) =>
    project === work ? [work, count + 1, [newest, ...ordered.slice(0, 9)]] : [project, count, ordered]);
  finalGroups.splice(1, 0, [newProject, 1, [newCompletion]]);
  assert.deepEqual(ids(await get(live)), finalGroups);
  const cutoffIds = workIds.slice(0, 3).sort();
  const beforeCutoffPreview = revisions();
  const workSettings = await get(`${review}/settings`);
  const workInput = {
    revisionId: id, draftVersion: workSettings.draftVersion, generation: workSettings.generation, excludedProjects: [work],
  };
  // The fifth read is the final host check after both projections have finished.
  const expiredPreview = await expireOnSnapshotRead(5, () => get(`${review}/settings-preview`, workInput));
  assert.equal(expiredPreview.results.truncated, true);
  assert.equal(expiredPreview.eligible, false);
  assert.equal(expiredPreview.canApply, false);
  assert.equal(expiredPreview.token, undefined);
  assert.equal(expiredPreview.collectionChanges, undefined);
  assert.deepEqual(expiredPreview.visibilityChanges, []);
  const workExclusion = await get(`${review}/settings-preview`, workInput);
  assert.equal(workExclusion.canApply, true);
  assert.equal(workExclusion.collectionChanges.noLongerMatches, cutoffIds.length);
  assert.equal(workExclusion.collectionChanges.newlyMatchedBelowCutoff, 0);
  assert.equal(revisions(), beforeCutoffPreview);
  const expiredDecision = await expireOnSnapshotRead(6, () => get(`${review}/settings-apply`, {
    token: workExclusion.token, operationId: randomUUID(),
  }));
  assert.deepEqual([expiredDecision.status, expiredDecision.reason], ['CLOSED', 'CHECK_OUTDATED']);
  assert.equal(revisions(), beforeCutoffPreview);
  assert.deepEqual(ids(await get(live)), finalGroups);
  const ready = await get(`${review}/settings-preview`, workInput);
  const excluded = await get(`${review}/settings-apply`, { token: ready.token, operationId: randomUUID() });
  const excludedSettings = await get(`${review}/settings`);
  const includedInput = { revisionId: excluded.revisionId, draftVersion: excludedSettings.draftVersion,
    generation: excludedSettings.generation, excludedProjects: [] };
  let included = await get(`${review}/settings-preview`, includedInput);
  if (included.status === 'QUESTIONS') {
    assert.equal(included.questions.length, 1);
    const [{ caseId, step, task }] = included.questions;
    assert.equal(task.project, 'Work');
    assert.equal(task.status, 'COMPLETED');
    included = await get(`${review}/settings-preview`, { ...includedInput,
      expectations: [{ caseId, step, facts: { visible: true, sectionId: 'done', reason: 'Completed task' } }],
    });
  }
  assert.equal(included.canApply, true, JSON.stringify(included));
  assert.equal(included.collectionChanges.newlyMatchedBelowCutoff, cutoffIds.length);
  assert.equal(included.collectionChanges.noLongerMatches, 0);
  assert.deepEqual(ids(included.results), finalGroups);
  const includedDraft = await get(`${review}/settings-save`, { token: included.token, operationId: randomUUID() });
  const cutoffComparison = await get(`${review}/compare/${excluded.revisionId}/${includedDraft.revisionId}`);
  assert.equal(cutoffComparison.truncated, false);
  assert.equal(cutoffComparison.counts.newlyMatchedBelowCutoff, cutoffIds.length);
  assert.deepEqual(cutoffComparison.rows.filter(row => row.change === 'newlyMatchedBelowCutoff')
    .map(row => [row.id, row.live.state, row.draft.state]).sort(), cutoffIds.map(id => [id, 'HIDDEN', 'BELOW_CUTOFF']));
  const beforeRestore = await get(`${review}/settings`);
  await get(`${review}/restore`, { revisionId: id, draftVersion: beforeRestore.draftVersion, generation: beforeRestore.generation });
  assert.deepEqual(ids(await get(live)), finalGroups);
  db.prepare(`WITH RECURSIVE fillers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM fillers WHERE n<250)
    INSERT INTO tasks(id,owner_id,project_id,title,notes,status,created_at,updated_at,completed_at)
    SELECT lower(hex(randomblob(16))),owner_id,project_id,'Filed task','',status,'2099-01-01T00:00:00.000Z',updated_at,completed_at
    FROM tasks,fillers WHERE id=?`).run(newCompletion);
  const capped = await get(`${nextReview}/revisions/${nextLive.id}`);
  assert.equal(capped.scanLimit, 250);
  assert.equal(capped.truncated, true);
  assert.equal(capped.belowCutoff, 0);
  assert.equal((await maya(`${live}/tasks/${newCompletion}`)).statusCode, 503);
  assert.equal(dispatches, 3);
});

test('Studio ranks checked title matches and saves new terms and match mode without AI', async t => {
  const db = openData(':memory:'), tasks = taskService(db);
  const projectId = tasks.createProject('maya', { name: 'Client work' }).id;
  for (const { id } of db.prepare("SELECT id FROM projects WHERE owner_id=? AND mode='PERSONAL' AND id<>?").all('maya', projectId))
    tasks.deleteProject('maya', id);
  for (const [, title] of rankedTitles) await tasks.createTask('maya', { projectId, title }, { operationId: randomUUID() });
  const criteria = rankingCriteria;
  const privateTerm = 'privatesubstringfixture\nlocal';
  let calls = 0;
  const { app, login } = await openStudio(db, { authoring: { config: config(), async fetchImpl(_url, { body }) {
    const request = JSON.parse(body);
    const { currentContext, currentUserMessage } = JSON.parse(request.input.find(message => message.role === 'user').content);
    calls++;
    if (currentUserMessage === 'Is this exact view in use?') {
      assert.ok(currentContext.editSource);
      assert.ok(!Object.hasOwn(currentContext.editSource.params, 'terms'));
      assert.match(currentContext.editSource.searchTermsNote, /defaults may be out of date/);
      assert.ok(!body.includes('privatesubstringfixture'));
      return textReply('This is the saved view in use.');
    }
    if (calls !== 1) return textReply('The example could not be checked.');
    return rankedReply(request, currentContext);
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const maya = await login('maya');
  const request = async (path, payload) => {
    const response = await maya(path, payload);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const { extensionId } = await request('/api/shared-studio/new-personal', {
    operationId: randomUUID(), kind: 'personal-review', name: 'Client work first',
  });
  const path = studioPath(`PERSONAL:${extensionId}`), review = `/api/personal-review/${extensionId}`;
  await request(`${path}/turn`, studioInput({ text: rankedRequest }));
  const conversation = await until(async () => {
    const { conversation } = await request(path);
    if (conversation.status !== 'RUNNING') return conversation;
  });
  const { runId, version, offer } = conversation;
  assert.ok(offer, JSON.stringify(JSON.parse(db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(conversation.id).state).offerDiagnostic));
  const preview = await request(`${path}/suggestion-preview?${new URLSearchParams({ runId, version, offerDigest: offer.digest })}`);
  const titles = result => result.sections.flatMap(({ tasks }) => tasks.map(({ title }) => title));
  assert.deepEqual(titles(preview.results), ['Send proposal', 'Write renewal', 'Buy supplies', 'Review proposals', 'Sign contract']);
  await request(`${path}/apply-suggestion`, { token: preview.token, operationId: randomUUID(),
    runId, expectedVersion: version, offerDigest: offer.digest });
  const { versions: [{ id }] } = await request(review);
  const revision = id => request(`/api/extensions/${extensionId}/revisions/${id}`);
  const live = await revision(id);
  const approval = id => db.prepare('SELECT * FROM extension_approvals WHERE revision_id=?').get(id);
  const originalApproval = approval(id);
  assert.equal(live.sourceBundle.preparation, REVIEW_TEXT_PACKET_PIN);
  const settings = await request(`${review}/settings`);
  assert.deepEqual(settings.criteria, criteria);
  const input = { revisionId: id, draftVersion: settings.draftVersion, generation: settings.generation, excludedProjects: [],
    criteria: { ...criteria, terms: [...criteria.terms, 'contract'] } };
  assert.equal((await maya(`${review}/settings-preview`, { ...input, criteria: { ...criteria, terms: ['two words'] } })).statusCode, 400);
  const change = async matching => {
    const { questions } = await request(`${review}/settings-preview`, input);
    const expectations = questions.map(({ caseId, step }) => ({ caseId, step,
      facts: step === 'Done' ? hiddenRankedFacts : rankedFacts(matching.has(step) ? '0' : '1') }));
    return request(`${review}/settings-preview`, { ...input, expectations });
  };
  const wrong = await change(new Set(['Proposal', 'Renewal']));
  assert.equal(wrong.eligible, false);
  const checked = await change(new Set(['Proposal', 'Renewal', 'Contract']));
  assert.equal(checked.canApply, true, JSON.stringify(checked));
  assert.deepEqual(titles(checked.results), ['Send proposal', 'Sign contract', 'Write renewal', 'Buy supplies', 'Review proposals']);
  const saved = await request(`${review}/settings-apply`, { token: checked.token, operationId: randomUUID() });
  assert.deepEqual((await revision(saved.revisionId)).artifacts, live.artifacts);
  const next = await request(`${review}/settings`);
  Object.assign(input, { revisionId: saved.revisionId, draftVersion: next.draftVersion, generation: next.generation,
    criteria: { ...input.criteria, terms: [...input.criteria.terms, privateTerm], mode: 'SUBSTRING' } });
  const substring = await change(new Set(['Plural', 'Proposal', 'Renewal', 'Contract']));
  assert.deepEqual(titles(substring.results), ['Review proposals', 'Send proposal', 'Sign contract', 'Write renewal', 'Buy supplies']);
  const switched = await request(`${review}/settings-apply`, { token: substring.token, operationId: randomUUID() });
  assert.deepEqual((await revision(switched.revisionId)).artifacts, live.artifacts);
  assert.notEqual(approval(switched.revisionId).evidence_id, originalApproval.evidence_id);
  assert.deepEqual(titles(await request(`${review}/revisions/${switched.revisionId}`)), titles(substring.results));
  const after = await request(`${review}/settings`);
  assert.deepEqual(after.criteria.terms, [...criteria.terms, 'contract', privateTerm]);
  assert.equal(calls, 1);
  const current = await request(path);
  await request(`${path}/turn`, studioInput({ text: 'Is this exact view in use?',
    expectedVersion: current.conversation.version, expectedDraftVersion: after.draftVersion,
    shown: { kind: 'live', id: switched.revisionId } }));
  await settled(maya, path, 'IDLE');
  await request(`${review}/restore`, { revisionId: id, draftVersion: after.draftVersion, generation: after.generation });
  assert.deepEqual(approval(id), originalApproval);
  assert.deepEqual(titles(await request(`${review}/revisions/${id}`)), titles(preview.results));
  const oversize = await tasks.createTask('maya', { projectId, title: 'proposal ' + '測'.repeat(100) }, { operationId: randomUUID() });
  const incomplete = await request(`${review}/revisions/${id}`);
  assert.equal(incomplete.failed, 1);
  assert.equal(incomplete.truncated, true);
  assert.equal((await maya(`${review}/revisions/${id}/tasks/${oversize.id}`)).statusCode, 503);
  assert.equal(calls, 2);
});

test('Personal Task view inspection names the authorized view and keeps the exact proposal', async t => {
  const db = openData(':memory:'), requests = [];
  const name = 'Due date check', sibling = 'Weekly review', foreign = 'Another account’s view';
  const proposalText = 'Show open tasks with no due date in Needs a date, with reason No due date.';
  const explanation = `${name} would show open tasks without a due date. It has not changed any Tasks.`;
  const legacyText = 'It would create a Weekly review section called **Needs a date**. No Tasks have changed.';
  const providerText = 'This view would get a section called **Needs a date**. No Tasks have changed.';
  const inspect = studioInput({ text: 'What will this do, and has it changed my Tasks yet?', explainOnly: true });
  const { app, login } = await openStudio(db, { authoring: { config: config(), async fetchImpl(_url, { body }) {
    const request = JSON.parse(body);
    requests.push(request);
    const { currentContext, currentUserMessage } = JSON.parse(request.input.find(message => message.role === 'user').content);
    const prepare = requestTool(request);
    if (!prepare) return textReply(currentUserMessage === inspect.text ? legacyText : explanation);
    const { entries: [{ domain, model, params }], base, snapshot } = currentContext;
    const entrypoint = 'PersonalReview';
    const source = JSON.stringify({ language: 'keir/4', domain: { ...domain, fingerprint: model.digest },
      entrypoint, name: 'needs-date', steps: [{ id: 'show', let: { cel: 'input.status == "OPEN" && !input.hasDueDate' } }],
      return: { record: { visible: { cel: 'show' }, sectionId: { cel: 'show ? "needs-date" : ""' }, reason: { cel: 'show ? "No due date" : ""' } } },
      params: { type: params, defaults: { excludedProjects: [] } } });
    const cases = [['Undated', 'OPEN', false, true], ['Dated', 'OPEN', true, false], ['Completed', 'COMPLETED', false, false]]
      .map(([id, status, hasDueDate, visible]) => ({ id, initial: {}, actions: [{ id: 'Review', operation: 'tasks.review',
        args: { projectId: 'example-personal-project', status, hasDueDate, tags: [], priority: 'normal' } }],
        expected: [{ step: 'Review', facts: { visible, sectionId: visible ? 'needs-date' : '', reason: visible ? 'No due date' : '' } }] }));
    const candidate = { base, snapshot, programs: [{ model: model.digest, entrypoint, source }], cases,
      view: { entrypoint, sectionField: 'sectionId', sections: [{ id: 'needs-date', label: 'Needs a date' }] },
      agreement: { outcomes: [proposalText], exclusions: ['Dated and completed tasks are hidden.'] } };
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call',
      name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(candidateArgs(candidate, prepare)) }] });
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const maya = await login('maya'), leo = await login('leo');
  const create = async (call, name) => {
    const response = await call('/api/shared-studio/new-personal', { operationId: randomUUID(), kind: 'personal-review', name });
    assert.equal(response.statusCode, 200, response.body);
    return studioPath(`PERSONAL:${response.json().extensionId}`);
  };
  const base = await create(maya, name);
  const weekly = await create(maya, sibling);
  await create(leo, foreign);
  assert.equal((await leo(`${base}/turn`, inspect)).statusCode, 404);
  const readDomain = () => ['tasks', 'task_events', 'extensions', 'extension_revisions', 'extension_revision_links',
    'extension_evidence', 'extension_approvals', 'personal_review_selections'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const domainBefore = readDomain();
  assert.equal((await maya(`${base}/turn`, studioInput({ text: proposalText }))).statusCode, 200);
  const prepared = await settled(maya, base, 'AWAITING_USER');
  assert.ok(prepared.offer?.digest);
  const savedOffer = () => db.prepare("SELECT payload FROM authoring_messages WHERE json_type(payload, '$.offer')='object'").all();
  const [original] = savedOffer();
  assert.ok(original);
  // The original authenticated meaning and stored rule wording stay readable under the display change.
  const { source } = JSON.parse(original.payload).offer;
   assert.equal(source.semantics.version, 3);
   assert.match(source.semantics.digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(source.review.rules[0].event, 'Show tasks in Weekly review');
  assert.deepEqual((await maya(base)).json().conversation.offer, prepared.offer);
  assert.equal((await maya(base)).json().conversation.canConfirm, true);
  assert.equal((await maya(`${base}/turn`, { ...inspect, expectedVersion: prepared.version })).statusCode, 200);
  const inspected = await settled(maya, base, 'AWAITING_USER');
  assert.equal(inspected.messages.at(-1).text, legacyText);
  assert.equal(inspected.canConfirm, true);
  assert.deepEqual(inspected.offer, { ...prepared.offer, retained: true });
  assert.deepEqual(savedOffer(), [original]);
  assert.deepEqual(readDomain(), domainBefore);
  assert.equal(requests.length, 2);
  assert.equal(requestTool(requests[1]), undefined);
  assert.deepEqual(db.prepare('SELECT kind FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(inspected.runId)
    .map(({ kind }) => kind), ['provider']);
  for (const request of requests) {
    const { currentContext } = JSON.parse(request.input.find(message => message.role === 'user').content);
    assert.deepEqual(currentContext.taskView, { name });
    assert.equal(currentContext.semantics.events.PersonalReview.label, 'Show tasks in a Task view');
    assert.ok(!request.instructions.includes(name));
    assert.ok(!JSON.stringify(request).includes(sibling) && !JSON.stringify(request).includes(foreign));
  }
  assert.equal((await maya(base)).json().review.name, name);
  assert.equal(inspected.offer.miniApp.review.rules[0].event, 'Show tasks in a Task view');

  const followUp = studioInput({ text: 'Does this change Weekly review?', explainOnly: true, expectedVersion: inspected.version });
  assert.equal((await maya(`${base}/turn`, followUp)).statusCode, 200);
  const followed = await settled(maya, base, 'AWAITING_USER');
  const requestData = request => JSON.parse(request.input.find(message => message.role === 'user').content);
  const { transcript, currentContext, currentUserMessage } = requestData(requests[2]);
  assert.equal(currentUserMessage, followUp.text);
  assert.deepEqual(currentContext.taskView, { name });
  assert.deepEqual(transcript.messages.slice(-3), [
    { role: 'user', text: inspect.text }, { role: 'assistant', text: providerText }, { role: 'user', text: followUp.text },
  ]);
  assert.ok(!requestTool(requests[2]));
  assert.equal(followed.messages.at(-1).text, explanation);
  assert.ok(followed.messages.some(({ text }) => text === legacyText), 'Studio still shows the captured reply verbatim.');
  assert.deepEqual(followed.offer, inspected.offer);
  assert.deepEqual(savedOffer(), [original]);
  assert.deepEqual(readDomain(), domainBefore);

  assert.equal((await maya(`${weekly}/turn`, { ...inspect, operationId: randomUUID() })).statusCode, 200);
  const weeklyInspected = await settled(maya, weekly, 'IDLE');
  assert.equal((await maya(`${weekly}/turn`, { ...followUp, operationId: randomUUID(), expectedVersion: weeklyInspected.version })).statusCode, 200);
  await settled(maya, weekly, 'IDLE');
  const weeklyRequest = requestData(requests[4]);
  assert.deepEqual(weeklyRequest.currentContext.taskView, { name: sibling });
  assert.deepEqual(weeklyRequest.transcript.messages, [
    { role: 'user', text: inspect.text }, { role: 'assistant', text: legacyText }, { role: 'user', text: followUp.text },
  ]);

  const fresh = await login('maya');
  const reopened = (await fresh(base)).json().conversation;
  assert.equal(reopened.canConfirm, false);
  assert.equal(reopened.unsavedHistoryOffer.id, followed.offer.messageId);
  assert.ok(reopened.messages.some(({ text }) => text === legacyText));
  const confirm = { runId: followed.runId, expectedVersion: followed.version, offerDigest: followed.offer.digest };
  assert.equal((await fresh(`${base}/confirm`, confirm)).statusCode, 409);
  assert.deepEqual(savedOffer(), [original]);
  assert.deepEqual(readDomain(), domainBefore);
  assert.equal(requests.length, 5);
});

test('a late reply cannot survive Stop, a new session or lost Team access', async t => {
  const db = openData(':memory:'), id = createTeam(db, 'Launch'), other = createTeam(db, 'Other');
  for (const project of [id, other]) teamProjectService(db).addMember('maya', project, { userId: 'leo' });
  const gates = [];
  const { app, login } = await openStudio(db, { authoring: { config: config('5'), fetchImpl: () => new Promise(resolve => gates.push(resolve)) } });
  t.after(async () => { for (const release of gates) release(textReply()); await app.close(); db.close(); });
  let maya = await login('maya');
  const leo = await login('leo'), base = studioPath(`TEAM:${id}`), foreign = studioPath(`TEAM:${other}`);
  assert.equal((await leo(base)).statusCode, 403);
  const input = studioInput(), first = await maya(base + '/turn', input);
  assert.equal(first.statusCode, 200, first.body);
  const { runId, version, status } = first.json().conversation;
  assert.equal(status, 'RUNNING');
  await until(() => gates[0]);
  const stop = { runId, expectedVersion: version };
  assert.equal((await maya(foreign + '/cancel', stop)).statusCode, 409);
  assert.equal((await leo(base + '/cancel', stop)).statusCode, 403);
  assert.equal((await maya(base + '/turn', input)).json().conversation.runId, runId, 'An exact repeat reads the same run.');
  assert.equal((await maya(base + '/cancel', stop)).statusCode, 200);
  gates[0](textReply('Late cancelled reply'));
  await settled(maya, base, 'CANCELLED');
  const row = expected => until(() => db.prepare('SELECT status FROM authoring_conversations WHERE run_id=?').get(expected.runId)?.status === expected.status);
  let next = await send(maya, `TEAM:${id}`, { expectedVersion: 1 });
  await until(() => gates[1]);
  maya = await login('maya', maya.headers);
  gates[1](textReply('Late old-session reply'));
  await row({ runId: next.runId, status: 'CANCELLED' });
  next = await send(maya, `TEAM:${id}`, { expectedVersion: 2 });
  await until(() => gates[2]);
  db.prepare("UPDATE project_members SET role='MEMBER' WHERE project_id=? AND user_id='maya'").run(id);
  gates[2](textReply('Late unauthorized reply'));
  await row({ runId: next.runId, status: 'BLOCKED' });
  assert.equal(db.prepare("SELECT count(*) n FROM authoring_messages WHERE payload LIKE '%Late %'").get().n, 0);
  assert.equal((await maya(base)).statusCode, 403);
  assert.equal(db.prepare('SELECT count(*) n FROM team_revisions').get().n, 0);
  assert.equal(gates.length, 3);
});

test('active authoring blocks deletion of its item and changes to AI settings until it settles', async t => {
  const { directory, ...location } = settingsLocation('daymark-active-'), file = location.authoringSettingsFile;
  const db = openData(':memory:');
  let release, sent = 0;
  const { app, login } = await openStudio(db, { ...location,
    authoring: { config: config('5'), fetchImpl() { sent++; return new Promise(resolve => { release = resolve; }); } } });
  t.after(async () => { release?.(textReply()); await app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const call = await login('maya'), target = await createPersonal(call), idle = await createPersonal(call);
  const remove = async key => {
    const url = `/api/extensions/${key.slice('PERSONAL:'.length)}`, state = (await call(url)).json();
    return call(url + '/delete', { expectedName: state.extension.name, draftVersion: state.draftVersion, generation: state.selection.generation });
  };
  const run = await send(call, target);
  await until(() => release);
  assert.equal((await remove(target)).json().code, 'CUSTOMIZATION_BUSY');
  assert.equal((await remove(idle)).statusCode, 200, 'Other items are unaffected.');
  const setup = { provider: 'openai', model: 'gpt-5.6-terra', apiKey: 'replacement-key', maxUsd: '3' };
  assert.equal((await call('/api/authoring/setup', setup)).json().code, 'AI_BUSY');
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  assert.equal((await call(studioPath(target) + '/cancel', { runId: run.runId, expectedVersion: run.version })).statusCode, 200);
  assert.equal((await remove(target)).json().code, 'CUSTOMIZATION_BUSY', 'Stop alone does not settle the request.');
  release(textReply('Late reply'));
  await settled(call, studioPath(target), 'CANCELLED');
  const held = db.prepare('SELECT reserved_micros n FROM authoring_budget').get().n;
  assert.ok(held > 0);
  const saved = await call('/api/authoring/setup', setup);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(createAuthoringSettings({ file }).config.status, 'ready');
  assert.equal(db.prepare('SELECT reserved_micros n FROM authoring_budget').get().n, held, 'New settings never refund a hold.');
  assert.equal((await remove(target)).statusCode, 200);
  assert.equal(sent, 1);
});

test('a saved key is used by the next Send without a restart', async t => {
  const { directory, ...location } = settingsLocation('daymark-key-'), db = openData(':memory:'), keys = [];
  const { app, login } = await openStudio(db, { ...location,
    authoring: { config: readAuthoringConfig({}), async fetchImpl(_url, { headers }) { keys.push(headers.authorization ?? headers.Authorization); return textReply(); } } });
  t.after(async () => { await app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const call = await login('maya'), target = await createPersonal(call);
  assert.equal((await call(studioPath(target) + '/turn', studioInput())).statusCode, 503);
  assert.equal((await call('/api/authoring/setup', { provider: 'openai', model: 'gpt-5.6-terra', apiKey: 'new-synthetic-key', maxUsd: '2' })).statusCode, 200);
  assert.deepEqual(keys, [], 'Saving settings contacts no provider.');
  await send(call, target);
  await settled(call, studioPath(target), 'IDLE');
  assert.deepEqual(keys, ['Bearer new-synthetic-key']);
});
