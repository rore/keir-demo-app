import { test, expect } from '@playwright/test';
import { clickConfirm, openExactExamples, showConversation, showRule } from '../fixtures/studio-review.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { start } from '../../src/server.mjs';
import { loadDaymarkPreparationPacket, readDaymarkPreparationPacket } from '../../src/preparation-packet.mjs';
import { createCompiler } from '../../src/compiler.mjs';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { COMPOSED_MANIFEST } from '../../src/shared-task-bundle.mjs';
import { taskService } from '../../src/data.mjs';
import { readTeamMiniApp } from '../../src/mini-app-native-check.mjs';
import { teamProjectService } from '../../src/team-native.mjs';
import { installTeamRevision } from '../../src/team-runtime.mjs';
import { seedTaskEffectBinding } from '../fixtures/task-effect-schema.mjs';
import { admitTaskDraft, seedEarlierTeamDiscussion } from '../fixtures/task-authoring.mjs';
import { sharedStudioHost, linkedReviewCandidate, followUpRequest, editRequest, otherRequest, invalidRequest, scopeQuestion, interruptedRequest, tagged } from '../fixtures/shared-studio-host.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { describeCatalog } from '../fixtures/host-semantics.mjs';
import { compileJvmLotHost } from '../fixtures/jvm-lot-host.mjs';
import { createTeamCapability } from '../../src/team-capability.mjs';
import { createTaskCreateGuard } from '../../src/task-create-guard.mjs';
import { createSharedCompletion } from '../../src/shared-completion.mjs';
import { candidateArgs, programSource, requestTool } from '../fixtures/candidate-wire.mjs';
import { digest, json, sharedCompletionDefinition, sharedCreatedDefinition } from '../../src/extension-catalog.mjs';
import { sourceUpdateOffer } from '../fixtures/shared-task-bundle.mjs';

function checkInstructions(request, pinned, editing) {
  assert.ok(request.instructions.startsWith(`${pinned}\n\n`));
  const guidance = request.instructions.slice(pinned.length);
  assert.match(guidance, /describe what happens in everyday terms/i);
  assert.equal(guidance.includes('Only prepare an explicit change to the displayed version'), editing);
  const change = requestTool(request)?.parameters.properties.change;
  assert.equal(Boolean(change), editing);
  if (change) assert.ok(['kind', 'id', 'quote', 'change', 'changeDefaults'].every(key => change.required.includes(key)));
}

async function signIn(request, host, userId) {
  const session = await (await request.get(host.origin + '/api/session')).json();
  const login = await request.post(host.origin + '/api/session', { data: { userId },
    headers: { origin: host.origin, 'x-session-context': session.contextToken } });
  expect(login.ok()).toBe(true);
  return { origin: host.origin, 'x-session-context': (await login.json()).contextToken };
}

async function enter(page, host, scope) {
  await page.goto(host.origin);
  await page.getByRole('button', { name: /Continue as Maya/ }).click();
  await page.getByRole('button', { name: 'Customizations', exact: true }).click();
  const project = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
  await page.getByLabel('Personal or Team project').selectOption(project);
  await page.getByRole('button', { name: 'New customization', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Customization Studio' })).toBeVisible();
  await expect(page.locator('.rs-chat-head').getByText(scope === 'TEAM' ? 'Team admin' : 'Personal', { exact: true })).toBeVisible();
}
// Daymark compiles a proposal and tries its examples before showing it.
const proposed = { timeout: 45_000 };
const checkOffer = scope => scope.getByRole('button', { name: 'Check and preview', exact: true });
async function send(page, text) {
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  await showConversation(page);
  await box.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(box).toHaveValue('');
}

function padDiscussion(db, conversationId) {
  const { n: sequence } = db.prepare('SELECT max(sequence) AS n FROM authoring_messages WHERE conversation_id=?').get(conversationId);
  const insert = db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)');
  for (let i = 1; i <= 22; i++) {
    const id = `paged-text-${i}`, role = i % 2 ? 'user' : 'assistant';
    insert.run(conversationId, 'maya', sequence + i, id, JSON.stringify({ id, role, kind: 'text', text: 'More discussion' }));
  }
}

async function studioPreparationPacket() {
  const packet = await readDaymarkPreparationPacket();
  assert.ok(packet, 'The installed authoring SDK must supply the preparation packet.');
  return packet;
}

test('missing examples return to the exact proposal without submitting', async ({ page }) => {
  test.setTimeout(120_000);
  const first = 'Create a follow-up when a completed task has both tags.';
  const appended = 'Keep this rule and add the missing examples.';
  const candidate = tagged('&&', { complete: true });
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(), proposals: {
    [first]: context => {
      const proposal = candidate(context);
      proposal.cases = proposal.cases.filter(({ id }) => id === 'Both' || id === 'Other');
      return proposal;
    },
    [appended]: context => {
      const proposal = candidate(context);
      proposal.cases = [...context.editSource.cases, ...proposal.cases.filter(({ id }) => id !== 'Both' && id !== 'Other')];
      return proposal;
    },
  } });
  try {
    await enter(page, host, 'TEAM');
    await send(page, first);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await expect(checkOffer(proposal)).toBeEnabled(proposed);
    const writes = [];
    page.on('request', request => { if (request.method() !== 'GET') writes.push(request); });
    const read = () => host.db.prepare('SELECT view FROM authoring_conversations WHERE owner_id=?').get('maya');
    const original = JSON.parse(read().view).proposal;
    const snapshot = () => ['tasks', 'team_revisions', 'team_evidence', 'team_approvals', 'team_activations', 'team_selections']
      .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const saved = snapshot();
    const isPreview = url => url.pathname.endsWith('/suggestion-preview');
    const previewResponse = () => page.waitForResponse(response => isPreview(new URL(response.url())));
    for (const status of ['FAIL', 'INCONCLUSIVE']) {
      await page.route(isPreview, route => route.fulfill({ json: {
        eligible: false, canApply: false, results: null, outcomes: [{ status }], observations: [],
      } }), { times: 1 });
      const response = previewResponse();
      await checkOffer(proposal).click();
      await response;
      await expect(proposal).toContainText('Daymark couldn’t verify the full change.');
      await expect(proposal.getByRole('button', { name: 'Add missing examples' })).toHaveCount(0);
    }
    const response = previewResponse();
    await checkOffer(proposal).click();
    const preview = await (await response).json();
    expect(preview.eligible).toBe(false);
    expect(preview.token).toBeUndefined();
    expect(preview.outcomes.length).toBeGreaterThan(0);
    expect(preview.outcomes.every(({ status }) => status === 'PASS')).toBe(true);
    for (const [width, height] of [[1280, 720], [390, 664], [844, 390]]) {
      await page.setViewportSize({ width, height });
      await showConversation(page);
      await composer.fill(width === 1280 ? '' : appended);
      await showRule(page);
      const next = proposal.getByRole('button', { name: 'Add missing examples', exact: true });
      await expect(proposal).toContainText('some parts of this suggestion still need an example');
      await expect(checkOffer(proposal)).toHaveCount(0);
      await expect(proposal.getByRole('button', { name: /^(Turn on|Approve|Save for later)$/ })).toHaveCount(0);
      await next.click();
      await expect(composer).toBeFocused();
      if (width === 1280) await expect(composer).toHaveValue(/Keep the rule and the existing examples unchanged/);
      else await expect(composer).toHaveValue(appended);
      await expect(page.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
      expect(writes).toHaveLength(0);
      expect(snapshot()).toEqual(saved);
    }
    const repair = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/turn'));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const digestBefore = digest(json(original));
    expect((await repair).postDataJSON().shown).toEqual({ kind: 'proposal', id: digestBefore, offerDigest: digestBefore });
    await expect.poll(() => JSON.parse(read().view).proposal?.source.cases.length, proposed).toBe(4);
    await showRule(page);
    await checkOffer(proposal).click();
    await expect(proposal.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled(proposed);
    expect(writes).toHaveLength(1);
    expect(snapshot()).toEqual(saved);
  } finally { await host.app.close(); host.db.close(); }
});

test('a proposal at the example limit offers revision instead of an impossible append', async ({ page }) => {
  test.setTimeout(90_000);
  const request = 'Create a follow-up when a completed task has both tags.';
  const candidate = tagged('&&', { complete: true });
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(), proposals: {
    [request]: context => {
      const proposal = candidate(context);
      const both = proposal.cases.find(({ id }) => id === 'Both');
      const other = proposal.cases.find(({ id }) => id === 'Other');
      proposal.cases = [both, other, ...Array.from({ length: 14 }, (_, index) => ({ ...other, id: `Other${index + 1}` }))];
      return proposal;
    },
  } });
  try {
    await page.setViewportSize({ width: 390, height: 664 });
    await enter(page, host, 'TEAM');
    await send(page, request);
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await composer.fill('Keep this unsent note.');
    await showRule(page);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const response = page.waitForResponse(result => new URL(result.url()).pathname.endsWith('/suggestion-preview'));
    await checkOffer(proposal).click({ timeout: 45_000 });
    const preview = await (await response).json();
    expect(preview.eligible).toBe(false);
    expect(preview.token).toBeUndefined();
    expect(preview.outcomes).toHaveLength(16);
    expect(preview.outcomes.every(({ status }) => status === 'PASS')).toBe(true);
    const missing = proposal.getByText('The examples don’t test this:', { exact: true });
    await expect(missing).toBeVisible();
    await expect(proposal).toContainText('maximum of 16 examples');
    await expect(checkOffer(proposal)).toHaveCount(0);
    await expect(proposal.getByRole('button', { name: /^(Add missing examples|Turn on|Approve|Save for later)$/ })).toHaveCount(0);
    const writes = [];
    page.on('request', sent => { if (sent.method() !== 'GET') writes.push(sent); });
    await proposal.getByRole('button', { name: 'Revise request', exact: true }).click();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('Keep this unsent note.');
    await expect(page.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
    expect(writes).toHaveLength(0);
    expect(host.requests).toHaveLength(1);
  } finally { await host.app.close(); host.db.close(); }
});

