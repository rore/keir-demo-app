import { test, expect } from '@playwright/test';
import { readDaymarkPreparationPacket } from '../../src/preparation-packet.mjs';
import { teamProjectService } from '../../src/team-native.mjs';
import { followUpCandidate, followUpRequest, linkedReviewCandidate, sharedStudioHost, tagged } from '../fixtures/shared-studio-host.mjs';

// A person who has never seen Daymark's customizations: what they read, and what each action leaves behind.
// The host-written review comes from the pinned Core packet; only the assistant's replies are scripted.
const either = 'When I complete a task tagged client or due-soon, add a thank-you note.', both = 'Only when a task has both tags.';
const linked = 'Add a linked intake check and keep the task open until it is done.', toLeo = 'Assign the intake check to Leo.';
async function open(page, width) {
  test.setTimeout(120_000);
  test.skip(!process.env.KEIR_PREPARATION_PACKET, 'Stage the reviewed Core preparation packet.');
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost({ preparation: await readDaymarkPreparationPacket(process.env.KEIR_PREPARATION_PACKET),
    proposals: { [either]: tagged('||'), [both]: tagged('&&'), [linked]: linkedReviewCandidate, [toLeo]: context => linkedReviewCandidate(context, { assignee: 'leo' }) } });
  await page.goto(host.origin);
  await page.getByRole('button', { name: /Continue as Maya/ }).click();
  return host;
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
async function destination(page, name) {
  const navigation = page.getByRole('navigation', { name: 'Main navigation' }), select = page.getByLabel('Destination', { exact: true });
  await expect.poll(async () => await navigation.isVisible() || await select.isVisible()).toBe(true);
  if (await navigation.isVisible()) await button(navigation, name).click();
  else await select.selectOption({ label: name });
}
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2);
const box = page => page.getByRole('textbox', { name: 'Message to Daymark assistant' });
// Wide screens list projects; narrow ones offer a select.
async function project(page, id) {
  const select = page.getByLabel('Project', { exact: true }), item = page.getByRole('complementary', { name: 'Project context' }).getByRole('button', { name: /Fulfillment Team/ });
  await expect.poll(async () => await select.isVisible() || await item.isVisible()).toBe(true);
  if (await select.isVisible()) await select.selectOption(id); else await item.click();
}
async function ask(page, text) { await box(page).fill(text); await button(page, 'Send').click(); }
async function add(page, title, tags = '') {
  await button(page, 'Details').click();
  const dialog = page.getByRole('dialog', { name: 'New task', exact: true });
  await dialog.getByLabel('Task title', { exact: true }).fill(title);
  await dialog.locator('#edit-tags').fill(tags);
  await button(dialog, 'Add task').click();
  await expect(dialog).not.toBeVisible();
}
async function person(page, name) {
  if (!await button(page, name).isVisible()) await page.locator('.user-tools summary, summary:has-text("Maya"), summary:has-text("Leo")').first().click();
  await button(page, name).click();
}

