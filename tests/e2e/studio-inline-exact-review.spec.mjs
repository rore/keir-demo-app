import { test, expect } from '@playwright/test';
import { openConversation, openSavedChanges, openSummary, openSimulation, openTechnicalDetails } from '../fixtures/studio-review.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { TASK_HOOK } from '../../src/extension-catalog.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';
import { taskCustomizationFixture } from '../fixtures/task-customization.mjs';

const studio = page => page.getByRole('region', { name: 'Customization Studio', exact: true });
const review = page => studio(page).getByRole('region', { name: 'Rule', exact: true });
const behavior = page => studio(page).getByRole('article', { name: 'About this rule', exact: true });
const composer = page => studio(page).getByLabel('Message to Daymark assistant', { exact: true });
const turnOn = page => review(page).getByRole('button', { name: 'Turn on for tasks completed', exact: true });
const reviewLink = page => studio(page).locator('#studio-view-saved');
const decisions = page => review(page).getByRole('button', {
  name: /^(Approve this draft|Turn on for tasks completed)$/, disabled: false,
});
const draftInput = state => ({ revisionId: state.draft.id, draftVersion: state.draftVersion });

async function api(request, origin, path, data) {
  const session = await (await request.get(origin + '/api/session')).json();
  const response = await request.fetch(origin + '/api/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { origin, 'X-Session-Context': session.contextToken },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function seed(page, other, fixture) {
  const { origin, db, metadata } = fixture;
  await page.goto(origin);
  await page.getByRole('button', { name: /^Continue as Maya/ }).click();
  await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
  const second = await api(other, origin, 'session', { userId: 'maya' });
  const first = await (await page.request.get(origin + '/api/session')).json();
  expect(second.user.id).toBe(first.user.id);
  expect(second.contextToken).not.toBe(first.contextToken);

  const { extensionId } = admitTaskDraft(db, createLifecycle(db), { name: 'Exact proof review' });
  const path = 'extensions/' + extensionId;
  const write = (operation, data) => api(other, origin, path + '/' + operation, data);
  const draft = await write('compile', { hookId: TASK_HOOK, source: metadata.source, draftVersion: 0 });
  const saved = await write('scenarios', { ...draftInput(draft), cases: metadata.cases });
  expect(saved.selection.revision).toBeNull();
  return { extensionId, path, write, input: draftInput(saved) };
}

async function openItem(page, id) {
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Customizations', exact: true }).click();
  await page.locator(`[id="edit-${id}"]`).click();
  await expect(composer(page)).toBeVisible();
}

async function expectProof(page, id) {
  const proofId = review(page).getByText('Evidence: ' + id, { exact: true });
  await openTechnicalDetails(review(page));
  await expect(proofId).toBeVisible();
}

async function expectIllustration(page, expectedTitle) {
  await openSummary(page);
  await expect(behavior(page).locator('#studio-saved-change')).toBeVisible();
  await expect(behavior(page)).toContainText(`Create a task titled “${expectedTitle}”`);
  await expect(behavior(page)).not.toContainText('A full summary');
  await expect(behavior(page)).not.toContainText('Completed example task');
}

async function holdNext(page, url, { afterResponse = false } = {}) {
  const started = Promise.withResolvers(), released = Promise.withResolvers();
  await page.route(url, async route => {
    const response = afterResponse ? await route.fetch() : null;
    started.resolve(route.request());
    await released.promise;
    if (response) await route.fulfill({ response });
    else await route.continue();
  }, { times: 1 });
  return { started: started.promise, release: released.resolve };
}

test('the rule summary rejects artifact bytes that differ from the saved revision pin', async ({ page, request }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const { extensionId, input } = await seed(page, request, fixture);
    const url = `**/api/extensions/${extensionId}/revisions/${input.revisionId}`;
    const changedTitle = 'Unverified follow-up';
    await page.route(url, async route => {
      const response = await route.fetch();
      const saved = await response.json();
      const artifact = saved.artifact.replace(fixture.metadata.title, changedTitle);
      expect(artifact).not.toBe(saved.artifact);
      await route.fulfill({ response, json: { ...saved, artifact } });
    });
    const served = page.waitForResponse(response => response.url().endsWith(`/revisions/${input.revisionId}`));
    await openItem(page, extensionId);
    await served;
    await openSummary(page);
    await expect(behavior(page)).toContainText('A full summary of this rule is unavailable.');
    await expect(behavior(page)).not.toContainText(changedTitle);
    await page.unroute(url);
    await page.reload();
    await expectIllustration(page, fixture.metadata.title);
  } finally { await fixture.close(); }
});

