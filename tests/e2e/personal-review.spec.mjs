import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { taskService } from '../../src/data.mjs';
import { start } from '../../src/server.mjs';
import { candidateArgs, programSource, requestTool } from '../fixtures/candidate-wire.mjs';
import { showConversation, showRule } from '../fixtures/studio-review.mjs';

const requests = {
  tags: 'Exclude completed tasks and Someday. Group by missing tags first, missing due date second, then Ready.',
  due: 'Keep the same sections and exclusions, but place a task missing both in Missing due date.',
  priority: 'Show all open tasks including Someday. Put high priority first, then Other open.',
  invented: 'Exclude the Missing workshop project. Group by missing tags, then missing due date, then Ready.',
  labels: 'Keep how tasks are placed. Swap the display labels of the Missing tags and Missing due date sections.',
  order: 'so me what i need to do next in order of priority + date to complete',
};
const orderingLimit = 'I can group tasks by priority, but this view can’t sort tasks by due date yet. Would you like a view grouped by priority instead?';
const section = (id, label) => ({ id, label });
const tags = section('tags', 'Missing tags'), due = section('due', 'Missing due date'), ready = section('ready', 'Ready');
const high = section('high', 'High priority'), other = section('other', 'Other open');
const reasons = { tags: 'No tags', due: 'No due date', ready: 'Tagged and dated', high: 'High priority', other: 'Other open task' };
const entrypoint = 'PersonalReview';

function makeCandidate(request) {
  const { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
  const { entries, snapshot, base, isolation, prior } = currentContext;
  assert.deepEqual(isolation.operations.map(op => op.id), ['tasks.review']);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entrypoints[entrypoint].consumer.kind, 'EVALUATION');
  assert.match(request.instructions, /edition 4/);
  const model = entries[0].model.digest;
  const priority = currentUserMessage === requests.priority, swapped = currentUserMessage === requests.labels;
  const dueFirst = currentUserMessage === requests.due || swapped;
  const invented = currentUserMessage === requests.invented;
  assert.ok(priority || dueFirst || invented || currentUserMessage === requests.tags);
  if (dueFirst) assert.deepEqual(prior.view.sections, [tags, due, ready]);
  const { matched, ambiguous } = isolation.facts.projectReferences;
  assert.match(isolation.facts.start, /Never guess a project ID/);
  assert.match(isolation.facts.sections, /You choose short, distinct section IDs for new sections/);
  assert.match(isolation.facts.sections, /Keep the existing IDs from prior\.view/);
  assert.match(isolation.facts.sections, /Never ask the person for section IDs/);
  assert.deepEqual(ambiguous, []);
  assert.deepEqual(matched.map(project => project.name), dueFirst || invented ? [] : ['Someday']);
  const someday = invented ? 'invented-personal-project'
    : dueFirst ? JSON.parse(prior.programs[0].source).steps.find(step => step.let?.type === 'ProjectId').let.literal
      : matched[0].projectId;
  const work = 'example-personal-project';
  const condition = priority ? 'input.status == "OPEN"' : 'input.status == "OPEN" && input.projectId != excluded';
  const order = dueFirst ? [due, tags] : [tags, due];
  const bySection = priority ? 'urgent ? "high" : "other"'
    : `${dueFirst ? 'undated' : 'untagged'} ? "${order[0].id}" : ${dueFirst ? 'untagged' : 'undated'} ? "${order[1].id}" : "ready"`;
  const reason = priority ? 'urgent ? "High priority" : "Other open task"'
    : `${dueFirst ? 'undated' : 'untagged'} ? "${reasons[order[0].id]}" : ${dueFirst ? 'untagged' : 'undated'} ? "${reasons[order[1].id]}" : "Tagged and dated"`;
  const steps = [
    ...(!priority ? [{ id: 'excluded', let: { literal: someday, type: 'ProjectId' } }] : []),
    { id: 'visible', let: { cel: condition } },
    ...(priority ? [{ id: 'urgent', let: { cel: 'input.priority == "high"' } }] : [
      { id: 'untagged', let: { cel: 'size(input.tags) == 0' } }, { id: 'undated', let: { cel: '!input.hasDueDate' } },
    ]),
  ];
  const rows = [
    ['Both', work, 'OPEN', [], false, 'high', priority ? high : order[0]],
    ['TagsOnly', work, 'OPEN', [], true, 'normal', priority ? other : tags],
    ['DueOnly', work, 'OPEN', ['work'], false, 'normal', priority ? other : due],
    ['Ready', work, 'OPEN', ['work'], true, 'normal', priority ? other : ready],
    ['Excluded', someday, 'OPEN', [], false, 'normal', priority ? other : null],
    ['Completed', work, 'COMPLETED', [], false, 'high', null],
  ];
  const sections = priority ? [high, other] : swapped ? [section(tags.id, due.label), section(due.id, tags.label), ready] : [tags, due, ready];
  return { snapshot, base, view: { entrypoint, sectionField: 'sectionId', sections },
    agreement: { outcomes: [currentUserMessage], exclusions: ['Completed tasks are hidden.'] },
    programs: [{ model, entrypoint, source: programSource({ domain: { ...entries[0].domain, fingerprint: model },
      entrypoint, name: priority ? 'priority-review' : dueFirst ? 'due-review' : 'tags-review', steps,
      return: { record: { visible: { cel: 'visible' }, sectionId: { cel: `visible ? (${bySection}) : ""` },
        reason: { cel: `visible ? (${reason}) : ""` } } },
    }) }],
    cases: rows.map(([id, projectId, status, taskTags, hasDueDate, priority, expected]) => ({
      id, initial: {},
      actions: [{ id: 'Evaluate', operation: 'tasks.review', args: { projectId, status, tags: taskTags, hasDueDate, priority } }],
      expected: [{ step: 'Evaluate', facts: { visible: !!expected, sectionId: expected?.id ?? '', reason: reasons[expected?.id] ?? '' } }],
    })),
  };
}

