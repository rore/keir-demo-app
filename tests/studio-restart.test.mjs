import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { openData, taskService } from '../src/data.mjs';
import { ruleName } from '../src/extension-lifecycle.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { beforeCreateOffer, correction } from './fixtures/shared-before-create.mjs';
import { openStudio, preparingPacket, studioInput, studioPath, textReply, until } from './fixtures/scoped-studio.mjs';
import { followUpCandidate, linkedReviewCandidate, tagged, twoEventCandidate } from './fixtures/shared-studio-host.mjs';
import { candidateArgs, requestTool } from './fixtures/candidate-wire.mjs';
import { readDaymarkPreparationPacket } from '../src/preparation-packet.mjs';
import { digest, json } from '../src/extension-catalog.mjs';
import { miniAppEligible, readTeamMiniApp } from '../src/mini-app-native-check.mjs';

// Turning a rule off, starting over and turning it on again. The compiler, checks, database and task routes are real.
const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'synthetic' });
function notesCandidate({ snapshot, base, entries }) {
  const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, 'TaskBeforeCreate'));
  const args = { title: 'Receive a sample', priority: 'normal', tags: [], dueAt: null };
  const example = (id, notes, facts) => ({ id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { ...args, notes } }],
    expected: [{ step: 'Save', facts }] });
  return { snapshot, base, agreement: { outcomes: ['Require intake notes.'], exclusions: [] },
    programs: [{ entrypoint: 'TaskBeforeCreate', model: model.digest,
      source: beforeCreateOffer({ domain, fingerprint: model.digest }).bindings.TaskBeforeCreate }],
    cases: [example('Denied', '', { statusCode: 422, taskSaved: false, message: correction }),
      example('Saved', 'Noted.', { statusCode: 201, taskSaved: true, message: '' })] };
}
const proposals = { 'either tag': tagged('||'), 'both tags': tagged('&&'), 'follow up': context => followUpCandidate(context, 'Initial check'), 'linked review': linkedReviewCandidate, 'require notes': notesCandidate, 'two events': twoEventCandidate };

async function open(t, scope, { preparation = preparingPacket, fetchImpl, exampleClock } = {}) {
  const db = openData(':memory:'), contexts = [];
  const { app, login } = await openStudio(db, { authoring: { config, preparation, exampleClock, fetchImpl: fetchImpl ?? (async (_, { body }) => {
    const { currentContext, currentUserMessage } = JSON.parse(JSON.parse(body).input.find(item => item.role === 'user').content);
    contexts.push(currentContext);
    if (!proposals[currentUserMessage]) return textReply('Which tasks?');
    const request = JSON.parse(body);
    const args = { candidate: JSON.stringify(proposals[currentUserMessage](currentContext)) };
    if (requestTool(request).parameters.required.includes('change')) {
      const { kind, id } = currentContext.editSource;
      args.change = { kind, id, quote: currentUserMessage, change: 'Require a note before a task is saved.',
        includeProjects: [], excludeProjects: [], changeDefaults: false };
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call', call_id: randomUUID(),
      name: 'prepare_candidate', arguments: JSON.stringify(args) }] });
  }) } });
  t.after(async () => { await app.close(); db.close(); });
  const call = await login('maya');
  const project = scope === 'TEAM' ? taskService(db).createProject('maya', { name: 'Fulfillment', mode: 'TEAM' }).id
    : taskService(db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
  if (scope === 'TEAM') teamProjectService(db).addMember('maya', project, { userId: 'leo' });
  const path = studioPath(scope === 'TEAM' ? `TEAM:${project}`
    : `PERSONAL:${(await call('/api/shared-studio/new-personal', { operationId: randomUUID() })).json().extensionId}`);
  const ok = async (url, body) => { const result = await call(url, body); assert.equal(result.statusCode, 200, result.body); return result.json(); };
  const at = (command, id) => `${path}${command && `/${command}`}${id ? `?discussion=${id}` : ''}`;
  async function send(text, id, options) {
    const before = id === 'new' ? null : (await ok(at('', id))).conversation;
    const { review } = await ok(at('', id));
    const sent = await ok(at('turn', id), studioInput({ text, expectedVersion: before?.version ?? 0,
      expectedDraftVersion: review.draftVersion, ...options }));
    const actual = id && sent.conversation.id;
    return until(async () => {
      const { conversation } = await ok(at('', actual));
      return !['RUNNING', 'CANCELLING'].includes(conversation.status) && conversation;
    });
  }
  const offered = ({ runId, version, offer }) => ({ runId, expectedVersion: version, offerDigest: offer.digest });
  const review = async () => (await ok(at('', scope === 'TEAM' ? 'new' : undefined))).review;
  const decide = async command => (await ok(at(command, scope === 'TEAM' ? 'new' : undefined), { token: (await review()).token })).review;
  async function create(text, id) {
    const conversation = await send(text, id);
    assert.equal(conversation.status, 'AWAITING_USER', JSON.stringify(conversation));
    const saved = await ok(at('confirm', id && conversation.id), offered(conversation));
    assert.equal(saved.conversation.confirmation.status, 'CHECKED', JSON.stringify(saved.conversation));
    await decide('approve');
    assert.equal((await decide('activate')).on, true);
    return conversation.id;
  }
  const selection = () => ({ ...db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(project) });
  async function stop(kind = 'deactivations') {
    if (scope !== 'TEAM') return ok(at('disable'), { token: (await review()).disableToken });
    const { revision_id, generation } = selection();
    return ok(`/api/projects/${project}/capability/${kind}`, { operationId: randomUUID(), targetRevisionId: revision_id,
      expectedSelectionRevisionId: revision_id, expectedSelectionGeneration: generation });
  }
  const task = async fields => {
    const result = await app.inject({ method: 'POST', url: '/api/tasks', headers: { ...call.headers, 'x-task-create-id': randomUUID() },
      payload: { projectId: project, ...fields } });
    assert.equal(result.statusCode, 201, result.body);
    return result.json();
  };
  return { db, app, login, call, ok, at, send, offered, review, decide, create, selection, stop, task, contexts, project };
}
const snapshot = db => ['team_selections', 'team_activations', 'team_approvals', 'team_revisions', 'extension_selections', 'extension_history',
  'extension_revisions', 'extension_approvals'].map(name => db.prepare(`SELECT * FROM ${name}`).all());

