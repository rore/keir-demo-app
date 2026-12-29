import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { openData, taskService } from '../src/data.mjs';
import { openStudio, preparingPacket, settled, studioInput, studioPath, textReply } from './fixtures/scoped-studio.mjs';
import { followUpCandidate } from './fixtures/shared-studio-host.mjs';

// Confirm commits three times: the admission, the saved draft, then the checked result.
// Each test stops the app's work at one of those commits. The compiler, checks and database are real.
const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'synthetic' });
const context = body => JSON.parse(JSON.parse(body).input.find(item => item.role === 'user').content);
const prepare = (user, title, change = candidate => candidate) => Response.json({ status: 'completed',
  usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
    name: 'prepare_candidate', arguments: JSON.stringify({ candidate: JSON.stringify(change(followUpCandidate(user.currentContext, title))) }) }] });
const authoring = { config, preparation: preparingPacket, fetchImpl: async (_, { body }) => prepare(context(body), 'Initial check') };
const offline = { config, preparation: preparingPacket, fetchImpl() { assert.fail('Recovery must not contact the assistant.'); } };

async function proposal(db, scope) {
  const team = scope === 'TEAM' ? taskService(db).createProject('maya', { name: 'Confirm team', mode: 'TEAM' }).id : null;
  const { app, login } = await openStudio(db, { authoring }), call = await login('maya');
  const path = studioPath(team ? `TEAM:${team}` : `PERSONAL:${(await call('/api/shared-studio/new-personal', { operationId: randomUUID() })).json().extensionId}`);
  assert.equal((await call(path + '/turn', studioInput())).statusCode, 200);
  const { runId, version, offer } = await settled(call, path, 'AWAITING_USER');
  return { app, call, path, team, input: { runId, expectedVersion: version, offerDigest: offer.digest } };
}
const ledger = db => {
  const { status, view } = db.prepare('SELECT status,view FROM authoring_conversations').get();
  return { status, confirmation: JSON.parse(view).confirmation };
};
// Calls back once after each new Confirm state is durable.
function onConfirmCommit(db, act) {
  const exec = db.exec.bind(db);
  let last;
  db.exec = sql => {
    const result = exec(sql);
    if (sql.startsWith('COMMIT')) {
      const { status, confirmation } = ledger(db);
      if (status === 'RUNNING' && confirmation?.status !== last) act(last = confirmation.status, exec);
    }
    return result;
  };
  return () => { db.exec = exec; };
}
const saved = (db, team) => db.prepare(team
  ? 'SELECT (SELECT count(*) FROM team_revisions) AS revisions,(SELECT count(*) FROM team_evidence) AS checks'
  : 'SELECT (SELECT count(*) FROM extension_revisions) AS revisions,(SELECT count(*) FROM extension_evidence) AS checks').get();

