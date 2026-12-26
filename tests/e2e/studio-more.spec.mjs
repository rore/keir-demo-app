import { test, expect, chromium } from '@playwright/test';
import { addEarlierMessages } from '../fixtures/earlier-work.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';

const studio = page => page.getByRole('region', { name: 'Customization Studio', exact: true });
const composer = page => studio(page).getByLabel('Message to Daymark assistant', { exact: true });
const more = page => studio(page).getByRole('region', { name: 'Versions and settings', exact: true });
const developerTools = page => more(page).locator('details.rs-developer-tools');
async function read(page, path) {
  return page.evaluate(async path => {
    const session = await (await fetch('/api/session')).json();
    const response = await fetch('/api/' + path, { headers: { 'X-Session-Context': session.contextToken } });
    if (!response.ok) throw new Error('Synthetic read failed: ' + response.status);
    return response.json();
  }, path);
}
async function enter(page, fixture) {
  await page.goto(fixture.origin);
  await page.getByRole('button', { name: /^Continue as Maya/ }).click();
  await expect(page.locator('.user-tools button[aria-pressed="true"]')).toHaveAttribute('value', 'maya');
}
async function openItem(page, id) {
  const mobile = page.getByLabel('Destination', { exact: true });
  if (await mobile.isVisible()) await mobile.selectOption('customizations');
  else await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Customizations', exact: true }).click();
  await page.locator('#edit-' + id).click();
  await expect(composer(page)).toBeVisible();
}
async function openMore(page) {
  await studio(page).getByRole('button', { name: 'History and versions', exact: true }).click();
  await expect(more(page).getByRole('heading', { name: 'Versions and settings', exact: true })).toBeFocused();
  await expect(developerTools(page)).toHaveJSProperty('open', false);
}
async function openDeveloperTools(page) {
  await developerTools(page).locator(':scope > summary').focus();
  await page.keyboard.press('Enter');
  await expect(developerTools(page)).toHaveJSProperty('open', true);
  await expect(developerTools(page).getByText('Technical information for setup and troubleshooting.', { exact: true })).toBeVisible();
}
function recordWrites(page) {
  const writes = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/')) writes.push(request.url());
  });
  return writes;
}