test('a fresh Team discussion after Turn off can prepare a different kind of rule without the stopped one as context', async t => {
  const f = await open(t, 'TEAM'), original = await f.create('follow up', 'new');
  await f.stop();
  const first = await f.send('What would you suggest?', 'new');
  assert.equal(f.contexts.at(-1).prior, null, 'A stopped rule is not the current rule of a fresh discussion.');
  const offer = await f.send('require notes', first.id);
  assert.equal(offer.status, 'AWAITING_USER', JSON.stringify(offer));
  assert.equal(f.contexts.at(-1).prior, null, 'The fresh start lasts through follow-ups.');
  assert.equal(offer.canConfirm, true);
  const saved = await f.ok(f.at('confirm', first.id), f.offered(offer));
  assert.equal(saved.conversation.confirmation.status, 'CHECKED', JSON.stringify(saved.conversation));
  assert.equal(saved.review.on, false);

  // Its own saved rule is now what this discussion revises.
  await f.send('And then?', first.id);
  assert.deepEqual(f.contexts.at(-1).prior.programs.map(program => program.entrypoint), ['TaskBeforeCreate']);

  // Resuming the original discussion deliberately keeps its saved context and its safeguards.
  const resumed = await f.send('follow up', original);
  assert.deepEqual(f.contexts.at(-1).prior.programs.map(program => program.entrypoint), ['TaskBeforeCreate']);
  assert.equal(resumed.status, 'BLOCKED');
  assert.match(resumed.notPrepared.reason, /different points/);
  assert.ok(resumed.notPrepared.next);
  assert.doesNotMatch(JSON.stringify(resumed), /BASE_MODEL_UNSUPPORTED|\/programs/);
});

test('a fresh Team discussion leaves a never-used draft alone and can propose a different rule', async t => {
  const f = await open(t, 'TEAM');
  const first = await f.send('follow up', 'new');
  const saved = await f.ok(f.at('confirm', first.id), f.offered(first));
  assert.equal(saved.conversation.confirmation.status, 'CHECKED');
  assert.deepEqual(f.selection(), { revision_id: null, generation: 0 });
  const before = snapshot(f.db);

  const fresh = await f.send('What would you suggest?', 'new');
  assert.equal(f.contexts.at(-1).prior, null);
  assert.equal(fresh.freshTeamStart, true);
  const chosen = await f.send('require notes', fresh.id, { shown: { kind: 'draft', id: saved.conversation.confirmation.revisionId } });
  assert.equal(f.contexts.at(-1).editSource.id, saved.conversation.confirmation.revisionId);
  assert.equal(chosen.canConfirm, false, 'Choosing the earlier draft must keep its model compatibility check.');
  const offer = await f.send('require notes', fresh.id);
  assert.equal(offer.canConfirm, true);
  assert.equal(f.contexts.at(-1).prior, null);
  assert.deepEqual(snapshot(f.db), before);
});

