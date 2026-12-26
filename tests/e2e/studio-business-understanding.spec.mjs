import { test, expect } from '@playwright/test';
import { openSummary, openSimulation, openConversation } from '../fixtures/studio-review.mjs';
import { addEarlierMessages, saveEarlierProposal } from '../fixtures/earlier-work.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { TASK_HOOK } from '../../src/extension-catalog.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';
import { taskCustomizationFixture } from '../fixtures/task-customization.mjs';

test('a different supported behavior keeps its exact supplied name and truthful summary after reload', async ({ page }, testInfo) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  const name = 'Review shipping priorities';
  try {
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: 'Continue as Maya' }).click();
    await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
    const rule = taskCustomizationFixture({ projectId: fixture.metadata.projectId, otherProjectId: fixture.metadata.otherProjectId, title: name });
    const { extensionId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name });
    const { contextToken } = await (await page.request.get(fixture.origin + '/api/session')).json();
    const api = async (path, body) => {
      const response = await page.request.post(`${fixture.origin}/api/${path}`, {
        headers: { 'x-session-context': contextToken, origin: fixture.origin }, data: body,
      });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    let saved = await api(`extensions/${extensionId}/compile`, {
      hookId: TASK_HOOK, source: rule.source, label: name, draftVersion: 0,
    });
    saved = await api(`extensions/${extensionId}/scenarios`, {
      revisionId: saved.draft.id, draftVersion: saved.draftVersion, cases: rule.cases,
    });
    saved = await api(`extensions/${extensionId}/simulate`, {
      revisionId: saved.draft.id, draftVersion: saved.draftVersion,
    });
    expect(saved.evidence.passed).toBe(true);
    expect(fixture.requests).toHaveLength(0);
    const exactState = async () => {
      const response = await page.request.get(`${fixture.origin}/api/extensions/${extensionId}`, { headers: { 'x-session-context': contextToken } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };

    await page.goto(`${fixture.origin}/#customization=${extensionId}`);
    const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
    const decision = studio.getByRole('region', { name: 'Rule', exact: true });
    await expect(studio.getByRole('heading', { name, exact: true })).toBeVisible();
    await openSummary(page);
    await expect(studio.locator('#studio-saved-change')).toBeVisible();
    await expect(studio.locator('.rs-rule-summary')).toContainText(`create a new task titled “${name}”`);
    await expect(studio.locator('.rs-rule-summary')).toContainText(fixture.metadata.projectName);
    await expect(studio.locator('.rs-rule-facts')).toContainText('A task is completed.');
    expect((await exactState()).extension.name).toBe(name);
    await expect((await openSimulation(page)).getByRole('article', { name: 'Example 1', exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('other-behavior-summary-simulation.png') });

    await page.reload();
    const reopened = page.getByRole('region', { name: 'Customization Studio', exact: true });
    await expect(reopened.getByRole('heading', { name, exact: true })).toBeVisible();
    await openSummary(page);
    await expect(reopened.locator('#studio-saved-change')).toBeVisible();
    await expect(reopened.locator('.rs-rule-summary')).toContainText(`create a new task titled “${name}”`);
    const reopenedDecision = reopened.getByRole('region', { name: 'Rule', exact: true });
    await openSimulation(page);
    await expect(reopenedDecision.getByRole('article', { name: 'Example 1', exact: true })).toBeVisible();
    expect((await exactState()).extension.name).toBe(name);
    const persisted = fixture.db.prepare('SELECT name FROM extensions WHERE id=?').get(extensionId);
    expect(persisted.name).toBe(name);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('opening the rule shows an unobscured decision and later arrivals never move the reader', async ({ page }, info) => {
  test.setTimeout(90_000);
  const fixture = await startAuthoringFixture({ missingDue: true });
  const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
  const composer = studio.getByLabel('Message to Daymark assistant', { exact: true });
  const decision = studio.getByRole('region', { name: 'Rule', exact: true });
  let release;
  const heading = studio.locator('#studio-saved-change'), approval = decision.getByRole('button', { name: 'Approve this draft', exact: true });
  const reachable = node => {
    const box = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  };
  try {
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: /^Continue as Maya/ }).click();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Customizations', exact: true }).click();
    const { extension: { id }, draft: { id: revisionId, suiteDigest }, draftVersion, evidence } = await saveEarlierProposal(fixture);
    addEarlierMessages(fixture.db, { extensionId: id }, [['host', 'The draft was saved and its examples passed.', { revisionId, draftVersion, suiteDigest, evidenceId: evidence.id }]]);
    await page.goto(`${fixture.origin}/#customization=${id}`);
    await expect(composer).toBeVisible();
    const { contextToken } = await (await page.request.get(fixture.origin + '/api/session')).json();
    const state = async () => {
      const response = await page.request.get(`${fixture.origin}/api/extensions/${id}`, { headers: { 'x-session-context': contextToken } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const before = await state(), providerCalls = fixture.requests.map(request => request.name);
    const tasksBefore = fixture.db.prepare('SELECT * FROM tasks ORDER BY id').all();
    const writes = [];
    page.on('request', request => {
      if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/')) writes.push(request.url());
    });
    const draft = 'Keep this unsent navigation question exactly.';
    await composer.fill(draft);
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 320, height: 740 }, { width: 683, height: 384 }]) {
      await page.setViewportSize(viewport);
      for (const invoker of ['header', 'conversation']) {
        const gate = Promise.withResolvers(), proofArrived = Promise.withResolvers(), sourceArrived = Promise.withResolvers();
        release = gate.resolve;
        const proofPath = `**/api/extensions/${id}/evidence/${before.evidence.id}`;
        const sourcePath = `**/api/extensions/${id}/revisions/${before.draft.id}`;
        await page.route(sourcePath, async route => {
          const response = await route.fetch();
          sourceArrived.resolve(); await gate.promise;
          try { await route.fulfill({ response }); } catch { /* Teardown can close a held page. */ }
        });
        await page.route(proofPath, async route => {
          const response = await route.fetch();
          proofArrived.resolve(); await gate.promise;
          try { await route.fulfill({ response }); } catch { /* Teardown can close a held page. */ }
        });
        await page.reload();
        await expect(composer).toHaveValue(draft);
        const link = invoker === 'header' ? studio.locator('#studio-view-saved')
          : studio.locator('.rs-message').getByRole('button', { name: 'See proposed change', exact: true });
        if (invoker === 'conversation' && !await link.isVisible() && viewport.width <= 900) await openConversation(page);
        if (invoker === 'conversation' || viewport.width <= 900) {
          await expect(link).toBeVisible();
          await link.click();
        } else {
          await expect(link).toBeAttached();
          await expect(link).toBeHidden();
        }
        await Promise.all([sourceArrived.promise, proofArrived.promise]);
        await expect(heading).toBeInViewport({ ratio: 1 });
        await expect(approval).toHaveCount(0);
        gate.resolve();
        await expect(approval).toBeEnabled();
        await expect(decision.locator('.rs-rule-facts')).toContainText('7 days');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (invoker === 'conversation') await expect(heading).toBeFocused();
        for (const target of [heading, approval]) {
          await expect(target).toBeInViewport({ ratio: 1 });
          expect(await target.evaluate(reachable)).toBe(true);
        }
        await page.screenshot({ path: info.outputPath(`decision-${viewport.width}-${invoker}.png`) });
        await openConversation(page);
        await expect(composer).toHaveValue(draft);
        await page.unroute(proofPath); await page.unroute(sourcePath);
      }
    }
    // Reading on while the examples are read again must keep the reader's place and focus.
    await page.setViewportSize({ width: 683, height: 384 });
    const proofPath = `**/api/extensions/${id}/evidence/${before.evidence.id}`;
    for (const gesture of ['wheel', 'touch']) {
      const gate = Promise.withResolvers(), proofArrived = Promise.withResolvers();
      release = gate.resolve;
      await page.route(proofPath, async route => {
        const response = await route.fetch();
        proofArrived.resolve(); await gate.promise;
        try { await route.fulfill({ response }); } catch { /* Teardown can close a held page. */ }
      });
      await page.reload();
      await openSummary(page);
      await proofArrived.promise;
      await expect(decision.locator('.rs-rule-facts')).toContainText('7 days');
      await expect(decision).toHaveCSS('overflow-y', 'auto');
      if (gesture === 'wheel') {
        const box = await decision.boundingBox();
        await page.mouse.move(box.x + 5, box.y + box.height - 10);
        await page.mouse.wheel(0, 60);
      } else {
        await decision.dispatchEvent('pointerdown', { pointerType: 'touch' });
        await decision.evaluate(element => { element.scrollTop += 60; });
      }
      await expect.poll(() => decision.evaluate(element => element.scrollTop)).toBeGreaterThan(20);
      const position = await decision.evaluate(element => element.scrollTop), focused = await page.evaluate(() => document.activeElement.id);
      gate.resolve();
      await expect(approval).toBeEnabled();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect.poll(async () => Math.abs(await decision.evaluate(element => element.scrollTop) - position)).toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => document.activeElement.id)).toBe(focused);
      await openConversation(page);
      await expect(composer).toHaveValue(draft);
      await page.unroute(proofPath);
    }
    expect(await state()).toEqual(before);
    expect(fixture.db.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(tasksBefore);
    expect(fixture.requests.map(request => request.name)).toEqual(providerCalls);
    expect(writes).toEqual([]);
  } finally { release?.(); await page.close(); await fixture.close(); }
});
