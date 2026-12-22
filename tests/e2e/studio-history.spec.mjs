import { test, expect } from '@playwright/test';
import { openSavedChanges } from '../fixtures/studio-review.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';

const studio = page => page.getByRole('region', { name: 'Customization Studio', exact: true });
async function api(page, path, body) {
  const session = await (await page.request.get(new URL('/api/session', page.url()).href)).json();
  const response = await page.request.fetch(new URL('/api/' + path, page.url()).href, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Session-Context': session.contextToken, origin: new URL(page.url()).origin }, data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

for (const viewport of [{ width: 1440, height: 1000 }, { width: 683, height: 384 }]) {
  const checked = viewport.width === 683;
  test(`${checked ? 'checked' : 'unchecked'} displaced changes remain discoverable and read-only after restart and reload (${viewport.width}px)`, async ({ page }, testInfo) => {
    const fixture = await startAuthoringFixture({ unconfigured: true });
    try {
      await page.setViewportSize(viewport);
      await page.goto(fixture.origin);
      await page.getByRole('button', { name: 'Continue as Maya' }).click();
      await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
      const example = fixture.metadata;
      const { extensionId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'History integration' });
      let state = await api(page, `extensions/${extensionId}/compile`, { hookId: 'TaskCompleted', source: example.source, label: 'History integration', draftVersion: 0 });
      const path = `extensions/${state.extension.id}`;
      const input = () => ({ revisionId: state.draft.id, draftVersion: state.draftVersion });
      state = await api(page, path + '/scenarios', { ...input(), cases: example.cases });
      state = await api(page, path + '/simulate', input());
      state = await api(page, path + '/approve', { ...input(), evidenceId: state.evidence.id });
      state = await api(page, path + '/activate', { ...input(), generation: state.selection.generation, evidenceId: state.approvedEvidenceId });
      const active = state.selection;
      const savedSource = example.source + '\n\n';
      state = await api(page, path + '/compile', { hookId: 'TaskCompleted', source: savedSource, label: 'Saved before restart', draftVersion: state.draftVersion });
      if (checked) {
        state = await api(page, path + '/scenarios', { ...input(), cases: example.cases });
        state = await api(page, path + '/simulate', input());
      }
      if (checked) expect(state.evidence.passed).toBe(true);
      else expect(state.evidence).toBeNull();
      expect(state.approved).toBe(false);
      const displaced = state;
      await page.goto(`${fixture.origin}/#customization=${state.extension.id}`);
      const ui = studio(page);
      await expect(ui.getByRole('heading', { name: 'History integration', exact: true })).toBeVisible();
      const composer = ui.getByLabel('Message to Daymark assistant', { exact: true });
      const unsent = 'Keep this unsent request while considering a restart.';
      await composer.fill(unsent);
      if (checked) {
        await openSavedChanges(page);
        await expect(ui.getByRole('button', { name: 'Approve this change', exact: true })).toBeEnabled();
      }
      const beginRestart = async () => {
        if (await ui.locator('.rs-preview').isVisible())
          await ui.getByRole('button', { name: 'Back to conversation', exact: true }).click();
        await ui.locator('#studio-view-active').click();
        await ui.getByRole('button', { name: 'Start changes from this version', exact: true }).click();
        const confirmation = ui.getByRole('article', { name: 'Start from version in use', exact: true });
        await confirmation.getByText('Saved version details', { exact: true }).click();
        await expect(confirmation).toContainText(`Saved draft version: ${displaced.draftVersion}`);
        await confirmation.getByText('Saved version details', { exact: true }).click();
        await page.screenshot({ path: testInfo.outputPath('restart-confirmation.png') });
        await expect(confirmation.getByRole('button', { name: 'Start from this version', exact: true })).toBeInViewport({ ratio: 1 });
        await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport({ ratio: 1 });
        await expect(ui.getByRole('button', { name: 'Approve this change', exact: true })).toHaveCount(0);
        await expect(ui.getByRole('button', { name: /^(Turn on for tasks completed)$/ })).toHaveCount(0);
        await expect(ui.getByLabel('Message to Daymark assistant', { exact: true })).toBeHidden();
        return confirmation;
      };
      const cancelled = await beginRestart();
      if (checked) {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.setViewportSize(viewport);
      }
      await cancelled.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(ui.locator('#studio-view-active')).toBeVisible();
      await expect(ui.locator('#studio-view-active')).toBeFocused();
      await expect(ui.locator('#studio-view-active')).toBeInViewport({ ratio: 1 });
      await expect(composer).toHaveValue(unsent);
      expect(await api(page, path)).toEqual(displaced);
      const confirmation = await beginRestart();
      const refused = page.waitForResponse(response => new URL(response.url()).pathname === '/api/' + path + '/restart');
      await confirmation.getByRole('button', { name: 'Start from this version', exact: true }).click();
      expect((await refused).status()).toBe(409);
      expect(await api(page, path)).toEqual(displaced);
      // The earlier app could restart; its saved history stays readable.
      createLifecycle(fixture.db).restart('maya', { extensionId, draftVersion: displaced.draftVersion,
        revisionId: active.revision.id, generation: active.generation }, () => {});
      const fresh = await api(page, path);
      expect(fresh.draft.id).not.toBe(displaced.draft.id);
      expect(fresh.selection).toEqual(active);
      expect(fresh.evidence).toBeNull();
      expect(fresh.approved).toBe(false);
      await page.reload();
      await expect(ui.getByRole('heading', { name: 'History integration', exact: true })).toBeVisible();
      await ui.getByRole('button', { name: 'More', exact: true }).click();
      const details = ui.locator('.rs-tools');
      await expect(details).toBeVisible();
      await expect(ui.getByRole('region', { name: 'Earlier versions', exact: true })).toContainText('Saved before restart');
      await expect(ui.getByRole('region', { name: 'What’s in use', exact: true })).toContainText('“History integration” is in use.');
      await expect(ui.getByRole('region', { name: 'Earlier versions', exact: true })).toContainText('Not in use');
      const inspection = ui.getByRole('button', { name: 'View technical details', exact: true });
      await expect(inspection).toHaveCount(1);
      await inspection.click();
      await expect(ui.getByRole('heading', { name: 'Earlier versions · read-only', exact: true })).toBeVisible();
      await expect(ui.getByRole('region', { name: 'Saved program', exact: true })).toContainText('These earlier changes are not in use. “History integration” is in use.');
      await expect(ui.getByLabel('Saved source for inspection', { exact: true })).toHaveText(savedSource);
      expect(await ui.getByLabel('Saved source for inspection', { exact: true }).textContent()).toBe(savedSource);
      await expect(ui.getByLabel('Compiled artifact for inspection', { exact: true })).toBeVisible();
      await expect(ui.getByRole('button', { name: 'Approve this change', exact: true })).toHaveCount(0);
      await expect(ui.getByRole('button', { name: 'Turn on for tasks completed', exact: true })).toHaveCount(0);
      const history = await api(page, path + '/history');
      expect(history.rows.find(row => row.operation === 'draft-superseded').revisionId).toBe(displaced.draft.id);
      expect(await api(page, path)).toEqual(fresh);
      expect(fixture.requests).toHaveLength(0);
    } finally { await fixture.close(); }
  });
}