test('one Team Send can correct a declared link and check the three-part task rule before saving', async t => {
  const title = 'Prepare the label', date = '2027-03-09T08:35:00.000Z';
  const refused = 'Add a due date for this exhibit.';
  const separateRequest = 'Check the linked task separately before saving it.';
  const matchingRequest = 'Revise the linked-task save check and keep the completion dependency.';
  const nearMissRequest = 'Revise the linked-task save check without the completion dependency.';
  let calls = 0;
  const f = await open(t, 'TEAM', { preparation: await readDaymarkPreparationPacket(), exampleClock: () => 0, async fetchImpl(_, { body }) {
    calls++;
    const request = JSON.parse(body);
    assert.match(request.instructions, /name only the events needed for that outcome/);
    assert.match(request.instructions, /Keep dependencies the outcome requires, and show each one in an ordered example/);
    assert.match(request.instructions, /Treat fixed host behavior as a fact, not a choice/);
    assert.match(request.instructions, /prepare the rule and state any material interpretation or limit in the agreement/);
    assert.match(request.instructions, /Ask only if an unresolved business choice changes the result/);
    assert.match(request.instructions, /Explain unsupported requirements; never silently weaken them/);
    assert.match(request.instructions, /For a limit, say what Daymark can or cannot do\./);
    assert.doesNotMatch(request.instructions, /wait for agreement before preparing a different rule/);
    const { currentUserMessage, currentContext: context } = JSON.parse(request.input.find(item => item.role === 'user').content);
    assert.match(context.semantics.operations['tasks.linkedTask'].does, /the read fails and the task stays open/);
    assert.match(context.isolation.facts.timingExample, /^tasks\.saveThenClearDue saves a dated task and clears the date before TaskCreated runs\.$/);
    assert.equal(Object.hasOwn(context.isolation.facts, 'missingSourceValue'), false);
    const defaults = context.semantics.limits.filter(limit => limit.includes('skip only the dependent action'));
    assert.equal(defaults.length, 1);
    assert.match(defaults[0], /^TaskCreated rules read the task as it is when they run.*successful read lacks a value to copy.*default for a new rule.*leave the task saved/);
    assert.match(defaults[0], /explicit supported alternative.*limit in the agreement.*Do not treat a failed read as a missing value or weaken an explicit requirement/);
    assert.doesNotMatch(context.isolation.facts.operations, /saveThenClearDue/);
    assert.match(JSON.stringify(requestTool(request)), /tasks\.saveThenClearDue/);
    const candidate = linkedReviewCandidate(context, { title, assignee: 'leo', extraTask: false });
    const [creation, completion] = candidate.programs;
    const source = JSON.parse(creation.source);
     source.steps.splice(1, 0, { id: 'exhibit', let: { cel: '"exhibit" in task.tags && has(task.dueAt)' } });
    Object.assign(source.steps.at(-1), { when: 'exhibit' });
    source.steps.at(-1).args.dueAt = { cel: `has(task.dueAt) ? task.dueAt : timestamp("${date}")` };
    source.return.record.status = { cel: 'exhibit ? "CREATED" : "NO_OP"' };
    creation.source = JSON.stringify(source);
    const gate = JSON.parse(completion.source);
    gate.return.record.decision = { cel: 'linked.status == "OPEN" ? "DENY" : "ALLOW"' };
    gate.return.record.message = { cel: 'linked.status == "OPEN" ? "Finish the linked review first." : ""' };
    completion.source = JSON.stringify(gate);
    const model = context.entries.find(entry => entry.entrypoints.TaskBeforeCreate);
    candidate.programs.unshift({ entrypoint: 'TaskBeforeCreate', model: model.model.digest,
      source: JSON.stringify({ language: 'keir/3', name: 'exhibit-due', entrypoint: 'TaskBeforeCreate',
        domain: { ...model.domain, fingerprint: model.model.digest },
        steps: [{ id: 'blocked', let: { cel: '"exhibit" in input.tags && !input.hasDueDate' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { literal: refused } } } }) });
    candidate.agreement.outcomes.push('Refuse an exhibit with no due date.');
    candidate.agreement.exclusions.push('If the due date has been removed before the after-save read, no linked task is created.');
    const links = candidate.agreement.dependencies;
    links.push({ outcome: 2, hooks: ['TaskBeforeCreate'], mode: 'independent', links: [] });
    const replacement = [matchingRequest, nearMissRequest].includes(currentUserMessage);
    if (currentUserMessage === separateRequest || replacement) {
      const relationship = context.semantics.relationships.findIndex(({ from, to, during }) =>
        from === 'tasks.create' && to === 'TaskBeforeCreate' && during === 'TaskCreated');
      assert.ok(relationship >= 0);
      Object.assign(links[1], { mode: 'linked', hooks: ['TaskBeforeCreate', 'TaskCreated'], links: [
        { relationship, from: { hook: 'TaskCreated', step: 'make' }, to: { hook: 'TaskBeforeCreate', step: null }, example: 'Order' },
      ] });
    }
    if (calls === 1) links[0].links[0].relationship = 63;
    const [ordered] = candidate.cases;
    Object.assign(ordered.actions[0].args, { tags: ['exhibit'], dueAt: date });
    for (const row of ordered.expected) {
      row.facts.dueAt = date;
      if (row.step !== 'Child') row.facts.tags = ['exhibit'];
    }
    ordered.expected[0].facts.createdDetails.dueAt = date;
    const quiet = { ...ordered.expected.at(-1).facts, tags: [], dueAt: '' };
     const add = (id, tags, dueAt, facts, operation = 'tasks.save') => ({ id, initial: {}, actions: [
       { id: 'Save', operation, args: { title: id, notes: '', priority: 'normal', tags, dueAt } },
    ], expected: [{ step: 'Save', facts }] });
    // A short save case isolates assignment and timing from the later completion checks.
    candidate.cases.push(add('DatedExhibit', ['exhibit'], date, structuredClone(ordered.expected[0].facts)));
    candidate.cases.push(add('UndatedExhibit', ['exhibit'], null,
      { ...quiet, tags: ['exhibit'], status: 'NOT_SAVED', statusCode: 422, message: refused }));
     candidate.cases.push(add('OtherTask', [], null, { ...quiet, status: 'OPEN', statusCode: 201 }));
     candidate.cases.push(add('DatedNonExhibit', [], date, { ...quiet, status: 'OPEN', statusCode: 201, dueAt: date }));
     candidate.cases.push(add('DateClearedBeforeRule', ['exhibit'], date,
     { ...quiet, status: 'OPEN', statusCode: 201, tags: ['exhibit'] }, 'tasks.saveThenClearDue'));
    const args = candidateArgs(candidate, requestTool(request));
    if (replacement) {
      if (currentUserMessage === nearMissRequest) Object.assign(args.candidate.agreement.dependencies[0], { mode: 'independent', links: [] });
      const correction = request.input.findLast(item => item.type === 'function_call_output');
      if (correction) {
        const result = JSON.parse(correction.output);
        assert.equal(result.remainingAttempts, 1);
        assert.deepEqual(result.diagnostics, [{ code: 'LINK_UNAVAILABLE', path: '/agreement/dependencies/1/links/0' }]);
        assert.ok(!Object.hasOwn(result, 'linkClaims'));
        args.candidate.agreement.exclusions.push('An unrelated change during correction.');
      } else args.candidate.agreement.dependencies[1].links[0].from.step = 'MissingSaveStep';
      const { kind, id } = context.editSource;
      args.change = { kind, id, quote: currentUserMessage, change: currentUserMessage,
        includeProjects: [], excludeProjects: [], changeDefaults: false };
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
      output: [{ type: 'function_call', call_id: randomUUID(), name: 'prepare_candidate',
        arguments: JSON.stringify(args) }] });
  } });
  const before = snapshot(f.db);
  const offer = await f.send('Require an exhibit due date, assign a linked label task to Leo on the same date, and wait for it before completing the exhibit.', 'new');
  const diagnostic = JSON.parse(f.db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(offer.id).state);
  assert.equal(offer.canConfirm, true, JSON.stringify({ offer, rejections: diagnostic.preparationRejections }));
  assert.equal(calls, 2);
  const exact = offer.offer.miniApp;
  assert.equal(exact.programs.length, 3);
  // An altered program can exceed the native example deadline under load. Its
  // unverified check may be shown as a gap, but cannot qualify an Apply.
  assert.ok(exact.review.gaps.every(gap => !gap.checked), JSON.stringify(exact.review.gaps));
  const preview = await f.ok(f.at('suggestion-preview', offer.id) +
    `&${new URLSearchParams({ runId: offer.runId, version: offer.version, offerDigest: offer.offer.digest })}`);
   assert.deepEqual(preview.outcomes.map(({ status }) => status), Array(6).fill('PASS'));
  assert.equal(preview.canApply, exact.review.gaps.length === 0);
  assert.equal(exact.review.dependencies[0].links[0].example, 'Order');
  const separate = await f.send(separateRequest, 'new');
  assert.equal(calls, 3);
  assert.equal(separate.status, 'AWAITING_USER', JSON.stringify(separate));
  assert.equal(separate.offer.miniApp.review.dependencies[1].links[0].from.step, 'make');
  assert.equal(separate.offer.miniApp.review.dependencies[1].links[0].declaration.during, 'TaskCreated');
  assert.match(separate.offer.miniApp.review.dependencies[1].links[0].display.sameObject, /If it stops the save, the new task isn’t created/);
  const separatePreview = await f.ok(f.at('suggestion-preview', separate.id) +
    `&${new URLSearchParams({ runId: separate.runId, version: separate.version, offerDigest: separate.offer.digest })}`);
   assert.deepEqual(separatePreview.outcomes.map(({ status }) => status), Array(6).fill('PASS'));
  assert.equal(separatePreview.canApply, separate.offer.miniApp.review.gaps.length === 0);
  assert.deepEqual(snapshot(f.db), before);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tasks WHERE project_id=?').get(f.project).count, 0);

  const evidence = () => f.db.prepare('SELECT * FROM team_evidence').all();
  const beforeEvidence = evidence();
  let current = separate;
  // The near miss runs second to catch retention of the specific explanation across Sends.
  for (const [text, expected] of [
    [matchingRequest, /^The before-save rule would also check the linked task, but these examples couldn’t show that check separately\./],
    [nearMissRequest, /^Daymark couldn’t check a revised version of the rule\./],
  ]) {
    const callsBefore = calls;
    current = await f.send(text, separate.id, {
      shown: { kind: 'proposal', id: separate.offer.digest, offerDigest: separate.offer.digest },
    });
    assert.equal(calls - callsBefore, 2);
    assert.equal(current.offer.digest, separate.offer.digest);
    assert.match(current.messages.at(-1).text, expected);
    assert.match(current.messages.at(-1).text, /No draft was saved by this request\./);
    const { lastPreparationRejection } = JSON.parse(f.db.prepare('SELECT state FROM authoring_conversations WHERE id=?').get(separate.id).state);
    assert.deepEqual(lastPreparationRejection.rejections.map(({ code }) => code), ['LINK_UNAVAILABLE', 'REPAIR_CHANGED_CANDIDATE']);
    assert.deepEqual(snapshot(f.db), before);
    assert.deepEqual(evidence(), beforeEvidence);
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM tasks WHERE project_id=?').get(f.project).count, 0);
  }

  const { conversation: { confirmation } } = await f.ok(f.at('confirm', separate.id), f.offered(current));
  assert.equal(confirmation.status, 'CHECKED', JSON.stringify(confirmation));
  const { source_bundle, artifacts, manifest } = f.db.prepare(
    'SELECT source_bundle, artifacts, manifest FROM team_revisions WHERE revision_id=?').get(confirmation.revisionId);
  const source = JSON.parse(source_bundle);
  assert.equal(source.proofVersion, 3);
  const bundle = readTeamMiniApp(f.project, source, JSON.parse(artifacts), JSON.parse(manifest));
  const { report } = f.db.prepare('SELECT report FROM team_evidence WHERE id=?').get(confirmation.evidenceId);
  const savedReport = JSON.parse(report);
  assert.equal(miniAppEligible(bundle, savedReport), true);
  const { caseDigest, invocations } = savedReport.cases[0];
  assert.deepEqual(invocations.slice(0, 3), [
    { step: invocations[0].step, entrypoint: 'TaskBeforeCreate' },
    { step: invocations[0].step, entrypoint: 'TaskCreated' },
    { step: invocations[0].step, entrypoint: 'TaskBeforeCreate', nested: { from: 'TaskCreated', writeStep: 'make' } },
  ]);
  const parentOnly = invocations.filter(({ nested }) => !nested);
  Object.assign(savedReport.cases[0], { invocations: parentOnly,
    invocationDigest: digest(json({ executableIdentity: bundle.executableIdentity, caseDigest, invocations: parentOnly })) });
  assert.equal(miniAppEligible(bundle, savedReport), false);
});

