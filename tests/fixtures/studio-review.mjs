import { expect } from '@playwright/test';

export async function openDeveloperTools(page) {
  const tools = page.getByRole('region', { name: 'Customization Studio', exact: true }).locator('.rs-tools');
  await expect(tools).toBeVisible();
  const summary = tools.getByText('Developer tools', { exact: true });
  const disclosure = summary.locator('..');
  if (!await disclosure.evaluate(node => node.open)) await summary.click();
  await expect(disclosure).toHaveJSProperty('open', true);
  return disclosure;
}

// Wide screens show the rule beside the conversation; narrow ones switch between them.
export async function openSummary(page) {
  const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
  const summary = studio.getByRole('article', { name: 'About this rule', exact: true });
  const back = studio.getByRole('button', { name: /Back to (the rule|conversation)/ });
  if (await back.isVisible()) await back.click();
  const rule = studio.locator('#studio-view-saved');
  await expect(rule.or(summary).first()).toBeAttached();
  if (await rule.isVisible() && await rule.getAttribute('aria-pressed') !== 'true') await rule.click();
  await expect(summary).toBeVisible();
  return summary;
}

export async function openConversation(page) {
  const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
  const back = studio.getByRole('button', { name: /Back to (the rule|conversation)/ });
  if (await back.isVisible()) await back.click();
  const conversation = studio.locator('#studio-return-chat');
  if (await conversation.isVisible() && await conversation.getAttribute('aria-pressed') !== 'true') await conversation.click();
  await expect(studio.getByRole('log')).toBeVisible();
}

export async function openSavedChanges(page, expand = true) {
  await openSummary(page);
  const decision = page.getByRole('region', { name: 'Customization Studio', exact: true }).getByRole('region', { name: 'Rule', exact: true });
  const heading = decision.locator('#studio-review-heading');
  await expect(heading).toBeVisible();
  await expect(heading).not.toContainText('Checking saved results…');
  if (expand && await decision.locator('.rs-workflow-case').count()) await openTechnicalDetails(decision);
  return decision;
}

export const openSimulation = page => openSavedChanges(page, false);

export async function openTechnicalDetails(decision) {
  const details = decision.locator('.more-row').filter({ has: decision.page().getByText('Technical details', { exact: true }) });
  if (!await details.evaluate(element => element.open)) await details.locator(':scope > summary').click();
  await expect(details).toHaveJSProperty('open', true);
  return details;
}

export async function turnOff(page) {
  await openSummary(page);
  const studio = page.getByRole('region', { name: 'Customization Studio', exact: true });
  await studio.locator('#studio-turn-off').click();
  await studio.getByRole('group', { name: 'Confirm turn off', exact: true }).getByRole('button', { name: 'Turn off', exact: true }).click();
}

export async function expandCheckedExamples(decision) {
  await openTechnicalDetails(decision);
  await expect(decision.locator('.rs-workflow-case, .rs-example').first()).toBeVisible();
}

export async function openExactExamples(panel) {
  for (const name of ['Technical details', 'Every value in the examples']) {
    const summary = panel.locator('summary').filter({ hasText: name });
    if (!await summary.evaluate(node => node.parentElement.open)) await summary.click();
  }
}

export async function openMoreAboutRule(studio) {
  const details = studio.locator('.more-row').filter({ has: studio.page().getByText('More about this rule', { exact: true }) });
  if (!await details.evaluate(element => element.open)) await details.locator(':scope > summary').click();
  await expect(studio.locator('.rs-rule-summary')).toBeVisible();
  return details;
}

// The shared Studio: narrow screens show the conversation or the rule, wide ones show both.
const side = (page, name) => page.getByRole('group', { name: 'Show', exact: true }).getByRole('button', { name });
export async function showRule(page) {
  if (page.viewportSize().width <= 900) await side(page, /^(Rule|Preview)\b/).click({ timeout: 45_000 });
}
export async function showConversation(page) {
  const conversation = side(page, 'Conversation');
  if (await conversation.isVisible()) await conversation.click();
}

export async function clickConfirm(scope) {
  const stage = scope.getByText('Save a draft first', { exact: true });
  await expect(stage).toBeVisible({ timeout: 45_000 });
  if (!await stage.locator('..').evaluate(details => details.open)) await stage.click();
  await scope.getByRole('button', { name: 'Confirm and check', exact: true }).click();
}
