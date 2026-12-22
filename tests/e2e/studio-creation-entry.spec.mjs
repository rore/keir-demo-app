import { test, expect } from '@playwright/test';
import { switchPerson as changePerson } from '../fixtures/workspace-ui.mjs';
import { addEarlierMessages } from '../fixtures/earlier-work.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { admitTaskDraft } from '../fixtures/task-authoring.mjs';

const personSelect = page => page.locator('.user-tools button[aria-pressed="true"]');

async function switchPerson(page, id) {
  const select = personSelect(page);
  if (await select.count()) await changePerson(page, id);
  await expect(page.locator('.user-tools > summary')).toBeVisible({ timeout: 15_000 });
  await expect(personSelect(page)).toHaveAttribute('value', id, { timeout: 15_000 });
}

test('an exact Maya discussion link and a delayed Maya response stay isolated from Sam', async ({ page }) => {
  const fixture = await startAuthoringFixture();
  const request = 'Maya private request for the delayed-link regression.', reply = 'Maya private reply.';
  const { extensionId, conversationId } = admitTaskDraft(fixture.db, createLifecycle(fixture.db));
  addEarlierMessages(fixture.db, { extensionId, conversationId }, [['user', request], ['assistant', reply]]);
  const exactLink = `${fixture.origin}/#customization=${extensionId}&conversation=${conversationId}`;
  const held = Promise.withResolvers(), seen = Promise.withResolvers();
  const hidden = async () => {
    for (const text of [request, reply]) await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    await expect(page.locator(`#edit-${extensionId}`)).toHaveCount(0);
  };
  try {
    await page.goto(fixture.origin);
    await page.getByRole('button', { name: 'Continue as Maya', exact: false }).click();
    await expect(personSelect(page)).toHaveAttribute('value', 'maya');
    await switchPerson(page, 'sam');
    await page.goto(exactLink);
    await expect(page.getByText(/That customization or conversation is unavailable/)).toBeVisible();
    await hidden();

    await switchPerson(page, 'maya');
    await page.goto('about:blank'); // Force a fresh document rather than a same-document hash navigation.
    await page.route(`${fixture.origin}/api/authoring?extensionId=${extensionId}`, async route => {
      const response = await route.fetch();
      seen.resolve(await response.json());
      await held.promise;
      try { await route.fulfill({ response }); } catch { /* The owner-scoped request may be cancelled on account change. */ }
    }, { times: 1 });
    await page.goto(exactLink);
    expect((await seen.promise).conversations.map(item => item.id)).toEqual([conversationId]);
    await switchPerson(page, 'sam');
    held.resolve();
    await hidden();

    await switchPerson(page, 'maya');
    await page.goto(exactLink);
    const log = page.getByRole('region', { name: 'Customization Studio', exact: true }).getByRole('log', { name: 'Studio conversation', exact: true });
    for (const text of [request, reply]) await expect(log.getByText(text, { exact: true })).toHaveCount(1);
    expect(fixture.requests).toEqual([]);
    expect(fixture.db.prepare('SELECT count(*) AS n FROM authoring_conversations').get().n).toBe(1);
  } finally { held.resolve(); await page.close(); await fixture.close(); }
});