test('a fresh Team discussion after Turn off also ignores a newer draft that was never turned on', async t => {
  const f = await open(t, 'TEAM'), original = await f.create('follow up', 'new');
  const second = await f.send('follow up', original);
  assert.equal((await f.ok(f.at('confirm', original), f.offered(second))).conversation.confirmation.status, 'CHECKED');
  assert.notEqual(f.selection().revision_id, f.db.prepare('SELECT revision_id FROM team_drafts WHERE project_id=?').get(f.project).revision_id);
  // While version 1 is still in use, a new discussion changes the saved rule.
  await f.send('What now?', 'new');
  assert.ok(f.contexts.at(-1).prior);
  await f.stop();
  const fresh = await f.send('require notes', 'new');
  assert.equal(f.contexts.at(-1).prior, null);
  assert.equal(fresh.status, 'AWAITING_USER', JSON.stringify(fresh));
  await f.send('And then?', original);
  assert.deepEqual(f.contexts.at(-1).prior.programs.map(program => program.entrypoint), ['TaskCompleted'], 'Resuming keeps the saved draft.');
  const saved = await f.ok(f.at('confirm', fresh.id), f.offered(fresh));
  assert.equal(saved.conversation.confirmation.status, 'CHECKED');
  const before = snapshot(f.db);
  assert.equal((await f.call(f.at('confirm', original), f.offered(second))).statusCode, 409);
  assert.deepEqual(snapshot(f.db), before);
});