test('unchecked error handling explains the limit and returns to editing without a Send', async ({ page }) => {
  test.setTimeout(90_000);
  const request = 'Create a linked intake follow-up when a task is added with the ready tag.';
  const edit = 'Use the same rule, but call the linked task Intake review.';
  const question = 'Why could you not change the title?';
  const explanation = 'The available task examples cannot make the task read fail.';
  const editExplanation = 'The proposed title change still has error handling I cannot check with these examples.';
  const linkedWithHandlers = title => context => {
      const candidate = linkedReviewCandidate(context, { title });
      candidate.agreement = { outcomes: [`Create “${title}” for a new task with the ready tag.`], exclusions: [] };
      const [program] = candidate.programs;
      candidate.programs = [program];
      const [example] = candidate.cases;
      const [save] = example.actions;
      const [expected] = example.expected;
      candidate.cases = [
        { ...example, id: 'Ready', actions: [{ ...save, args: { ...save.args, tags: ['ready'] } }],
          expected: [{ ...expected, facts: { ...expected.facts, tags: ['ready'] } }] },
        { ...example, id: 'Other', actions: [save], expected: [{ ...expected, facts: {
          ...expected.facts, effect: 'NONE', linked: false, createdTitle: '', createdDetails: {},
        } }] },
      ];
      const source = JSON.parse(program.source);
      const skip = { record: { status: { literal: 'NO_OP' } } };
      source.steps[0].onError = { TASK_NOT_FOUND: skip, ACCESS_DENIED: skip };
      const make = source.steps[1];
      make.onError = { PROJECT_NOT_FOUND: skip, ACCESS_DENIED: skip, KEY_PAYLOAD_MISMATCH: skip, TASK_INVALID: skip };
      make.when = 'ready';
      source.steps.splice(1, 0, { id: 'ready', let: { cel: '"ready" in task.tags' } });
      source.return.record.status = { cel: 'ready ? "CREATED" : "NO_OP"' };
      program.source = JSON.stringify(source);
      return candidate;
  };
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(),
    repairReplies: { [request]: explanation, [edit]: editExplanation },
    proposals: { [request]: linkedWithHandlers('Intake follow-up'), [edit]: linkedWithHandlers('Intake review') } });
  try {
    await page.setViewportSize({ width: 390, height: 664 });
    await enter(page, host, 'TEAM');
    await send(page, request);
    await expect.poll(() => host.requests.length, proposed).toBe(2);
    await expect(page.getByLabel('Studio conversation')).toContainText(`Assistant explanation: ${explanation}`, proposed);
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await composer.fill('Keep my unsent note.');
    await showRule(page);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const response = page.waitForResponse(result => new URL(result.url()).pathname.endsWith('/suggestion-preview'));
    await checkOffer(proposal).click();
    expect((await (await response).json())).toMatchObject({ eligible: false, canApply: false });
    await expect(proposal).toContainText('they can’t check how this suggestion handles some errors');
    await expect(proposal.getByText(/TASK_NOT_FOUND/).filter({ visible: true })).toHaveCount(0);
    await expect(proposal.getByRole('button', { name: /^(Add missing examples|Turn on|Approve|Save for later)$/ })).toHaveCount(0);
    const sent = [];
    page.on('request', outgoing => { if (outgoing.method() !== 'GET') sent.push(outgoing); });
    for (const [width, height] of [[390, 664], [844, 390], [1280, 720]]) {
      await page.setViewportSize({ width, height });
      await showRule(page);
      await proposal.getByRole('button', { name: 'Revise request', exact: true }).click();
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue('Keep my unsent note.');
      await expect(page.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
    }
    expect(sent).toHaveLength(0);
    expect(host.requests).toHaveLength(2);
    const stored = () => host.db.prepare('SELECT status,view FROM authoring_conversations WHERE owner_id=?').get('maya');
    const original = JSON.parse(stored().view).proposal;
    const originalDigest = digest(json(original));
    const editSend = page.waitForRequest(item => item.method() === 'POST' && new URL(item.url()).pathname.endsWith('/turn'));
    await send(page, edit);
    expect((await editSend).postDataJSON().shown).toEqual({ kind: 'proposal', id: originalDigest, offerDigest: originalDigest });
    await expect(page.getByText(editExplanation, { exact: false })).toHaveCount(1, proposed);
    expect(host.requests).toHaveLength(4);
    expect(stored().status).toBe('AWAITING_USER');
    expect(JSON.parse(stored().view).proposal).toEqual(original);
    await send(page, question);
    await expect.poll(() => host.requests.length, proposed).toBe(5);
    const transcript = host.requests.at(-1).transcript.messages;
    expect(transcript.filter(({ role, text }) => role === 'assistant' && text.includes(editExplanation))).toHaveLength(1);
    expect(JSON.parse(stored().view).proposal).toEqual(original);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
    await showRule(page);
    await proposal.getByText('Save a draft first', { exact: true }).click();
    await proposal.getByRole('button', { name: 'Confirm and check', exact: true }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(saved).toContainText('Revise the draft before approving or turning it on.', proposed);
    await expect(saved.getByRole('button', { name: /^(Approve this draft|Turn on|Check this version again)$/ })).toHaveCount(0);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_approvals').get().n).toBe(0);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_activations').get().n).toBe(0);
    const { revision_id: revisionId, id: evidenceId, cases } = host.db.prepare('SELECT revision_id,id,cases FROM team_evidence').get();
    const headers = await signIn(page.context().request, host, 'maya');
    const decision = { operationId: randomUUID(), expectedDraftVersion: 1, revisionId, evidenceId, cases: JSON.parse(cases),
      expectedSelectionRevisionId: null, expectedSelectionGeneration: 0 };
    const decide = (kind, data) => page.context().request.post(`${host.origin}/api/projects/${host.team.id}/capability/${kind}`, { headers, data });
    const approval = await decide('approvals', decision);
    expect(approval.status()).toBe(409);
    expect((await approval.json()).message).toContain('The task examples do not verify the full rule.');
    // Represent a saved approval from the old decision path. Its receipt is still readable, but cannot turn this draft on.
    const approvalId = randomUUID();
    host.db.prepare('INSERT INTO team_approvals VALUES (?,?,?,?,?,?,?,?)')
      .run(approvalId, host.team.id, revisionId, evidenceId, 'maya', decision.operationId,
        json({ kind: 'approvals', ...decision }), new Date().toISOString());
    const replay = await decide('approvals', decision);
    expect(await replay.json()).toMatchObject({ replayed: true, receipt: { id: approvalId } });
    const activation = await decide('activations', { ...decision, operationId: randomUUID(), approvalId });
    expect(activation.status()).toBe(409);
    expect((await activation.json()).message).toContain('The task examples do not verify the full rule.');
    expect(host.db.prepare('SELECT count(*) AS n FROM team_activations').get().n).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('Personal Studio checks and replaces a native task save rule from the pinned Core packet', async ({ page }) => {
  test.setTimeout(120_000);
  const preparation = await studioPreparationPacket();
  const requests = [], candidates = [], receipts = [];
  const message = 'Add intake notes before saving.';
  const entrypoint = 'TaskBeforeCreate';
  const texts = ['Require intake notes for high-priority tasks.', 'Require intake notes for normal-priority tasks too.'];
  const occupiedRequest = 'Add a separate task save rule.';
  const authoring = {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      const { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const occupied = currentUserMessage === occupiedRequest;
      const index = occupied ? 0 : texts.indexOf(currentUserMessage);
      assert.ok(index >= 0);
      const instructions = (await loadDaymarkPreparationPacket(preparation)).instructions;
       checkInstructions(request, instructions, Boolean(index));
      assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
      const { entries, snapshot, base, isolation, prior, editSource } = currentContext;
      assert.equal(isolation.operations[0].id, 'tasks.add');
      assert.match(isolation.operations[0].description, /Personal/);
      if (index) {
        assert.equal(editSource.kind, 'live');
        assert.deepEqual(editSource.programs, candidates[0].programs);
        assert.deepEqual(editSource.cases, candidates[0].cases);
      } else assert.equal(prior, null);
      const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      assert.equal(declaration.domain.id, 'daymark.shared-before-create.personal');
      const model = declaration.model.digest;
      const cases = [['HighBlank', 'high', ''], ['NormalBlank', 'normal', ''], ['LowBlank', 'low', ''], ['HighWithNotes', 'high', 'Notes attached.']]
        .map(([id, priority, notes]) => {
          const denied = !notes && (priority === 'high' || priority === 'normal' && index === 1);
          return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { title: id, priority, notes, tags: [], dueAt: null } }],
            expected: [{ step: 'Save', facts: { statusCode: denied ? 422 : 201, taskSaved: !denied, message: denied ? message : '' } }] };
        });
      const source = programSource({ name: 'intake-notes', entrypoint,
        domain: { ...declaration.domain, fingerprint: model },
        steps: [{ id: 'blocked', let: { cel: index ? 'input.priority != "low" && !input.hasNotes' : 'input.priority == "high" && !input.hasNotes' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { literal: message } } },
      });
      const candidate = { snapshot, base, agreement: { outcomes: [currentUserMessage], exclusions: ['Low-priority tasks are unchanged.'] },
        programs: [{ model, entrypoint, source }], cases };
      if (!occupied) candidates.push(candidate);
      const args = candidateArgs(candidate, requestTool(request));
      if (editSource) args.change = { kind: editSource.kind, id: editSource.id, quote: currentUserMessage,
        change: 'Block normal-priority task saves when intake notes are empty.',
        includeProjects: [], excludeProjects: [], changeDefaults: false };
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: `personal-${index}`, arguments: JSON.stringify(args) }] });
    },
  };
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-personal-cutover-'));
  const open = preparationDirectory => start({ directory, port, preparationDirectory, authoring });
  let host;
  try {
    host = await open();
    await enter(page, host, 'PERSONAL');
    const projectId = taskService(host.db).listProjects('maya').find(project => project.mode === 'PERSONAL').id;
    const selected = () => host.db.prepare("SELECT revision_id,generation,binding_pins FROM extension_selections WHERE owner_id='maya' AND hook_id=?").get(entrypoint);
    const unrelated = () => host.db.prepare("SELECT * FROM extension_selections WHERE owner_id='maya' AND hook_id<>? ORDER BY hook_id").all(entrypoint);
    const otherSlots = unrelated();
    let { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = () => ({ origin: host.origin, 'x-session-context': contextToken });
    const nativeSave = async (priority, notes, status) => {
      const result = await page.request.post(`${host.origin}/api/tasks`, { data: { projectId, title: 'Receive a delivery', priority, notes },
        headers: { ...headers(), 'x-task-create-id': randomUUID() } });
      expect(result.status(), await result.text()).toBe(status);
      if (status === 422) expect((await result.json()).message).toBe(message);
    };
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    let path, extensionId;
    for (const [index, text] of texts.entries()) {
      const base = selected();
      await send(page, text);
      await showRule(page);
      await expect(proposal.getByText('Not checked yet', { exact: true })).toBeVisible(proposed);
      const taskCount = host.db.prepare('SELECT count(*) AS n FROM tasks').get().n;
      const confirmed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/confirm'));
      await clickConfirm(proposal);
      const response = await confirmed;
      expect(response.status(), await response.text()).toBe(200);
      const input = response.request().postDataJSON(), { conversation } = await response.json();
      path = response.url().replace(/\/confirm$/, '');
      extensionId = decodeURIComponent(new URL(path).pathname.split('/').at(-1)).slice('PERSONAL:'.length);
      const receipt = conversation.confirmation;
      expect(receipt).toMatchObject({ status: 'CHECKED', draftVersion: index + 1, eligible: true });
      receipts.push({ input, receipt });
      expect(selected()).toEqual(base);
      expect(host.db.prepare('SELECT count(*) AS n FROM tasks').get().n).toBe(taskCount);
      const candidateProof = host.db.prepare('SELECT payload FROM extension_evidence WHERE id=?').get(receipt.evidenceId);
      const withoutInvocations = JSON.parse(candidateProof.payload);
      delete withoutInvocations.cases.at(-1).invocations;
      delete withoutInvocations.cases.at(-1).invocationDigest;
      host.db.prepare('UPDATE extension_evidence SET payload=? WHERE id=?').run(JSON.stringify(withoutInvocations), receipt.evidenceId);
      try {
        expect((await (await page.request.get(path, { headers: headers() })).json()).review).toMatchObject({ eligible: false, token: null });
        const refused = await page.request.post(`${path}/approve`, { headers: headers(), data: { token: (await response.json()).review.token } });
        expect(refused.status()).toBe(409);
      } finally {
        host.db.prepare('UPDATE extension_evidence SET payload=? WHERE id=?').run(candidateProof.payload, receipt.evidenceId);
      }
      const replay = await page.request.post(`${path}/confirm`, { data: input, headers: headers() });
      expect((await replay.json()).conversation.confirmation).toEqual(receipt);
      if (index) {
        await nativeSave('high', '', 422);
        await nativeSave('normal', '', 201);
      }
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      expect(selected()).toEqual(base);
      await nativeSave('normal', '', 201);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      const active = selected();
      expect(active).toMatchObject({ revision_id: receipt.revisionId, generation: base.generation + 1 });
      expect(JSON.parse(active.binding_pins)).toMatchObject({ hook: entrypoint, approvedEvidenceId: receipt.evidenceId });
      await nativeSave('high', '', 422);
      await nativeSave('high', 'Notes attached.', 201);
      await nativeSave('normal', '', index ? 422 : 201);
      if (!index) {
        const blank = await page.request.post(`${host.origin}/api/shared-studio/new-personal`,
          { data: { operationId: randomUUID() }, headers: headers() });
        const otherId = (await blank.json()).extensionId;
        const other = `${host.origin}/api/shared-studio/PERSONAL:${otherId}`;
        const turn = await page.request.post(`${other}/turn`, { headers: headers(),
          data: { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: occupiedRequest } });
        expect(turn.status()).toBe(200);
        await expect.poll(async () => (await (await page.request.get(other, { headers: headers() })).json()).conversation)
          .toMatchObject({ status: 'BLOCKED', blockedBy: expect.stringMatching(/^Before a task is saved: /), offer: null });
         const otherStudio = await page.context().newPage();
         try {
           await otherStudio.goto(`${host.origin}/#customization=${otherId}`);
           await expect(otherStudio.getByText(/already runs at that point in a task/)).toBeVisible();
           const blocker = otherStudio.getByRole('link', { name: 'Open the rule in use' });
           await expect(blocker).toBeVisible();
           await blocker.click();
           await expect(otherStudio).not.toHaveURL(new RegExp(`#customization=${otherId}$`));
           await expect(otherStudio.getByText('No rule is in use here.')).toHaveCount(0);
        } finally { await otherStudio.close(); }
        expect(selected()).toEqual(active);
        expect(requests).toHaveLength(2);
      }
    }
    const active = selected();
    expect(requests).toHaveLength(3);
    expect(host.db.prepare('SELECT count(*) AS n FROM extension_evidence').get().n).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
    expect(unrelated()).toEqual(otherSlots);
    await host.close();
    host = await open(join(directory, 'missing-packet'));
    ({ 'x-session-context': contextToken } = await signIn(page.request, host, 'maya'));
    expect(selected()).toEqual(active);
    await nativeSave('normal', '', 422);
    await nativeSave('normal', 'Notes attached.', 201);
    const studio = await page.request.get(path, { headers: headers() });
    expect(await studio.json()).toMatchObject({ availability: { available: false }, review: { draftVersion: 2, on: true } });
    const read = ({ runId, expectedVersion, offerDigest }) =>
      page.request.get(`${path}/discussions/confirmation?${new URLSearchParams({ runId, expectedVersion: String(expectedVersion), offerDigest })}`, { headers: headers() });
    for (const [index, { input, receipt }] of receipts.entries()) {
      const recovered = await read(input);
      expect(recovered.status(), await recovered.text()).toBe(200);
      expect((await recovered.json()).recoveredConfirm).toEqual({
        runId: input.runId, expectedVersion: input.expectedVersion, receipt: { ...receipt, offerDigest: input.offerDigest },
      });
      const source = await page.request.get(`${host.origin}/api/extensions/${extensionId}/revisions/${receipt.revisionId}`, { headers: headers() });
      expect((await source.json()).sourceBundle).toMatchObject({ programs: candidates[index].programs, cases: candidates[index].cases });
    }
    expect((await read({ ...receipts[0].input, offerDigest: `sha256:${'0'.repeat(64)}` })).status()).toBe(404);
    expect((await read({ ...receipts[0].input, expectedVersion: receipts[1].input.expectedVersion })).status()).toBe(404);
    const priorOffer = await page.request.post(`${path}/confirm`, { data: receipts[0].input, headers: headers() });
    expect(priorOffer.status()).toBe(409);
    const { review } = await studio.json();
    const off = await page.request.post(`${path}/disable`, { data: { token: review.disableToken }, headers: headers() });
    expect((await off.json()).review).toMatchObject({ on: false, approved: true, eligible: true, turnedOff: true, token: expect.any(String) });
    await nativeSave('normal', '', 201);
    expect(requests).toHaveLength(3);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('Studio prepares, checks, and replaces a Team mini-app from the pinned Core packet', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const preparation = await studioPreparationPacket();
  const { instructions } = await loadDaymarkPreparationPacket(preparation);
  const first = 'In this Team project, require notes when someone adds a high-priority task. If the notes are blank, don’t save the task and show “Add handoff notes before saving.” Leave other priorities alone.';
  const second = 'Require those handoff notes for normal-priority tasks too. Keep the same message and leave low-priority tasks alone.';
  const message = 'Add handoff notes before saving.';
  const entrypoint = 'TaskBeforeCreate', requests = [], authored = [], repairs = [];
  const examples = [
    ['HighBlank', 'high', '', true],
    ['HighWithNotes', 'high', 'Notes attached.', false],
    ['NormalBlank', 'normal', '', false],
    ['LowBlank', 'low', '', false],
  ];
  async function fetchImpl(_, { body }) {
    const request = JSON.parse(body);
    requests.push(request);
    const envelope = JSON.parse(request.input.find(item => item.role === 'user').content);
    const revision = envelope.currentUserMessage === second;
    assert.ok(revision || envelope.currentUserMessage === first);
    const { editSource } = envelope.currentContext;
    checkInstructions(request, instructions, Boolean(editSource));
    const previous = request.input.findLast(item => item.type === 'function_call_output');
    let args;
    if (!previous) {
      assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
      const { entries, snapshot, base, isolation } = envelope.currentContext;
      const prior = editSource ?? envelope.currentContext.prior;
      assert.equal(isolation.operations[0].id, 'tasks.add');
      const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      const model = declaration.model.digest;
      const unchanged = revision ? JSON.parse(prior.programs[0].source) : null;
      const source = {
        language: 'keir/3', name: 'handoff-notes', entrypoint, domain: { ...declaration.domain, fingerprint: model },
        steps: [{ id: 'blocked', let: { cel: revision
          ? '(input.priority == "high" || input.priority == "normal") && !input.hasNotes'
          : 'input.priority == "high" && !input.hasNotes' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { literal: message } } },
      };
      if (revision) assert.deepEqual(source.return, unchanged.return);
      const cases = examples.map(([id, priority, notes, deny]) => {
        const denied = deny || revision && priority === 'normal';
        return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.add',
          args: { title: id, priority, notes, tags: [], dueAt: null } }],
        expected: [{ step: 'Save', facts: denied
          ? { statusCode: 422, taskSaved: false, message }
          : { statusCode: 201, taskSaved: true, message: '' } }] };
      });
      if (revision) assert.deepEqual(prior.cases.filter(c => c.id !== 'NormalBlank'), cases.filter(c => c.id !== 'NormalBlank'));
      const candidate = { snapshot, base,
        agreement: { outcomes: [`Require handoff notes for ${revision ? 'high- and normal-priority' : 'high-priority'} tasks.`],
          exclusions: [revision ? 'Low-priority tasks are unchanged.' : 'Normal- and low-priority tasks are unchanged.'] },
        programs: [{ model, entrypoint, source: programSource(source) }], cases };
      authored.push(candidate);
      if (!revision) {
        source.return.record.message.type = 'ProjectId';
        args = candidateArgs({ ...candidate, programs: [{ ...candidate.programs[0], source: JSON.stringify(source) }] }, requestTool(request));
      } else {
        args = candidateArgs(candidate, requestTool(request));
        if (editSource) args.change = { kind: editSource.kind, id: editSource.id, quote: envelope.currentUserMessage,
          change: 'Require handoff notes for normal-priority tasks as well.',
          includeProjects: [], excludeProjects: [], changeDefaults: false };
      }
    } else {
      const output = JSON.parse(previous.output);
      assert.equal(previous.call_id, 'initial-candidate');
      repairs.push(output);
      assert.equal(output.remainingAttempts, 1);
      assert.equal(output.saved, false);
      assert.deepEqual(output.diagnostics, [{ code: 'NOMINAL_MISMATCH', path: '/programs/0/source/return/record' }]);
      assert.match(output.next, /\/return\/record\/message requires String\. Remove the type annotation\./);
      assert.deepEqual(request.tools.map(tool => tool.name), ['prepare_candidate']);
      assert.equal(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
      args = candidateArgs(authored[0], requestTool(request));
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
      output: [{ type: 'function_call', name: 'prepare_candidate',
        call_id: previous ? 'corrected-candidate' : 'initial-candidate', arguments: JSON.stringify(args) }] });
  }
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-studio-cutover-'));
  let host;
  try {
    host = await start({ directory, port, authoring: {
      config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
        KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
      fetchImpl,
    } });
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const projectId = host.team.id;
    const selected = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(projectId);
    const count = table => host.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id=?`).get(projectId).n;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const nativeSave = async (priority, notes, status) => {
      const before = [count('tasks'), count('team_admissions')];
      const result = await page.request.post(`${host.origin}/api/tasks`, { data: { projectId, title: 'Receive a delivery', priority, notes },
        headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': randomUUID() } });
      expect(result.status(), await result.text()).toBe(status);
      if (status === 422) expect((await result.json()).message).toBe(message);
      expect([count('tasks'), count('team_admissions')]).toEqual(before.map(n => n + Number(status === 201)));
    };
    const receipts = [];
    for (const [index, text] of [first, second].entries()) {
      const base = selected();
      const nativeCounts = [count('tasks'), count('team_admissions')];
      await send(page, text);
      await showRule(page);
      await expect(proposal.getByText('Not checked yet', { exact: true })).toBeVisible(proposed);
      expect(count('team_revisions')).toBe(index);
      const confirmation = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/confirm'));
      await clickConfirm(proposal);
      const confirmRequest = await confirmation, confirmInput = confirmRequest.postDataJSON();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
      expect(host.db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE run_id=? AND kind='provider'")
        .get(confirmInput.runId).n).toBe(index === 0 ? 2 : 1);
      expect(selected()).toEqual(base);
      expect([count('tasks'), count('team_admissions')]).toEqual(nativeCounts);
      const ledger = JSON.parse(host.db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(confirmInput.runId).view);
      const receipt = ledger.confirmation;
      expect(receipt).toMatchObject({ status: 'CHECKED', draftVersion: index + 1, eligible: true });
      expect(ledger.confirmationDigest).toBe(confirmInput.offerDigest);
      const retryConfirm = data => page.request.post(confirmRequest.url(), {
        data, headers: { origin: host.origin, 'x-session-context': contextToken },
      });
      expect((await retryConfirm({ ...confirmInput, offerDigest: `sha256:${'0'.repeat(64)}` })).status()).toBe(409);
      expect((await retryConfirm(confirmInput)).status()).toBe(200);
      expect(count('team_revisions')).toBe(index + 1);
      expect(count('team_evidence')).toBe(index + 1);
      receipts.push(receipt);
      const stored = host.db.prepare('SELECT source_bundle FROM team_revisions WHERE revision_id=?').get(receipt.revisionId);
      expect(JSON.parse(stored.source_bundle)).toMatchObject({ programs: authored[index].programs, cases: authored[index].cases });
      const proof = host.db.prepare('SELECT cases,report FROM team_evidence WHERE id=? AND revision_id=?').get(receipt.evidenceId, receipt.revisionId);
      expect(JSON.parse(proof.cases)).toEqual(authored[index].cases);
      expect(JSON.parse(proof.report).outcomes).toEqual(examples.map(() => ({ status: 'PASS' })));
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      expect(selected()).toEqual(base);
      if (index) await nativeSave('normal', '', 201);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(selected()).toEqual({ revision_id: receipt.revisionId, generation: index + 1 });
      const activation = JSON.parse(host.db.prepare('SELECT input FROM team_activations WHERE revision_id=?').get(receipt.revisionId).input);
      expect(activation).toMatchObject({ expectedSelectionRevisionId: base.revision_id, expectedSelectionGeneration: base.generation });
      await nativeSave('high', '', 422);
      await nativeSave('high', 'Notes attached.', 201);
      await nativeSave('normal', '', index ? 422 : 201);
      await nativeSave('low', '', 201);
    }
    expect(new Set(receipts.map(receipt => receipt.evidenceId)).size).toBe(2);
    expect(repairs).toHaveLength(1);
    expect(requests).toHaveLength(3);
    expect(host.db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE call_id='initial-candidate' AND outcome='REJECTED'").get().n).toBe(1);
    const journal = host.db.prepare('SELECT payload FROM authoring_messages').all().map(({ payload }) => payload).join('\n');
    expect(journal).not.toContain('\\"type\\":\\"ProjectId\\"');
    const storageState = await page.context().storageState();
    for (const width of [390, 1440]) {
      const context = await browser.newContext({ storageState, viewport: { width, height: 900 } });
      try {
        const reopened = await context.newPage();
        const writes = [];
        reopened.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
        await reopened.goto(host.origin);
        await reopened.getByRole('button', { name: 'Customizations', exact: true }).click();
        await reopened.getByLabel('Personal or Team project').selectOption(projectId);
        await reopened.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
        const panel = reopened.getByRole('region', { name: 'Saved draft' });
        await showRule(reopened);
        await expect(panel).toContainText('Version 2');
        await openExactExamples(panel);
        await expect(panel.getByRole('heading', { name: 'Example 1 Matched' })).toBeVisible();
        expect(await panel.getByText('Every value in the examples', { exact: true }).locator('xpath=ancestor::details[1]').locator('section').evaluateAll(sections => sections.map(section => section.getAttribute('aria-label')).filter(id => id !== 'TaskBeforeCreate')))
          .toEqual(examples.map(([id]) => id));
        expect(await reopened.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(writes).toEqual([]);
      } finally { await context.close(); }
    }
    expect(requests).toHaveLength(3);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('ordinary Team Studio checks and replaces an event workflow from the pinned Core packet', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const preparation = await studioPreparationPacket();
  const { instructions } = await loadDaymarkPreparationPacket(preparation);
  const hooks = ['TaskCreated', 'TaskCompleted'], authored = [], receipts = [];
  let historical, dispatches = 0;
  const texts = ['Tag intake tasks after save and completion.', 'Use the revised tags for new intake tasks.'];
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-team-events-'));
  const copy = join(directory, 'recovery');
  let host;
  try {
    const authoring = {
      config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
        KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
      async fetchImpl(_, { body }) {
        dispatches++;
        const request = JSON.parse(body);
        const { currentUserMessage, currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
        const { snapshot, base, entries, editSource } = currentContext;
         checkInstructions(request, instructions, Boolean(editSource));
        assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
        const prior = editSource ?? currentContext.prior;
        const index = texts.indexOf(currentUserMessage), version = index + 1;
        assert.equal(index, authored.length);
        assert.deepEqual(prior?.programs, authored.at(-1)?.programs ?? historical.programs);
        if (!index) assert.deepEqual(prior.historicalExamples.cases, historical.cases);
        const programs = hooks.map((entrypoint, hookIndex) => {
          const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
          const tag = `${hookIndex ? 'done' : 'saved'}-${version}`;
          return { entrypoint, model: model.digest, source: programSource({ entrypoint, name: 'tag-intake',
            domain: { ...domain, fingerprint: model.digest },
            steps: [{ id: 'source', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
              { id: 'matches', let: { cel: '"intake" in source.tags' } },
              { id: 'tag', call: 'tasks.update', when: 'matches', args: { addTag: { literal: tag } } }],
            return: { record: { status: { cel: 'matches ? "UPDATED" : "NO_OP"' } } },
          }) };
        });
        const cases = [true, false].map(matches => {
          const id = matches ? 'Intake' : 'Other', tags = matches ? ['intake'] : [];
          const facts = { priority: 'normal', dueAt: '', message: '', effect: matches ? 'UPDATED' : 'NONE', createdTitle: '', linked: false, createdDetails: {} };
          return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.save', args: { title: id, notes: '', priority: 'normal', tags, dueAt: null } },
          { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
          expected: [{ step: 'Save', facts: { ...facts, status: 'OPEN', statusCode: 201, tags: matches ? [...tags, `saved-${version}`] : tags } },
            { step: 'Complete', facts: { ...facts, status: 'COMPLETED', statusCode: 200,
              tags: matches ? [...tags, `saved-${version}`, `done-${version}`] : tags } }] };
        });
        const candidate = { snapshot, base, programs, cases, agreement: { outcomes: [currentUserMessage], exclusions: ['Other tasks are unchanged.'],
          dependencies: [{ outcome: 1, hooks, mode: 'independent', links: [] }] } };
        authored.push(candidate);
        const args = candidateArgs(candidate, requestTool(request));
        if (editSource) args.change = { kind: editSource.kind, id: editSource.id, quote: currentUserMessage,
          change: 'Use the second saved and completed tags on intake tasks.',
          includeProjects: [], excludeProjects: [], changeDefaults: false };
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'function_call', name: 'prepare_candidate', call_id: `event-${version}`,
             arguments: JSON.stringify(args) }] });
      },
    };
    const boot = (data, preparationDirectory) => start({ directory: data, port, preparationDirectory, authoring });
    host = await boot(directory);
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    const projectId = host.team.id, proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    let headers = { origin: host.origin, 'x-session-context': contextToken };
    const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${projectId}`)}`;
    const save = async title => {
      const reply = await page.request.post(`${host.origin}/api/tasks`, {
        headers: { ...headers, 'x-task-create-id': randomUUID() }, data: { title, projectId, tags: ['intake'] },
      });
      expect(reply.status(), await reply.text()).toBe(201);
      return (await reply.json()).id;
    };
    const native = async (id, hook, revisionId) => {
      const url = `${host.origin}/api/tasks/${id}/reaction?trigger=${hook}`;
      await expect.poll(async () => (await (await page.request.get(url, { headers })).json()).state).toBe('FINISHED');
      const observed = await (await page.request.get(url, { headers })).json();
      expect(observed).toMatchObject({ revisionId, capability: 'tasks.update', receipt: { effect: 'CONFIRMED' } });
      const confirmed = await page.request.post(url.replace('/reaction?', '/reaction/reconcile?'), { headers, data: {} });
      expect((await confirmed.json()).reconciliation.receipt).toEqual(observed.receipt);
      return observed;
    };
    const noPolicy = await save('Before activation');
    const legacy = createTeamCapability(host.db, { sharedCompiler: createCompiler() });
    let original;
    try {
      const offer = { bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null }, cases: { TaskBeforeCreate: null, TaskBeforeComplete: null } };
      for (const [index, hook] of hooks.entries()) {
        const { dcmBytes, pins } = index ? sharedCompletionDefinition('TEAM', '6') : sharedCreatedDefinition('TEAM', '2');
        const part = sourceUpdateOffer(projectId, { ...JSON.parse(dcmBytes), fingerprint: pins.modelDigest }, hook);
        offer.bindings[hook] = part.bindings[hook];
        offer.cases[hook] = part.cases[hook];
      }
      const authorize = () => 'maya';
      const proof = await legacy.confirmTaskBundle('maya', projectId, { expectedDraftVersion: 0, expectedSelectionGeneration: 0,
        offer, format: COMPOSED_MANIFEST }, authorize);
      expect(proof.eligible).toBe(true);
      const prior = legacy.source('maya', projectId, proof.revisionId, authorize).sourceBundle;
      historical = { cases: prior.cases, programs: Object.entries(offer.bindings).filter(([, source]) => source)
        .map(([entrypoint]) => ({ entrypoint, source: prior.sources[entrypoint], model: JSON.parse(prior.sources[entrypoint]).domain.fingerprint })) };
      const decision = { revisionId: proof.revisionId, evidenceId: proof.evidenceId, expectedDraftVersion: proof.draftVersion, cases: prior.cases };
      const { receipt } = await legacy.approve('maya', projectId, { ...decision, operationId: randomUUID() }, authorize);
      await legacy.activate('maya', projectId, { ...decision, approvalId: receipt.id, expectedSelectionGeneration: 0,
        operationId: randomUUID() }, authorize);
      original = proof.revisionId;
    } finally { await legacy.close(); }
    const oldTask = await save('Admitted under earlier workflow');
    await native(oldTask, hooks[0], original);
    await page.reload();
    await showRule(page);
    await expect(page.getByRole('region', { name: 'Saved draft' })).toContainText('Version 1');
    const selected = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(projectId);
    const taskIds = [], confirmations = [];
    for (const [index, text] of texts.entries()) {
      const base = selected();
      if (index === 0) {
        // The earlier composed manifest has no editable displayed version. Keep its
        // migration check on the retained protocol; the saved successor uses the composer.
        const accepted = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
          operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 1, text,
        } });
        expect(accepted.status(), await accepted.text()).toBe(200);
        const { id } = (await accepted.json()).conversation;
        await page.getByRole('button', { name: 'History', exact: true }).click();
        await page.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: text }).click();
        await page.getByRole('button', { name: 'Resume this discussion', exact: true }).click();
        await expect.poll(async () => {
          const result = await page.request.get(`${studio}?discussion=${id}`, { headers });
          return (await result.json()).conversation?.status;
        }, proposed).toBe('AWAITING_USER');
      } else await send(page, text);
      await showRule(page);
      await expect(proposal.getByText('Not checked yet', { exact: true })).toBeVisible(proposed);
      await expect(proposal.getByRole('region', { name: 'How the rules work together' }))
        .toContainText('Each of these rules runs on its own.');
      const confirmation = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/confirm'));
      await clickConfirm(proposal);
      const reply = await confirmation;
      expect(reply.status(), await reply.text()).toBe(200);
      const receipt = (await reply.json()).conversation.confirmation;
       confirmations.push(reply.request().postDataJSON());
       expect(receipt).toMatchObject({ status: 'CHECKED', eligible: true, draftVersion: index + 2 });
        expect(selected()).toEqual(base);
        await saved.getByRole('button', { name: 'Approve this draft' }).click();
       await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
       if (index === 1) {
         const switcher = page.getByRole('group', { name: 'Rule version' });
         await switcher.getByRole('button', { name: 'Live (version 2)', exact: true }).press('Enter');
         const earlier = page.getByRole('region', { name: 'Earlier version in use' });
        const rule = earlier.getByRole('region', { name: 'What it does' });
        await expect(rule).toBeVisible();
        await expect(rule).toContainText('saved-1');
         await expect(rule).not.toContainText('saved-2');
         await expect(earlier.getByRole('button', { name: /Confirm|Approve|Turn on/ })).toHaveCount(0);
         await switcher.getByRole('button', { name: 'Draft (version 3)', exact: true }).press('Enter');
         await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
       }
      expect(selected()).toEqual(base);
      const duringApproval = await save('While replacement is approved');
      await native(duringApproval, hooks[0], index ? receipts[0].revisionId : original);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(selected()).toEqual({ revision_id: receipt.revisionId, generation: base.generation + 1 });
      const id = await save(`Intake ${index + 1}`);
      await native(id, hooks[0], receipt.revisionId);
      taskIds.push(id); receipts.push(receipt);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    const active = selected();
    const stored = () => receipts.map(({ revisionId, evidenceId }) => ({
      revision: host.db.prepare('SELECT source_bundle,manifest,artifacts FROM team_revisions WHERE project_id=? AND revision_id=?')
        .get(projectId, revisionId),
      proof: host.db.prepare('SELECT * FROM team_evidence WHERE id=?').get(evidenceId),
    }));
    const exact = stored();
    for (const [index, { revision, proof }] of exact.entries()) {
      expect(JSON.parse(revision.source_bundle)).toMatchObject({ programs: authored[index].programs, cases: authored[index].cases });
      expect(JSON.parse(proof.report).cases.map(item => item.invocations)).toEqual(authored[index].cases.map(() => [
        { step: 'Save', entrypoint: hooks[0] }, { step: 'Complete', entrypoint: hooks[1] },
      ]));
    }
    const checkReadback = async () => {
      expect(selected()).toEqual(active);
      expect(stored()).toEqual(exact);
      for (const [index, input] of confirmations.entries()) {
        const recovered = await page.request.get(`${studio}/discussions/confirmation?${new URLSearchParams(input)}`, { headers });
        expect(recovered.status(), await recovered.text()).toBe(200);
        expect((await recovered.json()).recoveredConfirm.receipt).toEqual({ ...receipts[index], offerDigest: input.offerDigest });
      }
    };
    const capability = createTeamCapability(host.db);
    const guard = createTaskCreateGuard({ db: host.db, teamCapability: capability, commitReserveMs: 100 });
    let pending;
    try {
      // Use the native save transaction without the HTTP dispatch wake to copy an admitted event.
      const sharedCompletion = createSharedCompletion({ db: host.db, teamCapability: capability, guard });
      pending = await taskService(host.db, { sharedCompletion, guard }).createTask('maya',
        { title: 'Awaiting the native dispatcher', projectId, tags: ['intake'] }, { operationId: randomUUID() });
    } finally { await guard.close(); await capability.close(); }
    const admitted = host.db.prepare('SELECT state,event_id,original_key FROM team_admissions WHERE source_task_id=?').get(pending.id);
    expect(admitted.state).toBe('PENDING');
    mkdirSync(copy);
    await backup(host.db, join(copy, 'app.sqlite'));
    await host.close();
    host = await boot(copy, null);
    headers = await signIn(page.request, host, 'maya');
    await checkReadback();
    const settled = await native(pending.id, hooks[0], receipts[1].revisionId);
    expect(settled).toMatchObject({ eventId: admitted.event_id, originalKey: admitted.original_key });
    const disabled = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: active.generation, text: 'Change the rule.',
    } });
    expect(disabled.status(), await disabled.text()).toBe(503);
    const paused = await save('Saved while issuance is off');
    const pausedReceipt = await native(paused, hooks[0], receipts[1].revisionId);
    for (const [index, id] of taskIds.entries()) {
      const path = `${host.origin}/api/tasks/${id}`;
      for (const _ of [1, 2]) expect((await page.request.post(`${path}/complete`, { headers, data: {} })).status()).toBe(200);
      const completed = await native(id, hooks[1], receipts[index].revisionId);
      expect(completed.observation.updated.after.tags).toEqual(['intake', `saved-${index + 1}`, `done-${index + 1}`]);
    }
    expect((await page.request.post(`${host.origin}/api/tasks/${noPolicy}/complete`, { headers, data: {} })).status()).toBe(200);
    expect(host.db.prepare('SELECT policy_state FROM team_admissions WHERE source_task_id=?').get(noPolicy).policy_state).toBe('NO_POLICY');
    expect(host.db.prepare('SELECT count(*) AS n FROM shared_completion_events WHERE source_id=?').get(noPolicy).n).toBe(0);
    expect((await page.request.post(`${host.origin}/api/tasks/${oldTask}/complete`, { headers, data: {} })).status()).toBe(200);
    await native(oldTask, hooks[1], original);
    expect(host.db.prepare('SELECT count(*) AS n FROM shared_completion_events WHERE receipt IS NOT NULL').get().n).toBe(3);
    await host.close();
    host = await boot(copy);
    headers = await signIn(page.request, host, 'maya');
    const reopened = await page.request.get(`${studio}?discussion=new`, { headers });
    expect((await reopened.json()).availability.available).toBe(true);
    await checkReadback();
    expect((await native(paused, hooks[0], receipts[1].revisionId)).receipt).toEqual(pausedReceipt.receipt);
    expect(dispatches).toBe(2);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('edition-3 Studio checks and selects a disjoint JVM mini-app', async ({ page }) => {
  test.setTimeout(150_000);
  const { KEIR_JVM_LOT_FIXTURE: directory, KEIR_JVM_RUNTIME_JAR: runtimeJar } = process.env;
  test.skip(!directory && !runtimeJar, 'Stage the Core JVM lot fixture and runtime JAR.');
  assert.ok(directory && runtimeJar);
  const preparation = await studioPreparationPacket();
  await using adapter = await compileJvmLotHost({ directory, runtimeJar });
  const discover = adapter.discover;
  const isolation = adapter.isolation;
  const validatePlan = adapter.validatePlan;
  const outsideScope = ['undeclared', 'narrow-input', 'narrow-observation', 'unknown-hook'];
  let phase = 'initial', outOfScopeValidations = 0;
  adapter.validatePlan = input => {
    if (outsideScope.includes(phase)) outOfScopeValidations++;
    else validatePlan(input);
  };
  let isolationOverride;
  adapter.isolation = () => isolationOverride === undefined ? isolation() : isolationOverride;
  let withdrawn = false;
  adapter.discover = () => {
    const catalog = discover();
    return withdrawn ? { ...catalog, snapshot: 'withdrawn', entries: catalog.entries.slice(0, 1) } : catalog;
  };
  const semantics = adapter.semantics;
  let changedMeaning = false;
  let withholdRelationship = false;
  const noDraft = page.getByLabel('Studio conversation').getByText(/No draft was saved(?: by this request)?\./);
  const [relationship] = semantics().relationships;
  adapter.semantics = () => changedMeaning ? { ...semantics(), version: 2 }
    : withdrawn ? describeCatalog(discover().entries.slice(0, 1))
      : withholdRelationship ? { ...semantics(), relationships: [] } : semantics();
  const requests = [];
  const date = '2026-06-21T12:00:00.000Z';
  const actions = [
    { id: 'IntakeA', operation: 'lots.receive', args: { lot: 'LotA', labels: ['review'], receivedAt: date } },
    { id: 'ReleaseA', operation: 'lots.release', args: { lot: 'LotA' } },
    { id: 'IntakeB', operation: 'lots.receive', args: { lot: 'LotB', labels: [], receivedAt: date } },
    { id: 'ReleaseB', operation: 'lots.release', args: { lot: 'LotB' } },
    { id: 'Missing', operation: 'lots.release', args: { lot: 'MissingLot' } },
  ];
  const expected = [
    ['LotA', 'MARKED', 'CONFIRMED', 'NOT_READ'], ['LotA', 'MARKED', 'DENIED', 'RESTRICTED'],
    ['LotB', 'RECEIVED', 'NOT_DISPATCHED', 'NOT_READ'], ['LotB', 'RELEASED', 'ALLOWED', 'CLEAR'],
    ['MissingLot', 'ABSENT', 'UNAVAILABLE', 'NOT_READ'],
  ].map(([lot, native, result, policyRead], index) => ({ step: actions[index].id, facts: { lot, native, result, policyRead } }));
  let sent;
  const host = await startAuthoringFixture({ authoringOverride: { preparation, preparationAdapter: adapter, async fetchImpl(_, { body }) {
    const request = JSON.parse(body);
    requests.push(request);
    const { currentContext: { snapshot, base, entries, isolation, prior, priorUnavailable, editSource, semantics: publishedSemantics },
      currentUserMessage, transcript } =
      JSON.parse(request.input.find(item => item.role === 'user').content);
    const instructions = (await loadDaymarkPreparationPacket(preparation)).instructions;
     checkInstructions(request, instructions, Boolean(editSource));
     assert.doesNotMatch(request.instructions.slice(instructions.length), /Daymark|includeProjects|excludeProjects/);
    assert.deepEqual(isolation.operations.map(op => op.id), ['lots.receive', 'lots.release']);
    if (phase === 'withdrawn') {
      assert.equal(prior, null);
      assert.equal(priorUnavailable, true);
      assert.deepEqual(transcript, { messages: [], truncated: true });
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Current models checked.' }] },
      ] });
    }
    if (phase === 'withheld' && !requestTool(request)) {
      assert.deepEqual(publishedSemantics.relationships, []);
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text',
          text: 'I can’t check that the lot’s mark is visible at release. No draft was saved.' }] },
      ] });
    }
    const program = (entrypoint, steps, record) => {
      const { model, domain } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      return { model: model.digest, entrypoint, source: programSource({ name: entrypoint.toLowerCase(),
        domain: { ...domain, fingerprint: model.digest }, entrypoint, steps, return: { record } }) };
    };
    const programs = [
      program('LotReceived', [
        { id: 'review', let: { literal: 'review', type: 'Label' } },
        { id: 'flagged', let: { cel: 'review in input.labels' } },
        { id: 'mark', when: 'flagged', call: 'lot.mark', args: { lot: { cel: 'input.lot' }, at: { cel: 'input.receivedAt' } } },
      ], { flagged: { cel: 'flagged' } }),
      program('BeforeLotRelease', [{ id: 'policy', call: 'policy.get', args: {} }],
        { decision: { cel: 'policy.restricted ? "DENY" : "ALLOW"' } }),
    ];
    sent = { snapshot, base, programs, agreement: { outcomes: ['Mark review lots on receipt and block their release.'],
      exclusions: ['Unmarked lots can still be released.'],
      dependencies: [{ outcome: 1, hooks: programs.map(({ entrypoint }) => entrypoint), mode: 'linked',
        links: [{ relationship: 0, from: { hook: 'LotReceived', step: 'mark' }, to: { hook: 'BeforeLotRelease', step: 'policy' },
          example: 'LotSequence' }] }] }, cases: [{ id: 'LotSequence', initial: {}, actions, expected }] };
    if (phase === 'undeclared') sent.cases[0].actions = [{ ...actions[0], operation: 'lots.unpublished' }, ...actions.slice(1)];
    if (phase === 'changed-examples') {
      const [first] = sent.cases;
      sent.cases = [{ ...first, actions: actions.slice(0, 4).map((action, at) => at === 1 || at === 0 ? { ...action, args: { ...action.args, lot: 'LotC' } } : action),
        expected: expected.slice(0, 4).map((row, at) => at === 1 || at === 0 ? { ...row, facts: { ...row.facts, lot: 'LotC' } } : row) }];
    }
    if (phase === 'missing-hook') {
      sent.cases[0].actions = [actions[0], actions[4]];
      sent.cases[0].expected = [expected[0], expected[4]];
    }
    const tool = requestTool(request);
    const args = candidateArgs(sent, tool);
    if (editSource) {
      const { properties, required } = tool.parameters.properties.change;
      assert.deepEqual(properties.kind.enum, [editSource.kind]);
      assert.deepEqual(properties.id.enum, [editSource.id]);
      assert.deepEqual([...required].sort(), ['change', 'changeDefaults', 'id', 'kind', 'quote']);
      args.change = { kind: editSource.kind, id: editSource.id, quote: currentUserMessage,
        change: 'Revise the lot workflow and its example for the requested check.', changeDefaults: false };
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [
      { type: 'function_call', name: 'prepare_candidate', call_id: `lot-proposal-${requests.length}`, arguments: JSON.stringify(args) },
    ] });
  } } });
  const team = createTeamCapability(host.db, { miniAppHost: adapter });
  try {
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    await expect(page.getByRole('region', { name: 'New discussion', exact: true })).toBeVisible();
    expect(team.state('maya', host.team.id, () => 'maya').selection.revisionId).toBeNull();
    const taskAdvice = page.getByText(/^“?(When someone adds a task|Don’t save a task)/);
    await expect(taskAdvice).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to Customizations' }).click();
    await expect(page.getByText('A Team customization is a rule Daymark follows in this project.', { exact: false })).toBeVisible();
    await expect(taskAdvice).toHaveCount(0);
    await page.getByRole('button', { name: 'New customization', exact: true }).click();
    const linkedRequest = 'Mark lots labelled review on receipt and block release of those lots. Leave unmarked lots alone.';
    const checkLinkReview = async pane => {
      const links = pane.getByRole('region', { name: 'How the rules work together' });
      await expect(links).toBeVisible();
      for (const text of [relationship.fact, relationship.sameObject, relationship.condition, relationship.holds,
        relationship.otherwise, 'Shown in Example 1.']) await expect(links).toContainText(text);
    };
    await send(page, linkedRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await showRule(page);
     await expect(proposal.getByRole('button', { name: 'Check and preview' })).toBeEnabled(proposed);
    await expect(proposal.getByRole('heading', { name: 'After a lot is received' })).toBeVisible();
    await expect(proposal.getByRole('heading', { name: 'Before a lot is released' })).toBeVisible();
    await checkLinkReview(proposal);
    await proposal.getByText('Expected examples · Not checked', { exact: true }).click();
    await expect(proposal.getByRole('heading', { name: 'LotSequence', exact: true })).toBeVisible();
    await expect(proposal.getByRole('region', { name: 'Examples in short' })).toHaveCount(0);
    await expect(proposal).not.toContainText('nothing');
    const state = () => team.state('maya', host.team.id, () => 'maya');
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
    const snapshot = async () => {
      const result = await page.request.get(studio, { headers: { 'x-session-context': contextToken } });
      expect(result.status(), await result.text()).toBe(200);
      return result.json();
    };
    const review = async () => (await snapshot()).review;
    // Exercise the retained unbound turn protocol separately from the displayed-version composer.
    const unboundTurn = async text => {
      const { conversation, review } = await snapshot();
      const discussion = `discussion=${encodeURIComponent(conversation.id)}`;
      const result = await page.request.post(`${studio}/turn?${discussion}`, {
        data: { operationId: randomUUID(), expectedVersion: conversation.version, expectedDraftVersion: review.draftVersion, text },
        headers: { origin: host.origin, 'x-session-context': contextToken },
      });
      expect(result.status(), await result.text()).toBe(200);
      const { conversation: accepted } = await result.json();
      let settled;
      await expect.poll(async () => {
        const current = await page.request.get(`${studio}?${discussion}`, { headers: { 'x-session-context': contextToken } });
        expect(current.status()).toBe(200);
        settled = (await current.json()).conversation;
        return settled?.runId === accepted.runId && !['RUNNING', 'CANCELLING'].includes(settled.status);
      }, proposed).toBe(true);
      return settled;
    };
    const rejectDecision = async (command, token) => {
      const result = await page.request.post(`${studio}/${command}`, { data: { token },
        headers: { origin: host.origin, 'x-session-context': contextToken } });
      expect(result.status()).toBe(409);
      expect(await review()).toMatchObject({ eligible: false, token: null });
    };
    const changedIsolation = { ...isolation(), operations: isolation().operations.slice(0, 1) };
    const decisionCount = table => host.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    expect(state().draft).toBeNull();
     await clickConfirm(proposal);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled({ timeout: 20_000 });
    await checkLinkReview(saved);
    const checked = state();
    expect(checked.eligibility.eligible).toBe(true);
    expect(checked.selection.revisionId).toBeNull();
    const proof = team.evidence('maya', host.team.id, checked.evidence.id, () => 'maya');
    expect(proof.report.outcomes).toEqual([{ status: 'PASS' }]);
    expect(proof.report.cases[0].rows.map(({ facts }) => facts)).toEqual(expected.map(({ facts }) => facts));
    expect(proof.report.cases[0].invocations).toEqual([
      { step: 'IntakeA', entrypoint: 'LotReceived' }, { step: 'ReleaseA', entrypoint: 'BeforeLotRelease' },
      { step: 'IntakeB', entrypoint: 'LotReceived' }, { step: 'ReleaseB', entrypoint: 'BeforeLotRelease' },
    ]);
    expect(proof.report.cases[0].invocationDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const savedSource = team.source('maya', host.team.id, checked.draft.revisionId, () => 'maya');
    expect(savedSource.sourceBundle.programs).toEqual(sent.programs);
    const approvalToken = (await review()).token;
    expect(approvalToken).toBeTruthy();
    isolationOverride = null;
    await rejectDecision('approve', approvalToken);
    expect(decisionCount('team_approvals')).toBe(0);
    expect(team.evidence('maya', host.team.id, checked.evidence.id, () => 'maya')).toEqual(proof);
    isolationOverride = undefined;
    expect((await review()).token).toBe(approvalToken);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
    expect(state().selection.revisionId).toBeNull();
    const activationToken = (await review()).token;
    expect(activationToken).toBeTruthy();
    isolationOverride = changedIsolation;
    await rejectDecision('activate', activationToken);
    expect(decisionCount('team_activations')).toBe(0);
    isolationOverride = undefined;
    changedMeaning = true;
    await rejectDecision('activate', activationToken);
    await page.reload();
    await expect(saved.getByText(/What this version relies on has changed since it was prepared/)).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
    changedMeaning = false;
    await page.reload();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
    for (const value of [null, changedIsolation]) {
      isolationOverride = value;
      await assert.rejects(team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya'), { status: 409 });
    }
    isolationOverride = undefined;
    // A changed meaning never stops the version in use.
    changedMeaning = true;
    await team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya');
    changedMeaning = false;
    withdrawn = true;
    await assert.rejects(team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya'), { status: 409 });
    expect(state().eligibility.eligible).toBe(false);
    withdrawn = false;
    const observed = await team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya');
    expect(observed.bundleDigest).toBe(checked.draft.manifest.bundleDigest);
    expect(observed.rows.map(({ facts }) => facts)).toEqual(expected.map(({ facts }) => facts));
    await page.reload();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await checkLinkReview(saved);
    await saved.getByText('Checked examples', { exact: true }).click();
    await expect(saved.getByRole('heading', { name: 'LotSequence · PASS' })).toBeVisible();
    const newerEvidence = randomUUID();
    host.db.prepare(`INSERT INTO team_evidence(id,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at)
      SELECT ?,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at FROM team_evidence WHERE id=?`)
      .run(newerEvidence, checked.evidence.id);
    expect(await review()).toMatchObject({ on: false, activeTeam: { status: 'unavailable' } });
    await assert.rejects(team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya'), { status: 409 });
    host.db.prepare('DELETE FROM team_evidence WHERE id=?').run(newerEvidence);
    expect(requests).toHaveLength(1);
    phase = 'withdrawn';
    withdrawn = true;
    const readModels = 'Read the current models again.';
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await composer.fill(readModels);
    const staleSend = page.waitForResponse(response => response.request().method() === 'POST' && response.url().split('?')[0] === `${studio}/turn`);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const rejected = await staleSend;
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: 'STUDIO_VERSION_CHANGED' });
    await expect(page.getByRole('alert')).toContainText('Your message was not sent.');
    await expect(composer).toHaveValue(readModels);
    expect(requests).toHaveLength(1);
    await send(page, readModels);
    await expect(page.getByText('Current models checked.', { exact: true })).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(team.source('maya', host.team.id, checked.draft.revisionId, () => 'maya').sourceBundle.programs)
      .toEqual(sent.programs);
    withdrawn = false;
    phase = 'withheld';
    withholdRelationship = true;
    const dispatchesBeforeWithholding = requests.length;
    await send(page, linkedRequest);
    await expect(page.getByText('I can’t check that the lot’s mark is visible at release. No draft was saved.', { exact: true })).toBeVisible(proposed);
    await showRule(page);
    await expect(proposal).toHaveCount(0);
    expect(requests).toHaveLength(dispatchesBeforeWithholding + 1);
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
    expect(decisionCount('team_revisions')).toBe(1);
    expect(decisionCount('team_evidence')).toBe(1);
    withholdRelationship = false;
    const scopedChanges = [
      ['undeclared', () => {}],
      ['narrow-input', operation => { operation.input.properties.lot.const = 'OnlyThisLot'; }],
      ['narrow-observation', operation => { operation.observation.properties.result.const = 'NOT_DISPATCHED'; }],
      ['unknown-hook', operation => { operation.entrypoints = ['NotPublished']; }],
    ];
    for (const [name, change] of scopedChanges) {
      phase = name;
      isolationOverride = structuredClone(isolation());
      change(isolationOverride.operations[0]);
      const refusal = await unboundTurn(`Check the current scope: ${name}.`);
      expect(refusal.code).toBe('SHARED_OFFER_INVALID');
      expect(refusal.offer).toBeFalsy();
    }
    expect(outOfScopeValidations).toBe(0);
    expect(decisionCount('team_revisions')).toBe(1);
    phase = 'narrow-input';
    isolationOverride = structuredClone(isolation());
    isolationOverride.operations[0].input.properties.lot.const = 'OnlyThisLot';
    await assert.rejects(team.confirmPreparedMiniApp('maya', host.team.id, {
      base: { draftVersion: checked.draftVersion, revisionId: checked.draft.revisionId,
        generation: state().selection.generation, selectionRevisionId: checked.draft.revisionId },
      source: savedSource.sourceBundle, artifacts: savedSource.artifacts, bundleDigest: checked.draft.manifest.bundleDigest,
      hostId: adapter.id, isolationDigest: digest(json(isolationOverride)),
    }, () => 'maya'), { code: 'TYPE_MISMATCH', path: '/cases/0/actions/0/args/lot' });
    expect(decisionCount('team_revisions')).toBe(1);
    expect(decisionCount('team_evidence')).toBe(1);
    expect(outOfScopeValidations).toBe(0);
    isolationOverride = undefined;
    phase = 'missing-hook';
    const missingHook = await unboundTurn('Check a sequence that never invokes the release rule.');
    expect(missingHook.code).toBe('SHARED_OFFER_INVALID');
    expect(missingHook.offer).toBeFalsy();
    phase = 'changed-examples';
    await page.reload();
    await showRule(page);
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    const changedRequest = 'Use another lot in the example and leave out the missing lot.';
    const previousRun = (await snapshot()).conversation.runId;
    await send(page, changedRequest);
    await expect.poll(async () => {
      const { conversation } = await snapshot();
      return conversation.runId !== previousRun && conversation.status === 'BLOCKED';
    }, proposed).toBe(true);
    await expect(noDraft).toHaveCount(scopedChanges.length + 3, proposed);
    await showRule(page);
    await expect(proposal).toHaveCount(0);
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
    expect(decisionCount('team_revisions')).toBe(1);
    const comparisonTurn = await unboundTurn(changedRequest);
    expect(comparisonTurn.offer).toBeTruthy();
    await page.reload();
    const changedExamples = proposal.getByRole('region', { name: 'Changed examples' });
    await showRule(page);
     await expect(proposal.getByRole('button', { name: 'Check and preview' })).toBeEnabled(proposed);
    await proposal.locator('summary').filter({ hasText: 'Technical details' }).click();
    await expect(changedExamples).toBeVisible(proposed);
    await expect(proposal.getByRole('heading', { name: 'After a lot is received' })).toBeVisible();
    await expect(changedExamples.getByRole('listitem')).toHaveText([
      'Step 1. What is entered, lot number: was “LotA”, now “LotC”', 'Step 1. Expected result, lot number: was “LotA”, now “LotC”',
      'Step 2. What is entered, lot number: was “LotA”, now “LotC”', 'Step 2. Expected result, lot number: was “LotA”, now “LotC”', 'Step 5: this version has no step at this position.']);
    phase = 'missing-hook';
    await send(page, 'Check a sequence that never invokes the release rule.');
    await expect(noDraft).toHaveCount(scopedChanges.length + 4, proposed);
    await expect(noDraft.last()).toContainText('Daymark couldn’t check that one step leads to the next.');
    // Confirm keeps its own check: a draft whose examples never reach a rule cannot be approved.
    const partialSource = { ...savedSource.sourceBundle, cases: sent.cases };
    await team.confirmPreparedMiniApp('maya', host.team.id, {
      base: { draftVersion: checked.draftVersion, revisionId: checked.draft.revisionId,
        generation: state().selection.generation, selectionRevisionId: checked.draft.revisionId },
      source: partialSource, artifacts: savedSource.artifacts, hostId: adapter.id, isolationDigest: digest(json(isolation())),
      bundleDigest: readTeamMiniApp(host.team.id, partialSource, savedSource.artifacts, undefined, adapter).bundleDigest,
    }, () => 'maya');
    await page.reload();
    await showRule(page);
    await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toHaveCount(0);
    await page.getByRole('group', { name: 'Rule version' }).getByRole('button', { name: 'Draft (version 2)', exact: true }).click();
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
    await expect.poll(() => state().evidence?.passed).toBe(1);
    expect(state().eligibility.eligible).toBe(false);
    const partial = team.evidence('maya', host.team.id, state().evidence.id, () => 'maya');
    expect(partial.report.outcomes).toEqual([{ status: 'PASS' }]);
    expect(partial.report.cases[0].invocations).toEqual([{ step: 'IntakeA', entrypoint: 'LotReceived' }]);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    await saved.getByRole('button', { name: /^View version \d+$/ }).click();
    await expect(page.getByText('These examples do not qualify the draft for approval.')).toBeVisible();
    expect(await review()).toMatchObject({ eligible: false, token: null });
    expect((await review()).recheckToken, 'Checking the same short examples again cannot help.').toBeUndefined();
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
  } finally { await team.close(); await page.close(); await host.close(); }
});

test('edition-3 Studio receives the real JVM catalog without a preparation lifecycle', async ({ page }) => {
  const fixture = process.env.KEIR_JVM_FIXTURE;
  test.skip(!fixture, 'Set KEIR_JVM_FIXTURE to the JVM fixture source root.');
  const preparation = await studioPreparationPacket();
  const entries = ['conformance/keir-3/dcm-inventory.json', 'examples/node-host/pre-operation/dcm.json'].map(path => {
    const bytes = readFileSync(join(fixture, path));
    const { format, domain, types, entrypoints, capabilities } = JSON.parse(bytes);
    return { format, domain, types, entrypoints, capabilities,
      model: { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } };
  });
  const requests = [], scopes = [];
  let currentEntries = entries, snapshot = 'jvm-full', unsolicited = false;
  const host = await startAuthoringFixture({ authoringOverride: { preparation, preparationAdapter: {
    discover({ actor, target }) {
      scopes.push({ actor, target });
      return { snapshot, status: 'COMPLETE', entries: currentEntries };
    },
    semantics: () => describeCatalog(currentEntries),
    resolveDefinition() { assert.fail('Read-only publisher must not resolve an authored model'); },
    validatePlan() { assert.fail('Read-only publisher must not validate an authored plan'); },
  }, async fetchImpl(_, { body }) {
    requests.push(JSON.parse(body));
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [unsolicited
      ? { type: 'function_call', name: 'prepare_candidate', call_id: 'unexpected-write', arguments: '{"candidate":"{}"}' }
      : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Saw ${snapshot}.` }] }] });
  } } });
  try {
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    expect(entries.flatMap(({ entrypoints }) => Object.keys(entrypoints))).toEqual(['InventoryArrived', 'BeforeOperation']);
    for (const [index, item] of [['jvm-full', entries], ['jvm-withdrawn', [entries[0]]], ['jvm-empty', []]].entries()) {
      [snapshot, currentEntries] = item;
      await send(page, `What can ${snapshot} observe?`);
      await expect(page.getByText(`Saw ${snapshot}.`, { exact: true })).toBeVisible();
      const request = requests[index];
       checkInstructions(request, (await loadDaymarkPreparationPacket(preparation)).instructions, false);
      expect(JSON.parse(request.input.at(-1).content).currentContext).toEqual({
        snapshot, status: 'COMPLETE', entries: currentEntries, semantics: describeCatalog(currentEntries), preparation: 'UNAVAILABLE',
      });
      expect(request.tools.map(({ name }) => name)).toEqual(['ask_clarification']);
    }
    unsolicited = true;
    await send(page, 'Prepare an inventory rule.');
    await expect.poll(() => host.db.prepare('SELECT status FROM authoring_conversations').get().status).toBe('BLOCKED');
    expect(requests).toHaveLength(4);
    expect(scopes.length).toBeGreaterThanOrEqual(8);
    expect(scopes).toEqual(scopes.map(() => ({ actor: 'maya', target: `TEAM:${host.team.id}` })));
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    for (const table of ['team_revisions', 'team_evidence', 'team_approvals', 'team_activations'])
      expect(host.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(0);
  } finally { await page.close(); await host.close(); }
});