test('a competing approval cannot substitute its proof during turn-on', async ({ page, request }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true, projectName: 'Studio QA' });
  let hold;
  try {
    const { origin, metadata } = fixture;
    const { extensionId, path, write, input } = await seed(page, request, fixture);
    const proofB = (await write('simulate', input)).evidence;
    const proofA = (await write('simulate', input)).evidence;
    expect(proofA.passed && proofB.passed).toBe(true);
    expect(proofA.id).not.toBe(proofB.id);
    const approvedA = await write('approve', { ...input, evidenceId: proofA.id });

    await openItem(page, extensionId);
    await expectIllustration(page, metadata.title);
    await expect(behavior(page)).toContainText('A task is completed.');
    await expect(behavior(page)).toContainText('in “Studio QA”');
    await composer(page).fill('Keep my unsent next change');
    await openSummary(page);
    await openSavedChanges(page);
    await expect(review(page).locator('#studio-review-heading')).toBeVisible();
    await expect(turnOn(page)).toBeEnabled();
    await expectProof(page, proofA.id);

    const url = `${origin}/api/${path}/activate`;
    const activateBodies = [];
    page.on('request', pending => {
      if (pending.method() === 'POST' && pending.url() === url) activateBodies.push(pending.postDataJSON());
    });
    hold = await holdNext(page, url);
    await turnOn(page).click();
    const pending = await hold.started;
    const requestA = { ...input, generation: approvedA.selection.generation, evidenceId: proofA.id };
    expect(pending.postDataJSON()).toEqual(requestA);
    const approvedB = await write('approve', { ...input, evidenceId: proofB.id });
    expect(approvedB.evidence.id).toBe(proofA.id);
    expect(approvedB.approvedEvidenceId).toBe(proofB.id);
    expect(approvedB.selection).toEqual(approvedA.selection);
    expect(approvedB.history).toEqual(approvedA.history);

    const conflict = page.waitForResponse(response => response.url() === url && response.request().method() === 'POST');
    const readback = page.waitForResponse(response => response.url() === `${origin}/api/${path}` && response.request().method() === 'GET');
    hold.release();
    expect((await conflict).status()).toBe(409);
    expect(await (await readback).json()).toMatchObject({ approvedEvidenceId: proofB.id, selection: approvedB.selection });
    // The page says why nothing was turned on, and shows the version that is approved now.
    await expect(studio(page).getByRole('alert')).toContainText('Your decision was not saved');
    await expect(composer(page)).toHaveValue('Keep my unsent next change');
    await expectProof(page, proofB.id);
    const afterConflict = await api(request, origin, path);
    expect(afterConflict.selection).toEqual(approvedB.selection);
    expect(afterConflict.history).toEqual(approvedB.history);
    expect(afterConflict.approvedEvidenceId).toBe(proofB.id);
    expect(activateBodies).toEqual([requestA]);

    await openSummary(page);
    await openSimulation(page);
    await expect(turnOn(page)).toBeEnabled();
    await expectProof(page, proofB.id);
    const activated = page.waitForResponse(response => response.url() === url && response.request().method() === 'POST');
    await turnOn(page).click();
    expect((await activated).ok()).toBe(true);
    await expect(review(page).getByText('In use now', { exact: true })).toBeVisible();
    const afterTurnOn = await api(request, origin, path);
    expect(afterTurnOn.selection).toMatchObject({ generation: approvedB.selection.generation + 1,
      revision: { id: input.revisionId }, approvedEvidenceId: proofB.id });
    expect(afterTurnOn.history).toHaveLength(approvedB.history.length + 1);
    expect(activateBodies).toEqual([requestA, { ...requestA, evidenceId: proofB.id }]);
    await expectIllustration(page, metadata.title);
    await expect(composer(page)).toHaveValue('Keep my unsent next change');

    const revised = taskCustomizationFixture({ projectId: metadata.projectId, otherProjectId: metadata.otherProjectId,
      title: 'Revised example follow-up' });
    const draft = await write('compile', { hookId: TASK_HOOK, source: revised.source, draftVersion: input.draftVersion });
    const saved = await write('scenarios', { ...draftInput(draft), cases: revised.cases });
    expect(saved.evidence).toBeNull();
    await page.reload();
    await expectIllustration(page, revised.metadata.title);
    await expect(behavior(page).getByText(metadata.title, { exact: true })).toHaveCount(0);
    await expect(behavior(page).getByRole('button', { name: 'Check this revised change', exact: true })).toBeEnabled();
    expect(fixture.requests).toEqual([]);
  } finally { hold?.release(); await fixture.close(); }
});