for (const scope of ['TEAM', 'PERSONAL']) test(`an interrupted ${scope} recheck stays recoverable without the assistant`, async t => {
  const f = await open(t, scope), at = command => f.at(command, scope === 'TEAM' ? 'new' : undefined);
  await f.create(scope === 'TEAM' ? 'linked review' : 'two events', scope === 'TEAM' ? 'new' : undefined);
  const active = f.selection?.()?.revision_id;
  await f.stop();
  if (scope === 'TEAM') teamProjectService(f.db).addMember('maya', f.project, { userId: 'sam' });
  else f.db.prepare("UPDATE extension_selections SET generation=generation+2 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run();
  const stale = await f.review();
  const interrupt = async token => {
    f.db.exec(`CREATE TEMP TRIGGER lost_check BEFORE INSERT ON ${scope === 'TEAM' ? 'team_evidence' : 'extension_evidence'} BEGIN SELECT RAISE(ABORT,'test interruption'); END`);
    try { return (await f.ok(at('recheck'), { token })).review; } finally { f.db.exec('DROP TRIGGER lost_check'); }
  };
  let lost = await interrupt(stale.recheckToken);
  assert.deepEqual([lost.draftVersion, lost.unchecked, lost.approved, lost.eligible, lost.on, lost.token], [stale.draftVersion + 1, true, false, false, false, null]);
  const reopened = await f.review();
  assert.equal(reopened.recheckToken, lost.recheckToken, 'Reopening shows the same recoverable state.');
  lost = await interrupt(reopened.recheckToken); // A second interruption is still recoverable.
  const before = snapshot(f.db);
  for (const command of ['recheck', 'approve', 'activate']) assert.equal((await f.call(at(command), { token: reopened.recheckToken })).statusCode, 409);
  assert.deepEqual(snapshot(f.db), before);
  if (scope === 'TEAM') {
    f.db.exec('SAVEPOINT revoked');
    f.db.prepare('UPDATE team_revisions SET revoked_at=? WHERE revision_id=?').run(Date.now(), active);
    const refused = await f.review();
    assert.deepEqual([refused.revoked, refused.recheckToken, refused.token], [true, undefined, null]);
    f.db.exec('ROLLBACK TO revoked; RELEASE revoked');
  }
  const checked = (await f.ok(at('recheck'), { token: lost.recheckToken })).review;
  assert.deepEqual([checked.unchecked, checked.eligible, checked.approved, checked.on], [undefined, true, false, false]);
  await f.decide('approve');
  assert.equal((await f.decide('activate')).on, true);
  assert.equal(f.contexts.length, 1);
});

for (const scope of ['TEAM', 'PERSONAL']) test(`a ${scope} draft whose first check was lost can be checked while the version it replaces stays on`, async t => {
  const f = await open(t, scope), id = await f.create('follow up', scope === 'TEAM' ? 'new' : undefined);
  const target = scope === 'TEAM' ? id : undefined, active = () => scope === 'TEAM' ? f.selection()
    : { ...f.db.prepare("SELECT revision_id,generation FROM extension_selections WHERE owner_id='maya' AND hook_id='TaskCompleted'").get() };
  const first = active(), offer = await f.send('follow up', target);
  f.db.exec(`CREATE TEMP TRIGGER lost_check BEFORE INSERT ON ${scope === 'TEAM' ? 'team_evidence' : 'extension_evidence'} BEGIN SELECT RAISE(ABORT,'test interruption'); END`);
  const lost = await f.ok(f.at('confirm', target), f.offered(offer));
  f.db.exec('DROP TRIGGER lost_check');
  assert.equal(lost.conversation.confirmation.status, 'SAVED_UNCHECKED');
  const view = await f.review();
  assert.deepEqual([view.draftVersion, view.unchecked, view.on, view.approved, view.token, view.replacesActive], [2, true, false, false, null, true]);
  assert.ok(view.recheckToken);
  assert.deepEqual(active(), first);

  // The token is only good for the exact selection it was read with.
  const table = scope === 'TEAM' ? 'team_selections' : 'extension_selections';
  f.db.exec('SAVEPOINT changed');
  f.db.prepare(`UPDATE ${table} SET generation=generation+1 WHERE revision_id=?`).run(first.revision_id);
  const before = snapshot(f.db);
  assert.equal((await f.call(f.at('recheck', target), { token: view.recheckToken })).statusCode, 409);
  assert.deepEqual(snapshot(f.db), before);
  assert.equal((await f.review()).recheckToken, undefined, 'Another selection is not the one this version was prepared to replace.');
  f.db.exec('ROLLBACK TO changed; RELEASE changed');

  const checked = (await f.ok(f.at('recheck', target), { token: view.recheckToken })).review;
  assert.deepEqual([checked.draftVersion, checked.unchecked, checked.eligible, checked.approved, checked.on, checked.replacesActive], [3, undefined, true, false, false, true]);
  assert.deepEqual(active(), first, 'Checking changes nothing in use.');
  assert.equal((await f.call(f.at('activate', target), { token: checked.token })).statusCode, 409, 'It needs its own approval.');
  await f.decide('approve');
  assert.deepEqual(active(), first);
  assert.equal((await f.decide('activate')).on, true);
  assert.notEqual(active().revision_id, first.revision_id);
});

test('a check that only a member change made stale does not claim the selection changed', async t => {
  const f = await open(t, 'TEAM'), id = await f.create('linked review', 'new');
  await f.stop();
  teamProjectService(f.db).addMember('maya', f.project, { userId: 'sam' });
  const { selectionChanged, recheckToken } = await f.review();
  assert.equal(selectionChanged, undefined);
  assert.ok(recheckToken, id);
});

test('an unnamed rule is named by what its review says, and by its request only until then', async t => {
  const review = { rules: [{ entrypoint: 'TaskCompleted', event: 'After a task is completed', actions: [{ does: 'Create a task', values: [{ label: 'title', value: '“Send note”' }] }] }] };
  assert.equal(ruleName(review.rules), 'After a task is completed: create a task, title “Send note”');
  assert.equal(ruleName([{ event: 'Before a lot is released', refuses: { when: 'always', shows: [] }, actions: [] }]), 'Before a lot is released: may stop the action');
  assert.equal(ruleName([]), undefined);
  const f = await open(t, 'PERSONAL');
  await f.send('What would you suggest?');
  assert.equal((await f.ok('/api/extensions')).items.find(item => item.displayName?.startsWith('Request: '))?.displayName, 'Request: What would you suggest?');
});

test('a fresh Team proposal still loses to a draft or selection that changed before Confirm', async t => {
  const f = await open(t, 'TEAM'), original = await f.create('follow up', 'new');
  await f.stop();
  const fresh = await f.send('require notes', 'new');
  assert.equal(fresh.canConfirm, true);
  const resumed = await f.send('follow up', original);
  await f.ok(f.at('confirm', original), f.offered(resumed));
  const before = snapshot(f.db);
  assert.equal((await f.ok(f.at('', fresh.id))).conversation.canConfirm, false);
  assert.equal((await f.call(f.at('confirm', fresh.id), f.offered(fresh))).statusCode, 409);
  assert.deepEqual(snapshot(f.db), before);
});

test('a stopped Team rule turns on again with a new receipt, without asking the assistant', async t => {
  const f = await open(t, 'TEAM');
  await f.create('linked review', 'new');
  const requests = f.contexts.length, on = await f.review();
  const child = async parent => until(async () => (await f.ok(`/api/tasks/${parent.id}/reaction?trigger=TaskCreated`)).receipt?.value);
  const complete = item => f.call(`/api/tasks/${item.id}/complete`, {});
  const admission = item => f.db.prepare('SELECT r.activation_id,a.revision_id FROM team_admissions a LEFT JOIN shared_completion_roots r ON r.root_id=a.event_id WHERE a.source_task_id=?').get(item.id);
  const before = await f.task({ title: 'Before stop' }), beforeChild = await child(before), beforeAdmission = admission(before);
  const preStop = await f.review();
  await f.stop();
  const off = await f.review();
  assert.deepEqual([off.on, off.approved, off.turnedOff], [false, true, true]);
  assert.ok(off.token);
  assert.notEqual(off.token, preStop.token);
  const during = await f.task({ title: 'While off' });
  assert.equal(admission(during)?.activation_id ?? null, null, 'A task added while the rule is off stays unbound.');

  const again = await f.ok(f.at('activate', 'new'), { token: off.token });
  assert.equal(again.review.on, true);
  assert.equal(again.review.draftVersion, on.draftVersion);
  assert.equal(f.contexts.length, requests);
  const receipts = f.db.prepare('SELECT id,revision_id,approval_id,generation FROM team_activations ORDER BY rowid').all();
  assert.equal(receipts.length, 2);
  assert.notEqual(receipts[0].id, receipts[1].id);
  assert.deepEqual([receipts[1].revision_id, receipts[1].approval_id, receipts[1].generation],
    [receipts[0].revision_id, receipts[0].approval_id, receipts[0].generation + 2]);
  assert.equal((await f.call(f.at('activate', 'new'), { token: off.token })).statusCode, 409, 'A used token cannot turn it on twice.');

  const after = await f.task({ title: 'After restart' }), afterChild = await child(after);
  assert.equal(admission(after).activation_id, receipts[1].id);
  assert.deepEqual(admission(before), beforeAdmission);
  assert.equal(beforeAdmission.activation_id, receipts[0].id);
  assert.equal((await complete(during)).statusCode, 200);
  assert.equal((await complete(before)).statusCode, 422);
  assert.equal((await complete(afterChild)).statusCode, 200);
  assert.equal((await complete(before)).statusCode, 422, 'Finishing the later linked task does not release the earlier one.');
  assert.equal((await complete(beforeChild)).statusCode, 200);
  assert.equal((await complete(before)).statusCode, 200);
  assert.equal((await complete(after)).statusCode, 200);
});

test('Team restart rejects stale tokens, lost permission and a revoked version without writing', async t => {
  const f = await open(t, 'TEAM');
  await f.create('follow up', 'new');
  await f.stop();
  const { token: first } = await f.review();
  await f.decide('activate');
  await f.stop();
  const unchanged = async token => {
    const before = snapshot(f.db), response = await f.call(f.at('activate', 'new'), { token });
    assert.ok([403, 404, 409].includes(response.statusCode), response.body);
    assert.deepEqual(snapshot(f.db), before);
  };
  await unchanged(first); // Another activation and stop happened after this token was issued.
  const { token } = await f.review();
  f.db.prepare("UPDATE project_members SET role='MEMBER' WHERE user_id='maya' AND project_id=?").run(f.project);
  await unchanged(token);
  f.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='maya' AND project_id=?").run(f.project);
  await f.decide('activate');
  await f.stop('revocations');
  const revoked = await f.review();
  assert.deepEqual([revoked.token, revoked.recheckToken ?? null], [null, null]);
  await unchanged(token);
});

test('a stopped Team rule whose check no longer matches needs a new check and approval, still without the assistant', async t => {
  const f = await open(t, 'TEAM');
  await f.create('linked review', 'new');
  await f.stop();
  teamProjectService(f.db).addMember('maya', f.project, { userId: 'sam' }); // The saved check covers the earlier members only.
  const stale = await f.review();
  assert.equal(stale.token, null);
  assert.ok(stale.recheckToken, JSON.stringify(stale));
  const checked = (await f.ok(f.at('recheck', 'new'), { token: stale.recheckToken })).review;
  assert.deepEqual([checked.draftVersion, checked.approved, checked.eligible, checked.on], [stale.draftVersion + 1, false, true, false]);
  const rows = f.db.prepare('SELECT source_bundle,artifacts FROM team_revisions ORDER BY rowid').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].artifacts, rows[0].artifacts);
  const [before, after] = rows.map(row => JSON.parse(row.source_bundle));
  for (const part of ['programs', 'cases', 'agreement']) assert.deepEqual(after[part], before[part]);
  assert.equal((await f.call(f.at('recheck', 'new'), { token: stale.recheckToken })).statusCode, 409);
  await f.decide('approve');
  assert.equal((await f.decide('activate')).on, true);
  assert.equal(f.contexts.length, 1);
});