for (const { scope, width, code, failureText } of [
  { scope: 'PERSONAL', width: 390, code: 'PROVIDER_REPLY_BODY_INTERRUPTED', failureText: 'Daymark couldn’t read the assistant’s full reply.' },
  { scope: 'TEAM', width: 1440, code: 'PROVIDER_REPLY_FORMAT', failureText: 'Daymark couldn’t use the assistant’s answer.' },
]) test(`${scope} reads saved Studio history after an unusable provider reply`, async ({ page }) => {
  let transportCalls = 0, posts = 0;
  const privateMarker = 'synthetic-private-wire-marker';
  const headers = { 'content-type': 'application/json' };
  const earlierReply = 'Earlier saved assistant reply.';
  const host = await startAuthoringFixture({ authoringOverride: {
    async fetchImpl() {
      if (++transportCalls === 1) return Response.json({ status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: earlierReply }] }],
        usage: { input_tokens: 20, output_tokens: 10 } });
      if (scope === 'TEAM') return new Response(privateMarker, { headers });
      let started = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (started) controller.error(new Error(privateMarker));
          else { started = true; controller.enqueue(new TextEncoder().encode('{"output":')); }
        },
      }), { headers });
    },
  } });
  try {
    if (scope === 'TEAM') host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: scope });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && /^\/api\/shared-studio\/[^/]+\/(?:turn|confirm)$/.test(path)) posts++;
    });
    await enter(page, host, scope);
    await send(page, 'Earlier discussion.');
    await expect(page.getByText(earlierReply, { exact: true })).toBeVisible();
    const held = () => host.db.prepare('SELECT reserved_micros FROM authoring_budget WHERE id=1').get().reserved_micros;
    const before = held(), text = 'Keep this message when a reply cannot be read.';
    await send(page, text);
    const read = page.getByRole('button', { name: 'Check saved work', exact: true });
    const checked = page.getByRole('status').filter({ hasText: 'Checked. This message is saved; no new proposal was received.' });
    await expect(read).toHaveAccessibleDescription('See what Daymark kept. Checking won’t send your message again.');
    await expect(page.getByText(`${failureText} Your saved work is still here. Check it before sending another message.`, { exact: true })).toBeVisible();
    await expect(checked).toHaveCount(0);
    const refreshed = page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname.startsWith('/api/shared-studio/'));
    await read.click();
    const saved = await (await refreshed).json();
    expect(saved.conversation).toMatchObject({ status: 'BLOCKED', code, offer: null });
    expect(saved.review.draftVersion).toBe(0);
    await expect(checked).toBeVisible();
    await expect(read).toHaveAccessibleDescription('Checked. This message is saved; no new proposal was received. Checking won’t send your message again.');
    await page.reload();
    await expect(read).toHaveAccessibleDescription(/won’t send your message again/);
    await expect(checked).toHaveCount(0);
    await expect(page.getByText(earlierReply, { exact: true })).toBeVisible();
    await expect(page.getByText(text, { exact: true })).toHaveCount(1);
    await expect(page.locator('body')).not.toContainText(privateMarker);
    await expect(page.getByRole('button', { name: 'Confirm and check', exact: true })).toHaveCount(0);
    const dispatches = host.db.prepare('SELECT ordinal,kind,outcome,reserved_micros,estimated_micros FROM authoring_dispatches WHERE run_id=?')
      .all(saved.conversation.runId);
    expect(dispatches).toEqual([{ ordinal: 1, kind: 'provider', outcome: 'UNKNOWN', reserved_micros: 485376, estimated_micros: null }]);
    expect(held() - before).toBe(485376);
    expect(posts).toBe(2);
    expect(transportCalls).toBe(2);
  } finally { await page.close(); await host.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390])
