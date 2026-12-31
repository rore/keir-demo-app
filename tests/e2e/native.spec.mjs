import { test as base, expect } from '@playwright/test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { start } from '../../src/server.mjs';
import { taskService } from '../../src/data.mjs';
import { openWorkspaceTool, switchPerson } from '../fixtures/workspace-ui.mjs';

async function freePort() {
  const reservation = createServer();
  await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}
const test = base.extend({
  demo: async ({}, use) => {
    const directory = mkdtempSync(join(tmpdir(), 'keir-browser-'));
    const port = await freePort();
    let server = await start({ directory, port });
    try { await use({ origin: server.origin, get db() { return server.db; }, restart: async (options = {}) => {
      await server.close();
      server = await start({ ...options, directory, port });
    } }); }
    finally { await server.close(); rmSync(directory, { recursive: true, force: true }); }
  },
});
test.use({ timezoneId: 'America/New_York' });
const pictures = resolve('build/screens');
async function screenshot(page, name) { mkdirSync(pictures, { recursive: true }); await page.screenshot({ path: join(pictures, `${name}.png`), fullPage: true }); }
async function signIn(page, name) {
  await page.getByRole('button', { name: `Continue as ${name}` }).click();
  await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', name.toLowerCase());
  await expect(page.getByRole('status').filter({ hasText: 'Gathering your tasks' })).toHaveCount(0);
}
async function newProject(page, name, mobile = false) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByLabel('New project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}

const searchRequest = /\/api\/projects\/[^/]+\/tasks\/search(?:\?|$)/;
const searchHeading = page => page.getByRole('heading', { name: 'Search results', exact: true });
const taskButton = (page, name) => page.getByRole('button', { name, exact: true });

test('Personal Tasks shows exact tag impact without changing the selected tasks', async ({ page, demo }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await newProject(page, 'Preview work');
  const db = demo.db;
  const projectId = db.prepare('SELECT id FROM projects WHERE name=?').get('Preview work').id;
  const tasks = taskService(db);
  await tasks.createTask('maya', { projectId, title: 'Send proposal' }, { operationId: randomUUID() });
  await tasks.createTask('maya', { projectId, title: 'Review proposals' }, { operationId: randomUUID() });
  const rows = db.prepare('SELECT id, tags FROM tasks WHERE project_id=? ORDER BY id');
  const before = rows.all(projectId);
  await page.reload();
  await page.getByRole('combobox', { name: 'Project', exact: true }).selectOption({ label: 'Preview work' });
  await expect(page.getByRole('heading', { name: 'Preview work', level: 1 })).toBeVisible();
  const entry = page.getByText('Preview adding a tag', { exact: true });
  for (const [width, height] of [[1280, 720], [844, 390], [390, 664]]) {
    await page.setViewportSize({ width, height });
    const search = await taskButton(page, 'Search').boundingBox();
    const disclosure = await entry.boundingBox();
    expect(disclosure.y).toBeGreaterThanOrEqual(search.y + search.height);
  }
  await entry.click();
  await page.getByRole('checkbox', { name: 'Send proposal', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Review proposals', exact: true }).check();
  await page.getByRole('textbox', { name: 'Tag to add' }).fill('a, b');
  await taskButton(page, 'Preview tag changes').click();
  const invalidTag = page.getByRole('alert');
  await expect(invalidTag).toBeFocused();
  await expect(invalidTag).toBeInViewport({ ratio: 1 });
  await page.getByRole('textbox', { name: 'Tag to add' }).fill('Evidence');
  await page.getByRole('textbox', { name: 'Filter titles by a term (optional)' }).fill('proposal');
  await taskButton(page, 'Preview tag changes').click();
  const result = page.getByRole('region', { name: 'Tag impact preview' });
  await expect(result.getByRole('status')).toHaveText('Preview complete. No tasks changed.');
  await expect(result.getByRole('heading', { name: 'Preview: add “evidence”' })).toBeVisible();
  await expect(result.getByText('Already has the tag: 0', { exact: true })).toHaveCount(0);
  await result.getByText('Before and after', { exact: true }).click();
  await expect(result.getByText('No tags → evidence', { exact: true })).toBeVisible();
  await expect(result.getByText('Doesn’t match: 1', { exact: true })).toBeVisible();
  expect(rows.all(projectId)).toEqual(before);
  await taskButton(page, 'Complete Send proposal').click();
  await expect(result).toHaveCount(0);
  await expect(page.getByText('The selected tasks changed. Preview them again.', { exact: true })).toBeVisible();
  const release = Promise.withResolvers(), arrived = Promise.withResolvers();
  await page.route('**/api/task-impact/preview', async route => {
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await taskButton(page, 'Preview tag changes').click();
  try {
    await arrived.promise;
    await taskButton(page, 'Complete Review proposals').click();
    await expect(taskButton(page, 'Cancel preview')).toHaveCount(0);
  } finally { release.resolve(); }
  await expect(result).toHaveCount(0);
});

test('Task impact confirms an exact change and human readback survives restart', async ({ page, demo }) => {
  await demo.restart({ taskImpactDispatch: true });
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByText('Preview adding a tag', { exact: true }).click();
  await page.getByRole('checkbox', { name: 'Gather material references', exact: true }).check();
  await page.getByRole('textbox', { name: 'Tag to add' }).fill('Evidence');
  await taskButton(page, 'Preview tag changes').click();
  await taskButton(page, 'Apply once…').click();
  const change = page.getByRole('group', { name: 'Confirm exact tag changes' });
  await expect(change).toContainText('Add “evidence” to the task shown above');
  await page.getByText('Before and after', { exact: true }).click();
  await expect(page.getByText('No tags → evidence', { exact: true })).toBeVisible();
  expect(demo.db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n).toBe(0);
  await taskButton(page, 'Confirm tag changes').click();
  const run = page.getByRole('region', { name: 'Tag run' });
  await expect(run.getByRole('status')).toHaveText('Run finished.');
  await expect(run.getByText('Gather material references · Tag added')).toBeVisible();
  await demo.restart();
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByText('Preview adding a tag', { exact: true }).click();
  await expect(run.getByRole('status')).toHaveText('Run finished.');
  expect(demo.db.prepare('SELECT count(*) n FROM task_impact_receipts').get().n).toBe(1);
  const delayed = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(/\/api\/task-impact\/runs\/[a-f0-9-]+$/, async route => {
    const response = await route.fetch();
    delayed.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.getByText('Preview adding a tag', { exact: true }).click();
  await page.getByText('Preview adding a tag', { exact: true }).click();
  try {
    await delayed.promise;
    await newProject(page, 'Destination project');
  } finally { release.resolve(); }
  await expect(page.getByRole('heading', { name: 'Destination project', level: 1 })).toBeVisible();
  await expect(taskButton(page, 'Gather material references')).toHaveCount(0);
});

test('a paused tag run cannot be resumed while a different run is loading', async ({ page, demo }) => {
  const first = randomUUID(), second = randomUUID(), expired = randomUUID();
  const expiresAt = Date.now() + 60_000;
  const paused = (id, title) => ({
    id, tag: 'evidence', expired: false, expiresAt, status: 'PAUSED',
    canReconcile: false, canDispatch: true, targets: [{ position: 0, title, result: null }],
  });
  const incoming = Promise.withResolvers(), release = Promise.withResolvers();
  const resumes = [];
  await page.route('**/api/task-impact/runs', route => route.fulfill({ json: { runs: [
    paused(first, 'First target'), paused(second, 'Second target'),
    { ...paused(expired, 'Expired target'), tag: 'old tag' },
  ] } }));
  await page.route(`**/api/task-impact/runs/${first}`, route => route.fulfill({ json: paused(first, 'First target') }));
  await page.route(`**/api/task-impact/runs/${second}`, async route => {
    incoming.resolve();
    await release.promise;
    await route.fulfill({ json: paused(second, 'Second target') });
  });
  await page.route(`**/api/task-impact/runs/${expired}`, route => route.fulfill({ json: {
    ...paused(expired, 'Expired target'), tag: 'old tag', expired: true, canDispatch: false,
  } }));
  await page.route('**/api/task-impact/runs/*/resume', route => {
    resumes.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { ...paused(second, 'Second target'), status: 'DONE' } });
  });
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByText('Preview adding a tag', { exact: true }).click();
  const run = page.getByRole('region', { name: 'Tag run' });
  const resume = taskButton(page, 'Resume remaining changes');
  await expect(run.getByText('First target · Not yet applied')).toBeVisible();
  await expect(resume).toBeVisible();
  await run.getByRole('combobox', { name: 'Recent tag runs' }).selectOption(second);
  try {
    await incoming.promise;
    await expect(run.getByText('First target · Not yet applied')).toHaveCount(0);
    await expect(resume).toHaveCount(0);
  } finally { release.resolve(); }
  await expect(run.getByText('Second target · Not yet applied')).toBeVisible();
  await resume.click();
  expect(resumes).toEqual([`/api/task-impact/runs/${second}/resume`]);
  await run.getByRole('combobox', { name: 'Recent tag runs' }).selectOption(expired);
  await expect(run.getByRole('heading', { name: 'Tag run: “old tag”' })).toBeVisible();
  await expect(run.getByRole('status')).toHaveText('Run expired. Preview any remaining tasks again.');
  await expect(run.getByText('Expired target · Not applied; preview again')).toBeVisible();
  await expect(run.getByRole('option', { name: /old tag.*expired/ })).toBeAttached();
  await expect(resume).toHaveCount(0);
});
async function search(page, text, tag = '') {
  await page.getByLabel('Search tasks', { exact: true }).fill(text);
  await openWorkspaceTool(page, '.task-filter');
  await page.getByLabel('Filter by tag', { exact: true }).fill(tag);
  await taskButton(page, 'Search').click();
  await expect(page.locator('.task-filter')).toHaveJSProperty('open', false);
}

for (const [width, height] of [[390, 844], [683, 384], [1440, 900]]) {
  test(`Personal review keeps Tasks intact and isolates version reads at ${width}x${height}`, async ({ page, demo }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto(demo.origin);
    await signIn(page, 'Maya');
    await search(page, 'Gather');
    await expect(searchHeading(page)).toBeVisible();
    const launcher = taskButton(page, 'Task view');
    const read = Promise.withResolvers(), release = Promise.withResolvers(), refresh = Promise.withResolvers();
    const calls = [], writes = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() !== 'GET' && url.pathname.startsWith('/api/')) writes.push(url.pathname);
    });
    await page.route('**/api/personal-review', route => route.fulfill({ json: { views: [{ id: 'review', name: 'Weekly review', live: true }] } }));
    await page.route('**/api/personal-review/review', route => route.fulfill({ json: {
      extensionId: 'review', versions: [
        { id: 'live', kind: 'live', version: 1 },
        { id: 'draft', kind: 'draft', version: 2, approved: true },
        { id: 'proposal', kind: 'proposal', summary: 'Proposed grouping', examples: ['One expected result'] },
      ],
    } }));
    let draftFailed = false;
    await page.route('**/api/personal-review/review/revisions/*', async route => {
      const id = new URL(route.request().url()).pathname.split('/').at(-1);
      calls.push(id);
      if (id === 'live') { read.resolve(); await release.promise; }
      if (id === 'draft' && !draftFailed) {
        draftFailed = true;
        return route.fulfill({ status: 503, json: { message: 'Fixture could not read the snapshot.' } });
      }
      if (id === 'draft' && calls.filter(call => call === 'draft').length === 3) await refresh.promise;
      await route.fulfill({ json: {
        scanned: 3, shown: 1, hidden: 1, failed: 1, truncated: true,
        sections: [{ id: 'due', label: id === 'draft' ? 'Missing due date' : 'Live section', tasks: [
          { id: 'task', title: 'A'.repeat(120), projectName: 'Work', reason: 'No due date' },
        ] }],
      } }).catch(() => {});
    });
    try {
      await launcher.press('Enter');
      await read.promise;
       await expect(page.getByRole('heading', { name: 'Weekly review', exact: true })).toBeFocused();
      const options = page.getByText('View options', { exact: true });
      const triggerBox = await options.boundingBox();
      await options.press('Enter');
      const panel = page.locator('.task-view-options');
      await expect(panel).toBeVisible();
      expect(await options.boundingBox()).toEqual(triggerBox);
      const panelBox = await panel.boundingBox();
      expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
      expect(Math.abs(panelBox.x + panelBox.width - triggerBox.x - triggerBox.width)).toBeLessThan(2);
      await options.press('Tab');
      const versionControl = panel.getByLabel('Review version');
      await expect(versionControl).toBeFocused();
      const versions = page.getByLabel('Review version');
      await expect(versions).toHaveValue('live');
      await versions.press('ArrowDown');
      await expect(versions).toHaveValue('draft');
       const review = page.getByRole('main', { name: 'Task view', exact: true });
      await expect(review.getByRole('status')).toHaveText('Review unavailable.');
      const retry = review.getByRole('button', { name: 'Retry review' });
      await retry.press('Enter');
      await expect(review.getByRole('status')).toHaveText('Review incomplete. Showing 1 of 3 checked tasks. Daymark could not place 1 task. The remaining tasks were not checked.');
      await expect(retry).toBeFocused();
      await expect(retry).toBeInViewport({ ratio: 1 });
      release.resolve();
      await expect(review.getByRole('heading', { name: 'Missing due date (1)', exact: true })).toBeVisible();
      await expect(review.getByText('Live section')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath('personal-review-incomplete.png') });
      await retry.press('Enter');
      await expect(review.getByRole('status')).toHaveText('Refreshing this review…');
      await expect(review.getByRole('heading', { name: 'Missing due date (1)', exact: true })).toBeVisible();
      await versions.selectOption('proposal');
      await expect(review.getByRole('region', { name: 'Proposed review' })).toContainText('One expected result');
      await expect(review.getByRole('heading', { name: 'Missing due date (1)', exact: true })).toHaveCount(0);
      await taskButton(page, 'Back to Tasks').press('Enter');
      await expect(launcher).toBeFocused();
      await expect(page.getByLabel('Search tasks', { exact: true })).toHaveValue('Gather');
      await expect(searchHeading(page)).toBeVisible();
      expect(calls).toEqual(['live', 'draft', 'draft', 'draft']);
      expect(writes).toEqual([]);
      if (width === 390) {
        await page.route('**/api/personal-review/review/revisions/live', route => route.fulfill({ json: {
          scanned: 3, shown: 1, hidden: 0, failed: 1, truncated: true, matched: 2,
          sections: [{ id: 'open', label: 'Open tasks', matched: 2, tasks: [
            { id: 'ranked', title: 'Send proposal', projectName: 'Work', reason: 'Title matches a search term', status: 'open' },
          ] }],
        } }), { times: 1 });
        await launcher.press('Enter');
        await expect(review.getByRole('status')).toHaveText('Review incomplete. Showing 1 of 2 tasks found so far. The full order could not be verified. Daymark could not place 1 task. Open a project to view or complete its tasks.');
        await expect(review.getByText('Send proposal', { exact: true })).toBeVisible();
        await expect(review.getByRole('button', { name: 'Send proposal' })).toHaveCount(0);
        // Exercise the rendered counts and both rows; the real cutoff transitions are checked in studio-turns.test.mjs.
        await page.route('**/api/personal-review/review/compare/live/draft', route => route.fulfill({ json: {
          truncated: false, counts: { newlyMatchedBelowCutoff: 1, noLongerMatches: 1, newlyVisible: 0, newlyHidden: 0 },
          rows: [
            { id: 'enter', title: 'Qualifies now', projectName: 'Work', change: 'newlyMatchedBelowCutoff',
              live: { state: 'HIDDEN' }, draft: { state: 'BELOW_CUTOFF' } },
            { id: 'leave', title: 'No longer qualifies', projectName: 'Work', change: 'noLongerMatches',
              live: { state: 'BELOW_CUTOFF' }, draft: { state: 'HIDDEN' } },
          ],
        } }));
        await options.press('Enter');
        const comparison = review.getByRole('region', { name: 'Live and Draft comparison' });
        await comparison.getByRole('button', { name: 'Compare Live and Draft' }).press('Enter');
        await expect(comparison.getByRole('status')).toContainText('1 now matches, below the limit · 1 no longer matches');
        await expect(comparison.getByRole('listitem').filter({ hasText: 'Qualifies now' }))
          .toContainText('Live: Hidden · Draft: Below the limit');
        await expect(comparison.getByRole('listitem').filter({ hasText: 'No longer qualifies' }))
          .toContainText('Live: Below the limit · Draft: Hidden');
        await page.route('**/api/personal-review/review/compare/live/draft', route => route.fulfill({ json: {
          truncated: true, counts: { failed: 1, unprocessed: 1, newlyVisible: 0, newlyHidden: 0, unchanged: 0 },
          rows: [],
        } }), { times: 1 });
        await comparison.getByRole('button', { name: 'Refresh comparison' }).press('Enter');
        await expect(comparison.getByRole('status')).toHaveText('Comparison incomplete. 1 failed · 1 not checked.');
        expect(writes).toEqual([]);
      }
    } finally { release.resolve(); refresh.resolve(); }
  });
}

test('Task view retries the same setup and guides the user when the assistant is unavailable', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  const operations = [];
  await page.route('**/api/shared-studio/new-personal', async route => {
    operations.push(route.request().postDataJSON());
    if (operations.length === 1) await route.fulfill({ status: 503, json: { message: 'Unavailable' } });
    else await route.continue();
  });
  await taskButton(page, 'Task view').press('Enter');
  const setup = taskButton(page, 'Set up task view');
  await setup.click();
  await expect(page.getByRole('alert')).toContainText('Task view couldn’t open');
  await setup.click();
  await expect(page.getByText('Set up the assistant to create or edit your Task view.')).toBeVisible();
  await expect(taskButton(page, 'Configure')).toBeEnabled();
  await expect(taskButton(page, 'Send')).toBeDisabled();
  expect(operations).toHaveLength(2);
  expect(operations[1]).toEqual(operations[0]);
  expect(operations[1].kind).toBe('personal-review');
  await taskButton(page, 'Back to Task view').click();
  await expect(taskButton(page, 'Resume setup')).toBeVisible();
  await taskButton(page, 'Back to Tasks').press('Enter');
  await expect(taskButton(page, 'Task view')).toBeFocused();
});