test('a stopped Personal rule turns on again only while every task event it uses is untouched', async t => {
  const f = await open(t, 'PERSONAL');
  await f.create('two events');
  const hooks = () => f.db.prepare("SELECT hook_id,revision_id,generation FROM extension_selections WHERE owner_id='maya' ORDER BY hook_id").all().map(row => ({ ...row }));
  const chosen = hooks().filter(row => row.revision_id).map(row => row.hook_id);
  assert.equal(chosen.length, 2, 'The rule uses two task events.');
  const early = await f.task({ title: 'Early', tags: ['ready'] });
  const settledEvent = async item => until(async () => (await f.ok(`/api/tasks/${item.id}/reaction?trigger=TaskCreated`)).receipt);
  await settledEvent(early);
  const pins = () => f.db.prepare('SELECT * FROM shared_personal_completion_pins ORDER BY event_id').all();
  await f.stop();
  const revoked = pins(), before = hooks();
  assert.ok(revoked.length && revoked.every(pin => pin.revoked_at !== null));
  const off = await f.review();
  assert.deepEqual([off.turnedOff, off.approved, off.on], [true, true, false]);
  assert.equal((await f.ok(f.at('activate'), { token: off.token })).review.on, true);
  assert.deepEqual(hooks(), before.map(row => chosen.includes(row.hook_id) ? { ...row, revision_id: hooks().find(now => now.hook_id === row.hook_id).revision_id,
    generation: row.generation + 1 } : row));
  assert.deepEqual(pins(), revoked, 'Turning it on again does not revive work revoked by the stop.');
  assert.equal(f.contexts.length, 1);
  await f.stop();
  const ready = await f.review();
  assert.ok(ready.token, 'A second stop can be followed by another restart.');

  // Another rule used one of the two events in between. The first event's own history still looks complete.
  f.db.prepare("UPDATE extension_selections SET generation=generation+2 WHERE owner_id='maya' AND hook_id=?").run(chosen[0] === 'TaskCreated' ? chosen[1] : chosen[0]);
  const state = snapshot(f.db);
  assert.equal((await f.call(f.at('activate'), { token: ready.token })).statusCode, 409);
  assert.deepEqual(snapshot(f.db), state);
  const partial = await f.review();
  assert.equal(partial.token, null);
  const checked = (await f.ok(f.at('recheck'), { token: partial.recheckToken })).review;
  assert.deepEqual([checked.approved, checked.eligible, checked.on, checked.draftVersion], [false, true, false, ready.draftVersion + 1]);
  await f.decide('approve');
  assert.equal((await f.decide('activate')).on, true);
  assert.equal(f.contexts.length, 1);
});