test(`${scope} at ${width}: assistant settings reopen after setup and a real spending refusal`, async ({ page }) => {
  const sent = [];
  let release;
  const host = await startAuthoringFixture({ unconfigured: true, authoringOverride: { async fetchImpl(url, { body, headers }) {
    sent.push({ url, body, headers });
    const text = `Reply ${sent.length}`;
    if (sent.length === 1) await new Promise(resolve => { release = resolve; });
    return Response.json(url.includes('anthropic') ? { stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 20, output_tokens: 10 } }
      : { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 20, output_tokens: 10 } });
  } } });
  const settings = page.getByRole('button', { name: 'Assistant settings', exact: true });
  const moreSettings = page.locator('.studio-more-settings > summary');
  const configure = page.getByRole('button', { name: 'Configure', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Assistant settings', exact: true });
  async function openSettings() {
    if (!await settings.isVisible()) await moreSettings.click();
    await settings.click();
  }
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  const conversations = () => host.db.prepare('SELECT id,version,status FROM authoring_conversations').all();
  async function save(service, key, limit) {
    await dialog.getByLabel('Service', { exact: true }).selectOption(service);
    await dialog.getByLabel('API key', { exact: true }).fill(key);
    await dialog.getByLabel('Spending limit (USD)').fill(limit);
    await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
  }
  try {
    if (scope === 'TEAM') host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: scope });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await enter(page, host, scope);

    // The first setup has one entry point. Focus moves to the one that replaces it.
    await expect(configure).toHaveCount(1);
    await expect(settings).toHaveCount(0);
    await configure.click();
    await save('openai', 'first-synthetic-key', '5');
    await expect(dialog).toHaveCount(0);
    await expect(configure).toHaveCount(0);
    await expect(moreSettings).toBeFocused();
    expect(sent).toHaveLength(0);

    if (width === 390) {
      await page.setViewportSize({ width: 844, height: 390 });
      await moreSettings.click();
      await expect(settings).toBeVisible();
      expect(await settings.evaluate(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })).toBe(true);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width, height: 844 });
    }

    await send(page, 'First question.');
    await expect.poll(() => !!release).toBe(true);
    await moreSettings.click();
    await expect(settings).toBeDisabled();
    release();
    await expect(page.getByText('Reply 1', { exact: true })).toBeVisible();
    await expect(settings).toBeEnabled();
    await settings.focus();
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    await expect(moreSettings).toBeFocused();

    // A limit below the most that one request could cost is saved, then refuses the next Send.
    await openSettings();
    await expect(dialog.getByLabel('API key', { exact: true })).toHaveValue('');
    await expect(dialog.getByText(/These settings apply to everyone in this demo\./)).toBeInViewport();
    await expect(dialog.getByText(/that message can also send recent messages from its discussion to the new service\./)).toBeInViewport();
    await save('openai', 'first-synthetic-key', '0.000001');
    await expect(dialog.getByRole('alert')).toContainText('Settings were not saved.');
    await save('openai', 'first-synthetic-key', '0.4');
    await expect(dialog).toHaveCount(0);
    await expect(moreSettings).toBeFocused();
    await send(page, 'Second question.');
    await expect(page.getByText(/The assistant’s spending limit doesn’t cover this\..*in Assistant settings\.$/)).toBeVisible();
    const [refused] = conversations();
    expect(refused.status).toBe('BLOCKED');
    expect(sent).toHaveLength(1);

    // Reviewing and changing settings keeps the unsent text and sends nothing.
    await showConversation(page);
    await box.fill('Third question.');
    await openSettings();
    await expect(dialog.getByText(/^Estimated cost so far: /)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(moreSettings).toBeFocused();
    await openSettings();
    await save('anthropic', 'second-synthetic-key', '5');
    await expect(dialog).toHaveCount(0);
    await expect(moreSettings).toBeFocused();
    await expect(moreSettings).toBeInViewport();
    await expect(box).toHaveValue('Third question.');
    expect(sent).toHaveLength(1);
    expect(conversations()).toEqual([refused]);

    // The next Send continues the same discussion with the new service.
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('Reply 2', { exact: true })).toBeVisible();
    expect(sent).toHaveLength(2);
    expect(sent[1].url).toContain('anthropic');
    expect(sent[1].headers['x-api-key']).toBe('second-synthetic-key');
    expect(sent[1].body).toContain('First question.');
    expect(conversations().map(row => row.id)).toEqual([refused.id]);
    const exposed = await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...sessionStorage, ...localStorage }));
    expect(exposed).not.toMatch(/synthetic-key/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)).toBe(true);

    if (scope === 'TEAM') {
      await page.getByRole('button', { name: 'New discussion', exact: true }).click();
      await moreSettings.click();
      await expect(settings).toBeEnabled();
      await moreSettings.click();
      await page.getByRole('button', { name: 'History', exact: true }).click();
      await page.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: 'First question.' }).click();
      await expect(page.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
      await expect(settings).toHaveCount(0);
      // Read-only history offers no setup either when the credentials are missing.
      await page.getByRole('button', { name: 'Back to current discussion', exact: true }).click();
      await page.route(url => url.pathname.startsWith('/api/shared-studio/'), async route => {
        const response = await route.fetch(), body = await response.json();
        await route.fulfill({ response, json: { ...body, ...(body.availability && { availability: { ...body.availability, available: false, code: 'AI_CREDENTIALS_MISSING' } }) } });
      });
      const missing = page.waitForResponse(async response => response.request().method() === 'GET'
        && new URL(response.url()).pathname.startsWith('/api/shared-studio/') && (await response.json()).availability?.code === 'AI_CREDENTIALS_MISSING');
      await page.getByRole('button', { name: 'History', exact: true }).click();
      await page.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: 'First question.' }).click();
      await missing;
      await expect(page.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
      await expect(settings).toHaveCount(0);
      await expect(configure).toHaveCount(0);
      await page.getByRole('button', { name: 'Resume this discussion', exact: true }).click();
      await expect(configure).toHaveCount(1);
    }
  } finally { release?.(); await page.close(); await host.close(); }
});