for (const committed of [false, true]) test(`lost turn-on response and failed reread ${committed ? 'recover the committed selection' : 'require fresh proof and a new click'}`, async ({ page, request }, testInfo) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    if (committed) await page.setViewportSize({ width: 390, height: 844 });
    const { origin } = fixture;
    const { extensionId, path, write, input } = await seed(page, request, fixture);
    const proof = (await write('simulate', input)).evidence;
    const approved = await write('approve', { ...input, evidenceId: proof.id });
    const read = `${origin}/api/${path}`, activate = `${read}/activate`;
    const decisionsSent = [];
    await openItem(page, extensionId);
    await openSimulation(page);
    await expectProof(page, proof.id);
    await expect(turnOn(page)).toBeEnabled();
    await page.route(activate, async route => {
      decisionsSent.push(route.request().postDataJSON());
      if (decisionsSent.length === 1) {
        if (committed) expect((await route.fetch()).ok()).toBe(true);
        return route.abort('failed');
      }
      await route.continue();
    });
    let reads = 0;
    await page.route(read, async route => {
      reads++;
      return reads === 2 ? route.abort('failed') : route.continue();
    });
    await turnOn(page).click();
    const alert = studio(page).getByRole('alert');
    await expect(alert).toContainText('Daymark can’t tell whether your request was saved. Saved state could not be checked.');
    await expect(alert).not.toContainText('was not saved');
    await expect(decisions(page)).toHaveCount(0);
    await expect(review(page).getByRole('region', { name: 'Checked proposed behavior' })).toHaveCount(0);
    await expect(behavior(page).getByText('Saved status unverified', { exact: true })).toBeVisible();
    await expect(behavior(page)).not.toContainText(/Approved · Off|Turning it on is your last step|In use now/);
    await page.screenshot({ path: testInfo.outputPath('unverified-selection.png') });
    const afterLoss = await api(request, origin, path);
    const body = { ...input, generation: approved.selection.generation, evidenceId: proof.id };
    expect(decisionsSent).toEqual([body]);

    if (committed) {
      expect(afterLoss.selection).toMatchObject({ revision: { id: input.revisionId },
        generation: approved.selection.generation + 1, approvedEvidenceId: proof.id });
      await alert.getByRole('button', { name: 'Check saved state', exact: true }).click();
      await expect(review(page).getByText('In use now', { exact: true })).toBeVisible();
      await expectProof(page, proof.id);
      await expect(decisions(page)).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('verified-selection.png') });
      expect(decisionsSent).toEqual([body]);
      expect((await api(request, origin, path)).selection).toEqual(afterLoss.selection);
      expect(fixture.requests).toEqual([]);
      return;
    }
    expect(afterLoss.selection).toEqual(approved.selection);
    const proofUrl = `${read}/evidence/${proof.id}`;
    await page.route(proofUrl, route => route.abort('failed'), { times: 1 });
    await alert.getByRole('button', { name: 'Check saved state', exact: true }).click();
    await expect(review(page).getByRole('alert')).toContainText('The exact saved change and its examples could not be confirmed');
    await expect(decisions(page)).toHaveCount(0);
    expect(decisionsSent).toEqual([body]);
    await review(page).getByRole('button', { name: 'Check saved results again', exact: true }).click();
    await expectProof(page, proof.id);
    await expect(turnOn(page)).toBeEnabled();
    expect(decisionsSent).toEqual([body]);
    await turnOn(page).click();
    await expect(review(page).getByText('In use now', { exact: true })).toBeVisible();
    expect(decisionsSent).toEqual([body, body]);
    expect((await api(request, origin, path)).selection).toMatchObject({ generation: approved.selection.generation + 1, approvedEvidenceId: proof.id });
    expect(fixture.requests).toEqual([]);
  } finally { await fixture.close(); }
});