test('two people author distinct Personal reviews, preview exact drafts and turn them on explicitly', async ({ browser }, info) => {
  test.setTimeout(160000);
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(tmpdir(), 'daymark-review-')), providerCalls = [], seeded = {};
  const authoring = {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body);
      providerCalls.push(request);
      const { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      if (currentUserMessage === requests.order) {
        const { sections, ordering } = currentContext.isolation.facts;
        assert.match(sections, /Never ask the person for section IDs/);
        assert.match(ordering, /its deadline is its due date, not its completion date/);
        assert.match(ordering, /within each section Daymark sorts tasks by title/);
        assert.match(ordering, /Grouping by priority or by whether a date is set is not the requested sort/);
        assert.match(ordering, /Ask before offering a different view/);
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: orderingLimit }] }] });
      }
      const candidate = makeCandidate(request);
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(),
          arguments: JSON.stringify(candidateArgs(candidate, requestTool(request))) }] });
    },
  };
  const host = await start({ directory, port, authoring });
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    host.db.exec('DELETE FROM tasks');
    const tasks = taskService(host.db);
    for (const actor of ['maya', 'leo']) {
      const work = tasks.createProject(actor, { name: 'Work' }).id, someday = tasks.createProject(actor, { name: 'Someday' }).id;
      seeded[actor] = { work, someday };
      const add = (title, fields, projectId = work) => tasks.createTask(actor, { title, projectId, ...fields }, { operationId: randomUUID() });
      const dueAt = '2027-01-01T00:00:00.000Z';
      await add('Send proposal', { priority: 'high' });
      await add('Buy supplies', { dueAt });
      await add('Review proposals', { tags: ['work'] });
      await add('Sign contract', { tags: ['work'], dueAt });
      await add('Someday project task', {}, someday);
      await tasks.completeTask(actor, (await add('Completed task', { priority: 'high' })).id);
    }
    const team = tasks.createProject('maya', { name: 'Someday', mode: 'TEAM' });
    await tasks.createTask('maya', { title: 'Team-only task', projectId: team.id }, { operationId: randomUUID() });
    const durable = () => ['tasks', 'task_events', 'task_effect_receipts', 'shared_completion_events', 'extension_selections']
      .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const nativeBefore = durable();
    const button = (page, name) => page.getByRole('button', { name, exact: true });
    const review = page => page.getByRole('main', { name: 'Weekly review' });
    const live = actor => host.db.prepare("SELECT revision_id FROM extension_selections WHERE owner_id=? AND hook_id='PersonalReview'").get(actor)?.revision_id;
    const studio = page => page.getByRole('region', { name: 'Customization Studio' });
    async function sessionHeaders(page) {
      const { contextToken } = await (await page.request.get(host.origin + '/api/session')).json();
      return { 'x-session-context': contextToken, origin: host.origin };
    }
    async function readApi(page, path = '') {
      return page.request.get(host.origin + '/api/personal-review' + path, { headers: await sessionHeaders(page) });
    }
    async function begin(context, name) {
      const page = await context.newPage();
      await page.goto(host.origin);
      await page.getByRole('button', { name: new RegExp(`^Continue as ${name}\\b`) }).click({ timeout: 10000 });
      await button(page, 'Personal review').click({ timeout: 10000 });
      await review(page).getByRole('button', { name: 'Create review in Studio' }).click();
      await expect(studio(page)).toBeVisible();
      return page;
    }
    async function send(page, text) {
      await showConversation(page);
      await page.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(text);
      await button(page, 'Send').click();
      await showRule(page);
      await expect(button(page, 'Confirm and check')).toBeEnabled({ timeout: 45000 });
      const order = page.getByRole('region', { name: 'Review sections' }).last().getByRole('listitem');
      await expect(order).toHaveText(text === requests.priority ? ['High priority (high)', 'Other open (other)']
        : text === requests.labels ? ['Missing due date (tags)', 'Missing tags (due)', 'Ready (ready)']
          : ['Missing tags (tags)', 'Missing due date (due)', 'Ready (ready)']);
      const before = durable(), requestCount = providerCalls.length;
      const listing = await (await readApi(page)).json();
      const proposal = listing.versions.at(-1);
      assert.equal(proposal.kind, 'proposal');
      assert.equal((await readApi(page, `/revisions/${encodeURIComponent(proposal.id)}`)).status(), 404);
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
      await button(page, 'Confirm and check').click();
      await expect(button(page, 'Preview draft')).toBeEnabled({ timeout: 30000 });
    }
    async function preview(page, count, label, shot, useTouch = false) {
      const before = durable(), requests = providerCalls.length;
      const trigger = button(page, 'Preview draft');
      if (useTouch) await trigger.tap();
      else await trigger.press('Enter');
      await expect(review(page).getByRole('status')).toHaveText(count);
      const version = review(page).getByLabel('Review version');
      const picked = await version.inputValue();
      await expect(version.locator('option:checked')).toContainText('Draft');
      await expect(review(page).getByRole('heading', { name: label }).locator('..')).toContainText('Send proposal');
      await page.screenshot({ path: info.outputPath(shot) });
      await review(page).getByRole('button', { name: 'Back to Studio' }).press('Enter');
      await expect(trigger).toBeFocused();
      assert.equal(providerCalls.length, requests);
      assert.deepEqual(durable(), before);
      return picked;
    }
    async function activate(page, actor, expected, previous) {
      await expect(button(page, 'Approve this draft')).toBeEnabled();
      await button(page, 'Approve this draft').click();
      await expect(button(page, 'Turn on')).toBeEnabled();
      assert.equal(live(actor), previous);
      await button(page, 'Turn on').click();
      await expect.poll(() => live(actor)).toBe(expected);
    }
    async function readLive(page, id, count, label) {
      const before = durable(), requestCount = providerCalls.length;
      await button(page, 'Tasks').click();
      await button(page, 'Personal review').click();
      await expect(review(page).getByLabel('Review version')).toHaveValue(id);
      await expect(review(page).getByRole('status')).toHaveText(count);
      await expect(review(page).getByRole('heading', { name: label }).locator('..')).toContainText('Send proposal');
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
    }

    const maya = await begin(desktop, 'Maya');
    const revisions = host.db.prepare('SELECT count(*) AS count FROM extension_revisions');
    const beforeRejected = revisions.get().count;
    await maya.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(requests.invented);
    await button(maya, 'Send').click();
    await showRule(maya);
    await expect(maya.getByText('The proposal names a Personal project Daymark couldn’t verify.')).toBeVisible();
    await expect(button(maya, 'Confirm and check')).toHaveCount(0);
    assert.equal(revisions.get().count, beforeRejected, 'An invented project ID cannot save a revision');
    await showConversation(maya);
    await maya.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(requests.order);
    await button(maya, 'Send').click();
    await expect(maya.getByText(orderingLimit, { exact: true })).toBeVisible();
    assert.ok(!(await (await readApi(maya)).json()).versions.some(version => version.kind === 'proposal'));
    assert.equal(revisions.get().count, beforeRejected, 'An unsupported sort cannot save a substitute');
    await send(maya, requests.tags);
    const original = await preview(maya, '4 shown · 2 hidden · 0 failed · 6 scanned.', 'Missing tags (2)', 'maya-checked-draft.png');
    await activate(maya, 'maya', original);
    const leo = await begin(phone, 'Leo');
    await send(leo, requests.priority);
    const different = await preview(leo, '5 shown · 1 hidden · 0 failed · 6 scanned.', 'High priority (1)', 'leo-checked-draft.png', true);
    await activate(leo, 'leo', different);

    await send(maya, requests.due);
    const revised = await preview(maya, '4 shown · 2 hidden · 0 failed · 6 scanned.', 'Missing due date (2)', 'maya-due-first-draft.png');
    assert.notEqual(revised, original);
    assert.equal((await readApi(leo, `/revisions/${revised}`)).status(), 404);
    await readLive(maya, original, '4 shown · 2 hidden · 0 failed · 6 scanned.', 'Missing tags (2)');
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);
    await activate(maya, 'maya', revised, original);
    assert.equal((await readApi(maya, `/revisions/${original}`)).status(), 404);
    await readLive(maya, revised, '4 shown · 2 hidden · 0 failed · 6 scanned.', 'Missing due date (2)');
    await expect(review(maya).getByText('Send proposal', { exact: true })).toHaveCount(1);
    await expect(review(maya).getByRole('heading', { name: 'Missing tags (1)' })).toBeVisible();
    await maya.reload();
    await maya.setViewportSize({ width: 683, height: 384 });
    await readLive(maya, revised, '4 shown · 2 hidden · 0 failed · 6 scanned.', 'Missing due date (2)');
    await maya.screenshot({ path: info.outputPath('maya-live-short.png') });
    await readLive(leo, different, '5 shown · 1 hidden · 0 failed · 6 scanned.', 'High priority (1)');
    await expect(review(leo).getByText('Someday project task', { exact: true })).toBeVisible();
    for (const [actor, text] of [['maya', requests.tags], ['leo', requests.priority]]) {
      const payload = providerCalls.map(request => JSON.parse(request.input.find(item => item.role === 'user').content))
        .find(input => input.currentUserMessage === text);
      assert.deepEqual(payload.currentContext.isolation.facts.projectReferences.matched, [{ name: 'Someday', projectId: seeded[actor].someday }]);
      const opposite = actor === 'maya' ? 'leo' : 'maya', providerInput = JSON.stringify(payload);
      for (const privateId of [seeded[actor].work, seeded[opposite].someday, seeded[opposite].work, team.id])
        assert.ok(!providerInput.includes(privateId), 'Only the resolved Personal project is sent');
    }
    const dated = host.db.prepare("SELECT id,tags FROM tasks WHERE owner_id='maya' AND title='Sign contract'").get();
    const updateTags = host.db.prepare('UPDATE tasks SET tags=? WHERE id=?');
    try {
      updateTags.run(JSON.stringify([42]), dated.id);
      const before = durable(), requestCount = providerCalls.length;
      const failed = await (await readApi(maya, `/revisions/${revised}`)).json();
      assert.deepEqual([failed.scanned, failed.shown, failed.hidden, failed.failed], [6, 3, 2, 1]);
      assert.ok(failed.sections.flatMap(section => section.tasks).some(task => task.title === 'Send proposal'));
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
    } finally { updateTags.run(dated.tags, dated.id); }
    const authored = host.db.prepare("SELECT suite FROM extension_authored WHERE owner_id='maya' AND revision_id=?").get(revised);
    const updateSource = host.db.prepare("UPDATE extension_authored SET suite=? WHERE owner_id='maya' AND revision_id=?");
    const changed = JSON.parse(authored.suite);
    changed.view.sections.reverse();
    try {
      updateSource.run(JSON.stringify(changed), revised);
      assert.equal((await readApi(maya, `/revisions/${revised}`)).status(), 503);
      assert.equal(live('maya'), revised);
    } finally { updateSource.run(authored.suite, revised); }
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await send(maya, requests.labels);
    const saved = maya.getByRole('region', { name: 'Saved draft' });
    await expect(saved.getByRole('region', { name: 'Review sections' })).toContainText('Missing tags (due)');
    await expect(saved.getByRole('region', { name: 'What it does' })).toContainText('Missing tags (“due”)');
    await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Missing tags (due)');
    await saved.getByText('Technical details', { exact: true }).click();
    await saved.getByText('Every value in the examples', { exact: true }).click();
    const overlap = saved.getByRole('region', { name: 'Both', exact: true });
    await expect(overlap.getByText('Expected', { exact: true })).toBeVisible();
    await expect(overlap.getByText('Observed', { exact: true })).toBeVisible();
    await expect(overlap.getByText('Missing tags (due)', { exact: true })).toHaveCount(2);
    assert.equal(live('maya'), revised);
    assert.deepEqual(durable().slice(0, 4), nativeBefore.slice(0, 4));

    const { extensionId } = await (await readApi(maya)).json();
    const studioUrl = `${host.origin}/api/shared-studio/PERSONAL:${extensionId}`;
    const readStudio = async () => {
      const response = await maya.request.get(studioUrl, { headers: await sessionHeaders(maya) });
      assert.equal(response.status(), 200);
      return (await response.json()).review;
    };
    const decide = async (command, token) => (await maya.request.post(`${studioUrl}/${command}`, {
      headers: await sessionHeaders(maya), data: { token },
    })).status();
    const evidence = host.db.prepare("SELECT * FROM extension_evidence WHERE owner_id='maya' ORDER BY rowid");
    const savedEvidence = evidence.all(), requestsBeforeProjectChanges = providerCalls.length;
    const beforeRename = await readStudio();
    assert.ok(beforeRename.token);
    await expect(saved.getByRole('region', { name: 'What it does' })).toContainText('Someday');
    await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Someday');
    tasks.renameProject('maya', seeded.maya.work, { name: 'Work renamed' });
    assert.equal((await readStudio()).token, beforeRename.token, 'Unreferenced project changes leave the token valid');

    const originalProject = seeded.maya.someday;
    tasks.renameProject('maya', originalProject, { name: 'Now' });
    const replacement = tasks.createProject('maya', { name: 'Someday' });
    await tasks.createTask('maya', { title: 'Task in the new Someday', projectId: replacement.id }, { operationId: randomUUID() });
    assert.equal(await decide('approve', beforeRename.token), 409);
    const renamed = await readStudio();
    assert.notEqual(renamed.token, beforeRename.token);
    assert.equal(renamed.approved, false);
    const liveBehavior = renamed.earlierPersonal.behavior.miniApp;
    assert.equal(liveBehavior.words.values.projectId[originalProject], 'Now');
    assert.match(JSON.stringify(liveBehavior.review.rules), /\bNow\b/);
    assert.doesNotMatch(JSON.stringify(liveBehavior.review.rules), /Someday/);
    const liveRows = (await (await readApi(maya, `/revisions/${revised}`)).json()).sections.flatMap(section => section.tasks);
    assert.ok(liveRows.some(task => task.title === 'Task in the new Someday'));
    assert.ok(!liveRows.some(task => task.title === 'Someday project task'));
    assert.equal(await decide('approve', renamed.token), 200);

    const beforeDuplicate = await readStudio();
    tasks.createProject('maya', { name: 'now' });
    const duplicate = await readStudio();
    assert.notEqual(duplicate.token, beforeDuplicate.token);
    const disambiguated = `Now (project ID ${originalProject})`;
    assert.equal(duplicate.behavior.miniApp.words.values.projectId[originalProject], disambiguated);
    assert.ok(JSON.stringify(duplicate.behavior.miniApp.review.rules).includes(disambiguated));
    assert.equal(await decide('activate', beforeDuplicate.token), 409);
    assert.equal(live('maya'), revised);

    tasks.deleteProject('maya', originalProject);
    assert.equal(await decide('activate', duplicate.token), 409);
    const deleted = await readStudio();
    assert.equal(deleted.token, null);
    assert.equal(deleted.eligible, false);
    assert.equal(deleted.recheckToken, undefined);
    assert.equal(deleted.behavior.miniApp.words.values.projectId[originalProject], 'Now (deleted)');
    await maya.reload();
    await readLive(maya, revised, '5 shown · 1 hidden · 0 failed · 6 scanned.', 'Missing due date (3)');
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);
    await expect(saved.getByRole('region', { name: 'What it does' })).toContainText('Now (deleted)');
    await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Now (deleted)');
    await expect(saved.getByText('A Personal project referenced by this draft is deleted or unavailable.', { exact: false })).toBeVisible();
    for (const name of ['Approve this draft', 'Turn on', 'Check this version again'])
      await expect(button(maya, name)).toHaveCount(0);

    const beforeCollection = durable();
    await button(maya, 'Customizations').click();
    const card = maya.getByRole('article', { name: 'Weekly review', exact: true });
    await expect(card.getByText('In use · Draft unavailable', { exact: true })).toBeVisible();
    await expect(card.getByText('Approved changes ready to turn on', { exact: false })).toHaveCount(0);
    await expect(card.getByText('A Personal project referenced by this draft is deleted or unavailable.', { exact: false })).toBeVisible();
    for (const [heading, section] of [['What’s in use', 'Missing due date (“due”)'], ['Saved draft', 'Missing tags (“due”)']]) {
      const rules = card.getByRole('heading', { name: heading, exact: true }).locator('..');
      await expect(rules.locator('dt')).toHaveText(['reason', 'section', 'shown']);
      await expect(rules.locator('dd').filter({ hasText: section })).toHaveCount(1);
      await expect(rules).toContainText('Now (deleted)');
      await expect(rules).not.toContainText('Someday');
    }
    assert.deepEqual(durable(), beforeCollection);
    assert.equal(live('maya'), revised);
    assert.equal(live('leo'), different);
    assert.equal(providerCalls.length, requestsBeforeProjectChanges);
    assert.deepEqual(evidence.all(), savedEvidence);
  } finally {
    await desktop.close();
    await phone.close();
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