for (const width of [1440, 390]) test(`single new-authoring route and earlier saved access at ${width}px`, async ({ page, request, browser }) => {
  const host = await sharedStudioHost();
   const legacyLabel = 'Open earlier Team work';
  const memberPage = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    await page.setViewportSize({ width, height: 900 });
    const member = await signIn(request, host, 'leo');
    const oldTeam = `${host.origin}/api/projects/${host.team.id}/authoring`;
    expect((await request.get(oldTeam, { headers: member })).status()).toBe(403);
    const admin = await signIn(request, host, 'maya');
    const turn = { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Start earlier authoring.' };
    expect((await request.post(`${host.origin}/api/authoring/turn`, { headers: admin,
      data: { ...turn, target: { kind: 'create' }, conversationId: null } })).status()).toBe(409);
    expect((await request.post(`${oldTeam}/turn`, { headers: admin, data: turn })).status()).toBe(409);
    expect((await request.post(`${host.origin}/api/projects/${host.team.id}/capability/proposals`,
      { headers: admin, data: { expectedDraftVersion: 0, reviewerId: 'leo', title: 'Legacy draft', intent: '' } })).status()).toBe(409);
    expect(host.db.prepare('SELECT count(*) n FROM authoring_conversations').get().n).toBe(0);
    expect(host.requests).toHaveLength(0);

    await page.goto(host.origin + '/#new=1');
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await expect(page.getByRole('heading', { name: 'Customization Studio: New customization', exact: true })).toBeVisible();
    await expect(page.locator('.shared-personal-scope')).toHaveText('Personal');
    await expect(page).toHaveURL(/#customization=/);
    const opened = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('customization');
    expect((await request.post(`${host.origin}/api/extensions/${opened}/compile`, { headers: admin,
      data: { hookId: 'TaskCompleted', source: '{}', draftVersion: 0 } })).status()).toBe(409);
    const legacyLink = `${host.origin}/#teamProject=${host.team.id}&studio=legacy`;
    await page.goto(legacyLink);
    await expect(page.getByText('There is no earlier draft or discussion to continue.', { exact: false })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to Customizations' }).click();
    await expect(page.getByRole('button', { name: 'New customization', exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await page.getByRole('button', { name: 'New customization', exact: true }).click();
    await expect(page.locator('.rs-chat-head', { hasText: 'Fulfillment Team' }).getByText('Team admin', { exact: true })).toBeVisible();

    seedEarlierTeamDiscussion(host.db, host.team.id);
    await page.getByRole('button', { name: 'Back to Customizations' }).click();
    await expect(page.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await showRule(page);
    await page.locator('.version-tools > summary').click();
    await page.getByRole('button', { name: legacyLabel }).click();
    await expect(page.getByText('Earlier Team discussion', { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toBeVisible();
    const personal = admitTaskDraft(host.db, createLifecycle(host.db), { name: 'Earlier Personal discussion' });
    await page.goto(`${host.origin}/#customization=${personal.extensionId}`);
    await expect(page.getByRole('heading', { name: 'Earlier Personal discussion', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toBeVisible();
    await memberPage.goto(`${host.origin}/#teamProject=${host.team.id}`);
    await memberPage.getByRole('button', { name: /Continue as Leo/ }).click();
    await expect(memberPage.getByText(/No rule is in use for new tasks|In use for new tasks|A rule is in use for new tasks/)).toBeVisible();
    await expect(memberPage.getByRole('button', { name: /^(New customization|Open Studio)$/ })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await memberPage.goto(legacyLink);
    await expect(memberPage.getByRole('alert')).toBeVisible();
    await expect(memberPage.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
    await expect(memberPage.getByText('Earlier Team discussion', { exact: true })).toHaveCount(0);
  } finally { await memberPage.close(); await host.app.close(); host.db.close(); }
});

test('Team member deep links stop before Shared or earlier authoring loads at either width', async ({ browser, page }, info) => {
  const host = await sharedStudioHost();
  try {
    seedEarlierTeamDiscussion(host.db, host.team.id);
    await page.goto(`${host.origin}/#teamProject=${host.team.id}&studio=shared`);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await send(page, 'Private admin discussion');
    await expect(page.getByText('Reply to Private admin discussion', { exact: true })).toBeVisible();
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390 });
      try {
        const member = await context.newPage();
        const authors = [];
        member.on('request', request => {
          if (/\/api\/(?:shared-studio\/|projects\/[^/]+\/(?:capability|authoring)(?:\/|$))/.test(new URL(request.url()).pathname))
            authors.push(request.url());
        });
        for (const studio of ['shared', 'legacy']) {
          await member.goto(`${host.origin}/#teamProject=${host.team.id}&studio=${studio}`);
          if (studio === 'shared') await member.getByRole('button', { name: /Continue as Leo/ }).click();
          await expect(member.getByText('Fulfillment Team · Team member', { exact: true })).toBeVisible();
          await expect(member.getByRole('alert')).toHaveText('Only project admins can open Studio. You can still work on Team tasks.');
          await expect(member.getByRole('heading', { name: 'Customizations' })).toBeFocused();
          await expect(member.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
          await expect(member.getByLabel('Studio conversation')).toHaveCount(0);
          await expect(member.getByRole('button', { name: /^(Check saved work|Approve this draft|Turn on|Open Studio|Open earlier Team work|Assistant settings|Configure)$/ })).toHaveCount(0);
          await expect(member.locator('body')).not.toContainText(/Private admin discussion|Earlier Team discussion/);
          expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)).toBe(true);
          if (studio === 'shared') await member.screenshot({ path: info.outputPath(`member-${width}.png`) });
          const back = member.getByRole('button', { name: 'Back to Tasks' });
          await expect(back).toBeInViewport();
          await back.press('Enter');
          await expect(member.getByRole('heading', { name: 'Fulfillment Team' })).toBeFocused();
          await expect(member.getByRole('region', { name: 'Task list' })).toBeVisible();
        }
        expect(authors).toEqual([]);
      } finally { await context.close(); }
    }
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});


for (const width of [1440, 390]) test(`Team unresolved turns keep the earlier rule behind an explicit action at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  try {
    await enter(page, host, 'TEAM');
    await send(page, otherRequest);
    await showRule(page);
     await clickConfirm(page);
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    const revision = host.db.prepare('SELECT revision_id,draft_version FROM team_drafts WHERE project_id=?');
    const original = revision.get(host.team.id);
    const open = saved.getByRole('button', { name: /^View version \d+$/ });
    const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
    const name = saved.getByRole('heading', { level: 3 }).first();
    const noDraft = saved.getByText('This request created no draft. The earlier saved rule is unchanged.');
    const rejected = page.getByLabel('Studio conversation').getByText('No draft was saved by this request.', { exact: false });
    const jump = page.getByRole('button', { name: 'Jump to latest' });
    const plain = 'Should this apply to tasks already in the project?';
    await send(page, plain);
    await expect(page.getByText(`Reply to ${plain}`, { exact: true })).toBeVisible();
    await showRule(page);
    await expect(open).toBeInViewport();
    await expect(name).toBeInViewport();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);
    await open.click();
    await expect(turnOn).toBeInViewport();

    await send(page, scopeQuestion);
    await expect(page.getByText('Which tasks should this cover?', { exact: true })).toBeVisible();
    if (await jump.isVisible()) await jump.click();
    await showRule(page);
    await expect(open).toBeInViewport();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);

    await send(page, interruptedRequest);
    const readback = page.getByRole('button', { name: 'Check saved work', exact: true });
    await expect(page.locator('#studio-reply-recovery')).toBeVisible();
    const read = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname.startsWith('/api/shared-studio/'));
    await readback.click();
    expect((await (await read).json()).conversation.code).toBe('PROVIDER_REPLY_BODY_INTERRUPTED');
    await expect(page.getByRole('status').filter({ hasText: 'Checked. This message is saved; no new proposal was received.' })).toBeVisible();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);
    expect(host.requests).toHaveLength(4);

    await send(page, invalidRequest);
    await expect(rejected).toHaveCount(1, proposed);
    if (await jump.isVisible()) await jump.click();
    await showRule(page);
    await expect(noDraft).toBeInViewport();
    await expect(open).toBeInViewport();
    await expect(name).toBeInViewport();
    await expect(saved.getByText('Version 1', { exact: true })).toBeVisible();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await expect(turnOn).toHaveCount(0);
    await expect(saved.getByText('Checked examples')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    expect(revision.get(host.team.id)).toEqual(original);
    expect(host.db.prepare('SELECT revision_id FROM team_selections WHERE project_id=?').get(host.team.id).revision_id).toBeNull();

    await open.press('Enter');
    await expect(name).toBeFocused();
    await expect(turnOn).toBeInViewport();
    await expect(saved.getByText('All matched', { exact: true })).toBeVisible();
    await turnOn.click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await send(page, invalidRequest);
    await expect(rejected).toHaveCount(2, proposed);
    await showRule(page);
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await expect(saved.getByRole('button', { name: 'Turn off' })).toBeEnabled();
    expect(revision.get(host.team.id)).toEqual(original);
    expect(host.requests).toHaveLength(6);
    expect(host.writes()).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team upgrade restores an unchanged offer after a known Confirm rejection at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const release = Promise.withResolvers();
  let posts = 0;
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
    await expect(checkOffer(page)).toBeEnabled();
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const a = (await (await page.request.get(studio, { headers })).json()).conversation;
    await page.route(url => url.href.split('?')[0] === `${studio}/confirm`, route => {
      posts++;
      return route.fulfill({ status: 409, json: { message: 'Studio is busy.' } });
    });
    const interrupted = url => url.href === `${studio}?discussion=${a.id}`;
    await page.route(interrupted, async route => {
      await release.promise;
      await route.abort().catch(() => {});
    }, { times: 1 });
     await clickConfirm(page);
    const scopedKey = await page.evaluate(id => Object.keys(sessionStorage).find(key => key.endsWith(`:${id}:confirm`)), a.id);
    await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key))?.rejected, scopedKey)).toBe(true);
    const base = scopedKey.slice(0, -`:${a.id}:confirm`.length);
    const legacyKey = `${base}:confirm`;
    const marker = await page.evaluate(({ scopedKey, legacyKey, base }) => {
      const marker = sessionStorage.getItem(scopedKey);
      sessionStorage.setItem(legacyKey, marker);
      sessionStorage.removeItem(scopedKey);
      sessionStorage.removeItem(`${base}:discussion`);
      return marker;
    }, { scopedKey, legacyKey, base });
    let b;
    if (width === 390) {
      const response = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
        operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Later discussion B',
      } });
      expect(response.status()).toBe(200);
      b = (await response.json()).conversation;
      expect(b.version).toBe(a.version);
    }
    await page.reload();
    release.resolve();
    const recover = page.getByRole('button', { name: 'Read earlier confirmation', exact: true });
    if (!await recover.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    await expect(recover).toBeEnabled();
    const query = new URLSearchParams({ runId: a.runId, expectedVersion: String(a.version), offerDigest: a.offer.digest });
    const endpoint = `${studio}/discussions/confirmation`;
    expect((await page.request.get(`${endpoint}?${query}`, { headers })).status()).toBe(404);
    const storage = key => page.evaluate(key => sessionStorage.getItem(key), key);
    expect(await storage(legacyKey)).toBe(marker);
    if (b) expect(await storage(`${base}:${b.id}:confirm`)).toBeNull();
    const recovered = page.waitForResponse(response => response.url().startsWith(`${endpoint}?`) && response.request().method() === 'GET');
    await recover.click();
    const response = await recovered;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.conversation).toMatchObject({ id: a.id, runId: a.runId, version: a.version, offer: { digest: a.offer.digest },
      canConfirm: true, confirmation: null });
    expect(result.recoveredConfirm.receipt).toBeNull();
    await showRule(page);
    await expect(checkOffer(page)).toBeEnabled();
    await showConversation(page);
    await expect(page.getByText('Confirmation was not accepted. The same offer is still available.', { exact: true })).toBeVisible();
    expect(await storage(legacyKey)).toBeNull();
    const wrong = new URLSearchParams(query);
    wrong.set('offerDigest', 'sha256:' + '0'.repeat(64));
    expect((await page.request.get(`${endpoint}?${wrong}&rejected=true`, { headers })).status()).toBe(404);
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team upgrade recovers the legacy Confirm in A after B exists at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost({ lost: () => true }), other = await browser.newContext();
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) posts++;
  });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await clickConfirm(page);
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const a = (await (await page.request.get(studio, { headers })).json()).conversation;
    expect(a.confirmation.status).toBe('CHECKED');
    const { legacyKey, marker } = await page.evaluate(id => {
      const scoped = Object.keys(sessionStorage).find(key => key.endsWith(`:${id}:confirm`));
      const marker = sessionStorage.getItem(scoped);
      const base = scoped.slice(0, -`:${id}:confirm`.length), legacyKey = `${base}:confirm`;
      sessionStorage.setItem(legacyKey, marker);
      sessionStorage.removeItem(scoped);
      sessionStorage.removeItem(`${base}:discussion`);
      return { legacyKey, marker };
    }, a.id);
    const pending = JSON.parse(marker);
    expect(pending).toMatchObject({ runId: a.runId, expectedVersion: a.version });
    const newTurn = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 1, text: 'Later Team discussion B',
    } });
    expect(newTurn.status()).toBe(200);
    const b = (await newTurn.json()).conversation;
    expect(b.version).toBe(a.version);
    expect(b.id).not.toBe(a.id);
    await page.reload();
    const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    if (!await box.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    await expect(page.getByText('Later Team discussion B', { exact: true })).toBeVisible();
    const storage = key => page.evaluate(key => sessionStorage.getItem(key), key);
    const bKey = legacyKey.replace(/:confirm$/, `:${b.id}:confirm`);
    expect(await storage(bKey)).toBeNull();
    expect(await storage(legacyKey)).toBe(marker);

    const recover = page.getByRole('button', { name: 'Read earlier confirmation', exact: true });
    const isRecovery = url => url.pathname.endsWith('/discussions/confirmation');
    await page.route(isRecovery, route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } }), { times: 1 });
    await recover.click();
    await expect(page.getByRole('alert')).toContainText('The earlier confirmation could not be verified');
    expect(await storage(legacyKey)).toBe(marker);
    expect(await storage(bKey)).toBeNull();

    await page.route(url => url.href === `${studio}?discussion=${b.id}`, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response }).catch(() => {}); // Switching discussions can abort the old GET.
    }, { times: 1 });
    await page.getByRole('button', { name: 'Check saved work', exact: true }).click();
    expect((await held.promise).conversation.id).toBe(b.id);
    const recovered = page.waitForResponse(response => isRecovery(new URL(response.url())));
    await recover.click();
    const readback = await recovered;
    expect(readback.request().method()).toBe('GET');
    expect((await readback.json()).conversation.id).toBe(a.id);
    release.resolve();
    await expect(page.getByText(followUpRequest, { exact: true })).toBeVisible();
    await expect(page.getByText('Later Team discussion B', { exact: true })).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    expect(await storage(legacyKey)).toBeNull();
    expect(await storage(bKey)).toBeNull();

    const query = new URLSearchParams({ runId: pending.runId, expectedVersion: String(pending.expectedVersion), offerDigest: pending.offerDigest });
    const read = (params, request = page.request, auth = headers, path = studio) => request.get(`${path}/discussions/confirmation?${params}`, { headers: auth });
    for (const [key, value] of [['runId', b.runId], ['expectedVersion', String(a.version + 1)], ['offerDigest', 'sha256:' + '0'.repeat(64)]]) {
      const wrong = new URLSearchParams(query);
      wrong.set(key, value);
      expect((await read(wrong)).status()).toBe(404);
    }
    const anotherProject = taskService(host.db).createProject('maya', { name: 'Different Team', mode: 'TEAM' });
    expect((await read(query, page.request, headers, `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${anotherProject.id}`)}`)).status()).toBe(404);
    const member = await signIn(other.request, host, 'leo');
    expect((await read(query, other.request, member)).status()).toBe(403);
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    expect((await read(query, other.request, member)).status()).toBe(404);
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(1);
  } finally { release.resolve(); await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team keeps exact drafts and restores unassigned legacy text by choice at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  const restore = page.getByRole('button', { name: 'Restore earlier unsent text here', exact: true });
  const aDraft = 'Unsent text for discussion A', bDraft = 'Unsent text for discussion B';
  const legacy = 'Earlier unsent text without a discussion ID';
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/shared-studio/')) posts.push(request.url());
  });
  const read = key => page.evaluate(key => sessionStorage.getItem(key), key);
  async function resume(title) {
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: title }).click();
    await expect(box).toHaveCount(0);
    await expect(restore).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume this discussion' }).click();
  }
  async function reopen() {
    await page.reload();
    if (!await box.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
  }
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Discussion A');
    await expect(page.getByText('Reply to Discussion A', { exact: true })).toBeVisible();
    await showConversation(page);
    await box.fill(aDraft);
    const aKey = await page.evaluate(value => Object.keys(sessionStorage).find(key => sessionStorage.getItem(key) === value), aDraft);
    const base = aKey.slice(0, aKey.lastIndexOf(':'));
    const selectionKey = `${base}:discussion`;
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    await expect(box).toHaveValue('');
    await send(page, 'Discussion B');
    await expect(page.getByText('Reply to Discussion B', { exact: true })).toBeVisible();
    const bKey = `${base}:${await read(selectionKey)}`;
    expect(aKey).not.toBe(bKey);
    await page.evaluate(({ base, legacy, selectionKey }) => {
      sessionStorage.setItem(base, legacy);
      sessionStorage.removeItem(selectionKey);
    }, { base, legacy, selectionKey });

    await reopen();
    await expect(page.getByText('Discussion B', { exact: true })).toBeVisible();
    await expect(box).toHaveValue('');
    expect(await read(base)).toBe(legacy);
    expect(await read(aKey)).toBe(aDraft);
    expect(await read(bKey)).toBeNull();
    await showConversation(page);
    await box.fill(bDraft);
    await expect(restore).toHaveCount(0);
    await resume('Discussion A');
    await expect(box).toHaveValue(aDraft);
    await expect(restore).toHaveCount(0);
    expect(await read(bKey)).toBe(bDraft);

    await showConversation(page);
    await box.fill('');
    await expect(restore).toBeEnabled();
    if (width === 390) {
      await page.evaluate(key => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (this === sessionStorage && name === key) {
            Storage.prototype.setItem = set;
            throw new DOMException('Synthetic storage failure', 'QuotaExceededError');
          }
          return set.call(this, name, value);
        };
      }, aKey);
      await restore.click();
      await expect(page.getByRole('alert')).toContainText('Earlier unsent text is still saved separately');
      await expect(box).toHaveValue('');
      expect(await read(base)).toBe(legacy);
    }
    await restore.click();
    await expect(box).toHaveValue(legacy);
    expect(await read(aKey)).toBe(legacy);
    expect(await read(base)).toBeNull();
    expect(await read(bKey)).toBe(bDraft);
    await reopen();
    await expect(box).toHaveValue(legacy);
    await resume('Discussion B');
    await expect(box).toHaveValue(bDraft);
    await expect(restore).toHaveCount(0);
    const recorded = posts.map(url => {
      const { pathname, searchParams } = new URL(url);
      return [pathname.split('/').at(-1), searchParams.get('discussion')];
    });
    expect(recorded).toEqual([
      ['turn', 'new'],
      ['current-discussion', 'new'],
      ['turn', 'new'],
      ['current-discussion', aKey.slice(base.length + 1)],
      ['current-discussion', bKey.slice(base.length + 1)],
    ]);
    expect(host.requests).toHaveLength(2);
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team fresh discussion recovers its first send and reads exact history at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost(), other = await browser.newContext();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const rows = () => host.db.prepare("SELECT id,version FROM authoring_conversations WHERE json_extract(state,'$.targetKey')=?").all(`TEAM:${host.team.id}`);
  const selection = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(host.team.id);
  let firstInput, firstOperation, posted = 0;
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await clickConfirm(page);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    const [earlier] = rows(), off = selection();
    const before = host.requests.length;
    await showConversation(page);
    await box.fill('Unsent edit in the first discussion');
    const binding = page.waitForResponse(response => response.url() === `${studio}/current-discussion?discussion=new`);
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    expect(await (await binding).json()).toMatchObject({ id: null });
    await expect(box).toHaveValue('');
    await showRule(page);
    await expect(saved.getByRole('button', { name: /^View version \d+$/ })).toBeVisible();
    expect(rows()).toEqual([earlier]);
    expect(selection()).toEqual(off);
    expect(host.requests.length).toBe(before);

    await page.route(url => url.href === `${studio}/turn?discussion=new`, async route => {
      posted++;
      firstInput = route.request().postDataJSON();
      firstOperation = firstInput.operationId;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort();
    }, { times: 1 });
    await showConversation(page);
    await box.fill('Another fresh Team request');
    await page.getByRole('button', { name: 'Send', exact: true }).press('Enter');
    await expect(box).toBeFocused();
    await expect(page.getByRole('button', { name: 'Check saved result' })).toBeEnabled();
    await expect.poll(() => host.requests.length).toBe(before + 1);
    expect(firstInput).not.toHaveProperty('shown');
    expect(firstInput).not.toHaveProperty('edit');
    expect(firstInput).not.toHaveProperty('explainOnly');
    expect(host.requests.at(-1).currentContext).not.toHaveProperty('editSource');
    expect(host.requests.at(-1).currentContext.prior).toBeNull();
    expect(host.requests.at(-1).transcript.messages).toEqual([]);
    expect(host.requests.at(-1).currentContext.priorOffer).toBeUndefined();
    const first = rows().find(row => row.id !== earlier.id);
    expect(first.version).toBe(earlier.version);

    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const get = path => page.request.get(studio + path, { headers });
    const post = (path, data) => page.request.post(studio + path, { headers, data });
    const original = await (await get(`?discussion=${first.id}`)).json();
    const newer = await post('/turn?discussion=new', { operationId: randomUUID(),
      expectedVersion: 0, expectedDraftVersion: 1, text: 'A later independent discussion' });
    expect(newer.status()).toBe(200);
    expect((await newer.json()).conversation.id).not.toBe(first.id);

    await page.reload();
    const customizations = page.getByRole('button', { name: 'Customizations', exact: true });
    if (!await box.isVisible()) {
      await customizations.click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    const recoveryPath = `${studio}/discussions/operations/${firstOperation}`;
    const readResult = page.getByRole('button', { name: 'Check saved result' });
    if (width === 390) {
      await page.route(recoveryPath, route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } }), { times: 1 });
      await readResult.click();
      await expect(page.getByRole('alert')).toContainText('Could not confirm whether your message was saved.');
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    }
    const recovered = page.waitForResponse(response => response.url() === recoveryPath);
    await readResult.click();
    const readback = await recovered;
    expect(readback.request().method()).toBe('POST');
    expect((await readback.json()).operation).toMatchObject({ id: firstOperation, discussionId: first.id, runId: original.conversation.runId, version: 1 });
    await expect(page.getByText('Another fresh Team request', { exact: true })).toBeVisible();
    await expect(page.getByText('A later independent discussion', { exact: true })).toHaveCount(0);
    expect(posted).toBe(1);
    expect(rows()).toHaveLength(3);

    await page.getByRole('button', { name: 'History', exact: true }).click();
    const history = page.getByRole('region', { name: 'Discussion history' });
    await history.getByRole('button').filter({ hasText: followUpRequest }).click();
    await expect(page.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
    await expect(page.getByText('The draft was saved and its examples matched.', { exact: true })).toBeVisible();
    await expect(box).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume this discussion' }).click();
    await expect(box).toHaveValue('Unsent edit in the first discussion');
    await showRule(page);
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    const active = selection();
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    await showRule(page);
    await saved.getByRole('button', { name: 'Turn off' }).click();
    await saved.getByRole('button', { name: 'Confirm turn off' }).click();
    await expect(saved.getByText('Turned off', { exact: true })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: /“.*Initial check.*” is now off\./ })).toBeVisible();
    expect(selection()).toEqual({ revision_id: null, generation: active.generation + 1 });

    expect((await get('?discussion=not-a-discussion')).status()).toBe(404);
    expect((await get('/history?before=2&discussion=not-a-discussion')).status()).toBe(404);
    expect((await post('/turn', { operationId: randomUUID(), expectedVersion: first.version,
      expectedDraftVersion: 1, text: 'Ambiguous old client submission' })).status()).toBe(409);
    expect((await post(`/cancel?discussion=${earlier.id}`, { runId: original.conversation.runId, expectedVersion: first.version })).status()).toBe(409);
    expect((await post(`/confirm?discussion=${earlier.id}`, { runId: original.conversation.runId,
      expectedVersion: first.version, offerDigest: 'sha256:' + '0'.repeat(64) })).status()).toBe(409);
    const member = await signIn(other.request, host, 'leo');
    expect((await other.request.get(`${studio}/discussions/operations/${firstOperation}`, { headers: member })).status()).toBe(403);
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    expect((await other.request.get(`${studio}?discussion=${first.id}`, { headers: member })).status()).toBe(404);
    expect((await other.request.get(`${studio}/discussions/operations/${firstOperation}`, { headers: member })).status()).toBe(404);
    expect((await (await other.request.get(`${studio}/discussions`, { headers: member })).json()).items).toEqual([]);
    expect(host.writes()).toBe(0);
  } finally { await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team busy Confirm restores an unchanged offer by readback at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost(), other = await browser.newContext();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  let releaseCompile, posts = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) posts++; });
  try {
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
    await expect(checkOffer(page)).toBeEnabled();
    const headers = await signIn(other.request, host, 'leo');
    releaseCompile = host.hold();
    const otherTurn = await other.request.post(`${studio}/turn`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: otherRequest,
    } });
    expect(otherTurn.ok(), await otherTurn.text()).toBe(true);
    await expect.poll(host.awaiting).toBe(true);

    const rejected = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/confirm` && response.status() === 409);
    const readBack = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
     await clickConfirm(page);
    const input = (await rejected).request().postDataJSON();
    expect((await (await readBack).json()).conversation).toMatchObject({
      runId: input.runId, version: input.expectedVersion, offer: { digest: input.offerDigest }, canConfirm: true, confirmation: null,
    });
    await expect(checkOffer(page)).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveText('Confirmation was not accepted. The same offer is still available.');
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
    expect(host.compilations()).toBe(2);
  } finally { releaseCompile?.(); await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

// Studio offers the check only when something is unclear, such as after a lost reply.
async function offerCheck(page, studio) {
  const check = page.getByRole('button', { name: 'Check saved work', exact: true });
  if (await check.isVisible()) return check;
  await page.route(`${studio}/discussions`, route => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Discussion history is unavailable.');
  return check;
}
for (const committed of [false, true]) test(`Team checks an unconfirmed turn-on read-only ${committed ? 'and restores the committed selection' : 'before allowing another decision'}`, async ({ page }, testInfo) => {
  const host = await sharedStudioHost();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
  const alert = page.getByRole('region', { name: 'Customization Studio', exact: true }).getByRole('alert');
  const check = page.getByRole('button', { name: 'Check saved work', exact: true });
  let posts = 0;
  try {
    await page.setViewportSize(committed ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await clickConfirm(page);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(turnOn).toBeEnabled();
    const team = createTeamCapability(host.db);
    const state = () => team.state('maya', host.team.id, () => 'maya');
    const approved = state();
    await page.route(url => url.href.split('?')[0] === `${studio}/activate`, async route => {
      if (++posts !== 1) return route.continue();
      if (committed) expect((await route.fetch()).ok()).toBe(true);
      return route.abort('failed');
    });
    await turnOn.click();
    await expect(alert).toContainText('Daymark can’t tell whether your decision was saved');
    await expect(turnOn).toBeDisabled();
    const heading = page.locator('.shared-completion-studio .rs-chat-head');
    expect(await alert.evaluate(node => parseFloat(getComputedStyle(node).paddingLeft))).toBeGreaterThanOrEqual(12);
    const [warning, header] = await Promise.all([alert.boundingBox(), heading.boundingBox()]);
    expect(warning.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
    await expect(check).toBeInViewport({ ratio: 1 });
    expect(await check.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    if (committed) {
      await showConversation(page);
      await expect(check).toBeVisible();
      await showRule(page);
    }
    const snapshotUrl = url => url.href.split('?')[0] === studio;
    await page.route(snapshotUrl, route => route.abort('failed'), { times: 1 });
    const failed = page.waitForEvent('requestfailed', request => snapshotUrl(new URL(request.url())));
    await check.click();
    await failed;
    await expect(alert).toContainText('Daymark can’t tell whether your decision was saved');
    await expect(turnOn).toBeDisabled();
    await expect(saved.getByRole('status')).toHaveText('Saved status unverified');
    await expect(page.getByRole('region', { name: 'Rule', exact: true })).not.toContainText(/Approved · Off|Turn it on when you’re ready|No rule is (on|in use)|In use now/);
    await page.screenshot({ path: testInfo.outputPath('unverified-selection.png') });
    const selection = state().selection;
    expect(posts).toBe(1);
    const checked = page.waitForResponse(response => snapshotUrl(new URL(response.url())) && response.request().method() === 'GET');
    await check.click();
    const latest = (await (await checked).json()).review;
    if (committed) {
      expect(latest).toMatchObject({ approved: true, on: true });
      await expect(saved.getByRole('status')).toHaveText('In use now');
      await expect(turnOn).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('verified-selection.png') });
      expect(selection).toMatchObject({ revisionId: approved.draft.revisionId, generation: approved.selection.generation + 1,
        activation: { evidenceId: approved.evidence.id } });
      expect(state().selection).toEqual(selection);
      expect(posts).toBe(1);
      return;
    }
    expect(selection).toEqual(approved.selection);
    expect(latest).toMatchObject({ approved: true, on: false, token: expect.any(String) });
    await expect(turnOn).toBeEnabled();
    expect(posts).toBe(1);
    await turnOn.click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    expect(posts).toBe(2);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late Approved Off read preserves activation and Stop at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
  const stop = saved.getByRole('button', { name: 'Turn off', exact: true });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/activate`) posts++; });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await clickConfirm(page);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await page.route(url => url.href.split('?')[0] === studio, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await (await offerCheck(page, studio)).click();
    const old = await held.promise;
    expect(old.review.on).toBe(false);
    const activated = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/activate`);
    await turnOn.click();
    const current = await (await activated).json();
    expect(current.review).toMatchObject({ on: true, draftVersion: old.review.draftVersion });
    expect(current.conversation).toMatchObject({ runId: old.conversation.runId, version: old.conversation.version });
    await expect(stop).toBeEnabled();
    const late = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    release.resolve();
    expect((await (await late).json()).review.on).toBe(false);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await expect(turnOn).toHaveCount(0);
    await expect(stop).toBeEnabled();
    expect(posts).toBe(1);
    expect(host.writes()).toBe(0);
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late activation cannot undo a verified Stop at ${width}`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const deactivate = `${host.origin}/api/projects/${host.team.id}/capability/deactivations`;
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
  const stop = saved.getByRole('button', { name: 'Turn off', exact: true });
  const selection = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(host.team.id);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let activations = 0, stops = 0;
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    if (request.url().split('?')[0] === `${studio}/activate`) activations++;
    if (request.url() === deactivate) stops++;
  });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await clickConfirm(page);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await page.route(url => url.href.split('?')[0] === `${studio}/activate`, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await turnOn.click();
    const older = await held.promise;
    const active = selection();
    expect(older.review.activeTeam).toMatchObject({ status: 'on', generation: active.generation });
    expect(active.revision_id).not.toBeNull();

    await page.getByRole('button', { name: 'Check saved work' }).click();
    await stop.click();
    const offRead = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    await saved.getByRole('button', { name: 'Confirm turn off' }).click();
    await expect(saved.getByText('Turned off', { exact: true })).toBeVisible();
    const stopped = { revision_id: null, generation: active.generation + 1 };
    expect((await (await offRead).json()).review.activeTeam).toMatchObject({ status: 'off', generation: stopped.generation });
    expect(selection()).toEqual(stopped);
    const late = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/activate`);
    release.resolve();
    expect((await (await late).json()).review.on).toBe(true);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(saved.getByText('Turned off', { exact: true })).toBeVisible();
    await expect(saved.getByText(/^Turning it on again uses this same checked version/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Rule', exact: true }).locator('.shared-current-use')).toHaveCount(0);
    await expect(saved.getByRole('button', { name: 'Turn on again', exact: true })).toBeEnabled();
    await expect(turnOn).toHaveCount(0);
    await expect(stop).toHaveCount(0);
    expect(selection()).toEqual(stopped);
    expect([activations, stops, host.writes()]).toEqual([1, 1, 0]);
    await page.screenshot({ path: info.outputPath('team-rule-off.png') });
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late pre-Confirm snapshot cannot reopen a settled offer at ${width}`, async ({ page, browser }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  let dropReply = false, releaseCompile;
  const staleHeld = Promise.withResolvers(), staleRelease = Promise.withResolvers();
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(), lost: () => dropReply });
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const read = page.getByRole('button', { name: 'Check saved work', exact: true });
  let confirmations = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) confirmations++; });
  try {
    await enter(page, host, 'TEAM');
    await send(page, otherRequest);
    await showRule(page);
     await clickConfirm(page);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await send(page, followUpRequest);
    await showRule(page);
    await expect(checkOffer(page)).toBeEnabled(proposed);
    await page.route(url => url.href.split('?')[0] === studio, async route => {
      const response = await route.fetch();
      staleHeld.resolve(await response.json());
      await staleRelease.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await (await offerCheck(page, studio)).click();
    const stale = await staleHeld.promise;
    expect(stale.conversation).toMatchObject({ status: 'AWAITING_USER', canConfirm: true });
    dropReply = true;
    const confirming = new Promise(resolve => { releaseCompile = resolve; });
    await page.context().route(url => url.href.split('?')[0] === `${studio}/confirm`, async route => {
      const response = await route.fetch();
      await confirming;
      await route.fulfill({ response });
    }, { times: 1 });
     await clickConfirm(page);
    await expect(page.getByText('Saving and checking the confirmed offer…', { exact: true })).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
    await expect(page.getByText(/No draft was saved|This request created no draft/)).toHaveCount(0);
    releaseCompile();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    await read.click();
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    const late = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    staleRelease.resolve();
    expect((await (await late).json()).conversation.offer.digest).toBe(stale.conversation.offer.digest);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(confirm).toHaveCount(0);
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();

    dropReply = false;
    const other = await browser.newContext();
    try {
      host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
      const headers = await signIn(other.request, host, 'leo');
      const turn = await other.request.post(`${studio}/turn`, { headers, data: { operationId: randomUUID(), expectedVersion: 0,
        expectedDraftVersion: 2, text: otherRequest } });
      expect(turn.ok(), await turn.text()).toBe(true);
      let offer;
      await expect.poll(async () => {
        ({ conversation: offer } = await (await other.request.get(studio, { headers })).json());
        return offer?.canConfirm;
      }).toBe(true);
      const result = await other.request.post(`${studio}/confirm`, { headers, data: { runId: offer.runId,
        expectedVersion: offer.version, offerDigest: offer.offer.digest } });
      expect(result.ok(), await result.text()).toBe(true);
      const { review } = await result.json();
      const approval = await other.request.post(`${studio}/approve`, { headers, data: { token: review.token } });
      expect(approval.ok(), await approval.text()).toBe(true);
    } finally { await other.close(); }
    await (await offerCheck(page, studio)).click();
    await expect(saved.getByText('Version 3', { exact: true })).toBeVisible();
    const open = saved.getByRole('button', { name: /^View version \d+$/ });
    const activate = saved.getByRole('button', { name: 'Turn on', exact: true });
    await expect(open).toBeInViewport();
    await expect(activate).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('newer-team-rule-closed.png') });
    await open.press('Enter');
    await expect(saved.getByRole('heading', { level: 3 })).toBeFocused();
    await expect(activate).toBeInViewport();
    await expect(activate).toBeEnabled();
    await page.screenshot({ path: info.outputPath('newer-team-rule-open.png') });
    expect(confirmations).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions WHERE project_id=?').get(host.team.id).n).toBe(3);
    expect(host.requests).toHaveLength(3);
    expect(host.writes()).toBe(0);
  } finally { staleRelease.resolve(); releaseCompile?.(); await page.close(); await host.app.close(); host.db.close(); }
});