for (const changed of ['proof', 'approval', 'selection generation']) for (const atWrite of [false, true]) {
  test(`turn-on rejects changed ${changed} ${atWrite ? 'at write' : 'before dispatch'} without substituting a decision`, async ({ page, request }) => {
    const fixture = await startAuthoringFixture({ unconfigured: true });
    let hold;
    try {
      const { origin } = fixture;
      const { extensionId, path, write, input } = await seed(page, request, fixture);
      const proof = (await write('simulate', input)).evidence;
      const approved = await write('approve', { ...input, evidenceId: proof.id });
      const activation = { ...input, generation: approved.selection.generation, evidenceId: proof.id };
      const url = `${origin}/api/${path}/activate`, sent = [];
      await openItem(page, extensionId);
      await openSimulation(page);
      await expectProof(page, proof.id);
      await expect(turnOn(page)).toBeEnabled();
      page.on('request', pending => { if (pending.url() === url) sent.push(pending.postDataJSON()); });
      if (atWrite) {
        hold = await holdNext(page, url);
        await turnOn(page).click();
        expect((await hold.started).postDataJSON()).toEqual(activation);
      }
      if (changed === 'selection generation') {
        const selected = await write('activate', activation);
        await write('disable', { generation: selected.selection.generation });
      } else if (changed === 'proof') {
        fixture.db.prepare('UPDATE extension_evidence SET passed=0 WHERE id=?').run(proof.id);
      } else {
        fixture.db.prepare("DELETE FROM extension_approvals WHERE owner_id='maya' AND revision_id=?").run(input.revisionId);
      }
      const latest = await api(request, origin, path);
      if (changed === 'selection generation') {
        expect(latest.selection).toEqual({ ...approved.selection, generation: approved.selection.generation + 2 });
        expect(latest.approvedEvidenceId).toBe(proof.id);
        expect(latest.evidence).toEqual(approved.evidence);
      } else {
        expect(latest.selection).toEqual(approved.selection);
        if (changed === 'proof') expect(latest.evidence).toEqual({ ...approved.evidence, passed: false });
        else expect(latest.evidence).toEqual(approved.evidence);
        expect(latest.approvedEvidenceId).toBeNull();
      }
      if (atWrite) {
        const conflict = page.waitForResponse(response => response.url() === url);
        hold.release();
        expect((await conflict).status()).toBe(409);
      } else {
        await turnOn(page).click();
      }
      await expect(studio(page).getByRole('alert')).toContainText(atWrite ? 'Your decision was not saved' : 'Your decision was not sent');
      const current = await api(request, origin, path);
      expect(current.selection).toEqual(latest.selection);
      expect(current.history).toEqual(latest.history);
      expect(current.approvedEvidenceId).toBe(latest.approvedEvidenceId);
      expect(sent).toEqual(atWrite ? [activation] : []);
      expect(fixture.requests).toEqual([]);
    } finally { hold?.release(); await fixture.close(); }
  });
}

test('a held source read cannot offer a decision for an earlier draft when nothing is in use', async ({ page, request }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  let hold;
  try {
    const { origin, metadata } = fixture;
    const { extensionId, path, write, input } = await seed(page, request, fixture);
    const checked = await write('simulate', input);
    expect(checked.evidence.passed).toBe(true);
    const mutations = [];
    page.on('request', pending => {
      if (pending.method() === 'POST' && pending.url().startsWith(`${origin}/api/${path}/`)) mutations.push(pending.url());
    });
    const source = `${origin}/api/${path}/revisions/${input.revisionId}`;
    const arrived = Promise.withResolvers(), released = Promise.withResolvers();
    hold = { started: arrived.promise, release: released.resolve };
    let sources = 0;
    await page.route(source, async route => {
      const response = await route.fetch();
      if (++sources === 2) {
        arrived.resolve();
        await released.promise;
      }
      await route.fulfill({ response });
    });
    await openItem(page, extensionId);
    await openSummary(page);
    await hold.started;
    await expect(decisions(page)).toHaveCount(0);
    const changed = await write('compile', { hookId: TASK_HOOK, source: metadata.source, draftVersion: input.draftVersion });
    expect(changed.draft.id).not.toBe(input.revisionId);
    expect(changed.selection.revision).toBeNull();

    const fresh = page.waitForResponse(response => response.url() === `${origin}/api/${path}` && response.request().method() === 'GET');
    hold.release();
    expect(await (await fresh).json()).toMatchObject({ draft: { id: changed.draft.id }, draftVersion: changed.draftVersion });
    await expect(review(page)).toContainText(/earlier saved|read-only|could not be confirmed/i);
    await expectProof(page, checked.evidence.id);
    await expect(decisions(page)).toHaveCount(0);
    expect(mutations).toEqual([]);
    expect(fixture.requests).toEqual([]);
  } finally { hold?.release(); await fixture.close(); }
});