for (const [request, op] of [['either tag', 'any'], ['both tags', 'all']]) test(`the list describes the complete ${op}-tag condition and names, waits and turns off honestly`, async t => {
  const f = await open(t, 'PERSONAL');
  const item = async () => (await f.ok('/api/extensions')).items[0];
  assert.equal((await item()).unused, true, 'Opening Studio alone is not saved work.');
  await f.send(request);
  assert.deepEqual([(await item()).unused, (await item()).displayName, (await item()).waiting], [undefined, `Request: ${request}`, 'proposal']);
  const again = await f.login('maya');
  assert.equal((await again('/api/extensions')).json().items[0].waiting, 'expired', 'A proposal belongs to the session it was made in.');
  assert.deepEqual([(await again(f.at(''))).json().conversation.offerStale, (await item()).waiting], [true, 'proposal']);
  const { conversation } = await f.ok(f.at(''));
  await f.ok(f.at('confirm'), f.offered(conversation));
  const saved = await item();
  assert.equal(saved.waiting, undefined);
  const { coverage, conditions, when } = saved.draft.ruleDescription;
  assert.equal(coverage, 'complete');
  if (op === 'any') assert.deepEqual(when, { op, children: [0, 1] });
  assert.deepEqual(conditions.map(({ field, value }) => [field, value]), [['tag', 'client'], ['tag', 'due-soon']]);
  await f.decide('approve'); await f.decide('activate');
  assert.equal((await f.ok('/api/extensions')).selection.eligible, true);
  await f.stop();
  assert.equal((await item()).turnedOff, true);
});