test('an unrelated later receipt cannot settle a lost Confirm; exact paged history can', async ({ page }) => {
  let dropReply = true;
  const host = await sharedStudioHost({ lost: () => dropReply });
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const read = page.getByRole('button', { name: 'Check saved work', exact: true });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    const pendingRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`);
    await showRule(page);
     await clickConfirm(page);
    const pending = (await pendingRequest).postDataJSON();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    dropReply = false;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const { conversation: original } = await (await page.request.get(studio, { headers })).json();
    expect(original.messages.some(message => message.id === `${pending.runId}-confirm` && message.receipt?.offerDigest === pending.offerDigest)).toBe(true);
    padDiscussion(host.db, original.id);
    const result = await page.request.post(`${studio}/turn`, { headers, data: {
      operationId: randomUUID(), expectedVersion: original.version, expectedDraftVersion: 1, text: otherRequest,
    } });
    expect(result.ok(), await result.text()).toBe(true);
    let newer;
    await expect.poll(async () => {
      ({ conversation: newer } = await (await page.request.get(studio, { headers })).json());
      return newer?.status;
    }, { intervals: [50, 100] }).toBe('AWAITING_USER');
    expect(newer.offer.digest).not.toBe(pending.offerDigest);
    const confirmed = await page.request.post(`${studio}/confirm`, { headers, data: { runId: newer.runId,
      expectedVersion: newer.version, offerDigest: newer.offer.digest } });
    expect(confirmed.ok(), await confirmed.text()).toBe(true);
    const latest = (await confirmed.json()).conversation;
    expect(latest.before).not.toBeNull();
    expect(latest.messages.some(message => message.id === `${pending.runId}-confirm`)).toBe(false);
    let wrongHistory = true, historyReads = 0;
    await page.route(url => url.pathname.endsWith('/history'), async route => {
      historyReads++;
      const response = await route.fetch();
      const history = await response.json();
      if (wrongHistory) for (const message of history.messages)
        if (message.id === `${pending.runId}-confirm`) message.receipt.offerDigest = newer.offer.digest;
      await route.fulfill({ response, json: history });
    });
    const actions = page.getByRole('region', { name: 'Saved draft' });
    await page.reload();
    await expect(actions.getByText('Version 2', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    const wrongRead = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/history'));
    await read.click();
    await wrongRead;
    await expect(actions.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    wrongHistory = false;
    await read.click();
    await expect(actions.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(historyReads).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions WHERE project_id=?').get(host.team.id).n).toBe(2);
    expect(host.requests).toHaveLength(2);
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});



for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390]) {
  test(`${scope} at ${width}: shared Studio exact offer, separate activation and native effect`, async ({ browser }, testInfo) => {
    const lost = scope === 'PERSONAL' && width === 1440;
    const host = await sharedStudioHost({ ...(lost && { preparation: await studioPreparationPacket() }), lost, loseWrite: true });
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390 });
    const page = await context.newPage();
    try {
      await enter(page, host, scope);
      await send(page, 'Discuss possibilities.');
      await expect(page.getByText('Reply to Discuss possibilities.')).toBeVisible();
      expect(host.compilations()).toBe(0);
      await send(page, followUpRequest);
      const card = page.getByRole('region', { name: 'Current proposal' });
      const studio = page.getByRole('region', { name: 'Customization Studio' });
      await expect(studio.getByRole('button', { name: /^Back to / })).toHaveCount(1);
      const capture = async (name, panel) => {
        for (const element of [studio, panel]) {
          const geometry = await element.evaluate(node => {
            const right = node.getBoundingClientRect().right + 2;
            const outside = Array.from(node.querySelectorAll('*')).filter(child => child.getBoundingClientRect().right > right)
              .map(child => `${child.tagName}.${child.className}`).slice(0, 8);
            return { scrollWidth: node.scrollWidth, width: node.clientWidth, outside };
          });
          expect(geometry.scrollWidth, `${name}: ${JSON.stringify(geometry)}`).toBeLessThanOrEqual(geometry.width + 2);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
      };
      async function decision(panel, { version = false, status, action } = {}) {
        await expect(panel.locator('.shared-decision > h3')).toBeInViewport();
        if (version) await expect(panel.getByText('Version 1', { exact: true })).toBeInViewport();
        if (status) await expect(panel.getByRole('status').filter({ hasText: status })).toBeInViewport();
        if (action) {
          const control = panel.getByRole('button', { name: action, exact: true });
          await expect(control).toBeEnabled();
          await expect(control).toBeInViewport();
          await expect.poll(() => control.evaluate(node => {
            const { left, top, width, height } = node.getBoundingClientRect();
            return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          })).toBe(true);
        }
      }
      await showRule(page);
      if (lost) await card.getByText('More about this rule', { exact: true }).click();
      await expect(card.getByText('Create “Initial check” after a ready task is completed.')).toBeVisible();
      expect(await card.evaluate(node => node.innerText)).not.toMatch(/keir\/3|sha256:/);
      await openExactExamples(card);
      await expect(card.getByRole('region', { name: 'Other' })).toContainText('Uses the task from step 1.');
      await expect(card.getByRole('region', { name: 'Other' })).not.toContainText(/none|nothing/);
      await card.getByRole('button', { name: 'Show all values' }).click();
      await expect(card.getByRole('region', { name: 'Other' })).toContainText('what the rule didnothing');
      expect(host.compilations()).toBe(1);
      expect(host.db.prepare('SELECT (SELECT count(*) FROM extension_revisions)+(SELECT count(*) FROM team_revisions) AS n').get().n).toBe(0);
      await expect(card.getByText('Not saved', { exact: true })).toBeVisible();
       await decision(card, { action: 'Check and preview' });
      await capture('proposal', card);
       await clickConfirm(card);
      if (lost) {
        await expect(page.getByRole('alert')).toContainText('confirmation reply is unavailable');
        await page.getByRole('button', { name: 'Check saved work' }).click();
      }
      const saved = page.getByRole('region', { name: 'Saved draft' });
      await expect(saved.getByText('All matched', { exact: true })).toBeVisible();
      await expect(saved.getByRole('status')).toHaveText('Checked draft · Off');
      await openExactExamples(saved);
      await expect(saved.getByRole('region', { name: 'Other' })).toContainText('Observed');
      await decision(saved, { version: true, status: 'Checked draft · Off', action: 'Approve this draft' });
      await capture('checked', saved);
      expect(host.compilations()).toBe(1); // Confirm checks the exact compiled proposal.
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('status')).toHaveText('Approved · Off');
      await decision(saved, { version: true, status: 'Approved · Off', action: 'Turn on' });
      await capture('approved', saved);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now')).toBeVisible();
      const stopName = 'Turn off';
      await decision(saved, { version: true, status: 'In use now', action: stopName });
      await expect(saved.getByRole('region', { name: 'Other' })).toContainText('Observed');
      await expect(studio.getByText(/not approved or turned on|not turned on by Confirm/i)).toHaveCount(0);
      await capture('active', saved);

      const api = async (path, body, create = false) => {
        const info = await (await page.request.get(host.origin + '/api/session')).json();
        const response = await page.request.fetch(host.origin + '/api/' + path, { method: body ? 'POST' : 'GET', data: body,
          headers: { 'x-session-context': info.contextToken, origin: host.origin, ...(create && { 'x-task-create-id': randomUUID() }) } });
        expect(response.ok(), await response.text()).toBe(true);
        return response.json();
      };
      const projectId = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(p => p.mode === 'PERSONAL').id;
      const source = await api('tasks', { projectId, title: 'Ready for dispatch', tags: ['ready'] }, true);
      await api(`tasks/${source.id}/complete`, {});
      const reaction = `tasks/${source.id}/reaction`;
      await expect.poll(async () => (await api(reaction)).outcome?.classification).toBe('UNCERTAIN');
      const before = await api(reaction), count = () => host.db.prepare('SELECT count(*) n FROM tasks').get().n;
      const taskCount = count(), checked = await api(reaction + '/reconcile', {});
      expect(checked.reconciliation.receipt).toEqual(before.receipt);
      expect(checked.outcome).toEqual(before.outcome);
      expect(checked.originalKey).toBe(before.originalKey);
      expect(checked.receipt.effect).toBe('CONFIRMED');
      const result = await api('tasks/' + checked.receipt.value.id);
      expect(result.title).toBe('Initial check');
      expect(result.projectId).toBe(projectId);
      expect((await api(reaction + '?trigger=TaskCreated')).receipt).toBeNull();
      await api(`tasks/${source.id}/complete`, {});
      expect((await api(reaction + '/reconcile', {})).receipt).toEqual(before.receipt);
      expect(host.writes()).toBe(1);
      expect(count()).toBe(taskCount);
      if (lost) {
        await send(page, editRequest);
        await showRule(page);
         await clickConfirm(card);
        await expect(page.getByRole('alert')).toContainText('confirmation reply is unavailable');
        await page.getByRole('button', { name: 'Check saved work' }).click();
         await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Queue check');
         await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
         const switcher = studio.getByRole('group', { name: 'Rule version' });
         await switcher.getByRole('button', { name: 'Live (version 1)', exact: true }).click();
         const earlier = studio.getByRole('region', { name: 'Earlier version in use' });
        await expect(earlier.getByRole('heading', { level: 3 })).toBeVisible();
        await expect(earlier.getByText('Version 1 · In use now')).toBeVisible();
        await earlier.getByRole('button', { name: 'Turn off', exact: true }).click();
         await earlier.getByRole('button', { name: 'Confirm turn off', exact: true }).click();
         await expect(earlier).toHaveCount(0);
         await expect(switcher).toHaveCount(0);
        await expect(saved.getByRole('status')).toHaveText('Checked draft · Off');
      } else {
        await saved.getByRole('button', { name: stopName, exact: true }).press('Enter');
        const stopConfirmation = 'Confirm turn off';
        await decision(saved, { version: true, status: 'In use now', action: stopConfirmation });
        await capture('stop-confirmation', saved);
        let stops = 0;
        if (scope === 'TEAM' && width === 1440) await page.route('**/capability/deactivations', async route => {
          stops++;
          const response = await route.fetch();
          expect(response.ok()).toBe(true);
          await route.abort();
        });
        await saved.getByRole('button', { name: stopConfirmation, exact: true }).press('Enter');
        if (scope === 'TEAM' && width === 1440) {
          const check = saved.getByRole('button', { name: 'Check saved action', exact: true });
          await expect(check).toBeInViewport();
          await check.click();
          expect(stops).toBe(1);
          await expect(check).toHaveCount(0);
        }
        await expect(saved.getByRole('status').filter({ hasText: 'Turned off' })).toBeVisible();
        await expect(saved.getByText(/^Turning it on again uses this same checked version/)).toBeVisible();
        await capture('off', saved);
        await showConversation(page);
        await expect(studio.getByText('The draft was saved and its examples matched.', { exact: true })).toBeVisible();
        await expect(studio.getByText(/Not on yet|not turned on by Confirm/i)).toHaveCount(0);
      }
      if (width === 1440) {
        const outsider = await browser.newContext();
        try {
          const headers = await signIn(outsider.request, host, 'sam');
          expect((await outsider.request.get(host.origin + '/api/' + reaction, { headers })).status()).toBe(404);
          expect((await outsider.request.post(host.origin + '/api/' + reaction + '/reconcile', { headers, data: {} })).status()).toBe(404);
        } finally { await outsider.close(); }
      }
      await page.screenshot({ path: testInfo.outputPath('activated.png'), fullPage: true });
    } finally { await context.close(); await host.app.close(); host.db.close(); }
  });
}

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390])
test(`${scope} at ${width}: shared request progress and Stop settle without replay`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost();
  let release;
  const commands = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && /^\/api\/shared-studio\/[^/]+\/[^/]+$/.test(pathname))
      commands.push(pathname.split('/').at(-1));
  });
  const work = page.getByRole('group', { name: 'Current request' });
  const stop = work.getByRole('button', { name: 'Stop this request', exact: true });
  async function stopWorking(status, capture) {
    const feedback = work.getByRole('status');
    await expect(feedback).toHaveText(status);
    await expect(feedback).toBeInViewport();
    await expect(stop).toBeInViewport();
    await expect(stop).toBeEnabled();
    const statusBounds = await feedback.boundingBox(), stopBounds = await stop.boundingBox();
    expect(stopBounds.x).toBeGreaterThan(statusBounds.x);
    expect(stopBounds.y).toBeLessThan(statusBounds.y + statusBounds.height);
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`${capture}.png`) });
    const cancelled = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/cancel'));
    await stop.click();
    expect((await cancelled).ok()).toBe(true);
        await expect.poll(async () => await stop.count() === 0 || await stop.isDisabled()).toBe(true);
        if (await stop.isVisible()) await expect(feedback).toHaveText('Stopping this request…');
    release();
    await expect(stop).toHaveCount(0);
  }
  async function readSettled() {
    // The page already says what happened, so it offers no check.
    await expect(page.getByRole('button', { name: 'Check saved work', exact: true })).toHaveCount(0);
    const read = page.waitForResponse(response => response.request().method() === 'GET' &&
      /^\/api\/shared-studio\/[^/]+$/.test(new URL(response.url()).pathname));
    await page.reload();
    return (await (await read).json()).conversation;
  }
  try {
    await enter(page, host, scope);
    release = host.hold();
    await send(page, followUpRequest);
    await expect.poll(host.awaiting).toBe(true);
    await stopWorking('Checking the rules…', 'proposing');
    await expect(page.getByText('You stopped this request. It saved no draft and changed no rule. The AI service may still charge for work it had started.', { exact: true })).toBeVisible();
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await expect(composer).toHaveValue(followUpRequest);
    await expect(composer).toBeFocused();
    expect(await readSettled()).toMatchObject({ status: 'CANCELLED', offer: null, confirmation: null });
    expect(commands).toEqual(['turn', 'cancel']);

    await send(page, followUpRequest);
    await showRule(page);
     await expect(page.getByRole('button', { name: 'Check and preview' })).toBeEnabled();
    expect(commands).toEqual(['turn', 'cancel', 'turn']);
    expect(host.requests).toHaveLength(2);
    expect(host.writes()).toBe(0);
    expect(host.db.prepare('SELECT (SELECT count(*) FROM extension_revisions)+(SELECT count(*) FROM team_revisions) AS n').get().n).toBe(0);
  } finally { release?.(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390])
test(`a long wait at ${width} shows the running step and survives lost reads`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost(), releases = [];
  const work = page.getByRole('group', { name: 'Current request' }), status = work.getByRole('status'), time = work.getByRole('timer');
  const reads = url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname);
  try {
    await enter(page, host, 'PERSONAL');
    releases.push(host.holdReply(), host.hold());
    await send(page, followUpRequest);
    const pending = page.getByRole('article', { name: 'Reply in progress' }), current = pending.locator('[aria-current="step"]');
    await expect(status).toHaveText('Thinking and writing…');
    await expect(current).toHaveText('The assistant thinks and writes');
    await expect(pending).toContainText('You can leave this page and come back.');
    await expect(pending).toBeInViewport({ ratio: 1 });
    await expect(time).toHaveText('0:02');
    await page.screenshot({ path: info.outputPath('thinking.png') });
    await page.route(reads, async route => {
      const response = await route.fetch(), body = await response.json();
      if (body.conversation?.progress) body.conversation.progress.elapsedMs = 95_000;
      await route.fulfill({ response, json: body });
    });
    await expect(pending).toContainText('Still running.');
    // The reply arrives while the page cannot read it, so the page stops saying that it is running.
    await page.unroute(reads);
    await page.route(reads, route => route.abort());
    await expect(status).toHaveText('Can’t reach Daymark. Trying again…');
    await expect(time).toHaveCount(0);
    await expect(pending).toContainText('This may be out of date.');
    await expect(pending).not.toContainText('Still running.');
    releases[0]();
    await expect.poll(host.awaiting).toBe(true);
    await page.unroute(reads);
    await expect(status).toHaveText('Checking the rules…');
    await expect(current).toHaveText('Daymark checks any rules and tries their examples');
    await expect(time).toBeVisible();
    await page.screenshot({ path: info.outputPath('checking.png') });
    releases[1]();
    await showRule(page);
     await expect(page.getByRole('button', { name: 'Check and preview' })).toBeEnabled();
    await expect(pending).toHaveCount(0);
    expect(host.requests).toHaveLength(1);
  } finally { releases.forEach(release => release()); await page.close(); await host.app.close(); host.db.close(); }
});

test('a refused read ends the wait without claiming a result, and checking saved work resumes it', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const host = await sharedStudioHost(), releases = [], statuses = [];
  const work = page.getByRole('group', { name: 'Current request' }), pending = page.getByRole('article', { name: 'Reply in progress' });
  const refusal = page.getByRole('alert').filter({ hasText: 'This discussion is unavailable.' });
  const reads = url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname);
  let sends = 0;
  page.on('response', response => { if (reads(new URL(response.url()))) statuses.push(response.status()); });
  page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/turn')) sends++; });
  const refusedOnce = async status => {
    const settled = statuses.length;
    await page.waitForTimeout(3000); // Longer than the retry after a lost read.
    expect(statuses).toHaveLength(settled);
    expect(statuses.splice(0).filter(value => value !== 200)).toEqual([status]);
  };
  try {
    await enter(page, host, 'TEAM');
    releases.push(host.holdReply());
    await send(page, followUpRequest);
    await expect(work.getByRole('status')).toHaveText('Thinking and writing…');
    await page.route(reads, route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } }));
    await expect(refusal).toContainText('Daymark can’t show whether your request finished. It was not sent again.');
    await expect(pending).toHaveCount(0);
    await expect(work.getByRole('status')).toHaveText('');
    await expect(work.getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Back to Customizations', exact: true })).toBeEnabled();
    await page.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill('Another request');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath('unavailable.png') });
    await refusedOnce(404);
    await page.unroute(reads);
    await page.getByRole('button', { name: 'Check saved work' }).click();
    await expect(refusal).toHaveCount(0);
    await expect(work.getByRole('status')).toHaveText('Thinking and writing…');
    releases[0]();
    await showRule(page);
     await expect(page.getByRole('button', { name: 'Check and preview' })).toBeEnabled();
    expect([host.requests.length, sends]).toEqual([1, 1]);

    // Losing the project itself closes Studio, so nothing is left on screen to go stale.
    releases.push(host.holdReply());
    await send(page, editRequest);
    await expect(pending).toBeVisible();
    host.db.prepare("UPDATE project_members SET role='MEMBER' WHERE project_id=? AND user_id='maya'").run(host.team.id);
    await expect(page.getByRole('alert')).toHaveText('Studio access for this project could not be verified.');
    await expect(work).toHaveCount(0);
    await refusedOnce(403);
    expect([host.requests.length, sends]).toEqual([2, 2]);
  } finally { releases.forEach(release => release()); await page.close(); await host.app.close(); host.db.close(); }
});

test('a late read cannot undo a newer one, whether Daymark refused it or answered it', async ({ page }) => {
  const host = await sharedStudioHost(), releases = [];
  const pending = page.getByRole('article', { name: 'Reply in progress' }), check = page.getByRole('button', { name: 'Check saved work' });
  const refusal = page.getByRole('alert').filter({ hasText: 'This discussion is unavailable.' }), checked = page.getByText('Checked. This page shows the latest saved work.');
  const refuse = route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } });
  let answer, seen = 0;
  await page.route(url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname), route => { seen++; return answer ? answer(route) : route.continue(); });
  // Hold the next automatic read, then let the person's own check go first.
  const holdNext = async (finish, next) => {
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    answer = async route => {
      answer = next;
      const response = await route.fetch();
      expect((await response.json()).conversation.status).toBe('RUNNING');
      held.resolve();
      await release.promise;
      await finish(route, response);
    };
    await held.promise;
    return async () => {
      const late = page.waitForResponse(response => /^\/api\/shared-studio\/[^/]+$/.test(new URL(response.url()).pathname));
      release.resolve();
      await (await late).finished();
      await page.waitForTimeout(1000); // Four times the normal gap between reads.
    };
  };
  try {
    await enter(page, host, 'TEAM');
    releases.push(host.holdReply());
    await send(page, followUpRequest);
    await expect(pending).toBeVisible();
    const lateAnswer = await holdNext((route, response) => route.fulfill({ response }), refuse);
    await check.click();
    await expect(refusal).toBeVisible();
    const reads = seen;
    await lateAnswer();
    expect(seen).toBe(reads);
    await expect(refusal).toBeVisible();
    await expect(pending).toHaveCount(0);
    await expect(checked).toHaveCount(0);

    answer = undefined;
    await check.click();
    await expect(checked).toBeVisible();
    await expect(refusal).toHaveCount(0);
    await expect(pending).toBeVisible();
    const lateRefusal = await holdNext(refuse);
    await check.click();
    await expect(checked).toBeVisible();
    await lateRefusal();
    await expect(refusal).toHaveCount(0);
    await expect(pending).toBeVisible();
    releases[0]();
    await showRule(page);
     await expect(page.getByRole('button', { name: 'Check and preview' })).toBeEnabled();
    expect(host.requests).toHaveLength(1);
  } finally { releases.forEach(release => release()); await page.close(); await host.app.close(); host.db.close(); }
});

test('a refused read while a draft is being saved still warns against confirming again', async ({ page }) => {
  const host = await sharedStudioHost(), lose = Promise.withResolvers();
  const saving = page.getByText('Saving and checking the confirmed offer…', { exact: true }), confirm = page.getByRole('button', { name: 'Confirm and check' });
  const warning = page.getByRole('alert').filter({ hasText: 'This discussion is unavailable.' });
  let confirmations = 0, reading = 'real', last, preparing = 0;
  await page.route(url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname), async route => {
    if (reading === 'refused') return route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } });
    // Saving is too quick to catch, so keep showing its first moment.
    if (reading === 'saving') { preparing++; return route.fulfill({ json: { ...last, conversation: { ...last.conversation, status: 'RUNNING', offer: null, canConfirm: false,
      confirmation: { status: 'PREPARING' } } } }); }
    const response = await route.fetch();
    last = await response.json();
    await route.fulfill({ response });
  });
  await page.route(url => url.pathname.endsWith('/confirm'), async route => {
    confirmations++;
    expect((await route.fetch()).ok()).toBe(true);
    await lose.promise;
    await route.abort();
  });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
    await expect(checkOffer(page)).toBeEnabled();
    reading = 'saving';
     await clickConfirm(page);
    await expect.poll(() => preparing).toBeGreaterThan(1);
    await expect(saving).toBeVisible();
    reading = 'refused';
    await expect(warning).toContainText('Check saved work; do not confirm again.');
    lose.resolve();
    await expect(saving).toHaveCount(0);
    await expect(warning).toContainText('Check saved work; do not confirm again.');
    await expect(confirm).toHaveCount(0);
    reading = 'real';
    await page.getByRole('button', { name: 'Check saved work' }).click();
    await expect(warning).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Saved draft' }).getByText('Version 1', { exact: true })).toBeVisible();
    expect(confirmations).toBe(1);
  } finally { lose.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: switch between the live rule and a pending proposal after text replies`, async ({ page }) => {
  test.setTimeout(90_000);
  const falseSave = 'I saved and checked the renamed rule.';
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(), replies: { ok: falseSave } });
  try {
    await enter(page, host, scope);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const switcher = page.getByRole('group', { name: 'Rule version' });
    const pick = name => switcher.getByRole('button', { name, exact: true });
    const confirm = proposal.getByRole('button', { name: 'Confirm and check' });
    const button = name => saved.getByRole('button', { name, exact: true });
    await send(page, followUpRequest);
    await showRule(page);
    await expect(checkOffer(proposal)).toBeEnabled(proposed);
     await clickConfirm(proposal);
    await button('Approve this draft').click();
    await button('Turn on').click();
    await expect(button('Turn off')).toBeEnabled();
    await expect(switcher).toHaveCount(0);

    const { contextToken } = await (await page.request.get(host.origin + '/api/session')).json();
    const headers = { 'x-session-context': contextToken, origin: host.origin };
    const row = () => host.db.prepare('SELECT id, state, view FROM authoring_conversations ORDER BY rowid DESC LIMIT 1').get();
    const path = `${host.origin}/api/shared-studio/${encodeURIComponent(JSON.parse(row().state).targetKey)}`;
    const query = scope === 'TEAM' ? `?discussion=${row().id}` : '';
    const snapshot = async () => (await page.request.get(path + query, { headers })).json();
    const nativeState = () => ({
      selections: host.db.prepare(`SELECT * FROM ${scope === 'TEAM' ? 'team' : 'extension'}_selections ORDER BY rowid`).all(),
      ...host.db.prepare(`SELECT (SELECT count(*) FROM ${scope === 'TEAM' ? 'team' : 'extension'}_revisions) AS drafts,
        (SELECT count(*) FROM ${scope === 'TEAM' ? 'team' : 'extension'}_evidence) AS checks`).get(),
    });

    await send(page, editRequest);
    await showRule(page);
    await expect(checkOffer(proposal)).toBeEnabled(proposed);
    const original = (await snapshot()).conversation, nativeV1 = nativeState();
    const exactOffer = JSON.parse(row().view).proposal;
    const expectOffer = async title => {
      await expect(proposal.getByText('Not saved', { exact: true })).toBeVisible();
      const summary = proposal.getByText('More about this rule', { exact: true });
      if (!await summary.evaluate(node => node.closest('details').open)) await summary.click();
      await expect(proposal.getByText(`Create “${title}” after a ready task is completed.`, { exact: true })).toBeVisible();
      await openExactExamples(proposal);
      await expect(proposal.getByRole('region', { name: 'Ready' })).toContainText(title);
    };
    for (const [text, reply] of [['ok', falseSave], [scopeQuestion, 'Which tasks should this cover?']]) {
      const release = host.holdReply();
      try {
        await send(page, text);
        await showRule(page);
        await expect(proposal.getByText('Wait for the current request to finish before confirming.')).toBeVisible();
        await expect(confirm).toHaveCount(0);
      } finally { release(); }
      await showConversation(page);
      await expect(page.getByText(reply, { exact: true })).toBeVisible();
      await expect(page.getByText('Daymark: the proposal below is not saved or checked.')).toBeVisible();
      await showRule(page);
      await expect(checkOffer(proposal)).toBeEnabled();
      expect(JSON.parse(row().view).proposal).toEqual(exactOffer);
    }
    let afterText = (await snapshot()).conversation;
    expect(afterText).toMatchObject({ version: original.version + 2,
      offer: { digest: original.offer.digest, messageId: original.offer.messageId }, canConfirm: true });
    expect(afterText.runId).not.toBe(original.runId);
    const rejected = await page.request.post(`${path}/confirm${query}`, { headers, data: {
      runId: original.runId, expectedVersion: original.version, offerDigest: original.offer.digest,
    } });
    expect(rejected.status()).toBe(409);

    const calls = host.requests.length, compilations = host.compilations();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await showRule(page);
      await expect(pick('Proposal')).toHaveAttribute('aria-pressed', 'true');
      await expectOffer('Queue check');
      await pick('Live (version 1)').click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(button('Turn off')).toBeEnabled();
      await expect(confirm).toHaveCount(0);
      await openExactExamples(saved);
      await expect(saved.getByRole('region', { name: 'Ready' })).toContainText('Initial check');
      await expect(saved).not.toContainText('Queue check');
      await pick('Proposal').click();
      await expect(checkOffer(proposal)).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
    }
    expect(nativeState()).toEqual(nativeV1);
    expect(host.requests).toHaveLength(calls);
    expect(host.compilations()).toBe(compilations);

    if (scope === 'TEAM') {
      // Keep this visit open while the original offer ages out of the latest page.
      padDiscussion(host.db, row().id);
      await send(page, 'One final question.');
      await expect(page.getByText('Reply to One final question.', { exact: true })).toBeVisible();
      afterText = (await snapshot()).conversation;
      expect(afterText.messages.some(message => message.id === original.offer.messageId)).toBe(false);
      await showRule(page);
      await expect(checkOffer(proposal)).toBeEnabled();
    }
     await clickConfirm(proposal);
    await expect(button('Approve this draft')).toBeEnabled();
    const checked = (await snapshot()).conversation;
    if (scope === 'TEAM') {
      await showConversation(page);
      const originalMessage = page.locator(`[data-sequence="${original.messages.at(-1).sequence}"]`);
      await originalMessage.getByText('View original proposal', { exact: true }).click();
      await expect(originalMessage.getByRole('region', { name: 'Examples in short' })).toContainText('Checked examples');
    } else {
      expect(checked.messages.find(message => message.id === original.offer.messageId)?.offerCheck?.status).toBe('CHECKED');
    }
    expect(checked.messages.find(message => message.id === `${afterText.runId}-confirm`)?.receipt?.status).toBe('CHECKED');
    const recover = ({ runId, version, offer }) => page.request.get(`${path}/discussions/confirmation?${new URLSearchParams({
      runId, expectedVersion: String(version), offerDigest: offer.digest,
    })}`, { headers });
    expect((await recover(original)).status()).toBe(404);
    const receipt = await recover(afterText);
    expect(receipt.ok()).toBe(true);
    expect((await receipt.json()).recoveredConfirm).toMatchObject({ runId: afterText.runId,
      expectedVersion: afterText.version, receipt: { status: 'CHECKED', draftVersion: 2 } });
    expect(nativeState().selections).toEqual(nativeV1.selections);

    const earlier = page.getByRole('region', { name: 'Earlier version in use' });
    const checkedState = nativeState(), checkedCalls = host.requests.length, checkedCompilations = host.compilations();
    const mutations = [];
    const recordMutation = request => {
      if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/')) mutations.push(request.url());
    };
    page.on('request', recordMutation);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await showRule(page);
      await expect(pick('Draft (version 2)')).toHaveAttribute('aria-pressed', 'true');
      await expect(button('Approve this draft')).toBeEnabled();
      await openExactExamples(saved);
      await expect(saved.getByRole('region', { name: 'Ready' })).toContainText('Queue check');
      await pick('Live (version 1)').press('Enter');
      await expect(pick('Live (version 1)')).toBeFocused();
      await expect(earlier).toContainText('Version 1 · In use now');
      await openExactExamples(earlier);
      await expect(earlier.getByRole('region', { name: 'Ready' })).toContainText('Initial check');
      await expect(earlier.getByRole('region', { name: 'Ready' })).toContainText('Observed');
      await expect(saved).toHaveCount(0);
      await pick('Draft (version 2)').press('Enter');
      await expect(button('Approve this draft')).toBeEnabled();
    }
    page.off('request', recordMutation);
    expect(mutations).toEqual([]);
    expect(nativeState()).toEqual(checkedState);
    expect(host.requests).toHaveLength(checkedCalls);
    expect(host.compilations()).toBe(checkedCompilations);

    await send(page, otherRequest);
    await showRule(page);
    await expect(checkOffer(proposal)).toBeEnabled(proposed);
    await pick('Draft (version 2)').click();
    await expect(saved).toContainText('Queue check');
    await expect(button('Approve this draft')).toBeDisabled();
    await pick('Live (version 1)').click();
    await expect(earlier.getByText('In use now', { exact: true }).first()).toBeVisible();
    await openExactExamples(earlier);
    await expect(earlier.getByRole('region', { name: 'Ready' })).toContainText('Initial check');
    await expect(earlier.getByRole('region', { name: 'Ready' })).toContainText('Observed');
    await expect(earlier).not.toContainText('Queue check');
    await expect(earlier.getByRole('button', { name: 'Turn off', exact: true })).toBeEnabled();
    await pick('Proposal').click();
    await expectOffer('Count remaining stock');
    expect(nativeState().selections).toEqual(nativeV1.selections);
  } finally { await host.app.close(); host.db.close(); }
});

