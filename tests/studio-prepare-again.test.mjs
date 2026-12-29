import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { readDaymarkPreparationPacket } from '../src/preparation-packet.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { followUpCandidate } from './fixtures/shared-studio-host.mjs';
import { openStudio, settled, studioInput, studioPath, textReply } from './fixtures/scoped-studio.mjs';

const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '2', OPENAI_API_KEY: 'synthetic' });

test('Shown Send and single-use Undo preserve the original Live base through recovery and replay', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), preparation = await readDaymarkPreparationPacket();
  const key = `TEAM:${taskService(db).createProject('maya', { name: 'Shown Team', mode: 'TEAM' }).id}`;
  const path = studioPath(key);
  let app, actor, discussion, providerCalls = 0, correctionCalls = 0, offline = false;
  t.after(async () => { await app?.close(); db.close(); });
  async function boot() {
    const studio = await openStudio(db, { compiler, authoring: { config, preparation, async fetchImpl(_, { body }) {
      assert.equal(offline, false, 'Recovery and Undo cannot call the provider');
      providerCalls++;
      const request = JSON.parse(body);
      const { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const correction = request.input.findLast(item => item.type === 'function_call_output');
      if (correction) {
        assert.equal(JSON.parse(correction.output).diagnostics[0].code, 'EXAMPLES_INCOMPLETE');
        correctionCalls++;
        if (currentUserMessage.endsWith('Unavailable')) throw new Error('Scripted correction unavailable');
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(), arguments: '{}' }] });
      }
      if (currentUserMessage === 'When does this run?') return textReply('After a ready task is completed.');
      const tool = requestTool(request), title = currentUserMessage.split(' to ').at(-1);
      const candidate = followUpCandidate(currentContext, title);
      if (currentUserMessage.startsWith('Add alternative')) {
        const program = JSON.parse(candidate.programs[0].source);
        program.steps[1].let.cel += ' || "also" in source.tags';
        candidate.programs[0].source = JSON.stringify(program);
      }
      const args = candidateArgs(candidate, tool);
      if (currentContext.editSource) {
        assert.ok(tool.parameters.required.includes('change'));
        const { kind, id } = currentContext.editSource;
        args.change = { kind, id, quote: currentUserMessage, change: `Use the title ${title}.`,
          includeProjects: [], excludeProjects: [], changeDefaults: false };
      } else assert.ok(!tool.parameters.required.includes('change'));
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(args) }] });
    } } });
    app = studio.app;
    actor = await studio.login('maya');
  }
  const route = command => `${path}${command ? `/${command}` : ''}${discussion ? `?discussion=${discussion}` : ''}`;
  const post = async (command, body, code = 200) => {
    const response = await actor(route(command), body);
    assert.equal(response.statusCode, code, response.body);
    return response.json();
  };
  const read = async () => {
    const response = await actor(route());
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const send = async fields => {
    const { conversation, review } = await read();
    await post('turn', studioInput({ expectedVersion: conversation?.version ?? 0, expectedDraftVersion: review.draftVersion, ...fields }));
    return settled(actor, route(), 'AWAITING_USER');
  };
  const native = () => ['tasks', 'team_revisions', 'team_evidence', 'team_approvals', 'team_activations', 'team_selections']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  await boot();
  const original = await send({ text: 'Set title to Original' });
  discussion = original.id;
  const checked = await post('confirm', { runId: original.runId, expectedVersion: original.version, offerDigest: original.offer.digest });
  const approved = await post('approve', { token: checked.review.token });
  const live = await post('activate', { token: approved.review.token });
  const liveId = live.review.editVersions.live;
  assert.ok(liveId);
  const before = native();
  const a = await send({ text: 'Change the title to Alpha', shown: { kind: 'live', id: liveId } });
  assert.equal(a.offer.editId, liveId);
  const shown = { kind: 'proposal', id: a.offer.digest, offerDigest: a.offer.digest };
  const op = studioInput({ expectedVersion: a.version, expectedDraftVersion: live.review.draftVersion, shown,
    text: 'Change the title to Beta' });
  await post('turn', { ...op, explainOnly: false }, 400);
  await post('turn', { ...op, shown: { ...shown, id: `sha256:${'0'.repeat(64)}` } }, 400);
  await post('turn', op);
  const b = await settled(actor, route(), 'AWAITING_USER');
  assert.notEqual(b.offer.digest, a.offer.digest);
  assert.equal(b.canUndoSuggestion, true);
  await post('turn', { ...op, text: 'Change a different request' }, 409);
  assert.equal((await post('turn', op)).conversation.runId, b.runId);
  const answered = await send({ text: 'When does this run?', shown: { kind: 'proposal', id: b.offer.digest, offerDigest: b.offer.digest } });
  assert.equal(answered.offer.digest, b.offer.digest);
  assert.equal(answered.canUndoSuggestion, true);
  assert.equal(providerCalls, 4);
  for (const end of ['Invalid', 'Unavailable']) {
    const kept = await send({ text: `Add alternative branch and change title to ${end}`,
      shown: { kind: 'proposal', id: b.offer.digest, offerDigest: b.offer.digest } });
    assert.equal(kept.offer.digest, b.offer.digest);
    assert.equal(kept.canUndoSuggestion, true);
  }
  assert.equal(correctionCalls, 2);
  const dispatched = providerCalls;

  offline = true;
  await app.close();
  await boot();
  const { conversation: history } = await read();
  assert.equal(history.unsavedHistoryOffer.recoveryDigest, b.offer.digest);
  const binding = await post('current-discussion', {});
  const { conversation: recovered } = await post('prepare-again', { token: binding.token, discussionId: discussion,
    expectedVersion: history.version, messageId: history.unsavedHistoryOffer.id, offerDigest: history.unsavedHistoryOffer.recoveryDigest });
  const undo = { operationId: randomUUID(), runId: recovered.runId, expectedVersion: recovered.version, offerDigest: recovered.offer.digest };
  const restored = await post('undo-suggestion', undo);
  assert.equal(restored.conversation.offer.digest, a.offer.digest);
  assert.equal(restored.conversation.offer.editKind, 'live');
  assert.equal(restored.conversation.offer.editId, liveId);
  assert.equal(restored.conversation.canUndoSuggestion, undefined);
  assert.deepEqual((await post('undo-suggestion', undo)).undoReceipt, restored.undoReceipt);
  await post('undo-suggestion', { operationId: randomUUID(), runId: restored.conversation.runId,
    expectedVersion: restored.conversation.version, offerDigest: a.offer.digest }, 409);
  await app.close();
  await boot();
  assert.deepEqual((await post('undo-suggestion', undo)).undoReceipt, restored.undoReceipt);
  assert.equal((await read()).conversation.unsavedHistoryOffer.recoveryDigest, a.offer.digest);
  assert.deepEqual(native(), before);
  assert.equal(providerCalls, dispatched);

  const reopened = await read();
  const renewedBinding = await post('current-discussion', {});
  const { conversation: ready } = await post('prepare-again', { token: renewedBinding.token, discussionId: discussion,
    expectedVersion: reopened.conversation.version, messageId: reopened.conversation.unsavedHistoryOffer.id,
    offerDigest: reopened.conversation.unsavedHistoryOffer.recoveryDigest });
  const locator = { runId: ready.runId, expectedVersion: ready.version, offerDigest: ready.offer.digest };
  const preview = async () => {
    const response = await actor(`${route('suggestion-preview')}&${new URLSearchParams({
      runId: locator.runId, version: String(locator.expectedVersion), offerDigest: locator.offerDigest,
    })}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
   const proof = await preview();
   assert.equal(proof.canApply, true);
   assert.deepEqual(native(), before);
   const dropped = { ...locator, token: proof.token, operationId: randomUUID() };
   const settlement = `suggestion-operations/${dropped.operationId}`;
   assert.equal((await actor(route(settlement))).statusCode, 404);
   await post(`suggestion-operations/${undo.operationId}`, {}, 409);
   const closedDecision = { operationId: dropped.operationId, status: 'CLOSED' };
   assert.deepEqual((await post(settlement, {})).closedDecision, closedDecision);
   // A still-valid preview is insufficient: the original operation itself is closed.
   await post('apply-suggestion', dropped, 409);
   assert.deepEqual(native(), before);
   const action = { ...locator, token: proof.token, operationId: randomUUID() };
  db.exec("CREATE TEMP TRIGGER stop_apply BEFORE INSERT ON team_activations BEGIN SELECT RAISE(ABORT, 'activation failed'); END");
  await post('apply-suggestion', action, 500);
  assert.deepEqual(native(), before);
  db.exec('DROP TRIGGER stop_apply');
   const [applied, duplicate] = await Promise.all([post('apply-suggestion', action), post('apply-suggestion', action)]);
   const decision = applied.suggestionDecision;
   assert.deepEqual(duplicate.suggestionDecision, decision);
  assert.equal(decision.applied, true);
  assert.ok(decision.activationId && decision.approvalId && decision.evidenceId);
  assert.equal(applied.review.on, true);
  assert.equal(applied.conversation.offer, null);
  assert.equal(db.prepare('SELECT count(*) n FROM team_revisions').get().n, before[1].length + 1);
  await post('confirm', locator, 409);
   await app.close();
   await boot();
   assert.deepEqual((await post(settlement, {})).closedDecision, closedDecision);
   await post('save-suggestion', dropped, 409);
   const recoveredReceipt = await actor(route(`suggestion-operations/${action.operationId}`));
  assert.equal(recoveredReceipt.statusCode, 200, recoveredReceipt.body);
   assert.deepEqual(recoveredReceipt.json().suggestionDecision, decision);
   assert.deepEqual((await post(`suggestion-operations/${action.operationId}`, {})).suggestionDecision, decision);
   assert.deepEqual((await post('apply-suggestion', action)).suggestionDecision, decision);
   await post('apply-suggestion', { ...action, token: randomUUID() }, 409);
   const [other] = db.prepare(`INSERT INTO authoring_conversations
     SELECT ?,owner_id,?,0,?,'IDLE',0,updated_at,state,'[]','{}',created_at
     FROM authoring_conversations WHERE id=? RETURNING id`)
     .all(randomUUID(), randomUUID(), randomUUID(), discussion);
   const unqualified = `${path}/suggestion-operations/${action.operationId}`;
   assert.deepEqual((await (await actor(unqualified)).json()).suggestionDecision, decision);
   assert.deepEqual((await (await actor(unqualified, {})).json()).suggestionDecision, decision);
   assert.equal((await actor(`${unqualified}?discussion=${other.id}`, {})).statusCode, 409);
   const unknown = randomUUID();
   const absent = `${path}/suggestion-operations/${unknown}`;
   assert.equal((await actor(absent)).statusCode, 404);
   assert.equal((await actor(absent, {})).statusCode, 409);
   assert.equal(db.prepare('SELECT 1 FROM authoring_operations WHERE operation_id=?').get(unknown), undefined);
   assert.equal(providerCalls, dispatched);
});

async function fixture(t, personal = false) {
  const db = openData(':memory:'), compiler = createCompiler(), preparation = await readDaymarkPreparationPacket();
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
  const privateState = { ...JSON.parse(f.state().state),
    preparationRejections: [{ ordinal: 2, code: 'EXAMPLES_INCOMPLETE', branchHintOffered: false }] };
  f.db.prepare('UPDATE authoring_conversations SET state=? WHERE id=?').run(JSON.stringify(privateState), id);
  const { conversation, availability } = (await f.reader(f.route())).json();
  assert.equal(conversation.preparationRejections, undefined);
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
  assert.equal(JSON.parse(f.state().state).preparationRejections, undefined);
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
