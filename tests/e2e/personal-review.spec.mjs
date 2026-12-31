import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { taskService } from '../../src/data.mjs';
import { createCompiler } from '../../src/compiler.mjs';
import { digest, json, personalReviewDefinition, TASK_HOOK } from '../../src/extension-catalog.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { daymarkSemantics } from '../../src/host-semantics.mjs';
import { readPersonalMiniApp } from '../../src/mini-app-native-check.mjs';
import { CONFIGURED_REVIEW_PACKET_PIN, CURRENT_EVALUATION_PACKET_PIN, EVALUATION_PACKET_PIN, SETTINGS_PACKET_PIN,
  SHARED_V8_PACKET_PIN } from '@keir/authoring/preparation-packet';
import { start } from '../../src/server.mjs';
import { login } from '../fixtures/retained-work.mjs';
import { candidateArgs, programSource, requestTool } from '../fixtures/candidate-wire.mjs';
import { showConversation, showRule } from '../fixtures/studio-review.mjs';
import { rankedReply, rankedRequest, rankedTitles } from '../fixtures/ranked-review.mjs';
import { removeTaskImpactSchema } from '../fixtures/task-effect-schema.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';
import { taskCustomizationFixture } from '../fixtures/task-customization.mjs';

const requests = {
  tags: 'Exclude completed tasks and Someday. Group by missing tags first, missing due date second, then Ready.',
  due: 'Keep the same sections and exclusions, but place a task missing both in Missing due date.',
  priority: 'Show all open tasks including Someday. Put high priority first, then Other open.',
  invented: 'Exclude the Missing workshop project. Group by missing tags, then missing due date, then Ready.',
  labels: 'Keep how tasks are placed. Swap the display labels of the Missing tags and Missing due date sections.',
  explanation: 'Keep which tasks appear and where they go. Explain that Ready tasks have both a tag and a due date.',
  incomplete: 'Show open tasks including Someday. Group by high priority first, then the other open tasks.',
  hide: 'Keep my priority sections, but show only open tasks with a due date.',
  hideWithChangedInputs: 'Keep my priority sections, only show open tasks with a due date, and change the examples.',
  show: 'Keep my priority sections and include completed tasks too.',
  reverseSections: 'Show Other open before High priority. Keep which tasks go into each section.',
  order: 'Show what I need to do next in order of priority and the date I plan to start each task.',
};
const orderingLimit = 'Daymark doesn’t have planned start dates. Would you like to sort by priority and due date instead?';
const waitingQuestion = 'Is this proposal already in use?';
const showingRuleChange = 'The rule for showing tasks changes.';
const section = (id, label) => ({ id, label });
const tags = section('tags', 'Missing tags'), due = section('due', 'Missing due date'), ready = section('ready', 'Ready');
const high = section('high', 'High priority'), other = section('other', 'Other open');
const reasons = { tags: 'No tags', due: 'No due date', ready: 'Tagged and dated', high: 'High priority', other: 'Other open task' };
const entrypoint = 'PersonalReview';

function makeCandidate({ currentContext, currentUserMessage }) {
  const { entries: published, snapshot, base, isolation, prior = currentContext.editSource, projectReferences } = currentContext;
  const entries = published.filter(({ format }) => format !== 'keir-dcm/6');
  assert.deepEqual(isolation.operations.map(op => op.id), entries[0].params
    ? ['tasks.review', 'tasks.reviewCollection'] : ['tasks.review']);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entrypoints[entrypoint].consumer.kind, 'EVALUATION');
  if (currentUserMessage === requests.reverseSections) {
    assert.deepEqual(prior.view.sections, [high, other]);
    return { snapshot, base, programs: prior.programs, cases: prior.cases, agreement: prior.agreement,
      view: { ...prior.view, sections: [other, high] } };
  }
  const model = entries[0].model.digest;
  const incomplete = currentUserMessage === requests.incomplete;
  const changedInputs = currentUserMessage === requests.hideWithChangedInputs;
  const datedOnly = currentUserMessage === requests.hide || changedInputs, includeCompleted = currentUserMessage === requests.show;
  const priority = currentUserMessage === requests.priority || incomplete || datedOnly || includeCompleted, swapped = currentUserMessage === requests.labels;
  const dueFirst = currentUserMessage === requests.due || swapped;
  const explain = currentUserMessage === requests.explanation;
  const invented = currentUserMessage === requests.invented;
  assert.ok(priority || dueFirst || explain || invented || currentUserMessage === requests.tags);
  if (dueFirst || explain || prior && currentUserMessage === requests.tags) assert.deepEqual(prior.view.sections, [tags, due, ready]);
  const { matched, ambiguous } = projectReferences;
  assert.equal(isolation.facts?.projectReferences, undefined);
  assert.deepEqual(ambiguous, []);
  assert.deepEqual(matched.map(project => project.name), dueFirst || explain || invented || datedOnly || includeCompleted ? [] : ['Someday']);
  const someday = datedOnly || includeCompleted ? prior.cases.find(example => example.id === 'Excluded').actions[0].args.projectId
    : invented ? 'invented-personal-project'
    : dueFirst || explain ? prior.params.excludedProjects[0]
      : matched[0].projectId;
  const work = 'example-personal-project';
  const condition = datedOnly ? 'input.status == "OPEN" && input.hasDueDate'
    : includeCompleted ? 'true' : priority ? 'input.status == "OPEN"' : 'input.status == "OPEN" && !(input.projectId in params.excludedProjects)';
  const order = dueFirst ? [due, tags] : [tags, due];
  const bySection = priority ? 'urgent ? "high" : "other"'
    : `${dueFirst ? 'undated' : 'untagged'} ? "${order[0].id}" : ${dueFirst ? 'untagged' : 'undated'} ? "${order[1].id}" : "ready"`;
  const readyReason = explain ? 'Has both a tag and a due date' : reasons.ready;
  const reason = priority ? 'urgent ? "High priority" : "Other open task"'
    : `${dueFirst ? 'undated' : 'untagged'} ? "${reasons[order[0].id]}" : ${dueFirst ? 'untagged' : 'undated'} ? "${reasons[order[1].id]}" : "${readyReason}"`;
  const steps = [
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
    ['Completed', work, 'COMPLETED', [], false, 'high', includeCompleted ? high : null],
  ];
  if (datedOnly) {
    for (const row of rows) if (!row[4]) {
      row[6] = null;
      if (changedInputs) row[5] = row[5] === 'high' ? 'low' : 'high';
    }
    rows.push(['DatedHigh', work, 'OPEN', [], true, 'high', high], ['CompletedDated', work, 'COMPLETED', [], true, 'high', null]);
  }
  const sections = priority ? [high, other] : swapped ? [section(tags.id, due.label), section(due.id, tags.label), ready] : [tags, due, ready];
  return { snapshot, base, view: { entrypoint, sectionField: 'sectionId', sections },
    agreement: { outcomes: [currentUserMessage], exclusions: includeCompleted ? [] : ['Completed tasks are hidden.'] },
    programs: [{ model, entrypoint, source: JSON.stringify({ ...JSON.parse(programSource({ domain: { ...entries[0].domain, fingerprint: model },
      entrypoint, name: priority ? 'priority-review' : dueFirst ? 'due-review' : 'tags-review', steps,
      return: { record: { visible: { cel: 'visible' }, sectionId: { cel: `visible ? (${bySection}) : ""` },
        reason: { cel: `visible ? (${reason}) : ""` } } },
    })), language: 'keir/4', params: { type: entries[0].params, defaults: { excludedProjects: priority ? [] : [someday] } } }) }],
    cases: rows.filter(([id]) => !incomplete || id !== 'Completed').map(([id, projectId, status, taskTags, hasDueDate, priority, expected]) => ({
      id, initial: {},
      actions: [{ id: 'Evaluate', operation: 'tasks.review', args: { projectId, status, tags: taskTags, hasDueDate, priority } }],
      expected: [{ step: 'Evaluate', facts: { visible: !!expected, sectionId: expected?.id ?? '',
        reason: expected?.id === ready.id ? readyReason : reasons[expected?.id] ?? '' } }],
    })),
  };
}

