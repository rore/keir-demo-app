import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { readPackagedPreparationPacket } from '../src/preparation-packet.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { followUpCandidate } from './fixtures/shared-studio-host.mjs';
import { openStudio, settled, studioInput, studioPath } from './fixtures/scoped-studio.mjs';

const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'synthetic' });

async function fixture(t, personal = false) {
  const db = openData(':memory:'), compiler = createCompiler(), preparation = await readPackagedPreparationPacket();
  const authoringApp = await openStudio(db, { compiler, authoring: { config, preparation, async fetchImpl(_, { body }) {
    const request = JSON.parse(body), { currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
    const args = candidateArgs(followUpCandidate(currentContext, 'Check intake'), requestTool(request));
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
      output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(args) }] });
  } } });
  const author = await authoringApp.login('maya');
  const target = personal ? `PERSONAL:${(await author('/api/shared-studio/new-personal', { operationId: randomUUID() })).json().extensionId}`
    : `TEAM:${taskService(db).createProject('maya', { name: 'Recovery Team', mode: 'TEAM' }).id}`;
  const path = studioPath(target);
  const post = async (call, url, body = {}, status = 200) => {
    const result = await call(url, body);
    assert.equal(result.statusCode, status, result.body);
    return result.json();
  };
  await post(author, path + '/turn', studioInput());
  const original = await settled(author, path, 'AWAITING_USER');
  const route = command => `${path}${command ? `/${command}` : ''}${personal ? '' : `?discussion=${original.id}`}`;
  const message = () => db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND message_id=?')
    .get(original.id, original.offer.messageId).payload;
  let nextCompile;
  const offline = await openStudio(db, { compiler: { ...compiler, async compile(...args) {
    const pause = nextCompile;
    nextCompile = undefined;
    await pause?.();
    return compiler.compile(...args);
  } }, authoring: { preparation, fetchImpl() { assert.fail('Recovery dispatched to the provider'); } } });
  t.after(async () => { await offline.app.close(); await authoringApp.app.close(); db.close(); });
  const reader = await offline.login('maya');
  const before = message();
  const input = { discussionId: original.id, messageId: original.offer.messageId, offerDigest: original.offer.digest, expectedVersion: original.version };
  const confirm = { runId: original.runId, expectedVersion: original.version, offerDigest: original.offer.digest };
  const draftCount = () => db.prepare(`SELECT count(*) AS n FROM ${personal ? 'extension_revisions' : 'team_revisions'}`).get().n;
  const state = () => db.prepare('SELECT * FROM authoring_conversations WHERE id=?').get(original.id);
  const budget = () => db.prepare("SELECT count(*) AS count, sum(reserved_micros) AS held FROM authoring_dispatches WHERE kind='provider'").get();
  const bind = () => post(reader, route('current-discussion'));
  const recover = async (binding, status = 200, fields) => post(reader, route('prepare-again'), { ...input, token: binding.token, ...fields }, status);
  const recoveryRace = async change => {
    const binding = await bind();
    const entered = Promise.withResolvers(), leave = Promise.withResolvers();
    nextCompile = () => { entered.resolve(); return leave.promise; };
    const result = reader(route('prepare-again'), { ...input, token: binding.token });
    await Promise.race([entered.promise, result.then(async response => assert.fail(`Preparation did not reach compile: ${response.body}`))]);
    try { await change(); }
    finally { leave.resolve(); }
    return result;
  };
  return { db, author, reader, target, path, route, original, input, confirm, post, draftCount, budget, bind, recover, recoveryRace,
    state, message, before };
}

test('Prepare again uses only retained inputs; creates a new offer and leaves explicit decisions separate', async t => {
  const f = await fixture(t), budget = f.budget(), { id, version } = f.original;
  const { conversation, availability } = (await f.reader(f.route())).json();
  assert.equal(availability.available, false);
  assert.equal(conversation.canConfirm, false);
  assert.equal(conversation.unsavedHistoryOffer.recoveryDigest, f.input.offerDigest);
  await f.recover({ token: randomUUID() }, 409); // A history GET cannot select the current discussion.
  await f.post(f.reader, f.route('confirm'), f.confirm, 409);
  const binding = await f.bind();
  await f.recover(binding, 409, { expectedVersion: version + 1 });
  await f.recover(binding, 409, { offerDigest: `sha256:${'0'.repeat(64)}` });
  const attempt = () => f.reader(f.route('prepare-again'), { ...f.input, token: binding.token });
  const responses = await Promise.all([attempt(), attempt()]);
  assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 409], responses.map(response => response.body).join('\n'));
  const { conversation: fresh, review } = responses.find(response => response.statusCode === 200).json();
  assert.equal(fresh.id, id);
  assert.equal(fresh.version, version + 1);
  assert.equal(fresh.canConfirm, true);
  assert.notEqual(fresh.offer.digest, f.input.offerDigest);
  assert.notEqual(fresh.offer.messageId, f.input.messageId);
  assert.deepEqual(fresh.offer.miniApp.agreement, conversation.unsavedHistoryOffer.behavior.miniApp.agreement);
  assert.deepEqual(fresh.offer.miniApp.cases, conversation.unsavedHistoryOffer.behavior.miniApp.cases);
  assert.equal(f.message(), f.before);
  assert.equal(f.draftCount(), 0);
  assert.equal(review.on, false);
  await f.post(f.reader, f.route('confirm'), f.confirm, 409);
  const confirm = { runId: fresh.runId, expectedVersion: fresh.version, offerDigest: fresh.offer.digest };
  const saved = await f.post(f.reader, f.route('confirm'), confirm);
  assert.equal(saved.conversation.confirmation.status, 'CHECKED');
  assert.equal(f.draftCount(), 1);
  assert.equal(saved.review.approved, false);
  assert.equal(saved.review.on, false);
  const lookup = `${f.path}/discussions/confirmation?${new URLSearchParams({
    ...confirm, expectedVersion: String(confirm.expectedVersion),
  })}`;
  assert.equal((await f.reader(lookup)).json().recoveredConfirm.receipt.revisionId, saved.conversation.confirmation.revisionId);
  const approved = await f.post(f.reader, f.route('approve'), { token: saved.review.token });
  assert.equal(approved.review.approved, true);
  assert.equal(approved.review.on, false);
  const live = await f.post(f.reader, f.route('activate'), { token: approved.review.token });
  assert.equal(live.review.on, true);
  assert.deepEqual(f.budget(), budget);
});