for (const viewport of [{ width: 1440, height: 1000 }, { width: 320, height: 740 }, { width: 683, height: 384 }]) {
  test(`More separates ordinary versions from explicit developer tools at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    const fixture = await startAuthoringFixture();
    try {
      const lifecycle = createLifecycle(fixture.db);
      const first = admitTaskDraft(fixture.db, lifecycle, { name: 'First More example' }).extensionId;
      const second = admitTaskDraft(fixture.db, lifecycle, { name: 'A longer rule title for the same version controls' }).extensionId;
      await page.setViewportSize(viewport);
      await enter(page, fixture);
      const writes = recordWrites(page), before = await read(page, `extensions/${first}`);
      const secondBefore = await read(page, `extensions/${second}`);
      const setup = await read(page, 'authoring/setup');
      expect(setup.configuration).toMatchObject({ status: 'ready', provider: 'openai', model: 'gpt-5.6-terra' });
      await openItem(page, first);
      const header = studio(page).locator('.rs-header');
      const actions = header.getByRole('group', { name: 'Customization actions' });
      const history = actions.getByRole('button', { name: 'History and versions', exact: true });
      async function actionOffset() {
        const [frame, row, title, control] = await Promise.all([header.boundingBox(), actions.boundingBox(),
          header.getByRole('heading').boundingBox(), history.boundingBox()]);
        expect(row.y).toBeGreaterThanOrEqual(title.y + title.height);
        expect(await history.evaluate(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })).toBe(true);
        return control.x - frame.x;
      }
      const firstOffset = viewport.width <= 900 ? await actionOffset() : null;
      const draft = 'Keep this unsent question while I inspect versions and settings.';
      await composer(page).fill(draft);
      await openMore(page);
      const panel = more(page), tools = developerTools(page);
      const use = panel.getByRole('region', { name: 'What’s in use', exact: true });
      const earlier = panel.getByRole('region', { name: 'Earlier versions', exact: true });
      const currentUse = before.selection.revision ? before.selection.eligible
        ? `“${before.selection.revision.extensionName}” is in use.`
        : 'The saved setup could not be checked. Its use is unverified.' : 'No customization is in use.';
      await expect(use.getByRole('heading', { name: 'What’s in use', exact: true })).toBeVisible();
      await expect(use).toContainText(currentUse);
      await expect(earlier.getByRole('heading', { name: 'Earlier versions', exact: true })).toBeVisible();
      await expect(earlier).toContainText('No earlier versions yet.');
      const restore = panel.getByRole('region', { name: 'Restore an earlier version', exact: true });
      expect(before.restoreTargets).toEqual([]);
      expect(before.restoreTargetsNext).toBeFalsy();
      await expect(restore).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('versions-without-restore.png') });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await panel.evaluate(node => {
        const use = node.querySelector('[aria-label="What’s in use"]');
        const earlier = node.querySelector('[aria-label="Earlier versions"]');
        const tools = node.querySelector('.rs-developer-tools');
        return !!(use.compareDocumentPosition(earlier) & Node.DOCUMENT_POSITION_FOLLOWING)
          && !!(earlier.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING);
      })).toBe(true);
      const reload = tools.getByRole('button', { name: 'Reload saved state', exact: true, includeHidden: true });
      await expect(reload).toBeHidden();
      await expect(tools.getByRole('heading', { name: 'Authoring status', exact: true, includeHidden: true })).toBeHidden();
      await tools.locator(':scope > summary').focus();
      await reload.evaluate(element => element.focus());
      await expect(tools.locator(':scope > summary')).toBeFocused();
      await page.keyboard.press('Tab');
      expect(await tools.evaluate(element => element.contains(document.activeElement))).toBe(false);
      for (const value of [setup.configuration.provider, setup.configuration.model]) expect(await panel.innerText()).not.toContain(value);

      await openDeveloperTools(page);
      await expect(tools.getByRole('heading', { name: 'Authoring status', exact: true })).toBeVisible();
      await expect(tools.getByRole('button', { name: 'Check authoring status', exact: true })).toBeVisible();
      await expect(tools.getByText('All versions', { exact: true })).toBeVisible();
      const host = tools.locator('details').filter({ has: page.locator(':scope > summary', { hasText: 'Published host model and supported hooks' }) });
      await host.locator(':scope > summary').focus(); await page.keyboard.press('Enter');
      await expect(host.getByLabel('Published host hooks', { exact: true })).toBeVisible();
      await expect(host.getByLabel('Published host hooks', { exact: true })).toContainText('TaskCompleted');
      const lookup = tools.locator('details.rs-lookup');
      await lookup.locator(':scope > summary').focus(); await page.keyboard.press('Enter');
      await expect(lookup.getByLabel('Evidence ID for this person', { exact: true })).toBeVisible();
      await reload.click();
      await expect(tools.getByRole('button', { name: 'Reload saved state', exact: true })).toBeEnabled();
      const assistant = tools.getByRole('region', { name: 'Assistant setup', exact: true });
      await expect(assistant.getByRole('heading', { name: 'Assistant setup', exact: true })).toBeVisible();
      for (const value of [setup.configuration.provider, setup.configuration.model]) expect(await panel.innerText()).not.toContain(value);
      const configure = assistant.getByRole('button', { name: 'Configure', exact: true });
      await configure.focus(); await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Assistant settings', exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Service', { exact: true })).toHaveValue(setup.configuration.provider);
      await expect(dialog.getByLabel('Model', { exact: true })).toHaveValue(setup.configuration.model);
      await expect(dialog).toContainText(`Current settings: OpenAI / ${setup.configuration.model}`);
      await expect(dialog.getByLabel('API key', { exact: true })).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(configure).toBeFocused();
      await expect(composer(page)).toHaveValue(draft);
      await studio(page).getByRole('button', { name: /Back to (the rule|conversation)/ }).click();
      await expect(studio(page).getByRole('button', { name: 'History and versions', exact: true })).toBeFocused();
      await expect(composer(page)).toHaveValue(draft);
      await openMore(page);
      await openDeveloperTools(page);
      await studio(page).getByRole('button', { name: 'Back to Customizations', exact: true }).click();
      await openItem(page, second);
      if (firstOffset !== null) {
        expect(await actionOffset()).toBeCloseTo(firstOffset);
        await page.screenshot({ path: info.outputPath('long-title-header.png') });
      }
      await expect(composer(page)).toHaveValue('');
      await openMore(page);
      await studio(page).getByRole('button', { name: /Back to (the rule|conversation)/ }).click();
      await studio(page).getByRole('button', { name: 'Back to Customizations', exact: true }).click();
      await openItem(page, first);
      await expect(composer(page)).toHaveValue(draft);
      expect(await read(page, `extensions/${first}`)).toEqual(before);
      expect(await read(page, `extensions/${second}`)).toEqual(secondBefore);
      expect(writes).toEqual([]); expect(fixture.requests).toEqual([]);
    } finally { await page.close(); await fixture.close(); }
  });
}

test('an unavailable assistant keeps its direct Configure action outside closed developer tools', async ({ page }) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  try {
    const id = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Unconfigured More example' }).extensionId;
    await enter(page, fixture);
    const writes = recordWrites(page), before = await read(page, `extensions/${id}`);
    await openItem(page, id);
    const draft = 'Keep this unsent question while assistant setup is unavailable.';
    await composer(page).fill(draft);
    const configure = studio(page).getByRole('button', { name: 'Configure', exact: true });
    await expect(configure).toBeVisible();
    expect(await configure.evaluate(element => !!element.closest('.rs-developer-tools'))).toBe(false);
    await expect(studio(page).getByText('Set up the assistant to create or change a customization.', { exact: true })).toBeVisible();
    await configure.click();
    const dialog = page.getByRole('dialog', { name: 'Assistant settings', exact: true });
    await expect(dialog).toContainText('Current settings: Not configured.');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden(); await expect(configure).toBeFocused();
    await expect(composer(page)).toHaveValue(draft);
    await openMore(page);
    expect(await read(page, `extensions/${id}`)).toEqual(before);
    expect(writes).toEqual([]); expect(fixture.requests).toEqual([]);
  } finally { await page.close(); await fixture.close(); }
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }, { width: 683, height: 384 }]) {
  test(`restored More is a sibling inspection and returns reading, focus and input at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    const fixture = await startAuthoringFixture();
    try {
      await page.setViewportSize(viewport); await enter(page, fixture);
      const saved = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Restored Studio' }), id = saved.extensionId;
      addEarlierMessages(fixture.db, saved, Array.from({ length: 4 }, (_, index) => [
        ['user', `Discussion ${index}. ${'Explain this saved work without changing it. '.repeat(20)}`], ['assistant', fixture.metadata.explanation]]).flat());
      const before = await read(page, `extensions/${id}`);
      await openItem(page, id);
      await composer(page).fill('Keep this unsent question while reading earlier messages.');
      const reading = await studio(page).evaluate(node => {
        const log = node.querySelector('[role="log"]');
        const scroller = getComputedStyle(node).overflowY === 'auto' ? node : log;
        scroller.scrollTop = 120;
        return scroller.scrollTop;
      });
      expect(reading).toBeGreaterThan(0);
      const frame = () => page.evaluate(() => ['.workspace', '.workspace-top', '.destinations'].map(selector => {
        const node = document.querySelector(selector);
        return getComputedStyle(node).display === 'none' ? null : node.getBoundingClientRect().toJSON();
      }));
      const geometry = await frame();
      const invoker = studio(page).locator('#studio-manage');
      await invoker.evaluate(node => node.focus({ preventScroll: true }));
      await page.keyboard.press('Enter');
      await expect(more(page).getByRole('heading', { name: 'Versions and settings', exact: true })).toBeFocused();
      expect(await more(page).evaluate(node => !!node.closest('[role="log"]'))).toBe(false);
      expect(await studio(page).evaluate(node => {
        const room = node.querySelector('.rs-room');
        return ['.rs-chat', '.rs-divider', '.rs-preview'].every(selector => room.querySelector(':scope > ' + selector));
      })).toBe(true);
      if (viewport.width === 1440) {
        await expect(studio(page).locator('.rs-chat')).toBeVisible();
      } else await expect(studio(page).locator('.rs-chat')).toBeHidden();
      expect(await frame()).toEqual(geometry);
      await page.screenshot({ path: info.outputPath('restored-more.png') });
      await studio(page).getByRole('button', { name: /Back to (the rule|conversation)/ }).click();
      await expect(invoker).toBeFocused();
      await expect(composer(page)).toHaveValue('Keep this unsent question while reading earlier messages.');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await studio(page).evaluate(node => (getComputedStyle(node).overflowY === 'auto' ? node : node.querySelector('[role="log"]')).scrollTop)).toBe(reading);
      expect(await frame()).toEqual(geometry);
      expect(await read(page, `extensions/${id}`)).toEqual(before);
      expect(fixture.requests).toEqual([]);
      await page.screenshot({ path: info.outputPath('restored-conversation.png') });
    } finally { await page.close(); await fixture.close(); }
  });
}

