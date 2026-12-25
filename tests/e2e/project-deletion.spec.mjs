import { test, expect } from '@playwright/test';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { openWorkspaceTool } from '../fixtures/workspace-ui.mjs';
import { taskService } from '../../src/data.mjs';
import { teamProjectService } from '../../src/team-native.mjs';

for (const width of [1440, 390]) test(`an admin deletes a Team project and a lost reply can be retried at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const native = taskService(fixture.db), team = native.createProject('maya', { name: 'Trial team', mode: 'TEAM' });
    teamProjectService(fixture.db).addMember('maya', team.id, { userId: 'leo' });
    await page.goto(fixture.origin + '/#teamProject=' + team.id);
    await page.getByRole('button', { name: /^Continue as Maya/ }).click();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Tasks', exact: true }).click();
    for (const title of ['First', 'Second']) {
      await page.getByLabel('New task title').fill(title);
      await page.getByRole('button', { name: /^Add task/ }).click();
      await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Complete First', exact: true }).click();
    await expect(page.getByRole('button', { name: 'First, completed', exact: true })).toBeVisible();
    const open = async () => {
      const menu = await openWorkspaceTool(page, '.project-tools');
      await menu.getByRole('button', { name: 'Delete project', exact: true }).click();
    };
    const dialog = page.getByRole('dialog', { name: 'Delete “Trial team”?', exact: true });
    const confirm = dialog.getByRole('button', { name: 'Delete project', exact: true });
    await open();
    await expect(dialog).toContainText('2 tasks (1 still open), rules and discussions');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.project-tools > summary')).toBeFocused();
    expect(native.listProjects('leo').some(p => p.id === team.id)).toBe(true);

    await page.route('**/api/projects/' + team.id, async route => { await route.fetch(); await route.abort(); }, { times: 1 });
    await open();
    await confirm.click();
    await expect(dialog.getByRole('alert')).toHaveText('Daymark did not confirm the deletion. Try again.');
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('“Trial team” was deleted.', { exact: true })).toBeVisible();
    await expect(page.locator('#tasks-heading')).toBeFocused();
    await expect(page.locator('#tasks-heading')).not.toHaveText('Trial team');
    await expect(page.getByRole('navigation', { name: 'Projects' }).or(page.locator('#project-select')).getByText('Trial team')).toHaveCount(0);
    expect(native.listProjects('leo').some(p => p.id === team.id)).toBe(false);
    await page.reload();
    await expect(page.locator('#tasks-heading')).toBeVisible();
    await expect(page.getByText('Trial team')).toHaveCount(0);
  } finally { await page.close(); await fixture.close(); }
});

test('the last Personal project cannot be deleted, and a Team member is not offered deletion', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const native = taskService(fixture.db), team = native.createProject('maya', { name: 'Shared team', mode: 'TEAM' });
    teamProjectService(fixture.db).addMember('maya', team.id, { userId: 'leo' });
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: /^Continue as Leo/ }).click();
    const menu = await openWorkspaceTool(page, '.project-tools');
    await menu.getByRole('button', { name: 'Delete project', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('This is your only Personal project, so it can’t be deleted.');
    await expect(dialog.getByRole('button')).toHaveText(['Close']);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('navigation', { name: 'Projects' }).getByRole('button', { name: 'Shared team', exact: true }).click();
    await expect(page.getByRole('button', { name: 'View members', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete project', exact: true, includeHidden: true })).toHaveCount(0);
  } finally { await page.close(); await fixture.close(); }
});