test('scrolling while a turn-off response is held leaves conversation focus in place', async ({ page, request }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  let hold;
  try {
    const { origin } = fixture;
    const { extensionId, path, write, input } = await seed(page, request, fixture);
    const checked = await write('simulate', input);
    const approved = await write('approve', { ...input, evidenceId: checked.evidence.id });
    await write('activate', { ...input, generation: approved.selection.generation, evidenceId: checked.evidence.id });

    // Hold the real turn-off reply over a conversation long enough to scroll.
    await page.route(url => url.pathname === '/api/authoring', async route => {
      const response = await route.fetch();
      const authoring = await response.json();
      const messages = Array.from({ length: 12 }, (_, index) => ({
        id: `turn-off-history-${index}`, conversationId: 'turn-off-history', role: 'assistant', kind: 'text',
        text: `Earlier explanation ${index + 1}. Tasks admitted before turning this rule off keep their original history.`,
      }));
      await route.fulfill({ response, json: { ...authoring, transcript: { messages, next: null } } });
    });
    await openItem(page, extensionId);
    await page.setViewportSize({ width: 390, height: 420 });
    await openSummary(page);
    await openSimulation(page);
    await expect(review(page).getByText('In use now', { exact: true })).toBeVisible();
    const log = studio(page).getByRole('log');
    const disable = studio(page).locator('#studio-turn-off'), url = `${origin}/api/${path}/disable`;
    hold = await holdNext(page, url, { afterResponse: true });
    await disable.click();
    await studio(page).getByRole('group', { name: 'Confirm turn off', exact: true }).getByRole('button', { name: 'Turn off', exact: true }).click();
    await hold.started;
    await openConversation(page);
    await expect(log).toHaveCSS('overflow-y', 'auto');
    await expect(log.getByText(/^Earlier explanation 12\./)).toBeAttached();
    await composer(page).focus();
    const top = await log.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    });
    expect(top).toBeGreaterThan(0);
    await log.hover({ position: { x: 5, y: 5 } });
    await page.mouse.wheel(0, -320);
    await expect.poll(() => log.evaluate(element => element.scrollTop)).toBeLessThan(top);
    await expect(composer(page)).toBeFocused();

    const disabled = page.waitForResponse(response => response.url() === url && response.request().method() === 'POST');
    hold.release();
    expect(await (await disabled).json()).toMatchObject({ selection: { revision: null } });
    await expect(disable).toHaveCount(0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(composer(page)).toBeFocused();
    expect(fixture.requests).toEqual([]);
  } finally { hold?.release(); await fixture.close(); }
});

test('a confirmed project mismatch distinguishes the expected and actual projects when both names are missing', async ({ page, request }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const { origin, metadata } = fixture;
    const { extensionId, path, write, input } = await seed(page, request, fixture);
    const checked = await write('simulate', input);
    // Preserve real evidence IDs and task results while exercising a display-only mismatch projection.
    await page.route(`${origin}/api/${path}/evidence/${checked.evidence.id}`, async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const proof = await response.json(), example = proof.reports[0];
      expect(example.report.observed.effect).toBe('CONFIRMED');
      const expected = example.expected.createdTasks[0], observed = example.report.observed.createdTasks[0];
      expect(expected.projectId).toBe(metadata.projectId);
      delete expected.projectName;
      delete observed.projectName;
      expected.projectId = 'unknown-expected-project';
      observed.projectId = 'unknown-observed-project';
      example.report.status = 'FAIL';
      example.report.mismatches = [{ stage: 'CALLS', code: 'MISMATCH' }];
      const facts = proof.summary.cases.find(item => item.id === example.id);
      facts.status = 'FAIL'; facts.verification = 'mismatched'; facts.outcome = 'mismatch';
      facts.expected.createdTasks = structuredClone(example.expected.createdTasks);
      facts.actual.observed = structuredClone(example.report.observed);
      facts.mismatches = structuredClone(example.report.mismatches);
      proof.summary.statuses[0] = 'FAIL';
      proof.summary.counts.verification.matched--; proof.summary.counts.verification.mismatched++;
      proof.summary.counts.outcome.changed--; proof.summary.counts.outcome.mismatch++;
      proof.passed = false;
      await route.fulfill({ response, json: proof });
    });

    await openItem(page, extensionId);
    await expectIllustration(page, metadata.title);
    await openSimulation(page);
    const outcomes = review(page).getByRole('article', { name: 'Example 1', exact: true }).locator('dd');
    await expect(outcomes.filter({ hasText: /the expected example project/i })).toBeVisible();
    await expect(outcomes.filter({ hasText: /the different example project/i })).toBeVisible();
    await expect(review(page)).toContainText('The created task used a different project than expected.');
    await expect(review(page)).toContainText('Could not be confirmed');
    await expect(decisions(page)).toHaveCount(0);
    expect(fixture.requests).toEqual([]);
  } finally { await fixture.close(); }
});
