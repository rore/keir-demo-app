import { test, expect } from '@playwright/test';
import { openSummary } from '../fixtures/studio-review.mjs';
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
    const decision = studio.getByRole('article', { name: 'Current decision', exact: true });
    await expect(studio.getByRole('heading', { name, exact: true })).toBeVisible();
    await openSummary(page);
    await expect(studio.getByRole('heading', { name: 'Summary', exact: true })).toBeVisible();
    await expect(studio.locator('.rs-rule-summary')).toContainText(`create a new task titled “${name}”`);
    await expect(studio.locator('.rs-rule-summary')).toContainText(fixture.metadata.projectName);
    await expect(studio.locator('.rs-rule-facts')).toContainText('A task is completed.');
    expect((await exactState()).extension.name).toBe(name);
    await studio.locator('#studio-view-saved').click();
    await expect(studio.getByRole('heading', { name: 'Summary', exact: true })).toBeFocused();
    await studio.getByRole('button', { name: 'View simulation', exact: true }).click();
    await expect(decision.getByRole('heading', { name: 'Simulation', exact: true })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('other-behavior-summary-simulation.png') });

    await page.reload();
    const reopened = page.getByRole('region', { name: 'Customization Studio', exact: true });
    await expect(reopened.getByRole('heading', { name, exact: true })).toBeVisible();
    await openSummary(page);
    await expect(reopened.getByRole('heading', { name: 'Summary', exact: true })).toBeVisible();
    await expect(reopened.locator('.rs-rule-summary')).toContainText(`create a new task titled “${name}”`);
    const reopenedDecision = reopened.getByRole('article', { name: 'Current decision', exact: true });
    await reopened.locator('#studio-view-saved').click();
    await expect(reopened.getByRole('heading', { name: 'Summary', exact: true })).toBeFocused();
    await reopened.getByRole('button', { name: 'View simulation', exact: true }).click();
    await expect(reopenedDecision.getByRole('heading', { name: 'Simulation', exact: true })).toBeFocused();
    expect((await exactState()).extension.name).toBe(name);
    const persisted = fixture.db.prepare('SELECT name FROM extensions WHERE id=?').get(extensionId);
    expect(persisted.name).toBe(name);
    expect(fixture.requests).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('proposal links settle on an unobscured Summary while View simulation remains a separate destination at desktop, narrow and short sizes', async ({ page }, info) => {
  test.setTimeout(90_000);
  const fixture = await startAuthoringFixture({ missingDue: true });
  const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
  const composer = studio.getByLabel('Message to Daymark assistant', { exact: true });
  const decision = studio.getByRole('article', { name: 'Current decision', exact: true });
  let release;
  const expectDestination = async name => {
    const heading = studio.getByRole('heading', { name, exact: true });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect.poll(() => heading.evaluate(node => {
      const region = node.closest('.read-studio');
      const log = region.querySelector('.rs-messages');
      const scroller = getComputedStyle(region).overflowY === 'auto' ? region : log;
      const bounds = scroller.getBoundingClientRect(), rect = node.getBoundingClientRect();
      const stickyBottom = Math.max(0, ...[...region.querySelectorAll(':scope > .rs-header, :scope > .rs-status-summary')]
        .filter(element => getComputedStyle(element).position === 'sticky')
        .map(element => element.getBoundingClientRect().bottom));
      return rect.top >= Math.max(0, bounds.top, stickyBottom) - 1
        && rect.bottom <= Math.min(innerHeight, bounds.bottom) + 1;
    })).toBe(true);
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
        await expect(link).toHaveAccessibleName('See proposed change');
        if (viewport.width === 320 && invoker === 'header') {
          await expect(link).toHaveText('Proposed behavior');
          await expect(link).toBeInViewport();
        }
        await link.click();
        await sourceArrived.promise;
        gate.resolve();
        await expect(studio.locator('.rs-rule-summary')).toContainText('give it a due date exactly 7 days after it was added');
        await expect(decision).toBeHidden();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expectDestination('Summary');
        await expect(composer).toHaveValue(draft);
        await studio.getByRole('button', { name: 'View simulation', exact: true }).click();
        await proofArrived.promise;
        await expect(decision.getByRole('button', { name: 'Approve this change', exact: true })).toBeEnabled();
        await expectDestination('Simulation');
        await decision.getByRole('button', { name: 'Go to approval', exact: true }).click();
        await expect(decision.getByRole('button', { name: 'Approve this change', exact: true })).toBeEnabled();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(decision.locator('#studio-decision-step')).toBeFocused();
        const approval = decision.getByRole('button', { name: 'Approve this change', exact: true });
        const geometry = await approval.evaluate(node => ({
          viewport: { width: innerWidth, height: innerHeight }, action: node.getBoundingClientRect().toJSON(),
          frames: ['.workspace', '.studio-main', '.rs-header', '.rs-messages', '#studio-decision-step'].map(selector => {
            const element = document.querySelector(selector);
            return { selector, box: element.getBoundingClientRect().toJSON(), top: element.scrollTop, height: element.scrollHeight };
          }),
        }));
        await info.attach(`go-approval-${viewport.width}-${invoker}-geometry`, { body: JSON.stringify(geometry), contentType: 'application/json' });
        await page.screenshot({ path: info.outputPath(`go-approval-${viewport.width}-${invoker}.png`) });
        await expect(approval).toBeInViewport({ ratio: 1 });
        expect(await approval.evaluate(node => {
          const box = node.getBoundingClientRect(), root = node.closest('.read-studio');
          const header = root.querySelector('.rs-header'), sticky = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : 0;
          return box.top >= sticky && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        })).toBe(true);
        await expect(composer).toHaveValue(draft);
        await page.unroute(proofPath); await page.unroute(sourcePath);
      }
    }
    // Reading the transcript must cancel the late anchor without changing focus.
    await page.setViewportSize({ width: 683, height: 384 });
    const gate = Promise.withResolvers(), proofArrived = Promise.withResolvers();
    release = gate.resolve;
    const proofPath = `**/api/extensions/${id}/evidence/${before.evidence.id}`;
    await page.route(proofPath, async route => {
      const response = await route.fetch();
      proofArrived.resolve(); await gate.promise;
      try { await route.fulfill({ response }); } catch { /* Teardown can close a held page. */ }
    });
    // Keep the loaded same-proof snapshot visible while its explicit reread is held.
    // A first-load placeholder has no overflow in the separate document view.
    await expect(studio.locator('.rs-rule-summary')).toContainText('give it a due date exactly 7 days after it was added');
    await studio.locator('#studio-view-saved').click();
    await expectDestination('Summary');
    await studio.getByRole('button', { name: 'View simulation', exact: true }).click();
    await proofArrived.promise;
    await expectDestination('Simulation');
    await expect(decision.getByRole('button', { name: 'Go to approval', exact: true })).toBeDisabled();
    const scroller = studio.locator('.rs-messages');
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    const status = studio.locator('.rs-header');
    const bounds = await status.boundingBox();
    expect(bounds).not.toBeNull();
    const logBounds = await scroller.boundingBox();
    const point = { x: logBounds.x + 5, y: logBounds.y + 5 };
    const previousScroll = await scroller.evaluate(element => element.scrollTop);
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(previousScroll + 20);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const readingPosition = await scroller.evaluate(element => element.scrollTop);
    const summary = decision.getByRole('heading', { name: 'Simulation', exact: true });
    const readingTop = await summary.evaluate(element => element.getBoundingClientRect().top);
    await expect(summary).toBeFocused();
    expect(await status.boundingBox()).toEqual(bounds);
    gate.resolve();
    await expect(decision.getByRole('button', { name: 'Approve this change', exact: true })).toBeEnabled();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect.poll(async () => Math.abs(await scroller.evaluate(element => element.scrollTop) - readingPosition)).toBeLessThanOrEqual(2);
    await expect.poll(async () => Math.abs(await summary.evaluate(element => element.getBoundingClientRect().top) - readingTop)).toBeLessThanOrEqual(2);
    await expect(summary).toBeFocused();
    await expect(composer).toHaveValue(draft);
    await page.unroute(proofPath);
    // Pointer reading on the transcript scroller must also cancel a pending anchor,
    // even when focus remains on Summary (as with a scrollbar/touch gesture).
    const pointerGate = Promise.withResolvers(), pointerProof = Promise.withResolvers();
    release = pointerGate.resolve;
    await page.route(proofPath, async route => {
      const response = await route.fetch();
      pointerProof.resolve(); await pointerGate.promise;
      try { await route.fulfill({ response }); } catch { /* Teardown can close a held page. */ }
    });
    // Reuse the same visible snapshot so a real scrollbar/touch reading gesture is possible.
    await expect(studio.locator('.rs-rule-summary')).toContainText('give it a due date exactly 7 days after it was added');
    await studio.locator('#studio-view-saved').click();
    await expectDestination('Summary');
    await studio.getByRole('button', { name: 'View simulation', exact: true }).click();
    await pointerProof.promise;
    await expectDestination('Simulation');
    await expect(decision.getByRole('button', { name: 'Go to approval', exact: true })).toBeDisabled();
    // Dispatch on the real transcript scroller; changing scrollTop emulates the
    // browser's scrollbar movement without assuming OS scrollbar coordinates.
    await scroller.dispatchEvent('pointerdown', { pointerType: 'touch' });
    await scroller.evaluate(element => { element.scrollTop += 120; });
    const pointerPosition = await scroller.evaluate(element => element.scrollTop);
    const pointerTop = await summary.evaluate(element => element.getBoundingClientRect().top);
    await expect(summary).toBeFocused();
    pointerGate.resolve();
    await expect(decision.getByRole('button', { name: 'Approve this change', exact: true })).toBeEnabled();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect.poll(async () => Math.abs(await scroller.evaluate(element => element.scrollTop) - pointerPosition)).toBeLessThanOrEqual(2);
    await expect.poll(async () => Math.abs(await summary.evaluate(element => element.getBoundingClientRect().top) - pointerTop)).toBeLessThanOrEqual(2);
    await expect(summary).toBeFocused();
    await page.unroute(proofPath);
    expect(await state()).toEqual(before);
    expect(fixture.db.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(tasksBefore);
    expect(fixture.requests.map(request => request.name)).toEqual(providerCalls);
    expect(writes).toEqual([]);
  } finally { release?.(); await page.close(); await fixture.close(); }
});