test('restored More and its return remain reachable at native 200 percent zoom', async ({}, info) => {
  const fixture = await startAuthoringFixture({ unconfigured: true });
  // A temporary Chromium profile keeps this native browser preference out of everyday installations.
  const context = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: { width: 1440, height: 1000 } });
  try {
    const settings = await context.newPage();
    await settings.goto('chrome://settings/appearance');
    await settings.evaluate(() => chrome.settingsPrivate.setDefaultZoom(2));
    expect(await settings.evaluate(() => new Promise(resolve => chrome.settingsPrivate.getDefaultZoom(resolve)))).toBe(2);
    const page = await context.newPage();
    await settings.close();
    const id = admitTaskDraft(fixture.db, createLifecycle(fixture.db), { name: 'Native zoom restoration' }).extensionId;
    await enter(page, fixture); await openItem(page, id);
    const before = await read(page, `extensions/${id}`);
    expect(await page.evaluate(() => ({ width: innerWidth, ratio: devicePixelRatio }))).toEqual({ width: 720, ratio: 2 });
    await composer(page).fill('Keep this unsent question at native zoom.');
    await openMore(page);
    await expect(more(page).getByRole('heading', { name: 'Versions and settings', exact: true })).toBeInViewport({ ratio: 1 });
    expect(await more(page).evaluate(node => !!node.closest('[role="log"]'))).toBe(false);
    await expect(studio(page).locator('.rs-chat')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('restored-more-native-200.png') });
    await studio(page).getByRole('button', { name: /Back to (the rule|conversation)/ }).click();
    await expect(studio(page).locator('#studio-manage')).toBeFocused();
    await expect(composer(page)).toHaveValue('Keep this unsent question at native zoom.');
    await expect(studio(page).getByRole('button', { name: 'Send', exact: true })).toHaveCount(1);
    expect(await read(page, `extensions/${id}`)).toEqual(before);
    expect(fixture.requests).toEqual([]);
    await page.screenshot({ path: info.outputPath('restored-conversation-native-200.png') });
  } finally { await context.close(); await fixture.close(); }
});