const expected = {
  PREPARING: { status: 'UNSAVED', revisions: 0, checks: 0, eligible: false, text: /^No draft was saved/ },
  SAVED_UNCHECKED: { status: 'SAVED_UNCHECKED', revisions: 1, checks: 0, eligible: false, text: /^The draft was saved\. Its example checks are unavailable/ },
  CHECKED: { status: 'CHECKED', revisions: 1, checks: 1, eligible: true, text: /^The draft was saved and/ },
};
for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: a restart during Confirm reports exactly what was saved and never repeats it`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-confirm-')), db = openData(join(directory, 'app.sqlite')), copies = [];
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { app, call, path, team, input } = await proposal(db, scope);
  const stop = onConfirmCommit(db, (state, exec) => {
    const file = join(directory, `${state}.sqlite`);
    exec(`VACUUM INTO '${file}'`);
    copies.push([state, file]);
  });
  const confirmed = (await call(path + '/confirm', input)).json().conversation.confirmation;
  stop();
  assert.equal(confirmed.status, 'CHECKED');
  await app.close();
  db.close();
  assert.deepEqual(copies.map(([state]) => state), Object.keys(expected));
  for (const [state, file] of copies) {
    const copy = openData(file), want = expected[state];
    const studio = await openStudio(copy, { authoring: offline }), reader = await studio.login('maya');
    try {
      const { conversation, review } = (await reader(path)).json(), before = saved(copy, team);
       assert.equal(conversation.confirmation.status, want.status, state);
       assert.equal(conversation.unsavedHistoryOffer?.id ?? null, state === 'PREPARING' ? `${input.runId}-assistant` : null);
       assert.equal(conversation.canConfirm, false);
      assert.match(conversation.messages.at(-1).text, want.text);
      assert.deepEqual({ ...before }, { revisions: want.revisions, checks: want.checks });
      assert.equal(review.eligible, want.eligible);
      assert.equal(conversation.confirmation.revisionId, want.revisions ? confirmed.revisionId : null);
      assert.equal(conversation.confirmation.evidenceId, want.checks ? confirmed.evidenceId : null);
      assert.equal((await reader(path + '/confirm', input)).statusCode, 409);
      assert.deepEqual(saved(copy, team), before);
      assert.deepEqual((await reader(path)).json().conversation.confirmation, conversation.confirmation);
    } finally { await studio.app.close(); copy.close(); }
  }
});

for (const [name, interrupt] of [
  ['Stop', db => db.prepare("UPDATE authoring_conversations SET cancel_requested=1,status='CANCELLING'").run()],
  ['Lost admin access', (db, team) => db.prepare("UPDATE project_members SET role='MEMBER' WHERE user_id='maya' AND project_id=?").run(team)],
]) for (const at of ['PREPARING', 'SAVED_UNCHECKED']) test(`${name} at ${at} ends Confirm with no later save or check`, async t => {
  const db = openData(':memory:'), { app, call, path, team, input } = await proposal(db, 'TEAM');
  t.after(async () => { await app.close(); db.close(); });
  const stop = onConfirmCommit(db, state => { if (state === at) interrupt(db, team); });
  const response = await call(path + '/confirm', input);
  stop();
  assert.equal(response.statusCode, name === 'Stop' ? 200 : 403, response.body);
  assert.equal(ledger(db).confirmation.status, expected[at].status);
  assert.deepEqual({ ...saved(db, team) }, { revisions: expected[at].revisions, checks: 0 });
  assert.equal(db.prepare('SELECT revision_id FROM team_selections WHERE project_id=?').get(team).revision_id, null);
});

test('an unrecorded Confirm reads as unknown until restart settles it as unsaved', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-confirm-')), file = join(directory, 'app.sqlite');
  let db = openData(file), studio;
  t.after(async () => { await studio?.app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  studio = await proposal(db, 'TEAM');
  const { call, path, team, input } = studio;
  const stop = onConfirmCommit(db, (state, exec) => {
    if (state === 'PREPARING') for (const table of ['team_revisions', 'authoring_messages'])
      exec(`CREATE TEMP TRIGGER lost_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic lost write'); END`);
  });
  const response = await call(path + '/confirm', input);
  stop();
  assert.ok(response.statusCode >= 500, response.body);
  assert.equal(ledger(db).confirmation.status, 'PREPARING');
  const { confirmation } = (await call(path)).json().conversation;
  assert.equal(confirmation.status, 'UNKNOWN');
  assert.equal(confirmation.eligible, null);
  await studio.app.close();
  db.close();
  db = openData(file);
  studio = await openStudio(db, { authoring: offline });
  assert.equal((await (await studio.login('maya'))(path)).json().conversation.confirmation.status, 'UNSAVED');
  assert.deepEqual({ ...saved(db, team) }, { revisions: 0, checks: 0 });
});