test('older messages keep their anchor and typed offer facts support a scoped edit', async ({ page }) => {
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket() });
  try {
    await enter(page, host, 'TEAM');
    await send(page, followUpRequest);
    await showRule(page);
     await expect(page.getByRole('button', { name: 'Check and preview' })).toBeVisible();
    const old = JSON.parse(host.db.prepare("SELECT view FROM authoring_conversations WHERE json_extract(state,'$.targetKey')=?").get('TEAM:' + host.team.id).view).proposal;
    const seen = await (await page.request.get(host.origin + '/api/session')).json();
    const path = `${host.origin}/api/shared-studio/${encodeURIComponent('TEAM:' + host.team.id)}`;
    const headers = { 'x-session-context': seen.contextToken, origin: host.origin };
    const first = (await (await page.request.get(path, { headers })).json()).conversation;
    expect(first.offer.digest).toMatch(/^sha256:/);
    expect(old.source.programs[0].source).toContain('Initial check');
    // Simulate a discussion saved by the previous build: the original offer is
    // outside the latest page and the authoritative view no longer holds it.
    const message = host.db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)');
    for (let i = 0; i < 22; i++) {
      const id = `earlier-turn-${i}`, role = i % 2 ? 'assistant' : 'user';
      message.run(first.id, 'maya', 3 + i, id, JSON.stringify({ id, role, kind: 'text', text: `Earlier discussion message ${i}` }));
    }
    host.db.prepare("UPDATE authoring_conversations SET status='IDLE',view='{}' WHERE id=?").run(first.id);
    await page.getByRole('button', { name: 'Back to Customizations', exact: true }).click();
    await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    const view = page.getByLabel('Studio conversation');
    await expect(view).toBeVisible();
    await view.evaluate(node => { node.scrollTop = 0; });
    const initial = view.locator('article').first();
    const sequence = await initial.getAttribute('data-sequence');
    const offset = () => view.locator(`[data-sequence="${sequence}"]`).evaluate(node => node.getBoundingClientRect().top - node.parentElement.getBoundingClientRect().top);
    const earlier = await offset();
    await page.getByRole('button', { name: 'Load earlier messages' }).click();
    await expect(view.getByText(followUpRequest, { exact: true })).toBeAttached();
    expect(Math.abs((await offset()) - earlier)).toBeLessThan(4);
    await expect(view.getByText('View original proposal')).toBeAttached();
    await showRule(page);
    const historical = page.getByRole('region', { name: 'Current proposal' });
    await expect(historical.getByText(/This earlier proposal was never saved/)).toBeVisible();
    await historical.getByText('More about this rule', { exact: true }).click();
    await expect(historical.getByText('Create “Initial check” after a ready task is completed.', { exact: true })).toBeVisible();
    await expect(historical.getByRole('button', { name: 'Confirm and check' })).toHaveCount(0);
    expect((await page.request.post(path + '/confirm', { headers, data: {
      runId: first.runId, expectedVersion: first.version, offerDigest: first.offer.digest,
    } })).status()).toBe(409);
    await historical.getByRole('button', { name: 'Prepare again', exact: true }).click();
    await expect(checkOffer(historical)).toBeEnabled(proposed);
    const reopened = (await (await page.request.get(path, { headers })).json()).conversation;
    expect(reopened.offer.digest).not.toBe(first.offer.digest);
    await showConversation(page);
    await view.evaluate(node => { node.scrollTop = 0; });
    await expect.poll(() => view.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeGreaterThan(24);
    await send(page, editRequest);
    const card = view.locator('.studio-card');
    await expect(card.getByRole('button', { name: 'Review', exact: true })).toBeAttached();
    await expect(card).toBeInViewport();
    await view.evaluate(node => { node.scrollTop = 0; });
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    await page.getByRole('button', { name: 'Jump to latest' }).click();
    await expect(card).toBeInViewport();
    await card.getByRole('button', { name: 'Review', exact: true }).press('Enter');
    await expect(page.getByLabel('Rule details')).toBeFocused();
    const replacement = page.getByRole('region', { name: 'Current proposal' });
    await expect(replacement.getByRole('region', { name: 'Examples in short' })).toContainText('Queue check');
    const { editSource } = host.requests.at(-1).currentContext;
    expect(editSource).toMatchObject({ kind: 'proposal', id: reopened.offer.digest, programs: old.source.programs, cases: old.source.cases });
    expect(host.db.prepare('SELECT count(*) n FROM team_revisions').get().n).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('default Studio enforces current Team admin and scope', async ({ request }) => {
  const host = await sharedStudioHost();
  try {
    const target = host.origin + '/api/shared-studio/TEAM:' + host.team.id;
    expect((await request.get(target)).status()).toBe(401);
    const headers = await signIn(request, host, 'leo');
    expect((await request.get(target, { headers })).status()).toBe(403);
    expect((await request.get(host.origin + '/api/shared-studio/PERSONAL:' + host.team.id, { headers })).status()).toBe(404);
    const admin = await signIn(request, host, 'maya');
    expect((await request.get(target, { headers: admin })).status()).toBe(200);
  } finally { await host.app.close(); host.db.close(); }
});

test('ordinary HTTP completion with the provider off keeps legacy pins and readers', async ({ request, page }) => {
  const host = await sharedStudioHost({ providerOff: true });
  try {
      await enter(page, host, 'PERSONAL');
      await expect(page.getByRole('button', { name: 'Configure', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: 'Back to Customizations', exact: true }).click();
       await expect(page.getByText('Earlier Personal rule options', { exact: true })).toHaveCount(0);
       const earlier = admitTaskDraft(host.db, createLifecycle(host.db), { name: 'Earlier Personal draft' });
       await page.goto(`${host.origin}/#customization=${earlier.extensionId}`);
       await expect(page.getByRole('heading', { name: 'Earlier Personal draft', exact: true })).toBeVisible();
      const headers = await signIn(request, host, 'maya');
      const personalId = taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
      const legacy = seedTaskEffectBinding(host.db);
      host.db.prepare("UPDATE extension_selections SET revision_id=?,binding_pins=?,generation=1 WHERE owner_id='maya' AND hook_id='TaskCompleted'")
        .run(legacy.revisionId, JSON.stringify(legacy.pins));
      installTeamRevision(host.db, 'maya', host.team.id, 'legacy-policy', { TaskCreated: null, TaskBeforeComplete: null });
      teamProjectService(host.db).setSelection('maya', host.team.id, 'legacy-policy');
      for (const projectId of [personalId, host.team.id]) {
        const created = await request.post(host.origin + '/api/tasks', { headers: { ...headers, 'x-task-create-id': randomUUID() },
          data: { projectId, title: 'Ordinary task' } });
        expect(created.status(), await created.text()).toBe(201);
        const task = await created.json(), path = `${host.origin}/api/tasks/${task.id}`;
        const completed = await request.post(path + '/complete', { headers, data: {} });
        expect(completed.ok(), await completed.text()).toBe(true);
        expect((await completed.json()).status).toBe('completed');
        if (projectId === personalId) {
          const saved = await (await request.get(path + '/reaction', { headers })).json();
          expect(saved.workflow).toBe(true);
          expect(saved.linked).toBeUndefined();
          const checked = await request.post(path + '/reaction/reconcile', { headers, data: {} });
          expect(checked.ok(), await checked.text()).toBe(true);
          expect((await checked.json()).reconciliation.observedAt).toBeTruthy();
        } else {
          expect((await (await request.get(path + '/reaction', { headers })).json()).state).toBe('NO_BINDING');
          const checked = await request.post(path + '/reaction/reconcile?trigger=TaskCreated', { headers, data: {} });
          expect(checked.ok(), await checked.text()).toBe(true);
          expect((await checked.json()).revisionId).toBe('legacy-policy');
        }
      }
      expect(host.db.prepare('SELECT count(*) n FROM shared_completion_events').get().n).toBe(0);
      expect(host.requests).toHaveLength(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('a proposal whose examples give another result is never offered', async ({ page }) => {
  const host = await sharedStudioHost({ wrongExpectation: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, followUpRequest);
    await showRule(page);
    await expect(page.getByLabel('Studio conversation')
      .getByText(/Daymark couldn’t finish checking the proposal\. No draft was saved by this request\./)).toBeVisible(proposed);
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    expect(host.db.prepare("SELECT count(*) n FROM extension_revisions WHERE provenance='customer'").get().n).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('Task view distinguishes failed changes from an earlier proposal and puts readable results first', async ({ page }) => {
  test.setTimeout(90_000);
  const ask = 'Show open tasks in Open tasks.', mismatch = 'Show open tasks with a different reason.';
  const explore = 'What Task view should I try?', suggestion = 'Try showing all open tasks together.';
  const malformed = 'Yes, use the view you suggested.', question = 'What happened?';
  const explanation = 'Your Task view has not changed.';
  const unsupported = 'Sort by due date.', refusal = 'Task view can’t sort by due date.';
  const entrypoint = 'PersonalReview';
  function candidate({ entries, snapshot, base }, wrong = false) {
    const { domain, model, params } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
    const program = programSource({ entrypoint, name: 'open-tasks', domain: { ...domain, fingerprint: model.digest },
      steps: [{ id: 'shown', let: { cel: 'input.status == "OPEN" && !input.hasDueDate' } }],
      return: { record: { visible: { cel: 'shown' }, sectionId: { cel: 'shown ? "open-tasks" : ""' },
        reason: { cel: 'shown ? "Still open" : ""' } } },
    });
    const source = JSON.stringify({ ...JSON.parse(program), language: 'keir/4', params: { type: params, defaults: { excludedProjects: [] } } });
    return { snapshot, base, programs: [{ model: model.digest, entrypoint, source }],
      agreement: { outcomes: [ask], exclusions: [] },
      view: { entrypoint, sectionField: 'sectionId', sections: [{ id: 'open-tasks', label: 'Open tasks' }] },
      cases: [['Open', 'OPEN', false], ['Dated', 'OPEN', true], ['Completed', 'COMPLETED', false]].map(([id, status, hasDueDate]) => ({
        id, initial: {},
        actions: [{ id: 'Review', operation: 'tasks.review',
          args: { status, projectId: 'example-personal-project', priority: 'normal', tags: [], hasDueDate } }],
        expected: [{ step: 'Review', facts: status === 'OPEN' && !hasDueDate
          ? { visible: true, sectionId: 'open-tasks', reason: wrong ? 'Different reason' : 'Still open' }
          : { visible: false, sectionId: '', reason: '' } }],
      })),
    };
  }
  const host = await sharedStudioHost({ preparation: await studioPreparationPacket(),
    proposals: { [ask]: candidate, [mismatch]: context => candidate(context, true), [malformed]: context => ({ ...candidate(context), cases: [] }) },
    replies: { [unsupported]: refusal, [explore]: suggestion, [question]: explanation } });
  try {
    const button = (where, name) => where.getByRole('button', { name, exact: true });
    await page.goto(host.origin);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await button(page, 'Task view').click();
    await button(page, 'Set up task view').click();
    const row = () => host.db.prepare("SELECT id,run_id,version,state,view FROM authoring_conversations WHERE owner_id='maya' ORDER BY rowid DESC LIMIT 1").get();
    await send(page, mismatch);
    const notice = page.getByRole('status', { name: 'Why there is no proposal' });
    await expect(notice.getByText('The results didn’t match the examples. No draft was saved by this request.', { exact: true })).toBeVisible(proposed);
    await expect(notice).toContainText('Check what should happen in the example before trying again.');
    await expect(page.getByText('No draft was saved by this request.', { exact: false })).toHaveCount(1);
    await expect(button(page, 'Check and preview')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    await send(page, explore);
    await expect(page.getByText(suggestion, { exact: true })).toBeVisible();
    await send(page, malformed);
    await expect(notice).toHaveText('The proposal didn’t pass Daymark’s checks. No draft was saved by this request.', proposed);
    const failed = JSON.parse(row().state).lastPreparationRejection;
    expect(failed).toMatchObject({ runId: expect.any(String), userMessageId: expect.any(String), rejections: expect.any(Array) });
    await send(page, question);
    await expect(page.getByText(explanation, { exact: true })).toBeVisible();
    expect(JSON.stringify(host.requests.at(-1))).not.toMatch(/lastPreparationRejection|preparationRejections|failedRequestId/);
    expect(JSON.parse(row().state).lastPreparationRejection).toEqual(failed);
    await expect(page.getByText('Daymark couldn’t turn this request into a rule it could check. No draft was saved by this request. Say when the rule should run and what should happen, or give one example.', { exact: true })).toBeVisible();
    const recovery = button(page, 'Review my failed request');
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await composer.fill('My unsent edit');
    await expect(recovery).toHaveCount(0);
    await composer.clear();
    const beforePrefill = host.requests.length;
    await recovery.click();
    await expect(composer).toHaveValue(malformed);
    expect(host.requests).toHaveLength(beforePrefill);
    expect(host.db.prepare('SELECT count(*) AS n FROM extension_revisions').get().n).toBe(0);

    await send(page, ask);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const check = button(proposal, 'Check and preview');
    await expect(check).toBeEnabled(proposed);
    await expect(recovery).toHaveCount(0);
    const original = JSON.parse(row().view).proposal;
    await send(page, unsupported);
    await expect(page.getByText(refusal, { exact: true })).toBeVisible();
    await expect(recovery).toHaveCount(0);
    const note = 'Your suggestion is unchanged.';
    const card = page.locator('.studio-card').filter({ hasText: 'Proposed Task view' });
    await expect(card.getByText(note, { exact: true })).toBeVisible();
    await button(card, 'Review').click();
    await expect(proposal.getByText(note, { exact: true })).toBeVisible();
    await expect(check).toBeEnabled();
    expect(JSON.parse(row().view).proposal).toEqual(original);
    expect(host.db.prepare('SELECT count(*) AS n FROM extension_revisions').get().n).toBe(0);

    const summary = proposal.getByRole('region', { name: 'What it does' });
    const examples = proposal.getByRole('region', { name: 'Examples in short' });
    await expect(summary).toContainText('Open tasks');
    await expect(summary).toContainText('Shows tasks when the task is open and the task has no due date.');
    await expect(examples).toContainText('Open tasks');
    for (const region of [summary, examples]) await expect(region).not.toContainText(/open-tasks|example-personal-project/);
    await openExactExamples(proposal);
    await expect(proposal.getByRole('region', { name: 'Open', exact: true })).toContainText('example-personal-project');
    await expect(proposal.getByRole('region', { name: 'Open', exact: true })).toContainText('Open tasks (open-tasks)');

    const retained = JSON.parse(row().view);
    const beforeEdit = host.requests.length;
    const savedViews = () => ['extensions', 'extension_revisions', 'extension_evidence', 'extension_approvals', 'personal_review_selections']
      .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = savedViews();
      await expect(page.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
    await send(page, mismatch);
    await expect(page.getByLabel('Studio conversation')).toContainText('The results didn’t match the examples. No draft was saved by this request.');
    await expect(recovery).toBeVisible();
    expect(host.requests).toHaveLength(beforeEdit + 1);
    const attempted = host.requests.at(-1);
    expect(attempted.currentContext.editSource).toMatchObject({ kind: 'proposal', id: digest(json(original)),
      programs: original.source.programs, cases: original.source.cases, params: original.source.params });
    const failedEdit = row();
    const latest = host.db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id='maya' AND message_id=?`);
    const { failedRequestId, rejection } = JSON.parse(latest.get(failedEdit.id, `${failedEdit.run_id}-assistant`).payload);
    expect(rejection).toMatchObject({ runId: failedEdit.run_id, version: failedEdit.version, requestId: failedRequestId, preparationCode: 'EXAMPLES_FAILED' });
    expect(JSON.parse(latest.get(failedEdit.id, failedRequestId).payload).text).toBe(mismatch);
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const publicRead = await page.request.get(`${host.origin}/api/shared-studio/${encodeURIComponent(original.target)}`, {
      headers: { 'x-session-context': contextToken },
    });
    expect(publicRead.ok()).toBe(true);
    expect(await publicRead.text()).not.toMatch(/"rejection":|preparationCode|lastPreparationRejection/);
    expect(JSON.parse(failedEdit.view)).toMatchObject({ offerMessageId: retained.offerMessageId, proposal: original });
    expect(JSON.parse(failedEdit.view).proposal).toEqual(original);
    expect(savedViews()).toEqual(before);

    await page.reload();
    await showRule(page);
    await expect(proposal.getByText(note, { exact: true })).toBeVisible();
    await expect(check).toBeEnabled();
    expect(digest(json(JSON.parse(row().view).proposal))).toBe(digest(json(original)));
    expect(savedViews()).toEqual(before);
     const calls = host.requests.length;
     await check.click();
     await expect(proposal.getByRole('region', { name: 'Suggestion preview on your tasks' })).toContainText('Still open');
     await button(proposal, 'Save for later').click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(button(saved, 'Approve')).toBeEnabled(proposed);
    const { extension_id: viewId, draft_revision_id: revisionId } = host.db.prepare(`SELECT e.id AS extension_id,e.draft_revision_id FROM extensions e
      WHERE e.owner_id='maya' AND e.hook_id='PersonalReview'`).get();
    const confirmed = host.db.prepare('SELECT source,artifact FROM extension_authored WHERE revision_id=?').get(revisionId);
    expect(Buffer.from(confirmed.source).toString('utf8')).toBe(original.source.programs[0].source);
    expect(Buffer.from(confirmed.artifact).toString('utf8')).toBe(original.artifacts[entrypoint]);
    const results = page.getByRole('region', { name: 'Draft preview on your tasks' });
    await expect(results).toContainText('Still open');
    const unsent = 'Keep this question while reading the checked preview.';
    await showConversation(page);
    await composer.fill(unsent);
    await showRule(page);
    const exactPath = `/api/personal-review/${viewId}/revisions/${revisionId}`;
    let reads = 0;
    await page.route(url => url.pathname === exactPath, async route => {
      reads++;
      if (reads === 1) await route.fulfill({ status: 404, json: { message: 'That version is unavailable.' } });
      else await route.continue();
    });
    await page.reload();
    await showRule(page);
    await expect(results).toContainText('Review unavailable.');
    await results.getByRole('button', { name: 'Retry review' }).press('Enter');
    await expect(results).toContainText('Still open');
    await showConversation(page);
    await expect(composer).toHaveValue(unsent);
    expect(reads).toBe(2);
    await expect(saved.getByText('Approval records your decision. It doesn’t turn on this view.', { exact: true })).toBeVisible();
    await expect(page.getByText('No Task view is in use.', { exact: true })).toBeVisible();
    await expect(page.getByText('Your current view stays in use.', { exact: false })).toHaveCount(0);
    expect(host.requests).toHaveLength(calls);
    expect(host.db.prepare('SELECT revision_id FROM personal_review_selections').get()?.revision_id ?? null).toBeNull();

    // A settings save can leave a history-only proposal in the same discussion.
    // Keep the real activation response and reproduce that presentation state.
    await showRule(page);
    await button(saved, 'Approve').click();
    await page.route(url => url.pathname.endsWith('/activate'), async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (response.ok()) {
        json.conversation.offer = null;
        json.conversation.offerStale = true;
        json.conversation.canConfirm = false;
        json.conversation.unsavedHistoryOffer = { id: 'old-proposal', behavior: json.review.behavior };
      }
      await route.fulfill({ response, json });
    }, { times: 1 });
    await button(saved, 'Use this view').click();
    await expect(page.getByText('Weekly review is now in use.', { exact: true })).toBeVisible();
    const history = page.getByRole('status', { name: 'Why this proposal cannot be confirmed' });
    const earlier = button(page.getByRole('group', { name: 'Rule version' }), 'Proposal');
    await expect(history).toHaveCount(0);
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await earlier.click();
    await expect(history).toBeVisible();
    await expect(proposal.getByText('This proposal is here for reference and cannot be confirmed.')).toBeVisible();
    expect(host.db.prepare('SELECT revision_id FROM personal_review_selections').get().revision_id).toBe(revisionId);
    expect(host.requests).toHaveLength(calls);
  } finally { await host.app.close(); host.db.close(); }
});

test('a stale Confirm is a known rejection; a failed check cannot be approved', async ({ page }) => {
  const host = await sharedStudioHost();
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, followUpRequest);
    const card = page.getByRole('region', { name: 'Current proposal' });
    await showRule(page);
    await expect(card).toBeVisible(proposed);
    const target = host.db.prepare(`SELECT json_extract(state,'$.targetKey') target FROM authoring_conversations
      WHERE json_extract(state,'$.targetKey') IS NOT NULL`).get().target;
    const headers = { 'x-session-context': (await (await page.request.get(host.origin + '/api/session')).json()).contextToken };
    host.db.prepare("UPDATE extension_selections SET generation=generation+1 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run();
    const stale = await (await page.request.get(host.origin + '/api/shared-studio/' + encodeURIComponent(target), { headers })).json();
    expect(stale.conversation).toMatchObject({ offer: null, canConfirm: false, offerStale: true });
     await clickConfirm(card);
    await expect(page.getByRole('alert')).toHaveText('This offer has changed. Nothing was saved by this confirmation.');
    await expect(card.getByText('This proposal is here for reference and cannot be confirmed.')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Confirm and check' })).toHaveCount(0);
    expect(host.compilations()).toBe(1);
    await send(page, followUpRequest);
    await showRule(page);
    await expect(card).toBeVisible(proposed);
    // Studio runs the examples before it offers a proposal. Change the stored offer, so that only the later check can fail.
    for (const [table, column] of [['authoring_conversations', 'view'], ['authoring_messages', 'payload']])
      host.db.prepare(`UPDATE ${table} SET ${column}=replace(${column},'"createdTitle":"Initial check"','"createdTitle":"A different title"')`).run();
    await page.reload();
    await openExactExamples(card);
    await expect(card.getByRole('region', { name: 'Ready' })).toContainText('A different title');
     await clickConfirm(card);
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await openExactExamples(saved);
    await expect(saved.getByRole('region', { name: 'Ready' })).toContainText('Observed');
    await expect(saved.getByRole('region', { name: 'Ready' })).toContainText('Initial check');
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
  } finally { await host.app.close(); host.db.close(); }
});