test('a multi-event Personal rule is never described as only its main event', async t => {
  const f = await open(t, 'PERSONAL');
  await f.create('two events');
  const { ruleDescription } = (await f.ok('/api/extensions')).items[0].draft;
  assert.deepEqual([ruleDescription.coverage, ruleDescription.reason], ['partial', 'PRIMARY_HOOK_ONLY']);
});

test('a Team member sees that a rule is in use, never its source, examples or discussion', async t => {
  const f = await open(t, 'TEAM'), member = await f.login('leo'), outsider = await f.login('sam'), url = `/api/projects/${f.project}/rules`;
  assert.deepEqual((await member(url)).json(), { inUse: false, rules: [], tasks: true });
  await f.create('linked review', 'new');
  // The scripted packet writes no host review, so store one with the fields the real packet writes.
  const row = f.db.prepare('SELECT revision_id,source_bundle FROM team_revisions WHERE project_id=? AND revision_id=?').get(f.project, f.selection().revision_id);
  const bundle = JSON.parse(row.source_bundle);
  bundle.review = { gaps: [{ rule: 'private gap' }], examples: [{ id: 'private example' }], rules: [{ entrypoint: 'TaskCreated', event: 'After a task is saved', program: 0, notes: ['private note'], handled: [], ifFails: 'x',
    actions: [{ does: 'Create a task', when: 'always', values: [{ label: 'title', value: '“Check intake”' }], unset: [], later: [], ifNot: 'x', ifUnknown: 'x' }] }] };
  const guards = f.db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='team_revisions'").all();
  for (const { name } of guards) f.db.exec(`DROP TRIGGER "${name}"`);
  f.db.prepare('UPDATE team_revisions SET source_bundle=? WHERE revision_id=?').run(JSON.stringify(bundle), row.revision_id);
  const seen = (await member(url)).json();
  assert.deepEqual(seen, { tasks: true, inUse: true, rules: [{ entrypoint: 'TaskCreated', event: 'After a task is saved',
    actions: [{ does: 'Create a task', when: 'always', values: [{ label: 'title', value: '“Check intake”' }] }] }] });
  assert.equal((await member(`/api/projects/${f.project}/capability`)).statusCode, 403);
  assert.equal((await outsider(url)).statusCode, 404);
});