test('A confirmation that saves during preparation opens the exact saved revision', async t => {
  const f = await fixture(t);
  const result = await f.recoveryRace(async () => {
    const saved = await f.post(f.author, f.route('confirm'), f.confirm);
    assert.equal(saved.conversation.confirmation.status, 'CHECKED');
  });
  assert.equal(result.statusCode, 200, result.body);
  const { conversation, recoveredSavedOffer } = result.json();
  assert.equal(conversation.version, f.original.version);
  assert.equal(conversation.offer, null);
  assert.equal(recoveredSavedOffer.draftVersion, 1);
  assert.equal(recoveredSavedOffer.current, true);
  assert.equal(f.draftCount(), 1);
  assert.equal(f.message(), f.before);
  const repeated = await f.recover(await f.bind());
  assert.deepEqual(repeated.recoveredSavedOffer, recoveredSavedOffer);
});

for (const [race, change, status] of [
  ['current discussion switched away and back', async f => {
    await f.post(f.reader, f.path + '/current-discussion?discussion=new');
    await f.bind();
  }, 409],
  ['lost Team access', f => f.db.prepare("UPDATE project_members SET role='MEMBER' WHERE user_id='maya' AND project_id=?").run(f.target.slice(5)), 403],
  ['draft advanced', f => f.db.prepare('UPDATE team_drafts SET draft_version=draft_version+1 WHERE project_id=?').run(f.target.slice(5)), 409],
  ['affected Personal hook selection advanced', f => f.db.prepare("UPDATE extension_selections SET generation=generation+1 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run(), 409],
  ['confirmation admitted without a settled receipt', f => {
    f.db.prepare("UPDATE authoring_conversations SET status='RUNNING',view=? WHERE id=?")
      .run(json({ confirmationDigest: f.input.offerDigest, confirmation: { status: 'PREPARING' } }), f.original.id);
  }, 409],
  ['newer offer published', f => {
    const runId = randomUUID(), offer = { ...JSON.parse(f.message()).offer, recoveryId: runId };
    f.db.prepare('UPDATE authoring_conversations SET version=version+1,run_id=?,view=? WHERE id=?').run(runId, json({ proposal: offer }), f.original.id);
    f.db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)').run(f.original.id, 'maya', 3, `${runId}-assistant`,
      json({ id: `${runId}-assistant`, role: 'assistant', kind: 'text', text: 'Newer offer', offer }));
  }, 409],
]) test(`Prepare again rejects a race: ${race}`, async t => {
  const f = await fixture(t, race.includes('Personal'));
  let after;
  const result = await f.recoveryRace(async () => { await change(f); after = f.state(); });
  assert.equal(result.statusCode, status, result.body);
  assert.deepEqual(f.state(), after);
  assert.equal(f.draftCount(), 0);
  assert.equal(f.message(), f.before);
});

test('An unresolved historical receipt blocks recovery at entry', async t => {
  const f = await fixture(t), id = `${f.original.runId}-confirm`;
  f.db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)').run(f.original.id, 'maya', 3, id, json({
    id, role: 'host', kind: 'text', text: 'Unknown outcome', receipt: { status: 'UNKNOWN', offerDigest: f.input.offerDigest, revisionId: null },
  }));
  const state = f.state();
  const saved = (await f.reader(f.route())).json();
  assert.equal(saved.conversation.unsavedHistoryOffer, null);
  await f.recover(await f.bind(), 409);
  assert.deepEqual(f.state(), state);
  assert.equal(f.draftCount(), 0);
  assert.equal(digest(json(JSON.parse(f.message()).offer)), f.input.offerDigest);
});

test('Known-unsaved receipt permits recovery in the explicitly resumed Team discussion', async t => {
  const f = await fixture(t), id = `${f.original.runId}-confirm`;
  const outcome = { status: 'UNSAVED', revisionId: null, draftVersion: null, evidenceId: null, passed: null, eligible: null };
  f.db.prepare("UPDATE authoring_conversations SET status='BLOCKED',view=? WHERE id=?")
    .run(json({ confirmationDigest: f.input.offerDigest, confirmation: outcome }), f.original.id);
  f.db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)').run(f.original.id, 'maya', 3, id, json({
    id, role: 'host', kind: 'text', text: 'No draft saved', receipt: { ...outcome, offerDigest: f.input.offerDigest },
  }));
  await f.bind();
  const binding = await f.post(f.reader, `${f.path}/current-discussion?discussion=new`);
  assert.equal(binding.id, null);
  const archived = (await f.reader(f.route())).json();
  assert.equal(archived.conversation.unsavedHistoryOffer.id, f.input.messageId);
  await f.recover(binding, 409);
  const fresh = await f.recover(await f.bind());
  assert.equal(fresh.conversation.canConfirm, true);
  assert.equal(f.draftCount(), 0);
});