for (const [width, height] of [[1280, 720], [390, 664], [844, 390]]) {
test(`a new tag run never displays an earlier run during confirmation or cancellation at ${width}×${height}`, async ({ page, demo }) => {
  await page.setViewportSize({ width, height });
  const first = randomUUID(), second = randomUUID(), current = randomUUID();
  const { project_id: projectId } = demo.db.prepare("SELECT project_id FROM tasks WHERE owner_id='maya' AND title='Gather material references'").get();
  const tasks = taskService(demo.db);
  for (let index = 1; index <= 108; index++) {
    await tasks.createTask('maya', { projectId, title: `Sample task ${index}` }, { operationId: randomUUID() });
  }
  const run = (id, title, status) => ({
    id, tag: id === current ? 'new  tag' : 'new tag', expired: false, expiresAt: Date.now() + 60_000,
    status, canReconcile: false, canDispatch: true, targets: [{ position: 0, title, result: null }],
  });
  const confirming = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/task-impact/runs', route => route.fulfill({ json: { runs: [
    run(first, 'Earlier target', 'PAUSED'), run(second, 'Second earlier target', 'DONE'),
  ] } }));
  await page.route(`**/api/task-impact/runs/${first}`, route => route.fulfill({ json: run(first, 'Earlier target', 'PAUSED') }));
  await page.route('**/api/task-impact/preview', route => route.fulfill({ json: {
    planId: current, definitive: true, tag: 'new  tag', counts: { CHANGE: 1 },
    rows: [{ id: randomUUID(), title: 'Current target', state: 'CHANGE', before: [], after: ['new  tag'] }],
  } }));
  await page.route(`**/api/task-impact/runs/${current}/confirm`, async route => {
    confirming.resolve();
    await release.promise;
    await route.fulfill({ json: run(current, 'Current target', 'PAUSED') });
  });
  await page.route(`**/api/task-impact/runs/${current}/cancel`, route => route.fulfill({ json: run(current, 'Current target', 'PAUSED') }));
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByText('Preview adding a tag', { exact: true }).click();
  const region = page.getByRole('region', { name: 'Tag run' });
  await expect(region.getByText('Earlier target · Not yet applied')).toBeVisible();
  await expect(taskButton(page, 'Resume remaining changes')).toBeInViewport();
  expect(await page.locator('.workspace').evaluate(element => element.scrollTop)).toBe(0);
  await page.getByRole('checkbox', { name: 'Gather material references', exact: true }).check();
  await page.getByRole('textbox', { name: 'Tag to add' }).fill('new  tag');
  await taskButton(page, 'Preview tag changes').click();
  const impact = page.getByRole('region', { name: 'Tag impact preview' });
  expect(await impact.getByRole('heading').innerText()).toBe('Preview: add “new  tag”');
  await taskButton(page, 'Apply once…').click();
  await expect(region).toHaveCount(0);
  await expect(taskButton(page, 'Resume remaining changes')).toHaveCount(0);
  expect(await page.getByRole('group', { name: 'Confirm exact tag changes' }).innerText()).toContain('Add “new  tag”');
  await taskButton(page, 'Confirm tag changes').click();
  try {
    await confirming.promise;
    expect(await region.getByRole('heading').innerText()).toBe('Tag run: “new  tag”');
    await expect(region.getByRole('status')).toBeFocused();
    const cancel = taskButton(page, 'Cancel remaining changes');
    await expect(cancel).toBeInViewport({ ratio: 1 });
    expect(await page.locator('.workspace').evaluate(element => element.scrollTop)).toBe(0);
    await expect(region.getByText('Earlier target · Not yet applied')).toHaveCount(0);
    await expect(region.getByRole('combobox')).toHaveCount(0);
    await cancel.click();
    await expect(region.getByText('Current target · Not yet applied')).toBeVisible();
  } finally { release.resolve(); }
  await expect(region.getByRole('combobox', { name: 'Recent tag runs' })).toHaveValue(current);
  expect(await region.locator('option:checked').innerText()).toContain('new\u00a0\u00a0tag');
  await expect(taskButton(page, 'Resume remaining changes')).toBeVisible();
});
}