for (const [scope, width] of [['Personal', 390], ['Team', 1440]])
test(`an interrupted ${scope} recheck stays truthful and recoverable after reopening`, async ({ page }, info) => {
  const host = await open(page, width), team = scope === 'Team', saved = page.getByRole('region', { name: 'Saved draft' });
  try {
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(team ? host.team.id : { label: 'Personal · all my projects' });
    await button(page, 'New customization').click();
    await ask(page, team ? linked : either);
    await button(page, 'Confirm and check').click({ timeout: 45_000 });
    await button(saved, 'Approve this draft').click();
    await button(saved, 'Turn on').click();
    await button(saved, 'Turn off').click();
    if (await button(saved, 'Confirm turn off').isVisible()) await button(saved, 'Confirm turn off').click();
    await expect(button(saved, 'Turn on again')).toBeEnabled();
    const requests = host.requests.length;
    if (team) teamProjectService(host.db).addMember('maya', host.team.id, { userId: 'sam' });
    else host.db.prepare("UPDATE extension_selections SET generation=generation+2 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run();
    await page.reload();
    await expect(button(saved, 'Check this version again')).toBeEnabled();
    await expect(button(saved, 'Turn on again')).toHaveCount(0);
    host.db.exec(`CREATE TEMP TRIGGER lost_check BEFORE INSERT ON ${team ? 'team_evidence' : 'extension_evidence'} BEGIN SELECT RAISE(ABORT,'test interruption'); END`);
    await button(saved, 'Check this version again').click();
    await expect(button(saved, 'Check this version')).toBeEnabled();
    host.db.exec('DROP TRIGGER lost_check');
    await page.reload();
    await expect(saved.getByText('This version is saved, but its check did not finish', { exact: false })).toBeVisible();
    for (const name of ['Approve this draft', 'Turn on', 'Turn on again']) await expect(button(saved, name)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('interrupted.png'), fullPage: true });
    await button(saved, 'Check this version').press('Enter');
    await button(saved, 'Approve this draft').click();
    await button(saved, /^Turn on( again)?$/).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    expect(host.requests.length).toBe(requests);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

test('a proposal from an earlier session is not offered as ready to review', async ({ page }, info) => {
  const host = await open(page, 390), card = page.locator('.customization-card'), proposal = page.getByRole('region', { name: 'Current proposal' });
  const personal = async () => { await destination(page, 'Customizations'); await page.getByLabel('Personal or Team project').selectOption({ label: 'Personal · all my projects' }); };
  try {
    await personal();
    await button(page, 'New customization').click();
    await ask(page, either);
    await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
    const requests = host.requests.length;
    await person(page, 'Leo'); await person(page, 'Maya');
    await personal();
    await expect(card).toContainText('The last proposal can no longer be confirmed. Open it to ask again.');
    await expect(card).not.toContainText('waiting for your review');
    await page.screenshot({ path: info.outputPath('list.png'), fullPage: true });
    await button(card, 'Open and ask again').click();
    await expect(page.getByRole('status', { name: 'Why this proposal cannot be confirmed' })).toBeVisible();
    await expect(button(page, 'Confirm and check')).toHaveCount(0);
    await button(page, 'Use my last message again').click();
    await expect(box(page)).toHaveValue(either);
    expect(host.requests).toHaveLength(requests);
    await page.screenshot({ path: info.outputPath('studio.png'), fullPage: true });
    await button(page, 'Send').click();
    await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

test('short examples show a mismatch or an unknown result up front', async ({ page }, info) => {
  const host = await sharedStudioHost(), saved = page.getByRole('region', { name: 'Saved draft' });
  const short = saved.getByRole('region', { name: 'Examples in short' }), proposal = page.getByRole('region', { name: 'Current proposal' });
  try {
    await page.goto(host.origin);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(host.team.id);
    await button(page, 'New customization').click();
    await ask(page, followUpRequest);
    await expect(proposal.getByText('Examples: expected results', { exact: true })).toBeVisible({ timeout: 45_000 });
    // Studio runs the examples before it offers a proposal. Change the stored offer, so that only the later check can fail.
    for (const [table, column] of [['authoring_conversations', 'view'], ['authoring_messages', 'payload']])
      host.db.prepare(`UPDATE ${table} SET ${column}=replace(${column},'"createdTitle":"Initial check"','"createdTitle":"A different title"')`).run();
    await page.reload();
    await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('expected: completed · created a task “A different title”');
    await button(proposal, 'Confirm and check').click();
    await expect(short).toContainText('Example 1 · Did not match', { timeout: 20_000 });
    await expect(short).toContainText('did not match. Expected new task: “A different title”. Observed new task: “Initial check”');
    await page.screenshot({ path: info.outputPath('mismatch.png'), fullPage: true });
    await page.route('**/api/shared-studio/**', async route => {
      const response = await route.fetch(), body = await response.json(), app = body.review?.behavior?.miniApp;
      if (app?.outcomes) { app.outcomes[0].status = 'INCONCLUSIVE'; app.observations[0][1] = { step: 'Complete', state: 'UNKNOWN' }; }
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(short).toContainText('Example 1 · Could not be verified');
    await expect(short).toContainText('expected: completed · created a task “A different title”. What happened could not be verified');
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

// Action IDs can hold dots, so a created task is found by its whole reference.
const dotted = candidate => JSON.parse(JSON.stringify(candidate).replaceAll('"Save"', '"Save.Intake"').replaceAll('"Save.child"', '"Save.Intake.child"').replaceAll('"Save.followup"', '"Save.Intake.followup"'));
function withFollowUp(context) {
  const candidate = followUpCandidate(context, 'Check intake'), [ready] = candidate.cases, facts = { ...ready.expected[1].facts, tags: [], effect: 'NONE', createdTitle: '', createdDetails: {} };
  ready.actions.push({ id: 'Next', operation: 'tasks.complete', args: { savedStep: 'Save.followup' } });
  ready.expected.push({ step: 'Next', facts });
  return candidate;
}
for (const [kind, candidate, step] of [['child', linkedReviewCandidate, 1], ['followup', withFollowUp, 2]])
test(`a later step names the ${kind} that was really created, not the expected one`, async ({ page }) => {
  const host = await sharedStudioHost({ proposals: { [linked]: context => dotted(candidate(context)) } }), saved = page.getByRole('region', { name: 'Saved draft' });
  const short = saved.getByRole('region', { name: 'Examples in short' });
  try {
    await page.goto(host.origin);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(host.team.id);
    await button(page, 'New customization').click();
    await ask(page, linked);
    await expect(button(page, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
    await expect(page.getByRole('region', { name: 'Examples in short' })).toContainText('Complete a task “Check intake” →');
    for (const [table, column] of [['authoring_conversations', 'view'], ['authoring_messages', 'payload']])
      host.db.prepare(`UPDATE ${table} SET ${column}=replace(${column},'"createdTitle":"Check intake"','"createdTitle":"Expected child"')`).run();
    await page.reload();
    await button(page, 'Confirm and check').click();
    await expect(short).toContainText('Example 1 · Did not match', { timeout: 20_000 });
    await expect(short).toContainText('Expected new task: “Expected child”. Observed new task: “Check intake”');
    await expect(short).toContainText('Complete a task “Check intake” →');
    await expect(short).not.toContainText('Complete a task “Expected child”');
    await page.route('**/api/shared-studio/**', async route => {
      const response = await route.fetch(), body = await response.json(), app = body.review?.behavior?.miniApp;
      if (app?.outcomes) app.observations[0][step - 1] = { step: 'Unknown', state: 'UNKNOWN' };
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(short).toContainText(`Complete a task from step ${step} →`);
    await expect(short).not.toContainText('Complete a task “Expected child”');
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) {
  test(`Personal first use, exact tag conditions, Turn off and Turn on again at ${width}`, async ({ page }, info) => {
    const host = await open(page, width), shot = name => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
    try {
      await destination(page, 'Customizations');
      await page.getByLabel('Personal or Team project').selectOption({ label: 'Personal · all my projects' });
      await expect(page.getByText('A customization is a rule Daymark follows', { exact: false })).toBeVisible();
      await expect(page.getByLabel('Personal or Team project').locator('option')).toHaveText(['Personal · all my projects', 'Fulfillment Team · Team']);
      await shot('1-empty');
      await button(page, 'New customization').click();
      const example = page.getByRole('button', { name: /^When I add a task tagged urgent/ });
      await example.press('Enter');
      await expect(box(page)).toBeFocused();
      await expect(box(page)).toHaveValue(/tagged urgent/);
      expect(host.requests).toHaveLength(0);
      await shot('2-start');
      await ask(page, either);
      const proposal = page.getByRole('region', { name: 'Current proposal' }), saved = page.getByRole('region', { name: 'Saved draft' });
      await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
      const named = 'After a task is completed: create a task, title “Send thank-you note”';
      await expect(proposal.getByRole('heading', { level: 3 })).toHaveText(named);
      const rule = proposal.getByRole('region', { name: /completed/i }).first();
      await expect(rule).toContainText('this task is tagged “client” or this task is tagged “due-soon”');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('created a task “Send thank-you note”');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('expected: completed · no other change');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('expected: saved · no other change');
      expect(await fits(page)).toBe(true); await shot('3-proposal');
      await button(page, 'Back to Customizations').click();
      const card = page.locator('.customization-card');
      await expect(card).toHaveCount(1);
      await expect(card).toContainText('A new proposal is waiting for your review.');
      await shot('4-waiting');
      await button(card, 'Review proposal').click();
      await button(proposal, 'Confirm and check').click();
      await button(saved, 'Approve this draft').press('Enter');
      await button(saved, 'Turn on').press('Enter');
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('created a task “Send thank-you note”');
      await expect(saved.getByRole('region', { name: 'Examples in short' })).not.toContainText('expected');
      await shot('5-on');
      await button(page, 'Back to Customizations').click();
      await expect(card).toContainText('client'); await expect(card).toContainText('due-soon');
      await expect(card.getByRole('heading', { level: 2 })).toHaveText(named);
      await expect(card.getByText('Discussion started with')).toBeVisible();
      await shot('6-list');
      await destination(page, 'Tasks');
      await add(page, 'Write the brief', 'client');
      const row = page.locator('.task-row').filter({ hasText: 'Write the brief' });
      await expect(row.locator('.task-tags')).toContainText('client');
      await button(page, 'Complete Write the brief').click();
      await expect(page.getByText(/Created “Send thank-you note”/)).toBeVisible();
      await shot('7-effect');
      await add(page, 'Unrelated errand');
      await expect(page.getByText(/Created “Send thank-you note”/)).toHaveCount(0);
      await expect(page.getByText(/made no change/)).toHaveCount(0);
      await destination(page, 'Customizations');
      await button(card, 'Open').click();
      await button(saved, 'Turn off').press('Enter');
      await button(saved, 'Confirm turn off').press('Enter');
      const again = button(saved, 'Turn on again');
      await expect(again).toBeEnabled();
      await expect(saved.getByRole('status').filter({ hasText: 'Turned off' })).toBeVisible();
      await shot('8-off');
      const calls = host.requests.length;
      await page.reload();
      await again.press('Enter');
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(host.requests).toHaveLength(calls);
      await ask(page, both);
      await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toBeVisible();
      const changed = proposal.getByRole('region', { name: 'Changed examples' });
      await expect(changed).toContainText('Example 1 changed in steps 1 and 2.');
      const difference = proposal.getByRole('region', { name: 'What changes' });
      await expect(difference.getByRole('heading', { name: 'What changes from version 1' })).toBeVisible();
      await expect(difference.locator('strong')).toHaveText(['or', 'and']);
      const gap = proposal.getByRole('region', { name: 'Not tested by the examples' });
      await expect(gap).toHaveText('The examples don’t test this:this task is tagged “client”');
      // What the examples leave open is on screen together with the button that accepts them.
      await button(proposal, 'Confirm and check').scrollIntoViewIfNeeded();
      await expect(gap).toBeInViewport({ ratio: 1 });
      // The version in use is folded, but it can still be read and turned off.
      await expect(saved.getByRole('region', { name: 'What it does' })).toHaveCount(0);
      await expect(button(saved, 'Turn off')).toBeEnabled();
      await expect(button(page, 'Check saved work')).toHaveCount(0);
      await button(saved, 'Show version 1').click();
      await expect(saved.getByRole('region', { name: 'What it does' })).toBeVisible();
      await expect(changed.getByRole('heading', { name: /Ready/ })).toBeHidden();
      await changed.getByText('Every difference, value by value').click();
      await expect(changed.getByRole('heading', { name: 'Example 1 · Ready' })).toBeVisible();
      expect(await fits(page)).toBe(true); await shot('9-change');
      // A comparison failure must never appear as an unchanged rule or change the approval gate.
      await page.route(url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname), async route => {
        const response = await route.fetch(), json = await response.json();
        json.conversation.offer.miniApp.comparison = null;
        await route.fulfill({ response, json });
      }, { times: 1 });
      await page.reload();
      await expect(proposal.getByText('Comparison unavailable. Read both versions before confirming.')).toBeVisible();
      await expect(proposal.getByText('The rule reads the same as before.')).toHaveCount(0);
      await button(proposal, 'Confirm and check').click();
      await expect(button(saved, 'Approve this draft')).toBeEnabled();
      await button(page, 'Back to Customizations').click();
      await expect(card).toHaveCount(1); await shot('10-list-both');
    } finally { await page.close(); await host.app.close(); host.db.close(); }
  });

  test(`Team Turn off, linked tasks, member view and unsent words at ${width}`, async ({ page }, info) => {
    const host = await open(page, width), shot = name => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
    try {
      await destination(page, 'Customizations');
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await expect(page.getByText('A Team customization is a rule', { exact: false })).toBeVisible();
      await shot('1-team-empty');
      await button(page, 'New customization').click();
      await box(page).fill('Private words from Maya');
      await person(page, 'Leo');
      await destination(page, 'Customizations');
      const scope = page.getByLabel('Personal or Team project');
      await scope.selectOption(host.team.id);
      await expect(page.getByText('No rule is in use for new tasks.', { exact: true })).toBeVisible();
      expect(await page.content()).not.toContain('Private words from Maya');
      await person(page, 'Maya');
      await destination(page, 'Customizations');
      await scope.selectOption(host.team.id);
      await button(page, 'New customization').click();
      await expect(box(page)).toHaveValue('Private words from Maya');
      await ask(page, linked);
      const proposal = page.getByRole('region', { name: 'Current proposal' }), saved = page.getByRole('region', { name: 'Saved draft' });
      await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
      await shot('2-team-proposal');
      // A short label stays whole beside a long value.
      expect(await proposal.locator('dt').evaluateAll(items => items.filter(item => item.getClientRects().length && item.firstChild.textContent.length < 12
        && item.getBoundingClientRect().height > 1.6 * parseFloat(getComputedStyle(item).lineHeight)).map(item => item.textContent))).toEqual([]);
      await button(proposal, 'Confirm and check').click();
      await button(saved, 'Approve this draft').click(); await button(saved, 'Turn on').click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await ask(page, toLeo);
      await expect(button(proposal, 'Confirm and check')).toBeEnabled({ timeout: 45_000 });
      const changed = proposal.getByRole('region', { name: 'Changed examples' });
      await expect(changed).toContainText('Example 1 changed. It now has 5 steps instead of 4.');
      await expect(proposal.getByRole('region', { name: 'What changes' })).toHaveText('What changes from version 1After a task is saved: Create a task, assigned toWasnot setNowLeo');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('saved · created a task “Check intake” · assigned to Leo · linked to this task');
      await shot('2-team-change');
      await changed.getByText('Every difference, value by value').click();
      await expect(changed).toContainText('was accepted (200), now accepted (201)');
      await expect(changed).toContainText('Steps are compared by position.');
      await expect(changed).toContainText('Step 5: the earlier version has no step at this position.');
      await expect(changed).not.toContainText('was added');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('Add a task “Intake”, priority normal →');
      await destination(page, 'Tasks');
      await project(page, host.team.id);
      await add(page, 'Loan A'); await expect(page.getByText('For: Loan A', { exact: true })).toBeVisible();
      await add(page, 'Loan B'); await expect(page.getByText('For: Loan B', { exact: true })).toBeVisible();
      await shot('3-linked');
      await person(page, 'Leo');
      await project(page, host.team.id);
      const blocked = button(page, 'Complete Loan A');
      await expect(blocked).toBeDisabled(); await expect(blocked).toHaveAccessibleDescription(/can complete this/);
      await shot('4-member-tasks');
      await destination(page, 'Customizations');
      await scope.selectOption(host.team.id);
      await expect(page.getByText('In use for new tasks.', { exact: false })).toBeVisible();
      await expect(page.locator('.rule-summary')).toHaveCount(2);
      await expect(page.getByRole('button', { name: /Open Studio|New customization/ })).toHaveCount(0);
      await shot('5-member');
      await person(page, 'Maya');
      await destination(page, 'Customizations'); await scope.selectOption(host.team.id);
      await button(page, 'Open Studio').click();
      await button(saved, 'Turn off').click();
      await expect(page.getByText('New tasks won’t use this rule. Tasks already started keep it and will still follow it.', { exact: true })).toBeVisible();
      await shot('6-stop');
      await button(saved, 'Confirm turn off').click();
      await button(saved, 'Open earlier saved rule').click();
      await expect(button(saved, 'Turn on again')).toBeEnabled();
      await shot('7-team-off');
      await button(page, 'New discussion').click();
      await expect(page.getByText('What would you like Daymark to do?', { exact: false })).toBeInViewport();
      await shot('8-new-discussion');
      await button(page, 'History').click();
      await page.getByRole('region', { name: 'Discussion history' }).getByRole('button', { name: linked, exact: true }).click();
      await expect(button(page, 'Resume this discussion')).toHaveAccessibleDescription(/your next request will be based on the project’s latest saved version/);
      await expect(page.getByText(/If you resume, your next request/)).toBeInViewport({ ratio: 1 });
      expect((await page.getByLabel('Studio conversation').boundingBox()).height).toBeGreaterThan(300);
      await shot('9-history');
      expect(await fits(page)).toBe(true);
    } finally { await page.close(); await host.app.close(); host.db.close(); }
  });
}
