import { test, expect } from '@playwright/test';
import { switchPerson } from '../fixtures/workspace-ui.mjs';
import { openDeveloperTools, openSavedChanges, openConversation, openSummary } from '../fixtures/studio-review.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { TASK_HOOK, loadHost } from '../../src/extension-catalog.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';
import { taskCustomizationFixture } from '../fixtures/task-customization.mjs';
import { taskWorkflowSource, taskWorkflowCases } from '../fixtures/task-workflow-source.mjs';

const studio = page => page.getByRole('region', { name: 'Customization Studio', exact: true });
const activeView = page => studio(page).getByRole('article', { name: 'Version in use', exact: true });
async function api(page, path, body) {
  const session = await (await page.request.get(new URL('/api/session', page.url()).href)).json();
  const response = await page.request.fetch(new URL('/api/' + path, page.url()).href, { method: body === undefined ? 'GET' : 'POST',
    headers: { origin: new URL(page.url()).origin, 'X-Session-Context': session.contextToken }, data: body });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}
async function seed(page, fixture, activeAlternative = false) {
  await page.goto(fixture.origin);
  await page.getByRole('button', { name: 'Continue as Maya' }).click();
  await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
  const alternative = taskCustomizationFixture({ projectId: fixture.metadata.projectId, otherProjectId: fixture.metadata.otherProjectId, title: 'Plan customer next step' }).metadata;
  const current = activeAlternative ? alternative : fixture.metadata;
  const proposed = activeAlternative ? fixture.metadata : alternative;
  const activeTitle = current.title, draftTitle = proposed.title;
  const { extensionId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Active inspection' });
  const path = 'extensions/' + extensionId;
  let state = await api(page, path + '/compile', { hookId: TASK_HOOK, source: current.source, label: 'Active inspection', draftVersion: 0 });
  const input = () => ({ revisionId: state.draft.id, draftVersion: state.draftVersion });
  state = await api(page, path + '/scenarios', { ...input(), cases: current.cases });
  state = await api(page, path + '/simulate', input());
  state = await api(page, path + '/approve', { ...input(), evidenceId: state.evidence.id });
  state = await api(page, path + '/activate', { ...input(), generation: state.selection.generation, evidenceId: state.approvedEvidenceId });
  const active = state.selection;
  expect(proposed.source).not.toBe(current.source); expect(draftTitle).not.toBe(activeTitle);
  state = await api(page, path + '/compile', { hookId: TASK_HOOK, source: proposed.source, label: 'New checked idea', draftVersion: state.draftVersion });
  state = await api(page, path + '/scenarios', { ...input(), cases: proposed.cases });
  state = await api(page, path + '/simulate', input());
  state = await api(page, path + '/approve', { ...input(), evidenceId: state.evidence.id });
  const draftProof = state.approvedEvidenceId;
  state = await api(page, path + '/simulate', input());
  expect(state.evidence.id).not.toBe(draftProof);
  expect(state.selection.approvedEvidenceId).toBe(active.approvedEvidenceId);
  await page.goto(`${fixture.origin}/#customization=${state.extension.id}`);
  await page.reload();
  await expect(studio(page).getByRole('heading', { name: 'Active inspection', exact: true })).toBeVisible();
  return { path, active, state, draftProof, activeTitle, draftTitle };
}
async function openActive(page) {
  const action = studio(page).locator('#studio-view-active:visible');
  if (!await action.count()) await openSummary(page);
  await action.click();
}
async function openProof(page, id) {
  const ui = studio(page);
  await ui.getByRole('button', { name: 'History and versions', exact: true }).click();
  await openDeveloperTools(page);
  const lookup = ui.getByText('Open a saved sample run by ID', { exact: true });
  if (!await lookup.evaluate(node => node.parentElement.open)) await lookup.click();
  await ui.getByLabel('Evidence ID for this person', { exact: true }).fill(id);
  await ui.getByRole('button', { name: 'Open saved sample run', exact: true }).click();
  const results = ui.getByRole('article', { name: 'Sample results', exact: true });
  await expect(results).toBeVisible();
  const details = results.locator('.rs-example-details > summary');
  if (!await details.evaluate(node => node.parentElement.open)) await details.click();
  return results;
}

test('active behavior uses its approved proof and a failed reread cannot show cached draft or active results', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const { path, active, state, draftProof, activeTitle, draftTitle } = await seed(page, fixture, true);
    const reads = [], mutations = [];
    page.on('request', request => { if (new URL(request.url()).pathname.includes('/evidence/')) reads.push(new URL(request.url()).pathname.split('/').at(-1)); });
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/extensions')) mutations.push(request.url()); });
    await openActive(page);
    await expect(activeView(page)).toContainText('Checked examples in use: 6.');
    await expect(activeView(page).getByLabel('Checked behavior in use', { exact: true })).toContainText(activeTitle);
    await expect(activeView(page).getByLabel('Checked behavior in use', { exact: true })).not.toContainText(draftTitle);
    const summary = await activeView(page).getByLabel('Checked behavior in use', { exact: true }).textContent();
    expect(summary).not.toContain('Example task:'); expect(summary).not.toContain('..');
    expect(summary.match(/No change\./g)).toHaveLength(1);
    expect(reads.at(-1)).toBe(active.approvedEvidenceId);
    expect(await api(page, path)).toEqual(state);
    await activeView(page).getByRole('button', { name: 'Return to proposal', exact: true }).click();
    const beforeReview = reads.length;
    await openSavedChanges(page);
    const decision = studio(page).getByRole('region', { name: 'Rule', exact: true });
    await expect(decision.locator('#studio-review-heading')).toBeVisible();
    const proposed = decision.getByRole('region', { name: 'Checked proposed behavior', exact: true });
    await expect(proposed.getByRole('article', { name: /^Example \d+$/ })).toHaveCount(6);
    await expect(decision).toContainText('What happened when Daymark ran the rule on example tasks. Your tasks are unchanged.');
    await expect(decision.getByRole('article', { name: `Example: Task completed in ${fixture.metadata.projectName}`, exact: true })).toBeVisible();
    await expect(proposed.getByRole('article', { name: /^Example \d+$/ }).first()).toContainText(draftTitle);
    expect(reads).toContain(draftProof);
    expect(reads.slice(beforeReview)).not.toContain(state.evidence.id);
    await expect(decision.getByRole('article', { name: /^Example \d+$/ }).first()).toBeVisible();
    const missing = decision.getByRole('article', { name: 'Example: The task could not be found.', exact: true });
    await expect(missing).toBeVisible();
    await expect(missing).toContainText('No change.');
    expect(await api(page, path)).toEqual(state);
    await openConversation(page);
    await page.route(`**/api/${path}/evidence/${active.approvedEvidenceId}`, route => route.fulfill({ status: 503, json: { message: 'Saved check unavailable' } }), { times: 1 });
    await openActive(page);
    await expect(activeView(page)).not.toContainText('Checked examples in use:');
    await expect(activeView(page)).toContainText(/could not|unavailable|not be confirmed/i);
    expect((await api(page, path)).selection).toEqual(active);
    expect(mutations).toEqual([]);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

for (const change of ['owner', 'selection']) test(`a late active proof cannot survive a changed ${change}`, async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  let release;
  try {
    const { path, active, state, activeTitle, draftTitle } = await seed(page, fixture);
    let started;
    const seen = new Promise(resolve => { started = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    let finished;
    const settled = new Promise(resolve => { finished = resolve; });
    await page.route(`**/api/${path}/evidence/${active.approvedEvidenceId}`, async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      expect((await response.json()).revisionId).toBe(active.revision.id);
      started(); await held;
      try { await route.fulfill({ response }); } catch { /* A changed owner cancels the old view. */ }
      finished();
    }, { times: 1 });
    await openActive(page); await seen;
    if (change === 'owner') {
      await switchPerson(page, 'sam');
      await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'sam');
    } else {
      await api(page, path + '/activate', { revisionId: state.draft.id, draftVersion: state.draftVersion,
        generation: active.generation, evidenceId: state.approvedEvidenceId });
    }
    release(); await settled;
    await expect(activeView(page).getByText(/Checked examples in use:/)).toHaveCount(0);
    if (change === 'owner') {
      await expect(page.getByRole('heading', { name: 'Active inspection', exact: true })).toHaveCount(0);
      await expect(page.getByLabel('Checked behavior in use', { exact: true })).toHaveCount(0);
      await expect(page.getByText(activeTitle, { exact: true })).toHaveCount(0);
    } else {
      await expect(activeView(page).getByRole('status')).toContainText(/changed/i);
      await activeView(page).getByRole('button', { name: 'Return to proposal', exact: true }).click();
      const rule = studio(page).getByRole('region', { name: 'Rule', exact: true });
      await page.route(`**/api/${path}/evidence/${state.approvedEvidenceId}`, route => route.abort(), { times: 1 });
      await page.reload();
      await expect(rule.getByRole('heading', { name: /Examples Could not be confirmed/ })).toBeVisible();
      await expect(rule.locator('#studio-view-active')).toBeVisible();
      await page.reload();
      await expect(rule.getByRole('heading', { name: /Examples All matched/ })).toBeVisible();
      await expect(rule.locator('#studio-customization-status')).toHaveText('In use now');
      await expect(rule.locator('#studio-view-active')).toHaveCount(0);
      await rule.getByRole('button', { name: 'Review the newer checked examples', exact: true }).click();
      await expect(rule.getByRole('heading', { name: /Examples All matched/ })).toBeVisible();
      await expect(rule.locator('#studio-view-active')).toBeVisible();
      await openActive(page);
      await expect(activeView(page).getByLabel('Checked behavior in use', { exact: true })).toContainText(draftTitle);
      await expect(activeView(page).getByLabel('Checked behavior in use', { exact: true })).not.toContainText(activeTitle);
      expect((await api(page, path)).selection.revision.id).toBe(state.draft.id);
    }
    expect(fixture.requests).toHaveLength(0);
  } finally { release?.(); await fixture.close(); }
});

for (const activeWorkflow of ['onboarding', 'intake']) test(`clock-change coverage follows ${activeWorkflow === 'onboarding' ? 'elapsed active / no-deadline draft' : 'no-deadline active / elapsed draft'}`, async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: 'Continue as Maya' }).click();
    await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
    const { extensionId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Timing coverage' });
    const path = 'extensions/' + extensionId, host = loadHost('TaskCreated');
    const options = { projectId: fixture.metadata.projectId, destinationProjectId: fixture.metadata.otherProjectId };
    let state = await api(page, path);
    const handle = () => ({ revisionId: state.draft.id, draftVersion: state.draftVersion });
    for (const workflow of [activeWorkflow, activeWorkflow === 'onboarding' ? 'intake' : 'onboarding']) {
      state = await api(page, path + '/compile', { hookId: 'TaskCreated', source: taskWorkflowSource(host, workflow, options).toString(), draftVersion: state.draftVersion });
      state = await api(page, path + '/scenarios', { ...handle(), cases: taskWorkflowCases(host, workflow, options) });
      state = await api(page, path + '/simulate', handle());
      expect(state.evidence.passed).toBe(true);
      if (workflow === activeWorkflow) {
        state = await api(page, path + '/approve', { ...handle(), evidenceId: state.evidence.id });
        state = await api(page, path + '/activate', { ...handle(), generation: state.selection.generation, evidenceId: state.approvedEvidenceId });
      }
    }
    expect(state.selection.revision.id).not.toBe(state.draft.id);
    await page.goto(`${fixture.origin}/#customization=${extensionId}`);
    await expect(studio(page).getByRole('heading', { name: 'Timing coverage', exact: true })).toBeVisible();
    // Wait for the current draft description too, so the old cross-revision leak cannot pass by racing its load.
    await expect(studio(page).locator('.rs-rule-facts')).toContainText(activeWorkflow === 'onboarding' ? 'Priority High' : '7 days');
    await openActive(page);
    await expect(activeView(page).getByLabel('Checked behavior in use', { exact: true })).toBeVisible();
    const caveat = 'They do not show whether this fixed elapsed duration fits your needs around clock changes.';
    if (activeWorkflow === 'onboarding') await expect(activeView(page).locator('.rs-coverage')).toContainText(caveat);
    else await expect(activeView(page).locator('.rs-coverage')).not.toContainText(caveat);
    await activeView(page).getByRole('button', { name: 'Return to proposal', exact: true }).click();
    await openSavedChanges(page);
    const rule = studio(page).getByRole('region', { name: 'Rule', exact: true });
    const coverage = rule.locator('.rs-coverage');
    if (activeWorkflow === 'onboarding') await expect(coverage).not.toContainText(caveat);
    else {
      await expect(coverage).toContainText(caveat);
      const condition = rule.locator('.rs-rule-facts div').filter({ has: page.getByText('Only when', { exact: true }) });
      await expect(condition.locator('dd')).toHaveText(/^\(*[A-Z]/);
      await expect(condition.locator('dd')).not.toContainText('Only when');
      await expect(rule.getByRole('region', { name: 'Example task before and after', exact: true }))
        .toContainText('Due date: Starting value not recorded');
    }
    expect(await api(page, path)).toEqual(state);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('operator selection has an honest summary fallback without invented approval evidence', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: 'Continue as Maya' }).click();
    await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
    const { extensionId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Operator current program' });
    const path = 'extensions/' + extensionId;
    const draft = await api(page, path + '/compile', { hookId: TASK_HOOK, source: fixture.metadata.source, draftVersion: 0 });
    fixture.db.prepare("UPDATE extension_revisions SET provenance='operator' WHERE id=?").run(draft.draft.id);
    fixture.db.prepare("INSERT INTO extension_history(owner_id,revision_id,generation,operation) VALUES ('maya',?,0,'operator')").run(draft.draft.id);
    const saved = await api(page, path + '/activate', { revisionId: draft.draft.id, draftVersion: draft.draftVersion, generation: 0, evidenceId: null });
    expect(saved.selection.revision.provenance).toBe('operator');
    expect(saved.selection.approvedEvidenceId).toBeNull();
    await page.goto(`${fixture.origin}/#customization=${saved.selection.revision.extensionId}`);
    await page.reload();
    const evidenceReads = [];
    page.on('request', request => { if (new URL(request.url()).pathname.includes('/evidence/')) evidenceReads.push(request.url()); });
    const rule = await openSummary(page);
    await expect(rule).toContainText('In use now');
    await expect(rule).toContainText('This rule has no checked examples yet.');
    await expect(rule.locator('#studio-view-active')).toBeVisible();
    await expect(studio(page)).not.toContainText(/Checked examples in use:|matched/i);
    expect(evidenceReads).toEqual([]);
    expect(await api(page, path)).toEqual(saved);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('an earlier revision, approved current run and newer current run retain distinct history labels', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const { path, active, state, draftProof } = await seed(page, fixture);
    const ui = studio(page);
    await ui.getByRole('button', { name: 'History and versions', exact: true }).click();
    await openDeveloperTools(page);
    const history = ui.getByText('Saved sample runs', { exact: true });
    await history.click();
    const entries = history.locator('..').locator('ol > li');
    for (const id of [active.approvedEvidenceId, draftProof, state.evidence.id]) {
      const index = state.evidenceHistory.findIndex(value => value.id === id);
      expect(index).toBeGreaterThanOrEqual(0);
      await expect(entries.nth(index).locator('small')).toContainText(id === state.evidence.id ? 'Current proposal' : 'Earlier run');
    }
    let results = await openProof(page, active.approvedEvidenceId);
    await expect(results.getByRole('heading', { name: 'Earlier examples', exact: true })).toBeVisible();
    await expect(results.getByText('Saved sample run · Earlier proposal', { exact: true })).toBeVisible();
    await expect(results.getByText('Latest run', { exact: true })).toHaveCount(0);
    await expect(results.getByText('Approved run', { exact: true })).toHaveCount(0);
    results = await openProof(page, draftProof);
    await expect(results.getByRole('heading', { name: 'Earlier examples', exact: true })).toBeVisible();
    await expect(results.getByText('Saved sample run · Earlier run for current proposal', { exact: true })).toBeVisible();
    await expect(results.getByText('Approved run', { exact: true })).toBeVisible();
    await expect(results.getByText('Latest run', { exact: true })).toHaveCount(0);
    results = await openProof(page, state.evidence.id);
    await expect(results.getByText('Saved sample run · Current proposal', { exact: true })).toBeVisible();
    await expect(results.getByText('Latest run', { exact: true })).toBeVisible();
    await expect(results.getByText('Approved run', { exact: true })).toHaveCount(0);
    expect(await api(page, path)).toEqual(state);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('case display uses scenario facts and observed results despite misleading authored IDs and labels', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const { path, state, draftProof, draftTitle } = await seed(page, fixture, true);
    const original = await api(page, path + '/evidence/' + draftProof);
    expect(original.passed).toBe(true);
    // Display-only projection: retain the actual compiled proof's scenario, expected and observed results.
    await page.route(`**/api/${path}/evidence/${draftProof}`, async route => {
      const response = await route.fetch(), proof = await response.json();
      for (const [index, report] of proof.reports.entries()) {
        report.id = `completed-in-fabricated-project-${index}`;
        report.label = 'No task was created in the fabricated project';
        proof.summary.cases[index].id = report.id;
        proof.summary.cases[index].label = report.label;
      }
      await route.fulfill({ status: 200, json: proof });
    });
    const mutations = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/extensions')) mutations.push(request.url()); });
    await openSavedChanges(page);
    const decision = studio(page).getByRole('region', { name: 'Rule', exact: true });
    const proposed = decision.getByRole('region', { name: 'Checked proposed behavior', exact: true });
    const completed = decision.getByRole('article', { name: `Example: Task completed in ${fixture.metadata.projectName}`, exact: true });
    await expect(completed).toBeVisible();
    await expect(completed).toContainText(draftTitle);
    await expect(proposed).not.toContainText('fabricated project');
    await expect(decision.getByRole('article', { name: /^Example \d+$/ }).first()).toBeVisible();
    const missing = decision.getByRole('article', { name: 'Example: The task could not be found.', exact: true });
    await expect(missing).toBeVisible();
    await expect(missing).toContainText('No change.');
    await expect(missing).not.toContainText('fabricated project');
    const denied = decision.getByRole('article', { name: 'Example: The task could not be checked because access was denied.', exact: true });
    await expect(denied).toContainText('No change.');
    const unavailable = decision.getByRole('article', { name: 'Example: Task details temporarily unavailable', exact: true });
    await expect(unavailable).toContainText('No change.');
    const unfinished = decision.getByRole('article', { name: `Example: Task is still unfinished in ${fixture.metadata.projectName}`, exact: true });
    await expect(unfinished).toContainText('No change.');
    expect(await api(page, path)).toEqual(state);
    expect(await api(page, path + '/evidence/' + draftProof)).toEqual(original);
    expect(mutations).toEqual([]); expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});