test('ranked title settings and reviewed tag changes work in the same Tasks workspace', async ({ page }, info) => {
  test.setTimeout(90_000);
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(tmpdir(), 'daymark-ranked-review-'));
  let sends = 0;
  const host = await start({ directory, port, taskImpactDispatch: true, authoring: {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
    async fetchImpl(_, { body }) {
      sends++;
      const request = JSON.parse(body);
      const { currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
      return rankedReply(request, currentContext, 'constructor');
    },
  } });
  try {
    const tasks = taskService(host.db);
    const projectId = tasks.createProject('maya', { name: 'Client work' }).id;
    for (const { id } of host.db.prepare("SELECT id FROM projects WHERE owner_id=? AND mode='PERSONAL' AND id<>?").all('maya', projectId))
      tasks.deleteProject('maya', id);
    for (const [, title] of rankedTitles) await tasks.createTask('maya', { projectId, title }, { operationId: randomUUID() });
    const button = (name, root = page) => root.getByRole('button', { name, exact: true });
    await page.setViewportSize({ width: 390, height: 664 });
    await page.goto(host.origin);
    await page.getByRole('button', { name: /^Continue as Maya\b/ }).click();
    await button('Task view').click();
    await button('Show open tasks with no due date.').click();
    await page.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(rankedRequest);
    await button('Send').click();
    await showRule(page);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    await expect(proposal.getByRole('region', { name: 'Task view', exact: true })
      .getByText(/Whole-word title matches for “proposal” or “renewal” first/)).toBeVisible();
    await button('Check and preview', proposal).click({ timeout: 45_000 });
    await expect(button('Use this view', proposal)).toBeEnabled({ timeout: 45_000 });
    await button('Use this view', proposal).click();
    const view = page.locator('main.personal-review');
    const expected = ['Send proposal', 'Write renewal', 'Buy supplies', 'Review proposals', 'Sign contract'];
    const taskTitles = () => view.getByRole('button', { name: /^(Buy supplies|Review proposals|Send proposal|Sign contract|Write renewal)$/ })
      .locator('span:first-child');
    await expect(taskTitles()).toHaveText(expected);
    await expect(view.getByText('Showing 5 of 5 tasks in this view.', { exact: true })).toBeVisible();
    await view.getByText('View options', { exact: true }).click();
    await button('Edit view settings', view).click({ timeout: 15_000 });
    const settings = view.getByRole('region', { name: 'Task view settings' });
    await button('Add search term', settings).click();
    await settings.getByRole('textbox', { name: 'Search term 3', exact: true }).fill('contract ');
    async function checkExamples(changedTitle) {
      await button('Check settings', settings).click();
      const example = settings.getByRole('group').filter({ has: page.getByText(changedTitle, { exact: true }) });
      const rank = example.getByRole('combobox', { name: 'Should this title match the search terms?' });
      await expect(rank).toHaveValue('1');
      await expect(button('Check examples', settings)).toBeEnabled();
      await button('Check examples', settings).click();
      await expect(settings.getByRole('list', { name: 'Examples that didn’t match' })).toBeVisible();
       await rank.selectOption('0');
       await expect(example.getByRole('textbox', { name: 'What reason should appear beside it?' }))
         .toHaveValue('Title matches a search term');
      await page.route(url => url.pathname.endsWith('/settings-preview'), async route => {
        const response = await route.fetch();
        const json = await response.json();
        // Supply wire counts to verify presentation independently of which terms this fixture ranks.
        await route.fulfill({ response, json: { ...json, collectionChanges: {
          ...json.collectionChanges, newlyMatchedBelowCutoff: 2, noLongerMatches: 1,
        } } });
      }, { times: 1 });
      await button('Check examples', settings).click();
      await expect(button('Use this view', settings)).toBeEnabled();
      await expect(settings.getByRole('list', { name: 'Checked examples' })).toContainText(changedTitle);
      await expect(settings.getByText('Now matches, below the limit: 2', { exact: true })).toBeVisible();
      await expect(settings.getByText('No longer matches: 1', { exact: true })).toBeVisible();
    }
    const whole = ['Send proposal', 'Sign contract', 'Write renewal'];
    await checkExamples('Sign contract');
    for (const [width, height] of [[390, 664], [844, 390], [1280, 720]]) {
      await page.setViewportSize({ width, height });
      await settings.getByText('Unsaved preview · Checks passed', { exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`ranked-settings-${width}x${height}.png`) });
    }
    await button('Use this view', settings).click();
    await expect(taskTitles()).toHaveText([...whole, 'Buy supplies', 'Review proposals']);
    if (!await view.getByRole('button', { name: /^Restore previous view/ }).isVisible()) await view.getByText('View options', { exact: true }).click();
    await view.getByRole('button', { name: /^Restore previous view/ }).click();
    await button('Restore this view', view).click();
    await expect(taskTitles()).toHaveText(expected);
    if (!await view.getByRole('button', { name: /^Restore previous view/ }).isVisible()) await view.getByText('View options', { exact: true }).click();
    await view.getByRole('button', { name: /^Restore previous view/ }).click();
    await button('Restore this view', view).click();
    await expect(taskTitles()).toHaveText([...whole, 'Buy supplies', 'Review proposals']);
    if (!await button('Edit view settings', view).isVisible()) await view.getByText('View options', { exact: true }).click();
    await button('Edit view settings', view).click();
    await settings.getByRole('combobox', { name: 'Match mode' }).selectOption('SUBSTRING');
    await checkExamples('Review proposals');
    await button('Use this view', settings).click();
    const substring = ['Review proposals', ...whole, 'Buy supplies'];
    await expect(taskTitles()).toHaveText(substring);
    await page.reload();
    await button('Task view').click();
    await expect(taskTitles()).toHaveText(substring);

    const selections = host.db.prepare('SELECT * FROM personal_review_selections ORDER BY rowid');
    const approvals = host.db.prepare('SELECT * FROM extension_approvals ORDER BY rowid');
    const before = { selections: selections.all(), approvals: approvals.all() };
    await button('Tasks', page.getByRole('navigation', { name: 'Main navigation' })).click();
    await page.getByText('Preview adding a tag', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Send proposal', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Review proposals', exact: true }).check();
    await page.getByRole('textbox', { name: 'Tag to add' }).fill('Evidence');
    await page.getByRole('textbox', { name: 'Filter titles by a term (optional)' }).fill('proposal');
    await button('Preview tag changes').click();
    const impact = page.getByRole('region', { name: 'Tag impact preview' });
    await expect(impact.getByText('Will add a tag: 1', { exact: true })).toBeVisible();
    await button('Apply once…').click();
    const confirm = impact.getByRole('group', { name: 'Confirm exact tag changes' });
    await expect(confirm).toContainText('Add “evidence” to the task shown above');
    for (const [width, height] of [[390, 664], [844, 390], [1280, 720]]) {
      await page.setViewportSize({ width, height });
      await confirm.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`tag-impact-${width}x${height}.png`) });
    }
    await button('Confirm tag changes').click();
    const run = page.getByRole('region', { name: 'Tag run' });
    await expect(run.getByRole('status')).toHaveText('Run finished.');
    await expect(run.getByRole('listitem')).toContainText('Send proposal · Tag added');
    const tags = host.db.prepare('SELECT tags FROM tasks WHERE project_id=? AND title=?');
    assert.equal(tags.get(projectId, 'Send proposal').tags, '["evidence"]');
    assert.equal(tags.get(projectId, 'Review proposals').tags, '[]');
    assert.deepEqual({ selections: selections.all(), approvals: approvals.all() }, before);
    await button('Task view').click();
    await expect(taskTitles()).toHaveText(substring);
    await button('Send proposal', view).click();
    const detail = page.getByRole('dialog', { name: 'Task details' });
    await button('Complete task', detail).click();
    await expect(detail.getByText('✓ Completed', { exact: true })).toBeVisible();
    await button('Close task details', detail).click();
    await expect(taskTitles()).toHaveText(substring.filter(title => title !== 'Send proposal'));
    await expect(view.getByRole('heading', { level: 1 })).toBeFocused();
    assert.equal(host.db.prepare('SELECT status FROM tasks WHERE project_id=? AND title=?').get(projectId, 'Send proposal').status, 'completed');
    assert.deepEqual({ selections: selections.all(), approvals: approvals.all() }, before);
    assert.equal(sends, 1);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('checked Personal suggestion applies once and opens its exact Live task in the normal editor', async ({ page }, info) => {
  test.setTimeout(120_000);
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(tmpdir(), 'daymark-shown-'));
  let dispatches = 0;
  const draftWording = 'Explain Ready tasks as Tagged with a due date.';
  const question = 'Which version am I editing?';
  const proposalQuestion = 'Is this suggestion in use?';
  const proposalChange = 'Describe Ready tasks as Tagged and dated.';
  const stopQuestion = 'Would this change my tasks?';
  let holdReply = Promise.withResolvers();
  const authoring = {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body);
      const turn = JSON.parse(request.input.find(item => item.role === 'user').content);
      const { editSource, taskView } = turn.currentContext;
      const editsProposal = [proposalQuestion, proposalChange, stopQuestion].includes(turn.currentUserMessage);
      if (editsProposal) {
        assert.equal(editSource.kind, 'proposal');
        await holdReply.promise;
        if (turn.currentUserMessage !== proposalChange) {
          dispatches++;
          return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'This suggestion is not in use.' }] }] });
        }
      }
      if (turn.currentUserMessage === question) {
        assert.equal(editSource.kind, 'draft');
        assert.deepEqual(taskView.editing, { kind: 'draft', excludedProjects: [] });
        dispatches++;
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'You chose Draft v2.' }] }] });
      }
      const candidate = turn.currentUserMessage === draftWording || turn.currentUserMessage === proposalChange ? (() => {
        assert.equal(editSource.kind, editsProposal ? 'proposal' : 'draft');
        assert.deepEqual(editSource.params, { excludedProjects: [] });
        assert.deepEqual(taskView.inUse, { version: 1, settings: { excludedProjects: ['Someday'] } });
        const { programs, cases, agreement, view } = editSource;
        const oldReason = cases.find(({ id }) => id === 'Ready').expected[0].facts.reason;
        const reason = editsProposal ? 'Tagged and dated' : 'Tagged with a due date';
        return { snapshot: turn.currentContext.snapshot, base: turn.currentContext.base, agreement, view,
          programs: programs.map(program => ({ ...program, source: program.source.replace(oldReason, reason) })),
          cases: cases.map(scenario => scenario.id === 'Ready' ? { ...scenario, expected: scenario.expected.map(
            expected => ({ ...expected, facts: { ...expected.facts, reason } })) } : scenario) };
      })() : makeCandidate(turn);
      const tool = requestTool(request), args = candidateArgs(candidate, tool);
      if (turn.currentContext.editSource) {
        assert.ok(tool.parameters.required.includes('change'));
        const { kind, id } = turn.currentContext.editSource;
         args.change = { kind, id, quote: turn.currentUserMessage,
           change: turn.currentUserMessage === draftWording ? draftWording : 'Use a clearer reason for Ready tasks.',
          includeProjects: [], excludeProjects: [], changeDefaults: false };
      }
      dispatches++;
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(args) }] });
    },
  };
  const host = await start({ directory, port, authoring });
  try {
    const tasks = taskService(host.db);
    const { id: originalProject, name: originalProjectName } = tasks.listProjects('maya')[0];
    const projectId = tasks.createProject('maya', { name: 'Review work' }).id;
    const someday = tasks.createProject('maya', { name: 'Someday' }).id;
    tasks.createProject('maya', { name: 'Launch team', mode: 'TEAM' });
    await tasks.createTask('maya', { projectId, title: 'Dated and tagged', tags: ['work'], dueAt: '2027-01-02T00:00:00.000Z' },
      { operationId: randomUUID() });
    await tasks.createTask('maya', { projectId: someday, title: 'Put away the samples' }, { operationId: randomUUID() });
    const completionLifecycle = createLifecycle(host.db, { compiler: createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN }) });
    const completion = taskCustomizationFixture({ projectId: originalProject, otherProjectId: projectId });
    const { extensionId } = admitTaskDraft(host.db, completionLifecycle, { name: 'Completion follow-up' });
    const authorize = () => {};
    let rule = await completionLifecycle.compile('maya', { extensionId, hookId: TASK_HOOK, source: completion.source,
      label: 'Completion follow-up', draftVersion: 0 }, authorize);
    rule = await completionLifecycle.proposeScenarios('maya', { extensionId, revisionId: rule.draft.id,
      draftVersion: rule.draftVersion, cases: completion.cases }, authorize);
    const exactRule = { extensionId, revisionId: rule.draft.id, draftVersion: rule.draftVersion };
    rule = await completionLifecycle.simulate('maya', exactRule, authorize);
    const { approvedEvidenceId, selection } = completionLifecycle.approve('maya', { ...exactRule, evidenceId: rule.evidence.id }, authorize);
    completionLifecycle.activate('maya', { ...exactRule, generation: selection.generation, evidenceId: approvedEvidenceId }, authorize);
    const snapshot = () => ['tasks', 'extension_revisions', 'extension_evidence', 'extension_approvals', 'personal_review_selections']
      .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const button = (name, root = page) => root.getByRole('button', { name, exact: true });
    const composer = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    await page.goto(host.origin);
    await page.getByRole('button', { name: /^Continue as Maya\b/ }).click();
    await button('Task view').click();
    const example = 'Show open tasks with no due date.';
    await button(example).click();
    await expect(composer).toHaveValue(example);
    assert.equal(dispatches, 0);
    const before = snapshot();
    await composer.fill(requests.tags);
    await button('Send').click();
    await showRule(page);
    await button('Check and preview', proposal).click({ timeout: 45_000 });
    await expect(button('Use this view', proposal)).toBeEnabled({ timeout: 45_000 });
    const unsaved = proposal.getByRole('region', { name: 'Suggestion preview on your tasks' });
    await expect(unsaved).toContainText('Dated and tagged');
    await expect(button('Dated and tagged', unsaved)).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.screenshot({ path: info.outputPath('personal-checked-proposal-1280x720.png') });
    assert.deepEqual(snapshot(), before);
     assert.equal(dispatches, 1);
     const applyPath = url => url.pathname.endsWith('/apply-suggestion');
     await page.route(applyPath, async route => {
       const response = await route.fetch({ postData: { ...route.request().postDataJSON(), token: randomUUID() } });
       assert.equal((await response.json()).closedDecision.reason, 'CHECK_OUTDATED');
       await route.fulfill({ response });
     }, { times: 1 });
     await button('Use this view', proposal).click();
     await expect(page.getByText('This check is out of date. Check again.', { exact: true })).toBeFocused();
     await expect(button('Check saved work')).toHaveCount(0);
     assert.deepEqual(snapshot(), before);
     await button('Check and preview', proposal).click();
     const dropApply = route => route.abort('failed');
     await page.route(applyPath, dropApply, { times: 1 });
     await button('Use this view', proposal).click();
     await expect(button('Check saved work')).toBeFocused();
     await button('Check saved work').click();
     await expect(page.getByText('That decision wasn’t saved and can no longer go through.', { exact: false })).toBeFocused();
     await expect(button('Use this view', proposal)).toHaveCount(0);
     assert.deepEqual(snapshot(), before);
     await button('Check and preview', proposal).click();
     await expect(button('Use this view', proposal)).toBeEnabled({ timeout: 45_000 });
     let applies = 0;
    await page.route(applyPath, async route => {
      applies++;
      const result = await route.fetch();
      expect(result.status()).toBe(200);
      await route.abort('failed');
    });
     await button('Use this view', proposal).click();
     await expect(button('Check saved work')).toBeVisible();
     await expect(page.getByText('That decision wasn’t saved and can no longer go through.', { exact: false })).toHaveCount(0);
     await expect(page.locator('.studio-card').getByText('Not saved', { exact: true })).toHaveCount(0);
    await page.reload();
    await button('Check saved work').click({ timeout: 10_000 });
    const review = page.locator('main.personal-review');
     const task = button('Dated and tagged', review);
     await expect(task).toBeVisible({ timeout: 45_000 });
     await expect(review.getByText('Weekly review is now in use.', { exact: true })).toBeVisible();
    assert.equal(applies, 1);
    const approvals = host.db.prepare("SELECT count(*) AS n FROM extension_approvals WHERE owner_id='maya' AND revision_id<>?");
    const viewApprovals = () => approvals.get(exactRule.revisionId).n;
    assert.equal(viewApprovals(), 1);
    const project = page.getByLabel('Project', { exact: true });
    const view = review.getByRole('combobox', { name: 'Task view', exact: true });
    await expect(view).toBeVisible();
    const chosen = await view.inputValue({ timeout: 5000 }), currentProject = await project.count() === 1 && await project.isVisible()
      ? await project.inputValue({ timeout: 5000 }) : null;
    await task.click();
    const editor = page.getByRole('dialog', { name: 'Task details' });
    await expect(editor.getByLabel('Task title', { exact: true })).toHaveValue('Dated and tagged');
    await editor.getByLabel('Notes', { exact: true }).fill('Keep this unsaved note');
    const shortcut = button('Customization Studio', editor);
    await shortcut.click();
    const taskStudio = page.getByRole('region', { name: 'Customization Studio', exact: true });
    await expect(taskStudio.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(review).toBeHidden();
    await expect(editor).toBeHidden();
    await button('Back to my task', taskStudio).click();
    await expect(taskStudio).toHaveCount(0);
    await expect(review).toBeVisible();
    await expect(editor.getByLabel('Notes', { exact: true })).toHaveValue('Keep this unsaved note');
    await expect(shortcut).toBeFocused();
    await editor.getByLabel('Notes', { exact: true }).fill('');
    await button('Cancel', editor).click();
    await expect(task).toBeFocused();
    await expect(view).toHaveValue(chosen);
    if (currentProject !== null) await expect(project).toHaveValue(currentProject);
    const beforeTeamVisit = snapshot();
    const projects = page.getByRole('navigation', { name: 'Projects', exact: true });
    const team = button('Launch team', projects);
    await team.click();
    await expect(team).toHaveAttribute('aria-current', 'true');
    await button('Task view').click();
    await expect(view).toHaveValue(chosen);
    await task.click();
    const notes = editor.getByLabel('Notes', { exact: true });
    await notes.fill('Keep this note while Team is selected');
    await expect(editor.getByText('To open Personal Studio, close task details and select a Personal project.')).toBeVisible();
    await expect(shortcut).toHaveCount(0);
    await expect(taskStudio).toHaveCount(0);
    await button('Cancel', editor).click();
    const discard = page.getByRole('dialog', { name: 'Discard your changes?' });
    await expect(button('Keep editing', discard)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(notes).toHaveValue('Keep this note while Team is selected');
    await expect(button('Cancel', editor)).toBeFocused();
    await button('Cancel', editor).click();
    await button('Discard changes', discard).click();
    await expect(task).toBeFocused();
    await expect(view).toHaveValue(chosen);
    await button('Back to Tasks', review).click();
    await expect(team).toHaveAttribute('aria-current', 'true');
    await button(originalProjectName, projects).click();
    await button('Task view').click();
    await expect(view).toHaveValue(chosen);
    // Change the task only after Live has shown it, to exercise stale-row refusal.
    await expect(task).toBeEnabled();
    assert.deepEqual(snapshot(), beforeTeamVisit);
    const taskRow = host.db.prepare("SELECT id,project_id FROM tasks WHERE owner_id='maya' AND title='Dated and tagged'").get();
    const move = host.db.prepare('UPDATE tasks SET project_id=? WHERE id=?');
    move.run(someday, taskRow.id);
    await task.click();
    await expect(review.getByRole('alert')).toContainText('This task or view changed.');
    await expect(editor).toHaveCount(0);
    move.run(taskRow.project_id, taskRow.id);
    await button('Refresh review', review).click();
    await expect(task).toBeEnabled();

    await button('Edit in Studio', review).click();
    await showConversation(page);
     await expect(page.getByText('Editing: Live v1.', { exact: true })).toBeVisible();
    await composer.fill(requests.explanation);
    await button('Send').click();
    await showRule(page);
    await expect(proposal).toContainText('Based on Live v1.', { timeout: 45_000 });
    await expect(proposal).toContainText('Excluded projects: Someday');
    await expect(proposal).toContainText('Has both a tag and a due date');
    assert.equal(viewApprovals(), 1);
    assert.equal(dispatches, 2);
    const offer = JSON.parse(host.db.prepare('SELECT view FROM authoring_conversations ORDER BY updated_at DESC LIMIT 1').get().view).proposal;
    assert.deepEqual(offer.source.params, { excludedProjects: [someday] });
    assert.deepEqual(JSON.parse(offer.source.programs[0].source).params.defaults, { excludedProjects: [someday] });

    const beforeComparisonPreview = snapshot();
    await page.route(url => url.pathname.endsWith('/suggestion-preview'), async route => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, collectionChanges: {
        newlyMatchedBelowCutoff: 2, noLongerMatches: 1,
      } } });
    }, { times: 1 });
    await button('Check and preview', proposal).click();
    const changes = proposal.getByRole('region', { name: 'Changes from the view in use' });
    await expect(changes.getByRole('listitem')).toHaveText(['Now matches, below the limit: 2', 'No longer matches: 1']);
    assert.deepEqual(snapshot(), beforeComparisonPreview);
    await button('Back to Task view').click();
    await expect(task).toBeVisible();
     await page.setViewportSize({ width: 390, height: 664 });
     await review.locator('.task-view-more > summary').click();
     await button('Edit view settings', review).click();
    const settings = review.getByRole('region', { name: 'Task view settings' });
    await expect(settings.getByRole('heading', { name: 'Task view settings', exact: true })).toBeFocused();
    const unchanged = snapshot();
    await settings.getByRole('checkbox', { name: 'Someday', exact: true }).uncheck();
    await button('Check settings', settings).click();
    const section = settings.getByRole('combobox', { name: 'Where should this task appear?', exact: true });
    await expect(settings.getByText('Decide where each affected example belongs.', { exact: false })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(section).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(section).toHaveValue('hidden');
    await expect(button('Check example', settings)).toBeEnabled();
    await page.screenshot({ path: info.outputPath('settings-hidden-question-390x664.png') });
    assert.deepEqual(snapshot(), unchanged, 'Choosing Hidden must not check or save');
     await button('Check example', settings).click();
     await expect(settings.getByText('The change could not be fully verified.', { exact: false })).toBeVisible();
     await expect(settings.getByRole('list', { name: 'Examples that didn’t match' }))
       .toContainText('Expected: Hidden. The view showed: Missing tags · No tags.');
    await expect(button('Use this view', settings)).toHaveCount(0);
    assert.deepEqual(snapshot(), unchanged);
    // Change away and back to make a fresh exact settings request and expectation.
    await settings.getByRole('checkbox', { name: 'Someday', exact: true }).check();
    await settings.getByRole('checkbox', { name: 'Someday', exact: true }).uncheck();
      await button('Check settings', settings).click();
      await section.selectOption('section:tags');
    await settings.getByRole('textbox', { name: 'What reason should appear beside it?', exact: true }).fill('No tags');
    await button('Check example', settings).click();
    await expect(settings.getByText('Checks passed', { exact: false })).toBeVisible();
     await expect(settings.getByRole('list', { name: 'Tasks that appear or disappear' })).toContainText('Put away the samples · Someday: Hidden → Missing tags');
     assert.deepEqual(snapshot(), unchanged);
      await page.route(url => url.pathname.endsWith('/settings-apply'), async route => {
        const now = Date.now;
        try {
          Date.now = () => now() + 121_000;
          const response = await route.fetch();
          assert.equal((await response.json()).reason, 'CHECK_OUTDATED');
        } finally { Date.now = now; }
        await route.abort('failed');
      }, { times: 1 });
      await button('Use this view', settings).click();
      await button('Check saved work', review).click();
     await expect(review.getByText('This check is out of date. Check again.', { exact: true })).toBeVisible();
     await expect(settings.getByRole('checkbox', { name: 'Someday', exact: true })).not.toBeChecked();
      await expect(button('Check saved work', review)).toHaveCount(0);
      assert.deepEqual(snapshot(), unchanged);
      await button('Check settings', settings).click();
      await expect(review.getByText('This check is out of date. Check again.', { exact: true })).toHaveCount(0);
     await section.selectOption('section:tags');
     await settings.getByRole('textbox', { name: 'What reason should appear beside it?', exact: true }).fill('No tags');
     await button('Check example', settings).click();
     await expect(button('Use this view', settings)).toBeEnabled();
      await page.setViewportSize({ width: 844, height: 390 });
     await page.screenshot({ path: info.outputPath('settings-checked-844x390.png') });
     let droppedSettings;
     await page.route(url => url.pathname.endsWith('/settings-apply'), async route => {
       const request = route.request();
       droppedSettings = { url: request.url(), data: request.postDataJSON(),
         headers: { origin: host.origin, 'x-session-context': request.headers()['x-session-context'] } };
       await route.abort('failed');
     }, { times: 1 });
     await button('Use this view', settings).click();
     await page.route(url => url.pathname.includes('/settings-operations/'), async route => {
       if (route.request().method() !== 'POST') return route.fallback();
       const response = await route.fetch();
       expect(await response.json()).toEqual({ operationId: droppedSettings.data.operationId, status: 'CLOSED' });
       await route.abort('failed');
     });
     await button('Check saved work', review).click();
     await expect(review.getByText('Daymark could not confirm the decision.', { exact: false })).toBeVisible();
     await button('Check saved work', review).click();
     await expect(review.getByText('That decision wasn’t saved and can no longer go through.', { exact: false })).toBeVisible();
     await expect(settings.getByRole('checkbox', { name: 'Someday', exact: true })).not.toBeChecked();
     await expect(button('Use this view', settings)).toHaveCount(0);
     await expect(review.getByRole('region', { name: 'Unsaved Task view preview' })).toHaveCount(0);
     const late = await page.request.post(droppedSettings.url, droppedSettings);
     expect(late.status()).toBe(409);
     assert.deepEqual(snapshot(), unchanged);
     await button('Check settings', settings).click();
     await section.selectOption('section:tags');
     await settings.getByRole('textbox', { name: 'What reason should appear beside it?', exact: true }).fill('No tags');
     await button('Check example', settings).click();
     await expect(button('Save for later', settings)).toBeEnabled();
     let saves = 0;
    await page.route(url => url.pathname.endsWith('/settings-save'), async route => {
      saves++;
      const result = await route.fetch();
      expect(result.status()).toBe(200);
      await route.abort('failed');
    });
    await button('Save for later', settings).click();
    await expect(button('Check saved work', review)).toBeEnabled();
    await page.reload();
    await button('Task view').click({ timeout: 10_000 });
    await button('Check saved work', review).click({ timeout: 10_000 });
    assert.equal(saves, 1);
    await expect(review.getByRole('combobox', { name: 'Review version', exact: true }).locator('option:checked'))
      .toHaveText('Draft v2 · Checked · Off');
     assert.equal(viewApprovals(), 1);
     const { decisionReceipt, beforeWitness } = JSON.parse(host.db.prepare(`SELECT m.payload FROM authoring_messages m
      JOIN authoring_conversations c ON c.id=m.conversation_id AND c.owner_id=m.owner_id
      WHERE json_extract(c.state,'$.definitionId')='daymark.review-settings/1'`).get().payload);
    const evidence = JSON.parse(host.db.prepare("SELECT payload FROM extension_evidence WHERE id=?").get(decisionReceipt.evidenceId).payload);
     assert.equal(beforeWitness.after.evidenceId, decisionReceipt.evidenceId);
     const settingsUrl = `${host.origin}/api/personal-review/${chosen}`;
     const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
     const headers = { origin: host.origin, 'x-session-context': contextToken };
     const saved = await (await page.request.get(`${settingsUrl}/settings`, { headers })).json();
     assert.equal(saved.revisionId, decisionReceipt.revisionId);
     assert.equal(saved.canUseSaved, true);
     const copyPath = join(directory, 'gapped-settings.sqlite');
     await backup(host.db, copyPath);
     using copy = new DatabaseSync(copyPath);
      const lifecycle = createLifecycle(copy, { semantics: scope => daymarkSemantics({ ...scope, personalReview: true }) });
     const { sourceBundle } = lifecycle.source('maya', saved.revisionId, chosen);
     const { selectionBase: hookSelections, ...source } = sourceBundle;
     source.review = { ...source.review, gaps: [{ kind: 'evaluation', checked: false }] };
     const { artifact } = copy.prepare('SELECT artifact FROM extension_authored WHERE revision_id=?').get(saved.revisionId);
     const artifacts = { [entrypoint]: artifact };
     // A historical draft can have matching observations and a known coverage gap.
     const historical = await lifecycle.confirmPreparedMiniApp('maya', chosen, {
       base: { revisionId: saved.revisionId, draftVersion: saved.draftVersion, hookSelections }, source, artifacts,
       bundleDigest: readPersonalMiniApp(chosen, source, artifacts).bundleDigest,
     }, () => 'maya');
     const blocked = lifecycle.reviewSettings('maya', chosen);
     assert.equal(blocked.revisionId, historical.revisionId);
     assert.equal(blocked.canActivate, false);
     assert.equal(blocked.editable, true);
     const use = { operationId: randomUUID(), revisionId: saved.revisionId, evidenceId: saved.evidenceId,
       generation: saved.generation, draftVersion: saved.draftVersion };
     const receiptUrl = `${settingsUrl}/settings-operations/${use.operationId}`;
     const stateBeforeUse = snapshot();
     const stale = await page.request.post(receiptUrl, { headers: { ...headers, 'x-session-context': 'stale' }, data: {} });
     assert.equal(stale.status(), 401);
     assert.equal((await page.request.get(receiptUrl, { headers })).status(), 404);
     const closed = await page.request.post(receiptUrl, { headers, data: {} });
     assert.deepEqual(await closed.json(), { operationId: use.operationId, status: 'CLOSED' });
     const lateUse = await page.request.post(`${settingsUrl}/settings-use`, { headers, data: use });
     assert.equal(lateUse.status(), 409);
     assert.deepEqual(snapshot(), stateBeforeUse);
    assert.equal(beforeWitness.after.executableIdentity, evidence.executableIdentity);
    assert.equal(beforeWitness.configuration, beforeWitness.examples[0].invocations[0].configDigest);
    assert.notEqual(beforeWitness.configuration, beforeWitness.after.configuration);
    await page.reload();
     await button('Task view').click({ timeout: 10_000 });
     await review.locator('.task-view-more > summary').click();
     const versions = review.getByRole('combobox', { name: 'Review version', exact: true });
    await versions.selectOption({ label: 'Draft v2 · Checked · Off' }, { timeout: 10_000 });
     await button('Use this view', review).click({ timeout: 10_000 });
     await expect(versions.getByRole('option', { name: 'Live v2', exact: true })).toBeAttached();
     assert.equal(viewApprovals(), 2);
     await button('Edit view settings', review).click();
     await settings.getByRole('checkbox', { name: 'Someday', exact: true }).check();
     await button('Check settings', settings).click();
     await expect(button('Use this view', settings)).toBeEnabled();
     const current = await (await page.request.get(`${settingsUrl}/settings`, { headers })).json();
     const otherWindow = await page.request.post(`${settingsUrl}/restore`, { headers, data: {
       revisionId: current.restore.revisionId, draftVersion: current.draftVersion, generation: current.generation,
     } });
     assert.equal(otherWindow.status(), 200);
     const restoredState = snapshot();
     await button('Use this view', settings).click();
     await expect(review.getByText('This view changed in another window.', { exact: false })).toBeFocused();
     await expect(settings).toHaveCount(0);
     await expect(versions.locator('option:checked')).toHaveText('Live v1');
     await expect(button('Edit view settings', review)).toBeEnabled();
     assert.deepEqual(snapshot(), restoredState);
     await expect(review.getByRole('heading', { level: 1 })).toBeVisible();
     await button('Complete Dated and tagged', review).press('Enter');
     await expect(review.getByRole('heading', { level: 1 })).toBeFocused();
     await expect(review.getByText('Dated and tagged completed.', { exact: true })).toBeVisible();
     assert.equal(host.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskRow.id).status, 'completed');
     assert.deepEqual(snapshot().slice(1), restoredState.slice(1));
     assert.equal(dispatches, 2);
     await button('Edit in Studio', review).click();
     await showConversation(page);
     await expect(page.getByText('Editing: Live v1.', { exact: true })).toBeVisible();
     await button('New discussion').click();
     await showRule(page);
     await button('Draft (version 2)').click();
     await showConversation(page);
     await expect(page.getByText('Editing: Draft v2.', { exact: true })).toBeVisible();
     const beforeDraftEdit = snapshot();
     await composer.fill(question);
     await button('Send').click();
     await expect(page.getByText('You chose Draft v2.', { exact: true })).toBeVisible();
     await expect(page.getByText('Editing: Draft v2.', { exact: true })).toBeVisible();
     await composer.fill(draftWording);
     await button('Send').click();
     await expect(page.locator('.studio-card').filter({ hasText: 'Proposed change to version 2' })).toBeVisible({ timeout: 45_000 });
     await showRule(page);
     await expect(proposal).toContainText('Based on Draft v2.');
     await expect(proposal).toContainText('Excluded projects if you use this suggestion: None. In use now: Someday.');
     await expect(proposal.getByRole('region', { name: 'Comparison with Live' })).toContainText('Compare with Live v1');
     await button('Check and preview', proposal).click();
     await expect(proposal.getByRole('region', { name: 'Tasks that appear or disappear' }))
       .toContainText('Put away the samples · Someday: Hidden → Missing tags');
     await expect(button('Use this change', proposal)).toBeEnabled();
      assert.equal(dispatches, 4);
      assert.deepEqual(snapshot(), beforeDraftEdit);

      const stop = button('Stop this request');
      async function sendHeld(text) {
        await showConversation(page);
        await expect(page.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
        await composer.fill(text);
        await button('Send').click();
        await expect(stop).toBeEnabled();
        await expect(page.getByText(/^Editing: (Live|Draft)/)).toHaveCount(0);
        await showRule(page);
        await expect(proposal.getByText(/Wait for the current request to finish/)).toBeVisible();
      }
      await page.setViewportSize({ width: 1280, height: 720 });
      await sendHeld(proposalQuestion);
      holdReply.resolve();
      await expect(stop).toHaveCount(0);
      await expect(proposal.getByText('Based on Draft v2.')).toBeVisible();

      await page.setViewportSize({ width: 390, height: 664 });
      holdReply = Promise.withResolvers();
      await sendHeld(proposalChange);
      holdReply.resolve();
      await expect(proposal.getByText('Based on the earlier proposal.')).toBeVisible({ timeout: 45_000 });
      await expect(proposal).toContainText('Tagged and dated');

      holdReply = Promise.withResolvers();
      await sendHeld(stopQuestion);
      await showConversation(page);
      await stop.click();
      await expect(page.getByText(/Stopping this request/)).toBeVisible();
      await expect(page.getByText(/^Editing: (Live|Draft)/)).toHaveCount(0);
      holdReply.resolve();
      await expect(page.getByText(/You stopped this request/)).toBeVisible();
      await showRule(page);
       await expect(proposal).toContainText('Tagged and dated');
       assert.deepEqual(snapshot(), beforeDraftEdit);

       await button('New discussion').click();
       await showConversation(page);
       const unsent = 'Check the saved review message.';
       await composer.fill(unsent);
       let first;
       await page.route(url => url.pathname.endsWith('/turn') && url.searchParams.get('discussion') === 'new', async route => {
         first = { url: route.request().url(), data: route.request().postDataJSON() };
         await route.abort();
       }, { times: 1 });
       await button('Send').click();
       const checkFirst = button('Check saved result');
       await expect(checkFirst).toBeEnabled();
       const operationPath = `/discussions/operations/${first.data.operationId}`;
       const viewId = new URL(first.url).pathname.split('/').at(-2).replace(/^PERSONAL(?:%3A|:)/i, '');
       async function listedDiscussion() {
         const list = await page.request.get(`${host.origin}/api/extensions`, { headers });
         assert.equal(list.status(), 200);
         const item = (await list.json()).items.find(item => item.extension.id === viewId);
         return { requestExcerpt: item.requestExcerpt, waiting: item.waiting };
       }
       const listedBefore = await listedDiscussion();
       assert.ok(listedBefore.requestExcerpt);
       const read = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(operationPath));
       const beforeCheck = dispatches;
       await checkFirst.click();
       const settled = await read;
       assert.equal(settled.request().method(), 'POST');
       assert.deepEqual((await settled.json()).firstSubmission, { operationId: first.data.operationId, status: 'CLOSED' });
       await expect(composer).toHaveValue(unsent);
       await expect(composer).toBeFocused();
       await expect(button('Send')).toBeEnabled();
       await expect(button('History')).toBeEnabled();
       assert.deepEqual(await listedDiscussion(), listedBefore);
       assert.equal((await page.request.post(first.url, { headers, data: first.data })).status(), 409);
       assert.equal(dispatches, beforeCheck);
       assert.deepEqual(snapshot(), beforeDraftEdit);
   } finally { holdReply.resolve(); await page.close(); await host.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('two people author Personal views and one keeps two independently approved views', async ({ browser }, info) => {
  test.setTimeout(220000);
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
      const context = JSON.parse(request.input.find(item => item.role === 'user').content);
       const turn = context.renewedContext ?? context;
       assert.doesNotMatch(body, /preparationRejections|checkedGapCount|branchHintOffered|branchHintIncluded/);
       const { currentContext, currentUserMessage } = turn;
       if (currentUserMessage === waitingQuestion) {
          return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
           output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The proposal is not in use.' }] }] });
       }
      if (currentUserMessage === requests.order) {
        const limits = currentContext.semantics.limits.join(' ');
        assert.match(limits, /deadline is its due date/);
         assert.match(limits, /Without a collection, tasks within each saved section sort by title/);
         assert.match(limits, /Daymark has no planned start date/);
        assert.match(request.instructions, /Do not silently offer a weaker rule/);
        assert.equal(currentContext.isolation.facts.ordering, undefined);
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: orderingLimit }] }] });
      }
      const repair = context.renewedContext?.lastTool.result
        ?? JSON.parse(request.input.findLast(item => item.type === 'function_call_output')?.output ?? 'null');
      assert.match(request.instructions, /edition 5/);
      assert.match(request.instructions, /evaluation preparation — edition 7/);
      assert.match(request.instructions, /Choose short names and IDs for new parts/);
      assert.match(request.instructions, /reuse IDs for parts carried forward/);
      assert.match(request.instructions, /Distinguish an absent field or empty collection from the absence of a particular member/);
      assert.match(request.instructions, /required member or set that the host and conversation do not identify, ask what it is/);
      assert.match(currentContext.semantics.fields['PersonalReview.tags'].means, /An empty tags list means the task has no tags/);
       const candidate = makeCandidate(turn);
       const editedSettings = currentUserMessage === requests.incomplete && currentContext.editSource?.params
         ? currentContext.editSource : null;
       if (editedSettings) {
         const program = candidate.programs[0];
         const source = JSON.parse(program.source);
         source.params.defaults = JSON.parse(editedSettings.programs[0].source).params.defaults;
         program.source = JSON.stringify(source);
       }
       if (repair && currentUserMessage === requests.incomplete) {
        assert.deepEqual(repair.diagnostics, [{ code: 'EXAMPLES_INCOMPLETE', path: '/cases' }]);
        assert.equal(repair.remainingAttempts, 1);
        // Appending another open example still leaves the completed case unverified.
        candidate.cases.push({ ...candidate.cases[0], id: 'AnotherOpen' });
      }
       const tool = requestTool(request), args = candidateArgs(candidate, tool);
       if (tool.parameters.required.includes('change')) {
         const { kind, id } = currentContext.editSource;
         const changes = {
           [requests.invented]: 'Remove the named workshop project from the view.',
           [requests.due]: 'Place missing due dates before missing tags for tasks with neither.',
           [requests.tags]: 'Put tasks without tags in Missing tags first.',
           [requests.labels]: 'Swap the two section labels without changing placement.',
           [requests.explanation]: 'Describe why Ready tasks appear.',
           [requests.show]: 'Show completed tasks in the priority sections too.',
           [requests.hide]: 'Only show dated open tasks.',
           [requests.hideWithChangedInputs]: 'Limit this view to dated open tasks and update the examples accordingly.',
           [requests.reverseSections]: 'Put the Other open section first.',
         };
          const includeProjects = editedSettings ? currentContext.projectReferences.matched
            .map(({ projectId }) => projectId).filter(projectId => editedSettings.params.excludedProjects.includes(projectId)) : [];
          args.change = { kind, id, quote: currentUserMessage, change: changes[currentUserMessage] ?? 'Group open tasks by priority.',
            includeProjects, excludeProjects: [], changeDefaults: false };
       }
       return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
         output: [{ type: 'function_call', name: 'prepare_candidate', call_id: randomUUID(),
           arguments: JSON.stringify(args) }] });
    },
  };
  let host = await start({ directory, port, authoring });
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
    const durable = () => ['tasks', 'task_events', 'task_effect_receipts', 'shared_completion_events', 'extension_selections', 'personal_review_selections']
      .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const nativeBefore = durable();
    const button = (page, name) => page.getByRole('button', { name, exact: true });
    const review = page => page.getByRole('main', { name: 'Task view' });
    const results = page => page.getByRole('region', { name: 'Draft preview on your tasks' });
    const live = (actor, name = 'Weekly review') => host.db.prepare(`SELECT s.revision_id FROM personal_review_selections s
      JOIN extensions e ON e.id=s.extension_id AND e.owner_id=s.owner_id WHERE e.owner_id=? AND e.name=?`).get(actor, name)?.revision_id;
    const studio = page => page.getByRole('region', { name: 'Customization Studio' });
    async function sessionHeaders(page) {
      const { contextToken } = await (await page.request.get(host.origin + '/api/session')).json();
      return { 'x-session-context': contextToken, origin: host.origin };
    }
    async function readApi(page, path = '', name = 'Weekly review') {
      const base = host.origin + '/api/personal-review', headers = await sessionHeaders(page);
      const { views } = await (await page.request.get(base, { headers })).json();
      const view = views.find(item => item.name === name);
      assert.ok(view);
      return page.request.get(`${base}/${view.id}${path}`, { headers });
    }
    async function begin(context, name) {
      const page = await context.newPage();
      await page.goto(host.origin);
      await page.getByRole('button', { name: new RegExp(`^Continue as ${name}\\b`) }).click({ timeout: 10000 });
      await button(page, 'Task view').press('Enter', { timeout: 10000 });
      await expect(review(page).getByRole('heading', { name: 'Task view', exact: true })).toBeFocused();
      await expect(review(page)).toContainText('Across all your Personal projects');
      await expect(review(page).getByRole('region', { name: 'What you can ask for' })).toContainText('Show open tasks with no due date.');
      const setup = review(page).getByRole('button', { name: 'Set up task view' });
      if (name === 'Leo') await setup.tap(); else await setup.click();
      await expect(studio(page)).toBeVisible();
      const example = button(page, 'Show open tasks with no due date.');
      await expect(example).toBeEnabled();
      const count = providerCalls.length;
      await example.click();
      await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveValue('Show open tasks with no due date.');
      await button(page, 'Show open tasks in High priority and Other open sections.').click();
      await example.click();
      assert.equal(providerCalls.length, count);
      await button(page, 'Back to Task view').click();
      await button(page, 'Resume setup').click();
      await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveValue('Show open tasks with no due date.');
      return page;
    }
    async function ask(page, text, edit) {
      if (edit) {
        await showRule(page);
        await page.getByRole('button', { name: /^Live \(version/ }).click();
      }
      await showConversation(page);
      await page.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(text);
      await button(page, 'Send').click();
    }
    const rejectionState = actor => host.db.prepare(`SELECT state FROM authoring_conversations
      WHERE owner_id=? AND json_extract(state, '$.targetKey') LIKE 'PERSONAL:%' ORDER BY updated_at DESC LIMIT 1`).get(actor);
    async function unableToVerify(page, actor) {
      const before = (await (await readApi(page)).json()).versions;
      const state = durable(), selected = live(actor), calls = providerCalls.length;
      const revisions = host.db.prepare('SELECT count(*) AS count FROM extension_revisions');
      const count = revisions.get().count;
      await ask(page, requests.incomplete);
      const status = page.getByRole('status', { name: 'Why there is no proposal' });
      await expect(status).toContainText('No draft was saved by this request.', { timeout: 45000 });
      await expect(page.getByLabel('Studio conversation').getByText('No draft was saved by this request.', { exact: false })).toHaveCount(1);
      await expect(page.getByLabel('Studio conversation')).not.toContainText('try again before confirming');
      await expect(button(page, 'Check and preview')).toHaveCount(0);
      assert.equal(providerCalls.length, calls + 2);
      assert.deepEqual((await (await readApi(page)).json()).versions, before);
      assert.equal(live(actor), selected);
      assert.equal(revisions.get().count, count);
      assert.deepEqual(durable(), state);
      const { preparationRejections } = JSON.parse(rejectionState(actor).state);
      const gaps = { checkedGapCount: 2, checkedGaps: [{ kind: 'evaluation', copyId: 3 }, { kind: 'evaluation', copyId: 6 }] };
      assert.deepEqual(preparationRejections, [
        { ordinal: 2, code: 'EXAMPLES_INCOMPLETE', caseCount: 5, ...gaps, branchHintOffered: true, branchHintIncluded: true },
        { ordinal: 4, code: 'EXAMPLES_INCOMPLETE', caseCount: 6, appendedCaseCount: 1, ...gaps, branchHintOffered: false },
      ]);
      const viewId = (await (await readApi(page)).json()).extensionId;
      const publicStudio = await page.request.get(`${host.origin}/api/shared-studio/PERSONAL:${viewId}`, { headers: await sessionHeaders(page) });
      assert.ok(publicStudio.ok());
      assert.doesNotMatch(await publicStudio.text(), /preparationRejections|checkedGapCount|branchHintOffered|branchHintIncluded/);
    }
    async function send(page, text, loseConfirmation = false, name = 'Weekly review') {
      await ask(page, text, text === requests.due);
      if (text === requests.due)
        await page.getByRole('group', { name: 'Rule version' }).getByRole('button', { name: 'Proposal', exact: true }).click();
      if (text === requests.priority) {
        const card = page.locator('.studio-card').filter({ hasText: 'Proposed Task view' });
        await expect(card.getByText('Sections: High priority, Other open.', { exact: true })).toBeVisible({ timeout: 45000 });
        await expect(card.getByText('Not saved', { exact: true })).toBeVisible();
        await expect(button(card, 'Review')).toBeEnabled();
      }
      await showRule(page);
      await expect(button(page, 'Check and preview')).toBeEnabled({ timeout: 45000 });
      const order = page.getByRole('region', { name: 'Review sections' }).last().getByRole('listitem');
      await expect(order).toHaveText(text === requests.priority ? ['High priority', 'Other open']
        : text === requests.labels ? ['Missing due date', 'Missing tags', 'Ready']
          : ['Missing tags', 'Missing due date', 'Ready']);
      const examples = page.getByRole('region', { name: 'Examples in short' });
      if (text === requests.priority) await expect(examples).toContainText('priority “normal”');
       if (text === requests.priority) {
         await expect(page.getByRole('region', { name: 'Review sections' })).toContainText('High priority');
         await expect(page.getByText('How tasks are placed', { exact: true })).toHaveCount(0);
       }
      if (text === requests.due) {
        const changes = page.getByRole('region', { name: 'What changes in the examples', exact: true });
        await expect(changes).toContainText('Example 1 (no tags and no due date): expected section changes from Missing tags to Missing due date.');
        await expect(changes).toContainText('Expected reason changes from “No tags” to “No due date”.');
        await expect(page.getByText('Exact rule changes', { exact: true }).locator('..')).toHaveJSProperty('open', false);
        await expect(examples).toContainText('no tags, no due date');
      }
      const before = durable(), requestCount = providerCalls.length;
       const listing = await (await readApi(page, '', name)).json();
      const proposal = listing.versions.at(-1);
      assert.equal(proposal.kind, 'proposal');
       assert.equal((await readApi(page, `/revisions/${encodeURIComponent(proposal.id)}`, name)).status(), 404);
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
      if (loseConfirmation) {
         await page.route(url => url.pathname.endsWith('/confirm'), async route => {
          const response = await route.fetch();
          expect(response.ok()).toBe(true);
          await route.abort('failed');
        }, { times: 1 });
         await page.getByText('Save a draft first', { exact: true }).click();
         await button(page, 'Save draft and check').press('Enter');
        await expect(button(page, 'Check saved work')).toBeVisible();
        await page.reload();
        await expect(studio(page).getByRole('heading', { name: `Customization Studio: ${name}` })).toBeVisible();
         await expect(results(page)).toHaveCount(0);
         await expect(button(page, 'Approve')).toHaveCount(0);
         await expect(button(page, 'New discussion')).toBeDisabled();
        await button(page, 'Check saved work').click();
        await showRule(page);
      } else {
         await page.getByText('Save a draft first', { exact: true }).click();
         await button(page, 'Save draft and check').press('Enter');
      }
      await expect(results(page)).toBeVisible({ timeout: 30000 });
      if (text === requests.priority) {
        await expect(examples).toContainText('All matched');
        await expect(examples).toContainText('priority “normal”');
      }
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
    }
    async function preview(page, count, label, shot) {
      const before = durable(), requests = providerCalls.length;
      await expect(results(page).getByRole('status')).toHaveText(count);
      const { versions } = await (await readApi(page)).json();
      const picked = versions.find(version => version.kind === 'draft').id;
      await expect(results(page).getByRole('heading', { name: label }).locator('..')).toContainText('Send proposal');
      await page.screenshot({ path: info.outputPath(shot) });
      assert.equal(providerCalls.length, requests);
      assert.deepEqual(durable(), before);
      return picked;
    }
    async function activate(page, actor, expected, previous = null) {
      const approve = button(page, 'Approve');
      await expect(approve).toBeEnabled();
      const sent = [];
      const track = request => {
        if (request.method() === 'POST' && /\/(?:approve|activate)$/.test(new URL(request.url()).pathname)) sent.push(new URL(request.url()).pathname.split('/').at(-1));
      };
      page.on('request', track);
      if (actor === 'leo') {
        await approve.scrollIntoViewIfNeeded();
        const box = await approve.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.touchscreen.tap(x, y);
        await expect(button(page, 'Approved')).toBeDisabled();
        await page.touchscreen.tap(x, y);
      } else {
        await approve.dblclick({ delay: 125 });
      }
      await expect(button(page, 'Use this view')).toBeEnabled();
      assert.equal(live(actor), previous);
      assert.deepEqual(sent, ['approve']);
      await button(page, 'Use this view').click();
      await expect.poll(() => live(actor)).toBe(expected);
      assert.deepEqual(sent, ['approve', 'activate']);
      page.off('request', track);
    }
    async function readLive(page, id, count, label) {
      const before = durable(), requestCount = providerCalls.length;
      await button(page, 'Tasks').click();
      await button(page, 'Task view').click();
      await expect(review(page).getByLabel('Review version')).toHaveValue(id);
      await expect(review(page).getByRole('status')).toHaveText(count);
      await expect(review(page).getByRole('heading', { name: label }).locator('..')).toContainText('Send proposal');
      assert.equal(providerCalls.length, requestCount);
      assert.deepEqual(durable(), before);
    }

    const maya = await begin(desktop, 'Maya');
    const { extensionId: reviewId } = await (await readApi(maya)).json();
    const retained = personalReviewDefinition(), { modelDigest } = retained.pins;
    const retainedDoc = JSON.parse(retained.dcmBytes);
    const retainedCandidate = makeCandidate({
      currentUserMessage: requests.tags, currentContext: { entries: [{ ...retainedDoc, model: { digest: modelDigest } }],
        isolation: { operations: [{ id: 'tasks.review' }] }, prior: { view: { sections: [tags, due, ready] } },
        projectReferences: { matched: [{ name: 'Someday', projectId: seeded.maya.someday }], ambiguous: [] },
      },
    });
    const retainedProgram = JSON.parse(retainedCandidate.programs[0].source);
    retainedProgram.language = 'keir/3';
    delete retainedProgram.params;
    retainedProgram.steps[0].let.cel = 'input.status == "OPEN" && input.projectId != excluded';
    retainedProgram.steps.unshift({ id: 'excluded', let: { type: 'ProjectId', literal: seeded.maya.someday } });
    const program = { model: modelDigest, entrypoint, source: JSON.stringify(retainedProgram) };
    const compiler = createCompiler();
    const compiled = await compiler.compile(Buffer.from(program.source), { definition: retained });
    assert.ok(compiled.artifact, JSON.stringify(compiled.diagnostics));
    const artifacts = { [entrypoint]: compiled.artifact };
    const source = { parameters: { kind: 'daymark.prepared-mini-app/1' }, programs: [program],
      cases: retainedCandidate.cases, view: retainedCandidate.view, agreement: retainedCandidate.agreement,
      preparation: EVALUATION_PACKET_PIN, semantics: { version: 1 } };
    const fixtures = createLifecycle(host.db, { compiler, semantics: scope => daymarkSemantics({ ...scope, personalReview: true, retainedReview: true }) });
    const oldSelection = fixtures.preparedSelection('maya', entrypoint, reviewId);
    const oldDraft = await fixtures.confirmPreparedMiniApp('maya', reviewId, { source, artifacts,
      bundleDigest: readPersonalMiniApp(reviewId, source, artifacts).bundleDigest,
      base: { revisionId: null, draftVersion: 0, hookSelections: { [entrypoint]: oldSelection } },
    }, () => {});
    const oldDecision = { ...oldDraft, extensionId: reviewId, generation: oldSelection.generation };
    fixtures.approve('maya', oldDecision, () => {});
    fixtures.activate('maya', oldDecision, () => {});
    assert.equal(live('maya'), oldDraft.revisionId);
    await maya.reload();
    const revisions = host.db.prepare('SELECT count(*) AS count FROM extension_revisions');
    const beforeRejected = revisions.get().count;
    await maya.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(requests.invented);
    await button(maya, 'Send').click();
    await showRule(maya);
    await expect(maya.getByText('The proposal names a Personal project Daymark couldn’t verify.')).toBeVisible();
    await expect(button(maya, 'Check and preview')).toHaveCount(0);
    assert.equal(revisions.get().count, beforeRejected, 'An invented project ID cannot save a revision');
    await showConversation(maya);
    await maya.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill(requests.order);
    await button(maya, 'Send').click();
    await expect(maya.getByText(orderingLimit, { exact: true })).toBeVisible();
    assert.ok(!(await (await readApi(maya)).json()).versions.some(version => version.kind === 'proposal'));
    assert.equal(revisions.get().count, beforeRejected, 'An unsupported sort cannot save a substitute');
    const viewId = (await (await readApi(maya)).json()).extensionId;
    const viewStudio = `${host.origin}/api/shared-studio/PERSONAL:${viewId}`;
    const existingDiscussion = (await (await maya.request.get(viewStudio, { headers: await sessionHeaders(maya) })).json()).conversation;
    const box = maya.getByRole('textbox', { name: 'Message to Daymark assistant' });
    const statusRead = url => decodeURIComponent(url.href) === `${viewStudio}?discussion=${existingDiscussion.id}`;
    await maya.route(statusRead, async route => {
      const response = await route.fetch();
      const snapshot = await response.json();
      snapshot.conversation.confirmation = { status: 'UNKNOWN', revisionId: null, draftVersion: null, passed: null, eligible: null };
      await route.fulfill({ response, json: snapshot });
    }, { times: 1 });
    await maya.reload();
    await expect(button(maya, 'New discussion')).toBeDisabled();
    await expect(button(maya, 'History')).toBeDisabled();
    await expect(button(maya, 'Check saved work')).toBeVisible();
    await maya.reload();
    await expect(button(maya, 'New discussion')).toBeEnabled();
    await box.fill('Unsent text in the existing discussion');
    const beforeFresh = providerCalls.length;
    await button(maya, 'New discussion').click();
    await expect(box).toHaveValue('');
    assert.equal(providerCalls.length, beforeFresh);
    await maya.route(url => url.pathname.endsWith('/turn') && url.searchParams.get('discussion') === 'new', async route => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    }, { times: 1 });
    await box.fill(requests.tags);
    await button(maya, 'Send').click();
    await expect(button(maya, 'Check saved result')).toBeEnabled();
    await expect(button(maya, 'History')).toBeDisabled();
    await maya.reload();
    await button(maya, 'Check saved result').click();
    await expect(maya.getByText(requests.tags, { exact: true })).toBeVisible();
    assert.equal(providerCalls.length, beforeFresh + 1);
    const firstPayload = JSON.parse(providerCalls.at(-1).input.find(item => item.role === 'user').content);
    assert.deepEqual(firstPayload.transcript.messages, []);
    assert.equal(firstPayload.currentContext.unsavedProposal, undefined);
    assert.equal((await (await readApi(maya)).json()).extensionId, viewId);
    await button(maya, 'History').click();
    await maya.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: requests.invented }).click();
    await expect(maya.getByText(orderingLimit, { exact: true })).toBeVisible();
    await expect(box).toHaveCount(0);
    await expect(button(maya, 'Check and preview')).toHaveCount(0);
    await button(maya, 'Resume this discussion').click();
    await expect(box).toHaveValue('Unsent text in the existing discussion');
    await button(maya, 'History').click();
    await maya.getByRole('region', { name: 'Discussion history' }).getByRole('button').filter({ hasText: requests.tags }).click();
    await button(maya, 'Resume this discussion').click();
    const configuredCard = maya.locator('.studio-card').filter({ hasText: 'Proposed change to version' });
    await expect(configuredCard).toContainText(`${showingRuleChange} Before:`);
    await expect(configuredCard).toContainText('Now:');
    await showRule(maya);
    const configuredProposal = maya.getByRole('region', { name: 'Current proposal' });
    await expect(configuredProposal).toContainText(`${showingRuleChange} Before:`);
    await expect(configuredProposal.getByRole('region', { name: 'What changes in the examples' })).toContainText('No example shows the change.');
    const current = (await (await maya.request.get(viewStudio, { headers: await sessionHeaders(maya) })).json()).conversation;
    const lookup = host.db.prepare('SELECT view,state FROM authoring_conversations WHERE id=?');
    const setView = host.db.prepare('UPDATE authoring_conversations SET view=? WHERE id=?');
    const setMessage = host.db.prepare('UPDATE authoring_messages SET payload=? WHERE conversation_id=? AND message_id=?');
    const setState = host.db.prepare('UPDATE authoring_conversations SET state=? WHERE id=?');
    const { view: currentView, state: currentState } = lookup.get(current.id);
    const { payload } = host.db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND message_id=?')
      .get(current.id, current.offer.messageId);
    const savedView = JSON.parse(currentView);
    assert.equal(savedView.proposal.source.preparation, CONFIGURED_REVIEW_PACKET_PIN);
    assert.equal(digest(json(savedView.proposal)), current.offer.digest);
    const asDiscussion = command => `${viewStudio}/${command}?discussion=${current.id}`;
    const requestHeaders = await sessionHeaders(maya);
    const binding = await maya.request.post(asDiscussion('current-discussion'), { headers: requestHeaders, data: {} });
    assert.equal(binding.status(), 200);
    const { token } = await binding.json();
    const beforeStale = durable(), callsBeforeStale = providerCalls.length;
    try {
      for (const preparation of [
         EVALUATION_PACKET_PIN,
        SETTINGS_PACKET_PIN,
        'sha256:b8385b0288a8847c16ffd2c65222c510b0f650d76d20377ce273f57526723290',
        'sha256:d570d49e3f6909574f602a5f771d4989c68d354788ed154a751f8d6fc92565ac',
         CURRENT_EVALUATION_PACKET_PIN,
         'sha256:3d85a3e5061133cae7408f958561ad168e180674dcd7996f1e3a8d30868d48b1',
         SHARED_V8_PACKET_PIN,
      ]) {
        const proposal = { ...savedView.proposal, source: { ...savedView.proposal.source, preparation } };
        setView.run(JSON.stringify({ ...savedView, proposal }), current.id);
        setMessage.run(JSON.stringify({ ...JSON.parse(payload), offer: proposal }), current.id, current.offer.messageId);
        const offerDigest = digest(json(proposal)), expectedVersion = current.version;
        const confirmation = await maya.request.post(asDiscussion('confirm'), { headers: requestHeaders,
          data: { runId: current.runId, expectedVersion, offerDigest } });
        assert.equal(confirmation.status(), 409);
        const recovered = await maya.request.post(asDiscussion('prepare-again'), { headers: requestHeaders,
          data: { discussionId: current.id, messageId: current.offer.messageId, expectedVersion, offerDigest, token } });
        assert.equal(recovered.status(), 409, 'Replacing a stored offer without updating its pointer is rejected');
        const state = JSON.parse(currentState);
        assert.equal(state.suggestions.current.messageId, current.offer.messageId);
        state.suggestions.current.digest = offerDigest;
        setState.run(JSON.stringify(state), current.id);
        const unsupported = await maya.request.post(asDiscussion('prepare-again'), { headers: requestHeaders,
          data: { discussionId: current.id, messageId: current.offer.messageId, expectedVersion, offerDigest, token } });
        assert.equal(unsupported.status(), 422, 'An exact historical offer still needs an admissible packet');
        setState.run(currentState, current.id);
      }
    } finally {
      setView.run(currentView, current.id);
      setState.run(currentState, current.id);
      setMessage.run(payload, current.id, current.offer.messageId);
    }
    assert.deepEqual(durable(), beforeStale);
    assert.equal(providerCalls.length, callsBeforeStale);
     await maya.getByText('Save a draft first', { exact: true }).click();
     await button(maya, 'Save draft and check').press('Enter');
    const original = await preview(maya, 'Showing 4 of your 6 tasks.', 'Missing tags (2)', 'maya-checked-draft.png');
    const configComparison = await readApi(maya, `/compare/${oldDraft.revisionId}/${original}`);
    assert.equal(configComparison.status(), 200);
    const { counts: configCounts } = await configComparison.json();
    assert.deepEqual([configCounts.newlyVisible, configCounts.newlyHidden, configCounts.unchanged], [0, 0, 6]);
    await readLive(maya, oldDraft.revisionId, 'Showing 4 of your 6 tasks.', 'Missing tags (2)');
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);
    await activate(maya, 'maya', original, oldDraft.revisionId);
    const leo = await begin(phone, 'Leo');
    const leoViewId = (await (await readApi(leo)).json()).extensionId;
    const foreignDiscussion = await leo.request.get(`${host.origin}/api/shared-studio/PERSONAL:${leoViewId}?discussion=${existingDiscussion.id}`, {
      headers: await sessionHeaders(leo),
    });
    assert.equal(foreignDiscussion.status(), 404);
    const headers = await sessionHeaders(leo);
    const otherItem = await leo.request.post(`${host.origin}/api/shared-studio/new-personal`, {
      headers, data: { operationId: randomUUID() },
    });
    const otherStudio = `${host.origin}/api/shared-studio/PERSONAL:${(await otherItem.json()).extensionId}`;
    assert.equal((await leo.request.get(`${otherStudio}/discussions`, { headers })).status(), 400);
    assert.equal((await leo.request.get(`${otherStudio}?discussion=new`, { headers })).status(), 400);
    await unableToVerify(leo, 'leo');
    const oldCopy = 'Daymark couldn’t prepare a proposal. Nothing was saved. Ask the assistant to try again before confirming.';
    const updateCopy = host.db.prepare(`UPDATE authoring_messages SET payload=json_set(payload,'$.text',?)
      WHERE owner_id='leo' AND json_type(payload,'$.failedRequestId')='text'`);
    assert.equal(updateCopy.run(oldCopy).changes, 1);
    await leo.reload();
    await expect(leo.getByLabel('Studio conversation')).toContainText('No draft was saved by this request.');
    await expect(leo.getByLabel('Studio conversation')).not.toContainText('try again before confirming');
    const previewReads = [];
    const previewRoute = `**/api/personal-review/${leoViewId}/revisions/*`;
    const trackPreview = route => { previewReads.push(route.request().url()); return route.continue(); };
    await leo.route(previewRoute, trackPreview);
    await send(leo, requests.priority);
    await leo.unroute(previewRoute, trackPreview);
    assert.equal(JSON.parse(rejectionState('leo').state).preparationRejections, undefined);
    const different = await preview(leo, 'Showing 5 of your 6 tasks.', 'High priority (1)', 'leo-checked-draft.png');
    assert.deepEqual(previewReads.map(url => new URL(url).pathname), [`/api/personal-review/${leoViewId}/revisions/${different}`]);
    await showConversation(leo);
    const leoComposer = leo.getByRole('textbox', { name: 'Message to Daymark assistant' });
    await leoComposer.fill('Keep this unsent while reading the checked draft.');
    await showRule(leo);
    const beforePreviewReload = durable(), beforePreviewCalls = providerCalls.length;
    await leo.route(previewRoute, route => {
      assert.equal(new URL(route.request().url()).pathname, `/api/personal-review/${leoViewId}/revisions/${different}`);
      return route.fulfill({ status: 503, json: { message: 'Review unavailable.' } });
    }, { times: 1 });
    await leo.reload();
    await showRule(leo);
    await expect(results(leo)).toContainText('Review unavailable.');
    await results(leo).getByRole('button', { name: 'Retry review' }).tap();
    await expect(results(leo).getByRole('status')).toHaveText('Showing 5 of your 6 tasks.');
    await showConversation(leo);
    await expect(leoComposer).toHaveValue('Keep this unsent while reading the checked draft.');
    await leoComposer.clear();
    await showRule(leo);
    assert.deepEqual(durable(), beforePreviewReload);
    assert.equal(providerCalls.length, beforePreviewCalls);
    await activate(leo, 'leo', different);

    await ask(maya, requests.explanation);
    const revisionCard = maya.locator('.studio-card').filter({ hasText: 'Proposed change to version' });
    await expect(revisionCard).toContainText('Expected reason changes from “Tagged and dated” to “Has both a tag and a due date”.', { timeout: 45000 });
    await button(revisionCard, 'Review').click();
    const changes = maya.getByRole('region', { name: 'What changes in the examples', exact: true });
    await expect(changes).toContainText('Tagged and dated');
    await expect(changes).toContainText('Has both a tag and a due date');
    assert.equal(live('maya'), original);
    await send(maya, requests.due);
    const revised = await preview(maya, 'Showing 4 of your 6 tasks.', 'Missing due date (2)', 'maya-due-first-draft.png');
    assert.notEqual(revised, original);
    assert.equal((await readApi(leo, `/revisions/${revised}`)).status(), 404);
    await readLive(maya, original, 'Showing 4 of your 6 tasks.', 'Missing tags (2)');
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);
    await activate(maya, 'maya', revised, original);
    assert.equal((await readApi(maya, `/revisions/${original}`)).status(), 404);
    await readLive(maya, revised, 'Showing 4 of your 6 tasks.', 'Missing due date (2)');
    await expect(review(maya).getByText('Send proposal', { exact: true })).toHaveCount(1);
    await expect(review(maya).getByRole('heading', { name: 'Missing tags (1)' })).toBeVisible();
    await maya.reload();
    await maya.setViewportSize({ width: 683, height: 384 });
    await readLive(maya, revised, 'Showing 4 of your 6 tasks.', 'Missing due date (2)');
    await maya.screenshot({ path: info.outputPath('maya-live-short.png') });
    await readLive(leo, different, 'Showing 5 of your 6 tasks.', 'High priority (1)');
    await expect(review(leo).getByText('Someday project task', { exact: true })).toBeVisible();
    for (const [actor, text] of [['maya', requests.tags], ['leo', requests.priority]]) {
      const payload = providerCalls.map(request => JSON.parse(request.input.find(item => item.role === 'user').content))
        .find(input => input.currentUserMessage === text);
      assert.deepEqual(payload.currentContext.projectReferences.matched, [{ name: 'Someday', projectId: seeded[actor].someday }]);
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
    await send(maya, requests.labels, true);
    const saved = maya.getByRole('region', { name: 'Saved draft' });
    await expect(saved.getByRole('region', { name: 'Review sections' })).toContainText('Missing tags');
    await expect(saved.getByRole('region', { name: 'What it does' })).toContainText('Missing tags');
    await expect(saved.getByRole('region', { name: 'What it does' })).not.toContainText('Missing tags (“due”)');
    await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Missing tags');
    await expect(saved.getByRole('region', { name: 'Examples in short' })).not.toContainText('Missing tags (due)');
    await saved.getByText('Technical details', { exact: true }).click();
    await expect(saved.getByRole('region', { name: 'Review sections' }).last()).toContainText('Missing tags (due)');
    await saved.getByText('Every value in the examples', { exact: true }).click();
    const overlap = saved.getByRole('region', { name: 'Both', exact: true });
    await expect(overlap.getByText('Expected', { exact: true })).toBeVisible();
    await expect(overlap.getByText('Observed', { exact: true })).toBeVisible();
    await expect(overlap.getByText('Missing tags (due)', { exact: true })).toHaveCount(2);
    assert.equal(live('maya'), revised);
    assert.deepEqual(durable().slice(0, 4), nativeBefore.slice(0, 4));
    await unableToVerify(maya, 'maya');
    await showRule(maya);

     await button(maya, 'Tasks').click();
     await button(maya, 'Task view').click();
     await review(maya).locator('.task-view-more > summary').click();
     await button(maya, 'Compare Live and Draft').click();
    const comparison = maya.getByRole('region', { name: 'Live and Draft comparison' });
    await expect(comparison.getByRole('status')).toContainText('0 changed section · 0 changed order');
    const renamedSection = comparison.getByRole('listitem').filter({ hasText: 'Send proposal' });
    await expect(renamedSection).toContainText('Section name changed');
    await expect(renamedSection).toContainText('Live: Missing due date: No due date · Draft: Missing tags: No due date');
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);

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
    const readEvidence = () => host.db.prepare("SELECT * FROM extension_evidence WHERE owner_id='maya' ORDER BY rowid").all();
    const savedEvidence = readEvidence(), requestsBeforeProjectChanges = providerCalls.length;
    const beforeRename = await readStudio();
    assert.ok(beforeRename.token);
    await expect(saved.getByText('Excluded projects: Someday', { exact: true })).toBeVisible();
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
    assert.deepEqual(liveBehavior.settings.excludedProjects, ['Now']);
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
    assert.deepEqual(duplicate.behavior.miniApp.settings.excludedProjects, [disambiguated]);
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
    await button(maya, 'Tasks').click();
    await button(maya, 'Task view').click();
    await expect(review(maya).getByLabel('Review version')).toHaveValue(revised);
    await expect(review(maya).getByRole('status')).toHaveText('Review unavailable.');
     assert.equal((await readApi(maya, `/revisions/${revised}`)).status(), 503);
     await review(maya).locator('.task-view-more > summary').click();
     await button(maya, 'Edit view settings').click();
    const editor = maya.getByRole('region', { name: 'Task view settings' });
    await expect(editor.getByRole('checkbox', { name: 'Now (deleted)', exact: true })).toBeChecked();
    await expect(editor).toContainText('Editing Live v3.');
    await button(editor, 'Close settings').click();
    await review(maya).getByRole('button', { name: 'Edit in Studio' }).click();
    await showRule(maya);
    await expect(saved.getByText('Excluded projects: Now (deleted)', { exact: true })).toBeVisible();
    await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('Now (deleted)');
    await expect(saved.getByText('A Personal project referenced by this draft is deleted or unavailable.', { exact: false })).toBeVisible();
    for (const name of ['Approve', 'Use this view', 'Check this version again'])
      await expect(button(maya, name)).toHaveCount(0);

    const beforeCollection = durable();
    await button(maya, 'Customizations').click();
    const card = maya.getByRole('article', { name: 'Weekly review', exact: true });
    await expect(card.getByText('In use · Draft unavailable', { exact: true })).toBeVisible();
    await expect(card.getByText('Approved changes ready to turn on', { exact: false })).toHaveCount(0);
    await expect(card.getByText('A Personal project referenced by this draft is deleted or unavailable.', { exact: false })).toBeVisible();
     const rules = card.getByRole('heading', { name: 'What’s in use', exact: true }).locator('..');
     await expect(rules.getByRole('region', { name: 'Review sections' }).getByRole('listitem')).toHaveText(['Missing tags', 'Missing due date', 'Ready']);
     await expect(rules.locator('dt').filter({ hasText: /^(reason|section)$/ })).toHaveCount(0);
     await expect(rules).not.toContainText('Someday');
     const waitingDraft = card.getByRole('heading', { name: 'Saved draft', exact: true }).locator('..');
     await expect(waitingDraft).toContainText('A saved change is waiting.');
     await expect(waitingDraft.getByRole('region', { name: 'Review sections' })).toHaveCount(0);
    assert.deepEqual(durable(), beforeCollection);
    assert.equal(live('maya'), revised);
    assert.equal(live('leo'), different);
    assert.equal(providerCalls.length, requestsBeforeProjectChanges);
    await review(leo).getByRole('button', { name: 'Edit in Studio' }).click();
    const beforeVisibilityChanges = durable(), beforeVisibilityEvidence = readEvidence();
     await ask(leo, requests.show);
     const firstCard = leo.locator('.studio-card').filter({ hasText: 'Proposed change to version' });
     await expect(firstCard).toContainText('was expected to be hidden, now expected in High priority.', { timeout: 45000 });
     const offerRow = () => host.db.prepare(`SELECT view, version, status FROM authoring_conversations WHERE owner_id='leo'
       AND json_extract(state, '$.targetKey') LIKE 'PERSONAL:%' ORDER BY updated_at DESC LIMIT 1`).get();
     const earlierOffer = JSON.parse(offerRow().view).proposal;
       await expect(leo.getByText('Editing: this suggestion.', { exact: true })).toBeVisible();
     await ask(leo, waitingQuestion);
     await expect(leo.getByText('The proposal is not in use.', { exact: true })).toBeVisible();
     assert.deepEqual(JSON.parse(offerRow().view).proposal, earlierOffer);
     await leoComposer.fill(requests.hide);
     const beforeChoice = providerCalls.length;
      await expect(leoComposer).toHaveValue(requests.hide);
     assert.equal(providerCalls.length, beforeChoice);
     await button(leo, 'Send').click();
     const hidden = 'was expected in High priority, now expected to be hidden.';
     const updated = leo.locator('.studio-card').filter({ hasText: /Updated proposal compared with Live v\d+/ });
     await expect(updated).toContainText(showingRuleChange, { timeout: 45000 });
     await expect(updated).toContainText(hidden);
     const editRequest = JSON.parse(providerCalls.at(-1).input.find(item => item.role === 'user').content);
     assert.deepEqual(editRequest.currentContext.editSource.programs, earlierOffer.source.programs);
     assert.deepEqual(editRequest.currentContext.editSource.cases, earlierOffer.source.cases);
     for (const width of [1440, 390]) {
       await leo.setViewportSize({ width, height: width === 390 ? 844 : 900 });
       await showConversation(leo);
       await expect(updated).toContainText(hidden);
       await button(updated, 'Review').click();
       await expect(leo.getByRole('region', { name: 'Current proposal' })).toContainText('Based on the earlier proposal.');
       const liveComparison = leo.getByRole('region', { name: 'Comparison with Live', exact: true });
       await expect(liveComparison.getByRole('region', { name: 'What changes in the examples' })).toContainText(hidden);
       await expect(button(leo, 'Check and preview')).toBeEnabled();
     }
     assert.deepEqual(durable(), beforeVisibilityChanges);
     const beforeRejectedEdit = offerRow();
     const checkedProposal = JSON.parse(beforeRejectedEdit.view).proposal;
     await ask(leo, requests.hideWithChangedInputs, true);
     await expect.poll(() => {
       const { version, status } = offerRow();
       return { version, status };
     }, { timeout: 45000 }).toEqual({ version: beforeRejectedEdit.version + 1, status: 'AWAITING_USER' });
     await expect(leo.getByLabel('Studio conversation')).toContainText('No draft was saved by this request.', { timeout: 45000 });
     assert.deepEqual(JSON.parse(offerRow().view).proposal, checkedProposal, 'Editing away the original example inputs retains the verified suggestion');
     assert.deepEqual(durable(), beforeVisibilityChanges);

     await ask(leo, requests.reverseSections, true);
    const orderChange = 'Section order changes. Before: High priority, Other open. Now: Other open, High priority.';
    await expect(leo.locator('.studio-card').filter({ hasText: orderChange })).toBeVisible({ timeout: 45000 });
    await showRule(leo);
    const reordered = leo.getByRole('region', { name: 'Current proposal' });
    await expect(reordered).toContainText(orderChange);
    await expect(reordered).not.toContainText('The rule reads the same as before.');
    await expect(reordered.getByRole('region', { name: 'Review sections' }).getByRole('listitem')).toHaveText(['Other open', 'High priority']);
    assert.deepEqual(durable(), beforeVisibilityChanges);
     assert.deepEqual(readEvidence(), beforeVisibilityEvidence);

    assert.deepEqual(readEvidence(), savedEvidence);

    // Restore the synthetic fixture project, then make a settings-only successor
    // to the same rule used by both sides of the comparison.
    host.db.prepare("UPDATE projects SET deleted_at=NULL WHERE id=? AND owner_id='maya'").run(originalProject);
    const readSettings = async page => {
      const response = await readApi(page, '/settings');
      assert.equal(response.status(), 200, await response.text());
      return response.json();
    };
    assert.equal(await readSettings(leo), null);
    const postReview = async (command, data) => maya.request.post(`${host.origin}/api/personal-review/${viewId}/${command}`, {
      headers: await sessionHeaders(maya), data,
    });
    const checked = await readStudio();
    assert.equal(await decide('activate', checked.token), 200);
    const beforeEdit = await readSettings(maya);
    assert.deepEqual(beforeEdit.excludedProjects, [originalProject]);
    const liveId = live('maya');
    assert.equal(liveId, beforeEdit.revisionId);
    const weeklyBinding = () => host.db.prepare('SELECT * FROM personal_review_selections WHERE owner_id=? AND extension_id=?').get('maya', viewId);
    const weeklyBefore = weeklyBinding();
    // Recreate the pre-migration selection layout on this disposable database before adding the second view.
    const database = join(directory, 'app.sqlite');
    await host.close();
    const v26 = new DatabaseSync(database);
    try {
      v26.exec('BEGIN IMMEDIATE');
      removeTaskImpactSchema(v26);
      v26.exec(`INSERT INTO extension_selections(owner_id,hook_id,revision_id,generation,binding_pins)
          SELECT owner_id,'PersonalReview',revision_id,generation,binding_pins FROM personal_review_selections;
        DROP TABLE personal_review_selections; PRAGMA user_version=26; COMMIT`);
    } finally { v26.close(); }
    host = await start({ directory, port, authoring });
    assert.deepEqual(weeklyBinding(), weeklyBefore);
    for (const [page, name] of [[maya, 'Maya'], [leo, 'Leo']]) {
      await page.goto(host.origin);
      await page.getByRole('button', { name: new RegExp(`^Continue as ${name}\\b`) }).click();
      await expect(button(page, 'Tasks')).toBeVisible();
    }
     await button(maya, 'Tasks').click();
     await button(maya, 'Task view').click();
      await maya.getByText('New task view', { exact: true }).click();
    await maya.getByLabel('View name').fill('High priority');
    await button(maya, 'Create task view').click();
    await expect(studio(maya).getByRole('heading', { name: 'Customization Studio: High priority' })).toBeVisible();
    await send(maya, requests.priority, false, 'High priority');
    const { extensionId: highId, versions: highVersions } = await (await readApi(maya, '', 'High priority')).json();
    const highDraft = highVersions.find(item => item.kind === 'draft').id;
    const highStudio = `${host.origin}/api/shared-studio/PERSONAL:${highId}`;
    const highState = async () => (await (await maya.request.get(highStudio, { headers: await sessionHeaders(maya) })).json()).review;
    const highToken = (await highState()).token;
    assert.equal(await decide('approve', highToken), 409);
    await button(maya, 'Approve').click();
    await expect(button(maya, 'Approved')).toBeDisabled();
    assert.equal(live('maya', 'High priority'), null);
    assert.deepEqual(weeklyBinding(), weeklyBefore);
    const activeToken = (await highState()).token;
    assert.equal(await decide('activate', activeToken), 409);
    await button(maya, 'Use this view').click();
    await expect.poll(() => live('maya', 'High priority')).toBe(highDraft);
    assert.deepEqual(weeklyBinding(), weeklyBefore);
    const readHighBinding = () => host.db.prepare('SELECT * FROM personal_review_selections WHERE owner_id=? AND extension_id=?').get('maya', highId);
    const highLive = readHighBinding();
    const { approvedEvidenceId } = JSON.parse(highLive.binding_pins);
    for (const passed of [0, 1]) {
      const later = randomUUID();
      host.db.prepare(`INSERT INTO extension_evidence
        SELECT ?,owner_id,revision_id,identity,suite_identity,payload,? FROM extension_evidence WHERE id=?`).run(later, passed, approvedEvidenceId);
      try {
        const projection = await readApi(maya, `/revisions/${highDraft}`, 'High priority');
        assert.equal(projection.status(), 200);
        const current = await highState();
        assert.deepEqual([current.on, current.eligible, current.approved, current.token], [true, true, true, null]);
        assert.equal(current.recheckToken, undefined);
        assert.deepEqual(readHighBinding(), highLive);
        assert.equal(host.db.prepare('SELECT evidence_id FROM extension_approvals WHERE revision_id=?').get(highDraft).evidence_id, approvedEvidenceId);
      } finally { host.db.prepare('DELETE FROM extension_evidence WHERE id=?').run(later); }
    }
    const siblings = () => {
      const read = table => host.db.prepare(`SELECT * FROM ${table} WHERE owner_id='maya' AND revision_id IN
        (SELECT revision_id FROM extension_revision_links WHERE owner_id='maya' AND extension_id=?) ORDER BY rowid`).all(highId);
      return [host.db.prepare("SELECT * FROM extensions WHERE owner_id='maya' AND id=?").get(highId),
        host.db.prepare("SELECT * FROM personal_review_selections WHERE owner_id='maya' AND extension_id=?").get(highId),
        ...['extension_revision_links', 'extension_history', 'extension_approvals', 'extension_evidence', 'extension_authored'].map(read)];
    };
    const highSaved = siblings(), callsAfterAuthoring = providerCalls.length;
    const picker = page => review(page).getByRole('combobox', { name: 'Task view', exact: true });
    const openWeekly = async page => {
      await button(page, 'Task view').click();
      await picker(page).selectOption({ label: 'Weekly review' });
      await expect(review(page).getByLabel('Review version')).toHaveValue(liveId);
    };
    const { revisionId, draftVersion, generation } = beforeEdit;
    const input = { revisionId, draftVersion, generation, excludedProjects: [] };
    const highPath = command => `${host.origin}/api/personal-review/${highId}/${command}`;
    const postHigh = async (command, data) => maya.request.post(highPath(command), { headers: await sessionHeaders(maya), data });
    const durableBeforeSettings = durable();
    assert.equal((await postHigh('settings', input)).status(), 409);
    assert.equal((await readApi(maya, `/revisions/${highDraft}`)).status(), 404);
    assert.equal((await readApi(leo, `/revisions/${highDraft}`)).status(), 404);
    assert.equal((await postReview('settings', { ...input, excludedProjects: [seeded.leo.someday] })).status(), 409);
     await button(maya, 'Tasks').click();
     await openWeekly(maya);
     await review(maya).locator('.task-view-more > summary').click();
     await button(maya, 'Edit view settings').click();
    await expect(editor).toContainText(`Editing Live v${draftVersion}.`);
    await expect(editor.getByRole('checkbox', { name: /^now \(project ID / })).toBeVisible();
    const countRevisions = () => host.db.prepare('SELECT count(*) AS count FROM extension_revisions').get().count;
    const revisionsBeforeSettings = countRevisions();
    const evidenceBeforeSettings = readEvidence();
    await editor.getByRole('checkbox', { name: disambiguated, exact: true }).uncheck();
    await button(maya, 'Check settings').click();
     await expect(maya.getByText('Decide where each affected example belongs.', { exact: false })).toBeVisible();
    assert.equal((await postReview('settings', { ...input, expectations: [] })).status(), 409);
     await expect(button(maya, 'Check example')).toBeDisabled();
     const conflict = editor.getByRole('group', { name: 'Example 1 of 1', exact: true });
    await expect(conflict).toContainText(`${disambiguated} · open · normal priority · No due date · No tags`);
    await expect(conflict).toContainText('Previously expected: Hidden');
     const where = conflict.getByLabel('Where should this task appear?');
     const reason = conflict.getByLabel('What reason should appear beside it?');
     await expect(where).toHaveValue('');
     await expect(reason).toHaveCount(0);
    await expect(editor.getByRole('group', { name: 'Excluded', exact: true })).toHaveCount(0);
    assert.equal(countRevisions(), revisionsBeforeSettings);
    assert.deepEqual(readEvidence(), evidenceBeforeSettings);
     await where.selectOption({ label: 'Missing tags' });
     await expect(reason).toHaveValue('');
     await expect(button(maya, 'Check example')).toBeDisabled();
     await reason.fill('No due date');
     await button(maya, 'Check example').click();
     await button(maya, 'Save for later').click();
    await expect(editor).toHaveCount(0);
    await button(maya, 'Compare Live and Draft').click();
    await expect(comparison.getByRole('status')).toContainText('1 newly shown');
    await expect(comparison.getByRole('status')).toContainText('0 changed order');
    await expect(comparison.getByText('Someday project task', { exact: true })).toBeVisible();
    const settingsDraft = await readSettings(maya);
    assert.deepEqual(settingsDraft.excludedProjects, []);
    assert.notEqual(settingsDraft.revisionId, liveId);
    const artifact = id => host.db.prepare("SELECT artifact FROM extension_authored WHERE owner_id='maya' AND revision_id=?").get(id).artifact;
    assert.deepEqual(artifact(settingsDraft.revisionId), artifact(liveId));
    const comparisonPath = `/compare/${liveId}/${settingsDraft.revisionId}`;
    assert.equal((await readApi(leo, comparisonPath)).status(), 404);
    assert.equal((await readApi(maya, comparisonPath, 'High priority')).status(), 404);
    assert.equal((await readApi(maya, `/compare/${liveId}/${highDraft}`)).status(), 404);
    assert.equal((await postReview('settings', { ...input, expectations: [] })).status(), 409);
    assert.deepEqual(durable(), durableBeforeSettings);
    const candidate = await readStudio();
    assert.equal(await decide('approve', candidate.token), 200);
    assert.equal(live('maya'), liveId);
    const approved = await readStudio();
    assert.equal(await decide('activate', approved.token), 200);
    assert.equal(live('maya'), settingsDraft.revisionId);
    assert.deepEqual(siblings(), highSaved);

    await host.close();
    let blockedProviderCalls = 0;
    host = await start({ directory, port, authoring: { ...authoring, async fetchImpl() {
      blockedProviderCalls++; throw new Error('The provider is unavailable after authoring.');
    } } });
    await maya.goto(host.origin);
    await maya.getByRole('button', { name: /^Continue as Maya\b/ }).click();
    await expect(button(maya, 'Tasks')).toBeVisible();
    const afterRestart = await readSettings(maya);
    assert.deepEqual(afterRestart.excludedProjects, []);
    assert.equal(afterRestart.restore.revisionId, liveId);
    await button(maya, 'Task view').click();
    const beforeSwitch = durable(), historyBeforeSwitch = host.db.prepare('SELECT * FROM extension_history ORDER BY rowid').all();
    for (const [name, expected] of [['High priority', highDraft], ['Weekly review', settingsDraft.revisionId]]) {
      await picker(maya).selectOption({ label: name });
      await expect(review(maya).getByLabel('Review version')).toHaveValue(expected);
      await expect(review(maya).getByRole('status')).toContainText('Showing');
    }
    const firstHighRead = Promise.withResolvers(), late = Promise.withResolvers(), lateSettled = Promise.withResolvers();
    const highResultPath = `/api/personal-review/${highId}/revisions/${highDraft}`;
    await maya.route(url => url.pathname === highResultPath, async route => {
      firstHighRead.resolve();
      await late.promise;
      await route.fulfill({ json: { scanned: 0, shown: 0, hidden: 0, failed: 0, truncated: false, sections: [] } }).catch(() => {});
      lateSettled.resolve();
    }, { times: 1 });
    try {
      await picker(maya).selectOption({ label: 'High priority' });
      await firstHighRead.promise;
      await picker(maya).selectOption({ label: 'Weekly review' });
      await expect(review(maya).getByLabel('Review version')).toHaveValue(settingsDraft.revisionId);
      await picker(maya).selectOption({ label: 'High priority' });
      await expect(review(maya).getByRole('heading', { name: 'High priority (1)' })).toBeVisible();
      late.resolve();
      await lateSettled.promise;
      await expect(picker(maya)).toHaveValue(highId);
      await expect(review(maya).getByRole('heading', { name: 'High priority (1)' })).toBeVisible();
      await picker(maya).selectOption({ label: 'Weekly review' });
      await expect(review(maya).getByLabel('Review version')).toHaveValue(settingsDraft.revisionId);
    } finally { late.resolve(); }
    const mobileMaya = await phone.newPage();
    await mobileMaya.goto(host.origin);
    await mobileMaya.getByRole('button', { name: /^Continue as Maya\b/ }).click();
    await button(mobileMaya, 'Task view').tap();
    await picker(mobileMaya).selectOption({ label: 'High priority' });
    await expect(review(mobileMaya).getByLabel('Review version')).toHaveValue(highDraft);
    await mobileMaya.reload();
    await button(mobileMaya, 'Task view').tap();
    await expect(picker(mobileMaya)).toHaveValue(highId);
    await expect(review(mobileMaya).getByLabel('Review version')).toHaveValue(highDraft);
    await expect(review(mobileMaya).getByRole('status')).toContainText('Showing');
    await mobileMaya.evaluate(() => localStorage.setItem('daymark-task-view:maya', 'unknown-view'));
    await mobileMaya.reload();
    await button(mobileMaya, 'Task view').tap();
    await expect(picker(mobileMaya)).toHaveValue(viewId);
    assert.deepEqual(durable(), beforeSwitch);
    assert.deepEqual(host.db.prepare('SELECT * FROM extension_history ORDER BY rowid').all(), historyBeforeSwitch);
    assert.equal((await postHigh('restore', { revisionId: liveId, draftVersion: 1, generation: 1 })).status(), 404);
      await review(maya).locator('.task-view-more > summary').click();
      await button(maya, `Restore previous view · v${afterRestart.restore.version}`).click();
     await expect(review(maya).getByRole('region', { name: 'Restore an earlier view' })).toContainText(`Excluded projects: ${disambiguated}`);
    await button(maya, 'Restore this view').click();
    await expect.poll(() => live('maya')).toBe(liveId);
    await expect(editor).toHaveCount(0);
    await expect(review(maya).getByLabel('Review version')).toHaveValue(liveId);
     await review(maya).getByRole('combobox', { name: 'Review version' }).selectOption(settingsDraft.revisionId);
     await button(maya, 'Edit view settings').click();
    await expect(editor).toHaveCount(1);
    await expect(editor).toContainText(`Editing Draft v${afterRestart.draftVersion}.`);
    await expect(editor).toContainText(`Excluded projects in Draft v${afterRestart.draftVersion}: None`);
    const restored = await (await readApi(maya, `/revisions/${liveId}`)).json();
    assert.equal(restored.sections.flatMap(section => section.tasks).some(task => task.title === 'Someday project task'), false);
    const base = await readSettings(maya);
    const beforeCoverage = readEvidence().length;
    await editor.getByRole('checkbox', { name: 'Someday', exact: true }).check();
    await button(maya, 'Check settings').click();
     await expect(editor.getByText('Unsaved preview · Checks passed')).toBeVisible();
    assert.equal(readEvidence().length, beforeCoverage, 'Checking saves no proof or new revision');
     const concurrent = Promise.withResolvers();
     await maya.route(url => url.pathname === `/api/personal-review/${viewId}/settings-save`, async route => {
       const [left, right] = await Promise.all([route.fetch(), route.fetch()]);
      concurrent.resolve(await Promise.all([left, right].map(async response => ({
        status: response.status(), receipt: await response.json(),
      }))));
      await route.fulfill({ response: left.ok() ? left : right });
    }, { times: 1 });
     await button(maya, 'Save for later').click();
    await expect(editor).toHaveCount(0);
    const [left, right] = await concurrent.promise;
    assert.equal(left.status, 200, JSON.stringify(left.receipt));
    assert.equal(right.status, 200, JSON.stringify(right.receipt));
    assert.deepEqual(left.receipt, right.receipt, 'The same operation reads back the same saved revision');
    const addedExclusion = await readSettings(maya);
    assert.equal(addedExclusion.revisionId, left.receipt.revisionId);
    assert.deepEqual(addedExclusion.excludedProjects, [replacement.id]);
    assert.deepEqual(artifact(addedExclusion.revisionId), artifact(liveId));
    const storedCoverage = JSON.parse(host.db.prepare("SELECT suite FROM extension_authored WHERE owner_id='maya' AND revision_id=?").get(addedExclusion.revisionId).suite);
    assert.deepEqual(storedCoverage.cases.at(-1).actions.map(({ args }) => args.projectId), [replacement.id]);
    assert.deepEqual(storedCoverage.cases.at(-1).expected[0].facts, { visible: false, sectionId: '', reason: '' });
    const check = JSON.parse(readEvidence().at(-1).payload);
    assert.equal(check.passed, true);
    assert.match(check.cases.at(-1).invocations[0].configDigest, /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(base.revisionId, addedExclusion.revisionId);
    assert.equal(live('maya'), liveId);
    assert.equal((await postReview('restore', { revisionId: settingsDraft.revisionId, draftVersion: afterRestart.draftVersion, generation: afterRestart.generation })).status(), 409);
    assert.deepEqual(siblings(), highSaved);
    assert.equal(providerCalls.length, callsAfterAuthoring);
    assert.equal(blockedProviderCalls, 0);
    const savedReviewRows = () => ['extensions', 'extension_revisions', 'extension_authored', 'personal_review_selections',
      'extension_history', 'extension_approvals', 'extension_evidence'].map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const afterEdit = savedReviewRows();
    const off = { config: readAuthoringConfig({}), fetchImpl() {
      blockedProviderCalls++; throw new Error('The provider is disabled.');
    } };
    await host.close();
    host = await start({ directory, port, authoring: off });
    const call = await login(host.app, 'maya', host.origin);
    for (const [id, liveRevision] of [[viewId, liveId], [highId, highDraft]]) {
      const root = `/api/personal-review/${id}`;
      const listing = await call(root);
      assert.equal(listing.statusCode, 200);
      assert.equal(listing.json().versions.find(item => item.kind === 'live').id, liveRevision);
      assert.equal((await call(`${root}/revisions/${liveRevision}`)).statusCode, 200);
    }
    assert.equal((await call(`/api/personal-review/${viewId}/settings`)).json().revisionId, addedExclusion.revisionId);
    assert.deepEqual(savedReviewRows(), afterEdit);
    await host.close();
    host = await start({ directory, port, authoring: { ...authoring, fetchImpl: off.fetchImpl } });
    const forward = await login(host.app, 'maya', host.origin);
    assert.equal((await forward(`/api/personal-review/${viewId}/revisions/${liveId}`)).statusCode, 200);
    assert.equal((await forward(`/api/personal-review/${highId}/revisions/${highDraft}`)).statusCode, 200);
    assert.deepEqual(savedReviewRows(), afterEdit);
    assert.deepEqual(new Set(host.app.semanticsInUse().filter(row => row.use === 'ON' && [viewId, highId].includes(row.subject))
      .map(row => row.revisionId)), new Set([liveId, highDraft]));
    const between = host.db.prepare('SELECT created_at+1 AS at FROM extensions WHERE id=?').get(viewId).at;
    const filler = host.db.prepare("INSERT INTO extensions(id,owner_id,name,created_at,draft_version) VALUES (?,'maya','Saved customization',?,0)");
    for (let index = 0; index < 20; index++) filler.run(randomUUID(), between);
    const first = await forward('/api/extensions');
    assert.equal(first.statusCode, 200);
    const firstPage = first.json();
    assert.equal(firstPage.items.find(item => item.extension.id === highId).reviewSelection.revision.id, highDraft);
    assert.ok(firstPage.next);
    const earlierPage = (await forward(`/api/extensions?before=${encodeURIComponent(firstPage.next)}`)).json();
    assert.equal(earlierPage.items.find(item => item.extension.id === viewId).reviewSelection.revision.id, liveId);
    assert.equal(blockedProviderCalls, 0);
  } finally {
    await desktop.close();
    await phone.close();
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