test('a failed final write is not reported as success, and restart reads the exact committed result', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-confirm-')), file = join(directory, 'app.sqlite');
  let db = openData(file), studio;
  t.after(async () => { await studio?.app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  studio = await proposal(db, 'TEAM');
  const { call, path, team, input } = studio;
  const stop = onConfirmCommit(db, (state, exec) => {
    if (state === 'CHECKED') exec(`CREATE TEMP TRIGGER lost_result BEFORE INSERT ON authoring_messages BEGIN SELECT RAISE(ABORT,'synthetic lost write'); END`);
  });
  const response = await call(path + '/confirm', input);
  stop();
  assert.ok(response.statusCode >= 500, response.body);
  const committed = ledger(db);
  assert.equal(committed.status, 'RUNNING');
  assert.equal(committed.confirmation.status, 'CHECKED');
  await studio.app.close();
  db.close();
  db = openData(file);
  studio = await openStudio(db, { authoring: offline });
  const reader = await studio.login('maya'), { confirmation, messages } = (await reader(path)).json().conversation;
  assert.deepEqual(confirmation, committed.confirmation);
  assert.equal(messages.filter(message => message.id === `${input.runId}-confirm`).length, 1);
  assert.deepEqual({ ...saved(db, team) }, { revisions: 1, checks: 1 });
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: a later message carries the unsaved proposal until it is saved`, async t => {
  const db = openData(':memory:'), requests = [];
  const { app, login } = await openStudio(db, { authoring: { ...authoring, async fetchImpl(_, { body }) {
    const user = context(body);
    requests.push(user.currentContext);
    if (user.currentUserMessage === 'What does this proposal do?') {
      assert.ok(!JSON.parse(body).tools.some(tool => tool.name === 'prepare_candidate'));
      return prepare(user, 'Unsolicited replacement');
    }
    if (user.currentUserMessage === 'A reply gets interrupted') throw new Error('Synthetic provider disconnect');
    if (user.currentUserMessage === 'Propose a broken change') return prepare(user, 'Broken change', candidate => {
      candidate.cases[0].expected.at(-1).facts.createdTitle = 'This is not what the rule creates';
      return candidate;
    });
    return user.currentUserMessage.startsWith('Propose ') ? prepare(user, user.currentUserMessage.slice('Propose '.length)) : textReply('It matches ready tasks.');
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya');
  const path = studioPath(scope === 'TEAM' ? `TEAM:${taskService(db).createProject('maya', { name: 'Unsaved team', mode: 'TEAM' }).id}`
    : `PERSONAL:${(await call('/api/shared-studio/new-personal', { operationId: randomUUID() })).json().extensionId}`);
  let version = 0;
  const turn = async (text, status, expectedDraftVersion = 0, edit) => {
    const response = await call(path + '/turn', studioInput({ text, expectedVersion: version++, expectedDraftVersion, ...(edit && { edit }) }));
    assert.equal(response.statusCode, 200, response.body);
    return settled(call, path, status);
  };
  await turn('Propose First title', 'AWAITING_USER');
  const pending = await turn('Why only ready tasks?', 'AWAITING_USER');
  assert.equal(pending.canConfirm, true);
  const interrupted = await turn('A reply gets interrupted', 'AWAITING_USER');
  assert.equal(interrupted.canConfirm, true);
  assert.equal(interrupted.offer.digest, pending.offer.digest);
  assert.equal(interrupted.offer.messageId, pending.offer.messageId);
  const requestCount = requests.length;
  const unsolicited = await turn('What does this proposal do?', 'AWAITING_USER');
  assert.equal(unsolicited.canConfirm, true);
  assert.equal(unsolicited.offer.digest, pending.offer.digest);
  assert.equal(unsolicited.offer.messageId, pending.offer.messageId);
  assert.equal(requests.length, requestCount + 1);
  assert.deepEqual(db.prepare('SELECT kind FROM authoring_dispatches WHERE run_id=? ORDER BY ordinal').all(unsolicited.runId).map(row => row.kind),
    ['provider'], 'A plain Send must refuse an unsolicited prepare before tool dispatch.');
   assert.deepEqual({ ...saved(db, scope === 'TEAM') }, { revisions: 0, checks: 0 });
  assert.equal(Object.hasOwn(requests[0], 'unsavedProposal'), false);
  for (const later of requests.slice(1)) {
    assert.equal(later.prior, null, 'An unsaved proposal is not a revision base.');
    assert.deepEqual(Object.keys(later.unsavedProposal), ['agreement', 'programs', 'cases']);
    assert.deepEqual(later.unsavedProposal.agreement.outcomes, ['Create “First title” after a ready task is completed.']);
    assert.equal(later.unsavedProposal.cases.length, 2);
  }
  const failed = await turn('Propose a broken change', 'AWAITING_USER', 0, { kind: 'proposal', id: pending.offer.digest });
  assert.equal(failed.code, 'SHARED_OFFER_INVALID');
  assert.equal(failed.canConfirm, true);
  assert.equal(failed.offer.digest, pending.offer.digest);
  const explained = await turn('Just explain the error', 'AWAITING_USER');
  assert.equal(explained.offer.digest, pending.offer.digest);
  assert.deepEqual(requests.at(-1).unsavedProposal.agreement, requests[1].unsavedProposal.agreement);
  const { runId, offer } = await turn('Propose Second title', 'AWAITING_USER', 0, { kind: 'proposal', id: pending.offer.digest });
  const confirmed = await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest });
  assert.equal(confirmed.json().conversation.confirmation.status, 'CHECKED', confirmed.body);
  await turn('What does it do now?', 'IDLE', 1);
  assert.equal(Object.hasOwn(requests.at(-1), 'unsavedProposal'), false);
  assert.match(requests.at(-1).prior.agreement.outcomes[0], /Second title/);
  assert.deepEqual(requests.at(-1).selection, { status: 'OFF' });
  assert.equal(requests.at(-1).draft.checked, true);
   const savedReview = (await call(path)).json().review;
   const approved = (await call(path + '/approve', { token: savedReview.token })).json().review;
  assert.equal((await call(path + '/activate', { token: approved.token })).json().review.on, true);
  await turn('What is in use?', 'IDLE', 1);
  assert.deepEqual(requests.at(-1).selection, { status: 'LIVE', version: 1 });
  assert.equal(requests.at(-1).draft.approved, true);
  if (scope === 'TEAM') {
    db.prepare("UPDATE team_selections SET generation=generation+1 WHERE revision_id IS NOT NULL").run();
    const { review } = (await call(path)).json();
    assert.equal(review.on, false);
    assert.equal(review.activeTeam.status, 'unavailable');
    await turn('Can this rule still run?', 'IDLE', 1);
    assert.deepEqual(requests.at(-1).selection, { status: 'BLOCKED' });
    assert.equal(requests.at(-1).liveRules, undefined);
  }
});

test('a proposal too large to repeat never blocks a later message', async t => {
  const db = openData(':memory:'), requests = [];
  const large = user => {
    const candidate = followUpCandidate(user.currentContext, 'Large proposal'), [ready, other] = candidate.cases;
    candidate.cases = [ready, other, ...Array.from({ length: 14 }, (_, index) => ({ ...structuredClone(other), id: `Other${index}` }))];
    for (const { actions: [save] } of candidate.cases) save.args.notes = '"'.repeat(250); // Quotes grow when the request is encoded.
    return candidate;
  };
  const { app, login } = await openStudio(db, { authoring: { ...authoring, async fetchImpl(_, { body }) {
    const user = context(body);
    requests.push({ ...user.currentContext, bytes: Buffer.byteLength(body) });
    if (!user.currentUserMessage.startsWith('Propose')) return textReply('Noted. '.repeat(20));
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call',
      call_id: randomUUID(), name: 'prepare_candidate', arguments: JSON.stringify({ candidate: JSON.stringify(large(user)) }) }] });
  } } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya'), path = studioPath(`TEAM:${taskService(db).createProject('maya', { name: 'Large team', mode: 'TEAM' }).id}`);
  let version = 0, draft = 0;
  const turn = async (text, status) => {
    const response = await call(path + '/turn', studioInput({ text, expectedVersion: version++, expectedDraftVersion: draft }));
    assert.equal(response.statusCode, 200, response.body);
    return settled(call, path, status);
  };
  const { runId, offer } = await turn('Propose', 'AWAITING_USER');
  await call(path + '/confirm', { runId, expectedVersion: version, offerDigest: offer.digest });
  draft = 1;
  await turn('Propose again', 'AWAITING_USER');
  await turn('Explain the current proposal.', 'AWAITING_USER');
  for (let index = 0; index < 5; index++) await turn(`${index} ${'More detail. '.repeat(600)}`, 'AWAITING_USER');
  const later = requests.slice(2);
  assert.equal(later.length, 6);
  assert.ok(later.every(request => request.prior.cases.length === 16), 'The saved draft is always sent.');
  assert.ok(later[0].unsavedProposal, 'It is sent while it fits.');
  assert.equal(later.at(-1).unsavedProposal, undefined);
  assert.equal(later.at(-1).unsavedProposalOmitted, true);
});

test('signing out during a follow-up settles the discussion without carrying the old offer', async t => {
  const db = openData(':memory:');
  const dispatched = Promise.withResolvers(), respond = Promise.withResolvers();
  const { app, login } = await openStudio(db, { authoring: { ...authoring, async fetchImpl(_, { body }) {
    const user = context(body);
    if (user.currentUserMessage === 'Propose') return prepare(user, 'Pending follow-up');
    dispatched.resolve();
    return respond.promise;
  } } });
  t.after(async () => { respond.resolve(textReply()); await app.close(); db.close(); });
  const call = await login('maya');
  const path = studioPath(`TEAM:${taskService(db).createProject('maya', { name: 'Session turnover', mode: 'TEAM' }).id}`);
  assert.equal((await call(path + '/turn', studioInput({ text: 'Propose' }))).statusCode, 200);
  const { id, version } = await settled(call, path, 'AWAITING_USER');
  assert.equal((await call(`${path}/turn?discussion=${id}`, studioInput({ text: 'Explain', expectedVersion: version }))).statusCode, 200);
  await dispatched.promise;
  const logout = await app.inject({ url: '/api/session', method: 'DELETE', headers: call.headers, payload: {} });
  assert.equal(logout.statusCode, 200, logout.body);
  respond.resolve(textReply());
  const reopened = await settled(await login('maya'), `${path}?discussion=${id}`, 'CANCELLED');
  assert.equal(reopened.canConfirm, false);
  assert.ok(reopened.messages.some(message => message.offer));
});