for (const [layout, viewport] of Object.entries({ desktop: { width: 1440, height: 1000 }, phone: { width: 390, height: 844 } })) {
  test(`native task fields persist across restart and search restores focus when a match is removed on ${layout}`, async ({ page, demo }) => {
    await page.setViewportSize(viewport);
    demo.db.exec('UPDATE extension_selections SET revision_id = NULL, binding_pins = NULL');
    const studioCalls = [];
    page.on('request', request => {
      const { pathname, search } = new URL(request.url());
      if (/^\/api\/(?:extensions|(?:projects\/[^/]+\/)?authoring)(?:\/|$)/.test(pathname))
        studioCalls.push(`${request.method()} ${pathname}${search}`);
    });
    await page.goto(demo.origin);
    await signIn(page, 'Maya');
    const task = taskButton(page, 'Gather material references');
    const tags = page.getByLabel('Tags', { exact: true });
    const priority = page.getByLabel('Priority', { exact: true });
    const dueTime = page.getByLabel('Due date and time', { exact: true });
    const detail = page.getByRole('dialog', { name: 'Task details' });
    async function openWithoutRule() {
      const selection = page.waitForResponse(r => r.url() === `${demo.origin}/api/extensions` && r.request().method() === 'GET');
      await task.click();
      const response = await selection;
      expect(response.ok()).toBe(true);
      expect((await response.json()).selection.revision).toBeNull();
      await expect(detail.getByRole('button', { name: 'Customization Studio', exact: true })).toHaveCount(0);
    }
    await openWithoutRule();
    await expect(priority).toHaveValue('normal');
    await expect(dueTime).toHaveValue('');
    await tags.fill('  Material, priority, MATERIAL  ');
    await priority.selectOption('high');
    await dueTime.fill('2028-02-29T12:42:37.123');
    await taskButton(page, 'Save changes').click();
    await expect(detail).not.toBeVisible();
    await expect(task).toBeFocused();
    await expect(page.locator('time[datetime="2028-02-29T17:42:37.123Z"]')).toHaveText(/Due .*12:42 PM GMT-5$/);
    expect(demo.db.prepare("SELECT due_at FROM tasks WHERE title='Gather material references'").get().due_at).toBe('2028-02-29T17:42:37.123Z');
    await openWithoutRule();
    await expect(tags).toHaveValue('material, priority');
    await taskButton(page, 'Close task details').click();

    await demo.restart();
    expect(demo.db.prepare('SELECT count(*) AS n FROM extension_selections WHERE revision_id IS NOT NULL').get().n).toBe(0);
    await page.reload();
    await signIn(page, 'Maya');
    await search(page, '', ' PRIORITY ');
    await expect(searchHeading(page)).toBeVisible();
    await expect(task).toBeVisible();
    await screenshot(page, `native-tags-search-${layout}`);
    await openWithoutRule();
    await expect(tags).toHaveValue('material, priority');
    await expect(priority).toHaveValue('high');
    await expect(dueTime).toHaveValue('2028-02-29T12:42');
    await tags.fill('material');
    await dueTime.fill('');
    await taskButton(page, 'Save changes').click();
    await expect(detail).not.toBeVisible();
    await expect(page.getByText('No tasks match your search.', { exact: true })).toBeVisible();
    await expect(searchHeading(page)).toBeFocused();
    await taskButton(page, 'Clear').click();
    await expect(searchHeading(page)).toHaveCount(0);
    await expect(page.getByLabel('Filter by tag', { exact: true })).toHaveValue('');
    await openWithoutRule();
    await expect(tags).toHaveValue('material');
    await expect(priority).toHaveValue('high');
    await expect(dueTime).toHaveValue('');
    // One read per open to confirm the selection. No authoring or extension mutations.
    expect(studioCalls).toEqual(Array(4).fill('GET /api/extensions'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('Task details protects unsaved changes on Escape, Cancel and Close', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  const task = taskButton(page, 'Gather material references');
  const editor = page.getByRole('dialog', { name: 'Task details' });
  const discard = page.getByRole('dialog', { name: 'Discard your changes?' });
  const notes = editor.getByLabel('Notes', { exact: true });
  await task.click();
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(discard).toHaveCount(0);
  await expect(task).toBeFocused();
  await task.click();
  const before = await notes.inputValue();
  await notes.fill('Keep this draft.');
  await page.keyboard.press('Escape');
  await expect(discard.getByRole('button', { name: 'Keep editing' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(notes).toBeFocused();
  await expect(notes).toHaveValue('Keep this draft.');
  await editor.getByRole('button', { name: 'Close task details' }).click();
  await discard.getByRole('button', { name: 'Keep editing' }).click();
  await expect(notes).toHaveValue('Keep this draft.');
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await discard.getByRole('button', { name: 'Discard changes' }).click();
  await expect(editor).toHaveCount(0);
  await expect(task).toBeFocused();
  await task.click();
  await expect(notes).toHaveValue(before);
  await notes.fill('Save this change.');
  await editor.getByRole('button', { name: 'Save changes' }).click();
  await expect(editor).toHaveCount(0);
  await expect(discard).toHaveCount(0);
});

test('an unavailable Personal selection is not shown as verified absence', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.route(`${demo.origin}/api/extensions`, route => route.fulfill({ status: 503, json: { message: 'Selection unavailable.' } }), { times: 1 });
  const detail = page.getByRole('dialog', { name: 'Task details' });
  const task = taskButton(page, 'Gather material references');
  const studio = detail.getByRole('button', { name: 'Customization Studio', exact: true });
  await task.click();
  await expect(studio).toBeVisible();
  await detail.getByRole('button', { name: 'Close task details' }).click();
  const available = page.waitForResponse(r => r.url() === `${demo.origin}/api/extensions` && r.request().method() === 'GET');
  await task.click();
  const response = await available;
  expect(response.ok()).toBe(true);
  expect((await response.json()).selection.revision).toBeNull();
  await expect(studio).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`normal workspace and shared assistant setup without a provider at ${width}px`, async ({ browser, demo }, info) => {
    const context = await browser.newContext({ hasTouch: width === 390, viewport: { width, height: width === 390 ? 844 : 900 } });
    const page = await context.newPage();
    const writes = [];
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (request.method() !== 'GET' && /\/authoring(?:\/|$)/.test(pathname)) writes.push(pathname);
    });
    try {
      await page.goto(demo.origin);
      await signIn(page, 'Maya');
      const nav = page.getByRole('navigation', { name: 'Main navigation' });
      const customizations = () => nav.getByRole('button', { name: 'Customizations', exact: true }).click();
      const tasks = () => nav.getByRole('button', { name: 'Tasks', exact: true }).click();
      const collection = page.getByRole('heading', { name: 'Customizations', exact: true });
      const studioButton = name => page.locator('.collection-heading').getByRole('button', { name, exact: true });
      const configure = page.getByRole('button', { name: 'Configure', exact: true });
      const setup = page.getByRole('dialog', { name: 'Assistant settings', exact: true });
      async function checkSetup() {
        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
        await configure.click();
        await expect(setup).toContainText('Current settings: Not configured');
        await expect(setup.getByLabel('API key', { exact: true })).toHaveValue('');
        await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(configure).toBeFocused();
      }
      await expect(page.getByText('Personal project', { exact: true })).toBeVisible();
      await customizations();
      await expect(collection).toBeVisible();
      await expect(studioButton('New customization')).toBeInViewport();
      await page.screenshot({ path: info.outputPath('personal-customizations.png') });
      await studioButton('New customization').click();
      await checkSetup();
      await tasks();
      await page.getByRole('button', { name: 'New project', exact: true }).click();
      await page.getByLabel('Who is this for?', { exact: true }).selectOption('TEAM');
      await page.getByLabel('New project name', { exact: true }).fill('Launch team');
      await page.getByRole('button', { name: 'Create project', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Launch team', exact: true })).toBeFocused();
      await expect(page.getByText('Team project', { exact: true })).toBeVisible();
      if (width === 390) {
        expect(await page.getByLabel('Project', { exact: true }).locator('optgroup').evaluateAll(groups => groups.map(g => g.label)))
          .toEqual(['Personal projects', 'Team projects']);
      } else {
        await expect(page.getByRole('group', { name: 'Personal projects', exact: true })).toBeVisible();
        await expect(page.getByRole('group', { name: 'Team projects', exact: true }).getByRole('button', { name: 'Launch team', exact: true }))
          .toHaveAttribute('aria-current', 'true');
      }
      const menus = await openWorkspaceTool(page, '.project-tools');
      await menus.getByRole('button', { name: 'Manage members', exact: true }).click();
      const members = page.getByRole('dialog', { name: 'Launch team · Team', exact: true });
      await members.getByLabel('Teammate', { exact: true }).selectOption('leo');
      await members.getByRole('button', { name: 'Add member', exact: true }).click();
      await expect(members.getByText('Leo · Member', { exact: true })).toBeVisible();
      await members.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(page.locator('.project-tools > summary')).toBeFocused();
      const quickAdd = page.locator('.quick-add');
      await expect(quickAdd).toHaveCount(1);
      await quickAdd.getByLabel('New task title', { exact: true }).fill('Write the brief');
      await quickAdd.getByRole('button', { name: 'Add task', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Write the brief', exact: true })).toBeVisible();
      await search(page, 'brief');
      await expect(searchHeading(page)).toBeVisible();
      await page.getByRole('button', { name: 'Write the brief', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Task details', exact: true }).getByLabel('Task title', { exact: true })).toHaveValue('Write the brief');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Write the brief', exact: true })).toBeFocused();
      await page.screenshot({ path: info.outputPath('team-tasks.png') });
      await customizations();
      await expect(collection).toBeVisible();
      await expect(studioButton('New customization')).toBeEnabled();
      await expect(studioButton('New customization')).toBeInViewport();
      await page.screenshot({ path: info.outputPath('team-customizations.png') });
      await studioButton('New customization').click();
      await expect(page.getByRole('button', { name: 'Turn off for new tasks', exact: true })).toHaveCount(0);
      await checkSetup();
      await expect(page.getByText('Advanced: emergency revocation', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('team-studio-unconfigured.png') });
      await switchPerson(page, 'leo');
      await expect(page.getByRole('button', { name: 'Write the brief', exact: true })).toBeVisible();
      await quickAdd.getByLabel('New task title', { exact: true }).fill('Read the brief');
      await quickAdd.getByRole('button', { name: 'Add task', exact: true }).click();
      await page.getByRole('button', { name: 'Read the brief', exact: true }).click();
      const detail = page.getByRole('dialog', { name: 'Task details', exact: true });
      await expect(detail.getByText('Unassigned', { exact: true })).toBeVisible();
      await detail.getByRole('button', { name: 'Complete task', exact: true }).click();
      await expect(detail.getByText('✓ Completed', { exact: true })).toBeVisible();
      await detail.getByRole('button', { name: 'Close task details', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Read the brief, completed', exact: true })).toBeDisabled();
      await customizations();
      await expect(studioButton(/^(Open Studio|New customization)$/)).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Team customization access' })).toContainText('Only project admins');
      await expect(page.getByText('Leo · Member', { exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(writes).toEqual([]);
      await page.screenshot({ path: info.outputPath('member-customizations.png') });
    } finally { await context.close(); }
  });
}

test('literal text and exact tags page through open and completed tasks and retry the same cursor', async ({ page, demo }) => {
  const project = demo.db.prepare("SELECT id FROM projects WHERE owner_id='maya'").get().id;
  const insert = demo.db.prepare(`INSERT INTO tasks
    (id, owner_id, project_id, title, notes, status, created_at, updated_at, completed_at, tags)
    VALUES (?, 'maya', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const now = '2026-01-01T00:00:00.000Z';
  for (let i = 0; i < 25; i++) {
    const id = `match-${String(i).padStart(2, '0')}`;
    insert.run(id, project, `${id} %_`, '', 'open', now, now, null, '["review"]');
  }
  insert.run('match-25', project, 'A finished match', 'Notes contain %_', 'completed', now, now, now, '["review"]');
  insert.run('exclude-text', project, 'Text mismatch', '', 'open', now, now, null, '["review"]');
  insert.run('exclude-tag', project, 'Tag mismatch %_', '', 'open', now, now, null, '["review-later"]');

  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  const results = page.locator('[id^="task-open-match-"]:visible');
  const firstPage = Array.from({ length: 25 }, (_, index) => `task-open-match-${String(index).padStart(2, '0')}`);
  const rowIds = () => results.evaluateAll(rows => rows.map(row => row.id));
  await search(page, '%_', 'REVIEW');
  await expect.poll(rowIds).toEqual(firstPage);
  await expect(page.locator('[id^="task-open-exclude-"]:visible')).toHaveCount(0);

  const cursors = [];
  await page.route(searchRequest, route => {
    const cursor = new URL(route.request().url()).searchParams.get('after');
    if (!cursor) return route.continue();
    cursors.push(cursor);
    if (cursors.length === 1) return route.fulfill({ status: 503, json: { message: 'Try the next page again.' } });
    return route.continue();
  });
  await taskButton(page, 'Load more').click();
  await expect(page.getByRole('alert')).toContainText('Try the next page again.');
  expect(await rowIds()).toEqual(firstPage);
  await taskButton(page, 'Retry').click();
  await expect.poll(rowIds).toEqual([...firstPage, 'task-open-match-25']);
  expect(cursors).toEqual(['match-24', 'match-24']);
  await expect(taskButton(page, 'A finished match, completed')).toBeDisabled();
  await expect(taskButton(page, 'Load more')).toHaveCount(0);
  await taskButton(page, 'Clear').click();
  await expect(searchHeading(page)).toHaveCount(0);
  await expect(page.getByLabel('Search tasks', { exact: true })).toHaveValue('');
  await expect(taskButton(page, 'Text mismatch')).toBeVisible();
});

async function holdResponse(page, match) {
  let release, observed, delivered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { observed = resolve; });
  const finished = new Promise(resolve => { delivered = resolve; });
  await page.route(match, async route => {
    try {
      const response = await route.fetch();
      observed();
      await gate;
      try { await route.fulfill({ response }); }
      catch (error) { if (!route.request().failure()) throw error; }
    } finally { delivered(); }
  }, { times: 1 });
  return { started, async deliver() {
    release();
    await finished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  } };
}

test('late native search responses cannot replace newer filter, project or owner results', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await newProject(page, 'Search sandbox');
  await page.getByLabel('New task title').fill('Second project task');
  await page.getByRole('button', { name: /^Add task/ }).click();
  await expect(taskButton(page, 'Second project task')).toBeVisible();
  const spring = page.getByRole('button', { name: /The spring collection$/ });
  const sandbox = page.getByRole('button', { name: /Search sandbox$/ });

  for (const scope of ['filter', 'project', 'owner']) {
    await spring.click();
    await expect(taskButton(page, 'Gather material references')).toBeVisible();
    const held = await holdResponse(page, searchRequest);
    await search(page, 'Gather');
    await held.started;
    const newerTask = {
      filter: 'Refine the packaging sketches',
      project: 'Second project task',
      owner: 'Plan the Saturday session',
    }[scope];
    try {
      if (scope === 'project') await sandbox.click();
      if (scope === 'owner') {
        await switchPerson(page, 'leo');
        await expect(page.getByRole('heading', { level: 1, name: 'Neighbourhood workshop' })).toBeVisible();
      }
      await search(page, newerTask);
      await expect(searchHeading(page)).toBeVisible();
      await expect(taskButton(page, newerTask)).toBeVisible();
    } finally { await held.deliver(); }
    await expect(taskButton(page, newerTask)).toBeVisible();
    await expect(taskButton(page, 'Gather material references')).toHaveCount(0);
    await expect(page.getByLabel('Search tasks', { exact: true })).toHaveValue(newerTask);
    await taskButton(page, 'Clear').click();
  }
});

test('native search refresh after a delayed save keeps newer search and detail drafts', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await search(page, 'e');
  const source = taskButton(page, 'Gather material references');
  const title = page.getByLabel('Task title', { exact: true });
  const searchText = page.getByLabel('Search tasks', { exact: true });
  await source.click();
  await title.fill('Alpha');
  const held = await holdResponse(page, /\/api\/tasks\/[^/?]+$/);
  await taskButton(page, 'Save changes').click();
  await held.started;
  try {
    await taskButton(page, 'Cancel').click();
    await searchText.fill('New unsent filter');
    await taskButton(page, 'Refine the packaging sketches').click();
    await title.fill('New unsaved task title');
  } finally { await held.deliver(); }
  await expect(source).toHaveCount(0);
  await expect(title).toHaveValue('New unsaved task title');
  await expect(searchText).toHaveValue('New unsent filter');
  await taskButton(page, 'Cancel').click();
  await taskButton(page, 'Discard changes').click();
  await taskButton(page, 'Clear').click();
  await expect(taskButton(page, 'Alpha')).toBeVisible();
});

test('a delayed metadata save merges normalized tags without overwriting newer edits in the same detail', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await taskButton(page, 'Gather material references').click();
  const title = page.getByLabel('Task title', { exact: true });
  const tags = page.getByLabel('Tags', { exact: true });
  const priority = page.getByLabel('Priority', { exact: true });
  const dueTime = page.getByLabel('Due date and time', { exact: true });
  await tags.fill(' New Tag, new tag ');
  await priority.selectOption('high');
  await dueTime.fill('2027-06-01T13:42');
  const held = await holdResponse(page, /\/api\/tasks\/[^/?]+$/);
  await taskButton(page, 'Save changes').click();
  await held.started;
  try {
    await title.fill('New unsaved title');
    await priority.selectOption('low');
    await dueTime.fill('2027-06-15T13:42:37.125');
  }
  finally { await held.deliver(); }
  await expect(page.getByRole('dialog', { name: 'Task details' })).toBeVisible();
  await expect(title).toHaveValue('New unsaved title');
  await expect(tags).toHaveValue('new tag');
  await expect(priority).toHaveValue('low');
  await expect(dueTime).toHaveValue('2027-06-15T13:42:37.125');
  await taskButton(page, 'Cancel').click();
  await taskButton(page, 'Discard changes').click();
  await taskButton(page, 'Gather material references').click();
  await expect(title).toHaveValue('Gather material references');
  await expect(tags).toHaveValue('new tag');
  await expect(priority).toHaveValue('high');
  await expect(dueTime).toHaveValue('2027-06-01T13:42');
  expect(demo.db.prepare("SELECT due_at FROM tasks WHERE title='Gather material references'").get().due_at).toBe('2027-06-01T17:42:00.000Z');
});

for (const fallback of [false, true]) test(`local due time rejects gaps and repeated times with ${fallback ? 'the fallback' : 'native Temporal'}`, async ({ page, demo }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const saved = '2025-11-02T06:30:37.123Z';
  const task = demo.db.prepare("SELECT id FROM tasks WHERE title='Gather material references'").get();
  demo.db.prepare('UPDATE tasks SET due_at=? WHERE id=?').run(saved, task.id);
  const stored = () => demo.db.prepare('SELECT due_at FROM tasks WHERE id=?').get(task.id).due_at;
  const patches = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/tasks/' + task.id) patches.push(request.postDataJSON());
  });
  if (fallback) await page.addInitScript(() => Object.defineProperty(globalThis, 'Temporal', { configurable: true, value: undefined }));
  await page.goto(demo.origin);
  expect(await page.evaluate(() => typeof globalThis.Temporal)).toBe(fallback ? 'undefined' : 'object');
  await signIn(page, 'Maya');
  const open = taskButton(page, 'Gather material references');
  const save = taskButton(page, 'Save changes');
  const dueTime = page.getByLabel('Due date and time', { exact: true });
  const detail = page.getByRole('dialog', { name: 'Task details' });
  await expect(page.locator(`time[datetime="${saved}"]`)).toHaveText(/Due .*1:30 AM GMT-5$/);
  await open.click();
  await expect(dueTime).toHaveValue('2025-11-02T01:30');
  await expect(dueTime).toHaveAccessibleDescription(/local time.*1:30 AM GMT-5/);
  await page.getByLabel('Priority', { exact: true }).selectOption('high');
  await save.click();
  await expect(detail).not.toBeVisible();
  expect(patches).toEqual([{ priority: 'high' }]);
  expect(stored()).toBe(saved);

  await open.click();
  await page.getByLabel('Notes', { exact: true }).fill('Keep this draft while correcting the time.');
  for (const [value, error] of [
    ['2025-03-09T02:30', 'This local time does not exist. Choose a different time.'],
    ['2025-11-02T01:30:00.123', 'This local time occurs twice. Choose a different time.'],
  ]) {
    await dueTime.fill(value);
    await save.click();
    await expect(detail.getByRole('alert')).toHaveText(error);
    await expect(dueTime).toHaveAccessibleDescription(new RegExp(error.replaceAll('.', '\\.')));
    await expect(dueTime).toBeFocused();
    expect(patches).toHaveLength(1);
    expect(stored()).toBe(saved);
  }
  await dueTime.fill('2025-03-09T03:30:00.456');
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await save.click();
  await expect(detail).not.toBeVisible();
  expect(patches.at(-1)).toMatchObject({ notes: 'Keep this draft while correcting the time.', dueAt: '2025-03-09T07:30:00.456Z' });
  expect(stored()).toBe('2025-03-09T07:30:00.456Z');
});

test('a saved due instant outside the local editor range survives unrelated edits and can be cleared', async ({ page, demo }) => {
  const saved = '0001-01-01T00:00:00.123Z';
  const task = demo.db.prepare("SELECT id FROM tasks WHERE title='Gather material references'").get();
  demo.db.prepare('UPDATE tasks SET due_at=? WHERE id=?').run(saved, task.id);
  const stored = () => demo.db.prepare('SELECT due_at FROM tasks WHERE id=?').get(task.id).due_at;
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  const open = taskButton(page, 'Gather material references');
  const detail = page.getByRole('dialog', { name: 'Task details' });
  const dueTime = page.getByLabel('Due date and time', { exact: true });
  await open.click();
  await expect(dueTime).toHaveValue('');
  await expect(dueTime).toHaveAccessibleDescription(/Saved time:.*BC.*GMT-/);
  await page.getByLabel('Priority', { exact: true }).selectOption('high');
  await taskButton(page, 'Save changes').click();
  await expect(detail).not.toBeVisible();
  expect(stored()).toBe(saved);
  await open.click();
  await taskButton(page, 'Clear saved due time').click();
  await taskButton(page, 'Save changes').click();
  await expect(detail).not.toBeVisible();
  expect(stored()).toBeNull();
});

test('completion observations preserve edits and recover from failed or stale detail reads', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByRole('button', { name: 'Complete Gather material references', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Gather material references, completed', exact: true })).toBeDisabled();
  await page.route('**/api/tasks/*/reaction', route => route.fulfill({ status: 503, contentType: 'application/json',
    body: JSON.stringify({ message: 'The saved observation is temporarily unavailable.' }) }));
  await page.getByRole('button', { name: 'Gather material references', exact: true }).click();
  const detail = page.getByRole('dialog', { name: 'Task details', exact: true });
  const outcome = detail.getByRole('region', { name: 'Customization outcome', exact: true });
  await expect(outcome.getByRole('alert')).toContainText('The customization result could not be checked. Your task stays completed.');
  await page.getByLabel('Task title', { exact: true }).fill('Unsaved title stays');
  await expect(outcome.getByRole('button', { name: /^Open task:/ })).toHaveCount(0);
  await expect(page.getByLabel('Task title', { exact: true })).toHaveValue('Unsaved title stays');
  await page.unroute('**/api/tasks/*/reaction');
  let release, entered, delivered;
  const started = new Promise(resolve => { entered = resolve; });
  const finished = new Promise(resolve => { delivered = resolve; });
  await page.route('**/api/tasks/*/reaction', async route => {
    const response = await route.fetch();
    expect(await response.json()).toEqual({ state: 'NO_BINDING', outcome: null, receipt: null, reconciliation: null, workflow: true });
    entered();
    await new Promise(resolve => { release = resolve; });
    try { await route.fulfill({ response }); }
    catch (error) { if (!route.request().failure()) throw error; }
    finally { delivered(); }
  }, { times: 1 });
  await outcome.getByRole('button', { name: 'Check result', exact: true }).click();
  await started;
  await page.getByRole('button', { name: 'Close task details' }).click();
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await page.getByRole('button', { name: 'Gather material references', exact: true }).click();
  await page.getByLabel('Task title', { exact: true }).fill('Newer unsaved title');
  await expect(outcome).toHaveCount(0);
  release(); await finished;
  await expect(outcome).toHaveCount(0);
  await expect(page.getByLabel('Task title', { exact: true })).toHaveValue('Newer unsaved title');
  await expect(outcome.getByRole('alert')).toHaveCount(0);
  await page.unroute('**/api/tasks/*/reaction');
  await page.getByRole('button', { name: 'Close task details' }).click();
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await switchPerson(page, 'leo');
  await expect(page.getByRole('button', { name: 'Plan the Saturday session', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Complete Plan the Saturday session', exact: true }).click();
  await page.getByRole('button', { name: 'Plan the Saturday session', exact: true }).click();
  await expect(outcome).toHaveCount(0);
  await expect(outcome.getByRole('button', { name: /^Open task:/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check task advice', exact: true })).toHaveCount(0);
  await screenshot(page, 'native-completion-outcome');
});

test('a completion observation pending across a user switch never enters the new workspace', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await signIn(page, 'Maya');
  await page.getByRole('button', { name: 'Complete Gather material references', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Gather material references, completed', exact: true })).toBeDisabled();
  let release, entered, delivered;
  const started = new Promise(resolve => { entered = resolve; });
  const finished = new Promise(resolve => { delivered = resolve; });
  await page.route('**/api/tasks/*/reaction', async route => {
    const response = await route.fetch(); entered();
    await new Promise(resolve => { release = resolve; });
    try { await route.fulfill({ response }); }
    catch (error) { if (!route.request().failure()) throw error; }
    finally { delivered(); }
  }, { times: 1 });
  await page.getByRole('button', { name: 'Gather material references', exact: true }).click();
  await started;
  await page.getByRole('button', { name: 'Close task details' }).click();
  await switchPerson(page, 'leo');
  await expect(page.getByRole('button', { name: 'Plan the Saturday session', exact: true })).toBeVisible();
  release();
  await finished;
  await page.unroute('**/api/tasks/*/reaction');
  await page.getByRole('button', { name: 'Plan the Saturday session', exact: true }).click();
  await expect(page.getByLabel('Task title', { exact: true })).toHaveValue('Plan the Saturday session');
  await expect(page.getByRole('dialog', { name: 'Task details', exact: true }).getByRole('region', { name: 'Customization outcome', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check task advice', exact: true })).toHaveCount(0);
});

test('three people create, rename, edit and complete tasks; all data survives real server restart', async ({ page, demo }) => {
  await page.goto(demo.origin);
  await expect(page.getByRole('heading', { name: 'Choose a demo person.', exact: true })).toBeVisible();
  await screenshot(page, 'welcome-desktop');
  for (const name of ['Maya', 'Leo', 'Sam']) {
    await signIn(page, name);
    if (name === 'Maya') await screenshot(page, 'tasks-desktop');
    await newProject(page, `${name} project`);
    await expect(page.getByText('No tasks yet. Add the first one above.')).toBeVisible();
    await openWorkspaceTool(page, '.project-tools');
    await page.getByRole('button', { name: 'Rename project' }).click();
    await page.getByLabel('Project name', { exact: true }).fill(`${name} notebook`);
    await page.getByRole('button', { name: 'Save project', exact: true }).click();
    await page.getByLabel('New task title').fill(`${name} task`);
    await page.getByRole('button', { name: 'Add task', exact: false }).click();
    await page.getByRole('button', { name: `${name} task`, exact: true }).click();
    await page.getByLabel('Task title', { exact: true }).fill(`${name} finished task`);
    await page.getByLabel('Notes', { exact: true }).fill('A real saved note, without AI.');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('button', { name: `Complete ${name} finished task`, exact: true }).click();
    await expect(page.getByRole('button', { name: `${name} finished task, completed`, exact: true })).toBeDisabled();
    await openWorkspaceTool(page, '.user-tools');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Continue as Maya' })).toBeVisible();
  }
  await demo.restart();
  await page.reload();
  for (const name of ['Maya', 'Leo', 'Sam']) {
    await signIn(page, name);
    await page.getByRole('button', { name: new RegExp(`${name} notebook$`) }).click();
    await expect(page.getByRole('button', { name: `${name} finished task, completed`, exact: true })).toBeVisible();
    for (const other of ['Maya', 'Leo', 'Sam'].filter(other => other !== name)) await expect(page.getByText(`${other} finished task`, { exact: true })).toHaveCount(0);
    await openWorkspaceTool(page, '.user-tools');
    await page.getByRole('button', { name: 'Sign out' }).click();
  }
});

for (const viewport of [{ width: 390, height: 844 }, { width: 683, height: 384 }, { width: 1440, height: 900 }]) {
  test(`task edit validation is visible and correctable by keyboard at ${viewport.width}x${viewport.height}`, async ({ page, demo }, info) => {
    await page.setViewportSize(viewport);
    await page.goto(demo.origin);
    await signIn(page, 'Maya');
    const original = 'Gather material references';
    const corrected = 'Gather revised material references';
    const note = 'Keep this unsaved note.';
    await taskButton(page, original).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Task details' });
    const title = dialog.getByLabel('Task title', { exact: true });
    const notes = dialog.getByLabel('Notes', { exact: true });
    const save = dialog.getByRole('button', { name: 'Save changes', exact: true });
    await title.fill('   ');
    await notes.fill(note);
    const rejected = page.waitForResponse(response => response.request().method() === 'PATCH' && /\/api\/tasks\/[^/]+$/.test(new URL(response.url()).pathname));
    await save.press('Enter');
    expect((await rejected).status()).toBe(400);
    const error = dialog.getByRole('alert');
    await expect(error).toContainText('Task title must be 1');
    await expect(error).toBeFocused();
    await expect(error).toBeInViewport({ ratio: 1 });
    expect(await error.evaluate(node => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      const x = (left + right) / 2;
      return [top + 1, (top + bottom) / 2, bottom - 1].every(y => node.contains(document.elementFromPoint(x, y)));
    })).toBe(true);
    await expect(title).toHaveValue('   ');
    await expect(notes).toHaveValue(note);
    await page.screenshot({ path: info.outputPath('validation.png') });

    await page.keyboard.press('Tab');
    await expect(title).toBeFocused();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(corrected);
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await taskButton(page, `${corrected} ${note}`).press('Enter');
    await expect(title).toHaveValue(corrected);
    await expect(notes).toHaveValue(note);
  });
}

test('mobile, keyboard/detail focus, empty, validation and API error states', async ({ page, demo }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(demo.origin); await signIn(page, 'Maya');
  await screenshot(page, 'tasks-mobile');
  const first = page.getByRole('button', { name: 'Gather material references', exact: true });
  await first.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Task details' })).toBeVisible();
  await page.keyboard.press('Escape'); await expect(first).toBeFocused();
  await first.click(); await page.getByLabel('Task title', { exact: true }).fill(' ');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('dialog [role=alert]')).toContainText('Task title must be 1');
  await screenshot(page, 'task-validation-mobile');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: 'Discard your changes?' })
    .getByRole('button', { name: 'Discard changes', exact: true }).click();
  await newProject(page, 'A blank page', true); await screenshot(page, 'empty-mobile');
  await page.route('**/api/tasks', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'The local database could not be reached. Please try again.' }) }));
  await page.getByLabel('New task title').fill('Keep my draft'); await page.getByRole('button', { name: 'Add task', exact: false }).click();
  await expect(page.getByRole('alert')).toContainText("We’re not sure this task was added.");
  await expect(page.getByRole('button', { name: 'Check again', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Add task', exact: true })).toBeDisabled();
  await expect(page.getByLabel('New task title')).toHaveValue('Keep my draft');
  await screenshot(page, 'api-error-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('delayed old data cannot repopulate a switched scope and expired API cannot clear a new cookie', async ({ page, context, demo }) => {
  await page.goto(demo.origin); await signIn(page, 'Maya');
  const oldScope = await page.evaluate(async () => (await fetch('/api/session')).json());
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const intercepted = new Promise(resolve => { started = resolve; });
  await page.route('**/api/projects/*/tasks', async route => {
    const response = await route.fetch(); started(); await gate;
    try { await route.fulfill({ response }); } catch { /* The abandoned A request may already be aborted. */ }
  });
  await page.reload(); await intercepted;
  await expect(page.getByText('Gathering your tasks…')).toBeVisible(); await screenshot(page, 'loading-desktop');
  await switchPerson(page, 'leo');
  await page.unroute('**/api/projects/*/tasks'); release();
  await expect(page.getByRole('heading', { level: 1, name: 'Neighbourhood workshop' })).toBeVisible();
  await expect(page.getByText('Gather material references', { exact: true })).toHaveCount(0);
  const stale = await page.evaluate(async token => {
    const response = await fetch('/api/projects', { headers: { 'X-Session-Context': token } });
    return response.status;
  }, oldScope.contextToken);
  expect(stale).toBe(401);
  expect((await context.cookies()).find(cookie => cookie.name === 'keir_demo_session')).toBeTruthy();
  expect(await page.evaluate(async () => (await (await fetch('/api/session')).json()).user.id)).toBe('leo');
});

test('authentication transitions serialize across tabs even when the first cookie response is delayed', async ({ page, context, demo }) => {
  await page.goto(demo.origin); await signIn(page, 'Maya');
  const second = await context.newPage(); await second.goto(demo.origin);
  await expect(second.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
  // Finish initial owner reads before the deliberately delayed cookie transition.
  await expect(second.getByRole('button', { name: 'Gather material references', exact: true })).toBeVisible();
  let release, observed;
  const gate = new Promise(resolve => { release = resolve; });
  const intercepted = new Promise(resolve => { observed = resolve; });
  await page.route('**/api/session', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch(); observed(); await gate; await route.fulfill({ response });
  });
  await switchPerson(page, 'leo'); await intercepted;
  await switchPerson(second, 'sam');
  await expect(second.getByRole('status').filter({ hasText: 'Opening your space' })).toBeVisible();
  release();
  await expect(second.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'sam');
  await expect(second.getByRole('heading', { level: 1, name: 'A quieter workspace' })).toBeVisible();
  expect(await second.evaluate(async () => (await (await fetch('/api/session')).json()).user.id)).toBe('sam');
  // Revoked initial reads and the cross-tab notification may report expiry in either order.
  await expect(page.getByRole('alert')).toContainText(/changed in another tab|session changed/);
  await expect(page.locator('.person-choices button')).toHaveCount(0);
  await screenshot(page, 'session-changed-desktop');
});

for (const nextTask of ['Refine the packaging sketches', 'Gather material references']) {
  test(`delayed save cannot close a newer panel draft: ${nextTask}`, async ({ page, demo }) => {
    await page.goto(demo.origin); await signIn(page, 'Maya');
    let release, observed;
    const gate = new Promise(resolve => { release = resolve; });
    const intercepted = new Promise(resolve => { observed = resolve; });
    await page.route('**/api/tasks/*', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch(); observed(); await gate; await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Gather material references', exact: true }).click();
    await page.getByLabel('Task title', { exact: true }).fill('Saved first task');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await intercepted;
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await page.getByRole('button', { name: nextTask, exact: true }).click();
    await page.getByLabel('Task title', { exact: true }).fill('Newer unsaved draft');
    const response = page.waitForResponse(response => response.request().method() === 'PATCH');
    release(); await response;
    await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByLabel('Task title', { exact: true })).toHaveValue('Newer unsaved draft');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Saved first task', exact: true })).toBeVisible();
  });
}

test('initial project list must finish before project creation becomes available', async ({ page, demo }) => {
  await page.goto(demo.origin);
  let release, observed;
  const gate = new Promise(resolve => { release = resolve; });
  const intercepted = new Promise(resolve => { observed = resolve; });
  await page.route('**/api/projects', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(); observed(); await gate; await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Continue as Maya' }).click();
  await intercepted;
  try {
    await expect(page.getByRole('button', { name: 'New project', exact: true })).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('button', { name: 'New project', exact: true })).toBeDisabled();
  } finally { release(); }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await newProject(page, 'Newest project');
  await expect(page.getByRole('button', { name: /Newest project$/ })).toHaveClass(/selected/);
  await expect(page.getByRole('heading', { level: 1, name: 'Newest project', exact: true })).toBeVisible();
});
