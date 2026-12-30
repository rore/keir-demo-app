import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { daymarkSemantics } from '../../src/host-semantics.mjs';
import { readDaymarkPreparationPacket } from '../../src/preparation-packet.mjs';
import { teamProjectService } from '../../src/team-native.mjs';
import { clickConfirm, openTechnicalDetails, showConversation, showRule } from '../fixtures/studio-review.mjs';
import { followUpCandidate, followUpRequest, linkedReviewCandidate, sharedStudioHost, tagged } from '../fixtures/shared-studio-host.mjs';

// A person who has never seen Daymark's customizations: what they read, and what each action leaves behind.
// The host-written review comes from the pinned Core packet; only the assistant's replies are scripted.
const either = 'When I complete a task tagged client or due-soon, add a thank-you note.', both = 'Only when a task has both tags.';
const linked = 'Add a linked intake check and keep the task open until it is done.', toLeo = 'Assign the intake check to Leo.';
async function open(page, width) {
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await sharedStudioHost({ preparation: await readDaymarkPreparationPacket(),
    proposals: { [either]: tagged('||', { complete: true }), [both]: tagged('&&', { complete: true }),
      [linked]: linkedReviewCandidate, [toLeo]: context => linkedReviewCandidate(context, { assignee: 'leo', extraTask: false }) } });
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
async function ask(page, text) { await showConversation(page); await box(page).fill(text); await button(page, 'Send').click(); }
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

test('an admin can recover a refused linked task without replaying the rule', async ({ page }) => {
  test.setTimeout(90_000);
  const request = 'Add a linked review with the original title, prefixed by Review, and wait for it before completing.';
  let retained = true;
  const host = await sharedStudioHost({ preparation: await readDaymarkPreparationPacket(),
    semantics(scope) {
      const current = daymarkSemantics(scope);
      return retained && scope.target.startsWith('TEAM:') ? { ...current, version: 1, compatibleWith: [0] } : current;
    },
    proposals: { [request]: context => {
      const candidate = linkedReviewCandidate(context, { title: 'Review: Intake' });
      const [creation, completion] = candidate.programs;
      const source = JSON.parse(creation.source);
      source.steps.at(-1).args.title = { cel: '"Review: " + task.title' };
      creation.source = JSON.stringify(source);
      const gate = JSON.parse(completion.source);
      gate.return.record.decision = { cel: 'linked.status == "OPEN" ? "DENY" : "ALLOW"' };
      gate.return.record.message = { cel: 'linked.status == "OPEN" ? "Finish the linked review first." : ""' };
      completion.source = JSON.stringify(gate);
      return candidate;
    } },
  });
  try {
    await page.setViewportSize({ width: 390, height: 664 });
    await page.goto(host.origin);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(host.team.id);
    await button(page, 'New customization').click();
    await ask(page, request);
    await showRule(page);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    await button(proposal, 'Check and preview').click({ timeout: 45_000 });
    await button(proposal, 'Turn on').click({ timeout: 45_000 });
    await person(page, 'Leo');
    await destination(page, 'Tasks');
    await project(page, host.team.id);
    const original = 'A'.repeat(120);
    await add(page, original);
    await button(page, original).click();
    const detail = page.getByRole('dialog', { name: 'Task details' });
    await expect(detail).toContainText('Ask a project admin to save a replacement.');
    await expect(button(detail, 'Save replacement linked task')).toHaveCount(0);
    await button(detail, 'Close task details').click();
    await person(page, 'Maya');
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(host.team.id);
    await button(page, 'Open Studio').click();
    await showRule(page);
    await button(page, 'Turn off').click({ timeout: 12_000 });
    await button(page, 'Confirm turn off').click({ timeout: 12_000 });
    await expect.poll(() => host.db.prepare('SELECT revision_id FROM team_selections WHERE project_id=?').get(host.team.id).revision_id).toBeNull();
    retained = false;
    await destination(page, 'Tasks');
    await project(page, host.team.id);
    await button(page, original).click();
    const title = detail.getByLabel('Replacement linked task title', { exact: true });
    await expect(title).toBeVisible({ timeout: 10_000 });
    const admission = () => host.db.prepare(`SELECT a.* FROM team_admissions a JOIN tasks t ON t.id=a.source_task_id
      WHERE t.project_id=? AND t.title=?`).get(host.team.id, original);
    const failed = admission();
    expect(failed.initiator_id).toBe('leo');
    expect(JSON.parse(host.db.prepare('SELECT source_bundle FROM team_revisions WHERE revision_id=?').get(failed.revision_id).source_bundle).semantics.version).toBe(1);
    expect(JSON.parse(failed.outcome)).toMatchObject({ classification: 'BUSINESS_REJECTION', effects: [{ state: 'NONE' }] });
    const api = page.context().request;
    const { contextToken } = await (await api.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const path = `${host.origin}/api/tasks/${failed.source_task_id}/linked-task-replacement`;
    const save = (operationId, fields = {}) => api.post(path, { headers, data: { operationId, title: 'Review: long intake', ...fields } });
    for (const key of [failed.original_key, failed.operation_id]) expect((await save(key)).status()).toBe(409);
    const closed = randomUUID();
    expect((await api.get(`${path}/${closed}`, { headers })).status()).toBe(404);
    expect((await (await api.post(`${path}/${closed}`, { headers, data: {} })).json()).state).toBe('NOT_CREATED');
    expect((await save(closed)).status()).toBe(409);
    expect(admission()).toEqual(failed);
    await title.fill('Review: long intake');
    const discard = page.getByRole('dialog', { name: 'Discard your changes?' });
    for (const dismiss of [() => title.press('Escape'), () => button(detail, 'Cancel').click(),
      () => button(detail, 'Close task details').click()]) {
      await dismiss();
      await expect(button(discard, 'Keep editing')).toBeFocused();
      await button(discard, 'Keep editing').click();
      await expect(title).toHaveValue('Review: long intake');
    }
    const parentSaved = page.waitForResponse(response => response.request().method() === 'PATCH');
    await button(detail, 'Save changes').click();
    expect((await parentSaved).status()).toBe(200);
    await expect(title).toHaveValue('Review: long intake');
    expect(admission().child_id).toBeNull();
    const replacement = /\/linked-task-replacement$/;
    let saves = 0;
    await page.route(url => replacement.test(url.pathname), async route => {
      if (route.request().method() !== 'POST') return route.continue();
      saves++;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort(); // The write finished; the browser only loses its reply.
    });
    await title.press('Enter');
    await expect(detail.getByRole('alert')).toContainText('Check what was saved');
    await page.reload();
    await destination(page, 'Tasks');
    await project(page, host.team.id);
    await button(page, original).click();
    await button(detail, 'Check replacement save').click();
    const openReplacement = button(detail, 'Open task: Review: long intake');
    await expect(openReplacement).toBeVisible();
    const recovered = admission();
    expect(recovered.child_id).toBeTruthy();
    expect(recovered.outcome).toBe(failed.outcome);
    expect(recovered.claim).toBe(failed.claim);
    expect(recovered.original_key).toBe(failed.original_key);
    const receipt = JSON.parse(recovered.receipt);
    expect(receipt).toMatchObject({ kind: 'daymark.linked-task-replacement/1', admin: 'maya' });
    expect((await save(receipt.operationId)).status()).toBe(200);
    expect((await save(receipt.operationId, { title: 'Different' })).status()).toBe(409);
    expect((await save(randomUUID())).status()).toBe(409);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_admissions WHERE source_task_id=?').get(recovered.child_id).n).toBe(0);
    expect(saves).toBe(1);
    expect(host.requests).toHaveLength(1);
    await button(detail, 'Complete task').click();
    await expect(detail.getByRole('region', { name: 'Last completion attempt' })).toContainText('Finish the linked review first.');
    await openReplacement.click();
    await expect(detail.getByLabel('Task title', { exact: true })).toHaveValue('Review: long intake');
    await button(detail, 'Complete task').click();
    await expect.poll(() => host.db.prepare('SELECT status FROM tasks WHERE id=?').get(recovered.child_id).status).toBe('completed');
    if (await detail.isVisible()) await button(detail, 'Close task details').click();
    await button(page, `Complete ${original}`).click();
    await expect.poll(() => host.db.prepare('SELECT status FROM tasks WHERE id=?').get(failed.source_task_id).status).toBe('completed');
    expect(host.db.prepare('SELECT count(*) AS n FROM tasks WHERE parent_task_id=?').get(failed.source_task_id).n).toBe(1);
  } finally { await host.app.close(); host.db.close(); }
});

test('Team due-date comparison names the field and the missing prior value in both panes', async ({ page }, info) => {
  test.setTimeout(120_000);
  const addDue = 'Set the intake check due on February 2, 2027.';
  const changeDue = 'Move the intake check due date to February 3, 2027.';
  const dueCandidate = dueAt => context => {
    const next = linkedReviewCandidate(context);
    const creation = next.programs.find(program => program.entrypoint === 'TaskCreated');
    const source = JSON.parse(creation.source);
    source.steps.at(-1).args.dueAt = { cel: `has(task.dueAt) ? task.dueAt : timestamp("${dueAt}")` };
    creation.source = JSON.stringify(source);
    const expected = next.cases[0].expected;
    expected.find(result => result.step === 'Save').facts.createdDetails.dueAt = dueAt;
    expected.find(result => result.step === 'Child').facts.dueAt = dueAt;
    return next;
  };
  const host = await sharedStudioHost({ preparation: await readDaymarkPreparationPacket(),
    proposals: { [linked]: context => {
      const candidate = linkedReviewCandidate(context);
      const facts = candidate.cases[0].expected.find(result => result.step === 'Save').facts;
      facts.createdDetails = Object.fromEntries(Object.entries(facts.createdDetails).reverse());
      return candidate;
    }, [addDue]: dueCandidate('2027-02-02T10:00:05.678Z'),
      [changeDue]: dueCandidate('2027-02-03T10:00:00.000Z') } });
  try {
    await page.goto(host.origin);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(host.team.id);
    await button(page, 'New customization').click();
    await ask(page, linked);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const checkRelationship = async pane => {
      const relationship = pane.getByRole('region', { name: 'How the rules work together' });
      await expect(relationship).toContainText('When someone tries to finish the original task', { timeout: 45_000 });
      await expect(relationship).toContainText('Daymark successfully created the linked task.');
      await expect(relationship).toContainText('the original task stays open.');
      await expect(relationship).toContainText('Shown in Example 1.');
      await expect(relationship).not.toContainText(/parentTaskId|TaskCreated|tasks\.linkedTask/);
    };
    await checkRelationship(proposal);
    await button(proposal, 'Check and preview').click();
    await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('All matched');
    await expect(proposal.getByRole('region', { name: 'Examples in short' })).not.toContainText('Did not match');
    await button(proposal, 'Turn on').click({ timeout: 45_000 });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await checkRelationship(saved);
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await ask(page, addDue);
    const card = page.locator('.studio-card').filter({ hasText: 'Proposed change to version 1' });
    await expect(card).toContainText('Due date', { timeout: 45_000 });
    await expect(card.locator('del')).toHaveText('No due date');
    const comparison = page.getByRole('region', { name: 'What changes', exact: true });
    await expect(comparison.getByText('Due date', { exact: true })).toBeVisible();
    await expect(comparison).toContainText('No due date');
    await expect(comparison).toContainText('2027');
    const behavior = proposal.getByRole('region', { name: 'What it does', exact: true });
     await expect(behavior).toContainText('Feb 2, 2027, 10:00:05.678 AM UTC');
    await expect(behavior).not.toContainText('2027-02-02T10:00:05.678Z');
    await page.screenshot({ path: info.outputPath('team-due-date-comparison.png') });

    const row = () => host.db.prepare('SELECT view FROM authoring_conversations WHERE owner_id=?').get('maya');
    const original = JSON.parse(row().view).proposal;
    const savedRows = () => ['team_revisions', 'team_evidence', 'team_approvals', 'team_selections'].map(table =>
      host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = savedRows();
    const target = page.getByText('Editing: this suggestion.', { exact: true });
    await showConversation(page);
    await expect(target).toBeVisible();
    const compilations = host.compilations();
    await ask(page, 'Is the proposal already running?');
    await expect(page.getByText('Reply to Is the proposal already running?', { exact: true })).toBeInViewport();
    expect(host.compilations()).toBe(compilations);
    expect(host.requests.at(-1).currentContext.editSource.kind).toBe('proposal');
    expect(JSON.parse(row().view).proposal).toEqual(original);
    expect(savedRows()).toEqual(before);

    const calls = host.requests.length;
    await box(page).fill(changeDue);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await showConversation(page);
      await expect(target).toBeInViewport();
      await expect(box(page)).toHaveValue(changeDue);
      expect(host.requests).toHaveLength(calls);
      expect(savedRows()).toEqual(before);
    }
    await button(page, 'Send').click();
    await showRule(page);
    const settled = host.db.prepare("SELECT version,status,state FROM authoring_conversations WHERE owner_id='maya'");
    await expect.poll(() => settled.get(), { timeout: 45_000 }).toMatchObject({ version: 5, status: 'AWAITING_USER' });
    expect(JSON.parse(settled.get().state).edit?.kind, 'The exact shown proposal is the edit base').toBe('proposal');
    await expect(proposal).toContainText('Based on the earlier proposal.');
    const liveComparison = proposal.getByRole('region', { name: 'Comparison with Live', exact: true });
    await expect(liveComparison).toContainText('Compare with Live v1');
    await expect(liveComparison).toContainText('No due date');
    await expect(liveComparison).toContainText('2027');
    expect(host.requests).toHaveLength(calls + 1);
    expect(host.requests.at(-1).currentContext.editSource).toMatchObject({
      kind: 'proposal', programs: original.source.programs, cases: original.source.cases,
    });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await expect(liveComparison).toBeVisible();
      expect(await fits(page)).toBe(true);
      await button(liveComparison, 'Read the Live version').click();
      await checkRelationship(saved);
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await button(page.getByRole('group', { name: 'Rule version' }), 'Proposal').click();
    }
    await showConversation(page);
    await box(page).fill('Keep this unsent');
    await button(page, 'Undo').click();
    await expect(button(page, 'Undo')).toHaveCount(0);
    await expect(box(page)).toHaveValue('Keep this unsent');
    expect(JSON.parse(row().view).proposal).toEqual(original);
    expect(host.requests).toHaveLength(calls + 1);
    expect(savedRows()).toEqual(before);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const [scope, width] of [['Personal', 390], ['Team', 1440]])
test(`an interrupted ${scope} recheck stays truthful and recoverable after reopening`, async ({ page }, info) => {
  const host = await open(page, width), team = scope === 'Team', saved = page.getByRole('region', { name: 'Saved draft' });
  try {
    await destination(page, 'Customizations');
    await page.getByLabel('Personal or Team project').selectOption(team ? host.team.id : { label: 'Personal · all Personal projects' });
    await button(page, 'New customization').click();
    await ask(page, team ? linked : either);
    await showRule(page);
    await clickConfirm(page);
    await button(saved, 'Approve this draft').click();
    await button(saved, 'Turn on').click();
    await button(saved, 'Turn off').click();
    if (await button(saved, 'Confirm turn off').isVisible()) await button(saved, 'Confirm turn off').click();
    await expect(button(saved, 'Turn on again')).toBeEnabled();
    const requests = host.requests.length;
    if (team) teamProjectService(host.db).addMember('maya', host.team.id, { userId: 'sam' });
    else host.db.prepare("UPDATE extension_selections SET generation=generation+2 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run();
    await page.reload();
    await showRule(page);
    await expect(button(saved, 'Check this version again')).toBeEnabled();
    await expect(button(saved, 'Turn on again')).toHaveCount(0);
    host.db.exec(`CREATE TEMP TRIGGER lost_check BEFORE INSERT ON ${team ? 'team_evidence' : 'extension_evidence'} BEGIN SELECT RAISE(ABORT,'test interruption'); END`);
    await button(saved, 'Check this version again').click();
    await expect(button(saved, 'Check this version')).toBeEnabled();
    host.db.exec('DROP TRIGGER lost_check');
    await page.reload();
    await showRule(page);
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

test('a proposal from an earlier session can be prepared again without the assistant', async ({ page }, info) => {
  const host = await open(page, 390), card = page.locator('.customization-card'), proposal = page.getByRole('region', { name: 'Current proposal' });
  const personal = async () => { await destination(page, 'Customizations'); await page.getByLabel('Personal or Team project').selectOption({ label: 'Personal · all Personal projects' }); };
  try {
    await personal();
    await button(page, 'New customization').click();
    await ask(page, either);
    await showRule(page);
    await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
    const requests = host.requests.length;
    await person(page, 'Leo'); await person(page, 'Maya');
    await personal();
    await expect(card).toContainText('The last proposal can no longer be confirmed. Open it to ask again.');
    await expect(card).not.toContainText('waiting for your review');
    await page.screenshot({ path: info.outputPath('list.png'), fullPage: true });
    await button(card, 'Open and ask again').click();
    await showRule(page);
    await expect(button(proposal, 'Check and preview')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('studio.png'), fullPage: true });
    await button(proposal, 'Prepare again').click();
    await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
    await page.route('**/current-discussion', route => route.fulfill({ status: 503, json: { message: 'Temporarily unavailable' } }), { times: 1 });
    await page.reload();
    await showRule(page);
    await expect(button(proposal, 'Check and preview')).toBeDisabled();
    await button(proposal, 'Check current discussion').click();
    await expect(button(proposal, 'Check and preview')).toBeEnabled();
    expect(host.requests).toHaveLength(requests);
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
    await showRule(page);
    await expect(proposal.getByText('Not checked yet', { exact: true })).toBeVisible({ timeout: 45_000 });
    // Studio runs the examples before it offers a proposal. Change the stored offer, so that only the later check can fail.
    for (const [table, column] of [['authoring_conversations', 'view'], ['authoring_messages', 'payload']])
      host.db.prepare(`UPDATE ${table} SET ${column}=replace(${column},'"createdTitle":"Initial check"','"createdTitle":"A different title"')`).run();
    await page.reload();
    await showRule(page);
    await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('created a task “A different title”');
    await clickConfirm(proposal);
    await expect(short).toContainText('Did not match', { timeout: 20_000 });
    await expect(short).toContainText('did not match. Expected new task: “A different title”. Observed new task: “Initial check”', { ignoreCase: true });
    await page.screenshot({ path: info.outputPath('mismatch.png'), fullPage: true });
    await page.route('**/api/shared-studio/**', async route => {
      const response = await route.fetch(), body = await response.json(), app = body.review?.behavior?.miniApp;
      if (app?.outcomes) { app.outcomes[0].status = 'INCONCLUSIVE'; app.observations[0][1] = { step: 'Complete', state: 'UNKNOWN' }; }
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(short).toContainText('Could not be verified');
    await expect(short).toContainText('created a task “A different title”. What happened could not be verified', { ignoreCase: true });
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
    await showRule(page);
    await expect(button(page, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
    await expect(page.getByRole('region', { name: 'Examples in short' })).toContainText('Complete a task “Check intake”');
    for (const [table, column] of [['authoring_conversations', 'view'], ['authoring_messages', 'payload']])
      host.db.prepare(`UPDATE ${table} SET ${column}=replace(${column},'"createdTitle":"Check intake"','"createdTitle":"Expected child"')`).run();
    await page.reload();
    await showRule(page);
    await clickConfirm(page);
    await expect(short).toContainText('Did not match', { timeout: 20_000 });
    await expect(short).toContainText('Expected new task: “Expected child”. Observed new task: “Check intake”');
    await expect(short).toContainText('Complete a task “Check intake”');
    await expect(short).not.toContainText('Complete a task “Expected child”');
    await page.route('**/api/shared-studio/**', async route => {
      const response = await route.fetch(), body = await response.json(), app = body.review?.behavior?.miniApp;
      if (app?.outcomes) app.observations[0][step - 1] = { step: 'Unknown', state: 'UNKNOWN' };
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(short).toContainText(`Complete a task from step ${step}`);
    await expect(short).not.toContainText('Complete a task “Expected child”');
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) {
  test(`Personal first use, exact tag conditions, Turn off and Turn on again at ${width}`, async ({ page }, info) => {
    const host = await open(page, width), shot = name => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
    try {
      await destination(page, 'Customizations');
      await page.getByLabel('Personal or Team project').selectOption({ label: 'Personal · all Personal projects' });
      await expect(page.getByText('A customization is a rule Daymark follows', { exact: false })).toBeVisible();
      await expect(page.getByLabel('Personal or Team project').locator('option')).toHaveText(['Personal · all Personal projects', 'Fulfillment Team · Team']);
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
      await showRule(page);
      await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
      await expect(proposal.getByRole('heading', { level: 3 })).toHaveText('Proposed rule');
      const rule = proposal.getByRole('region', { name: /completed/i }).first();
      await expect(rule).toContainText('this task is tagged “client” or this task is tagged “due-soon”');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('created a task “Send thank-you note”');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('Completed, no other change');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('Saved, no other change');
      expect(await fits(page)).toBe(true); await shot('3-proposal');
      await button(page, 'Back to Customizations').click();
      const card = page.locator('.customization-card');
      await expect(card).toHaveCount(1);
      await expect(card).toContainText('A new proposal is waiting for your review.');
      await shot('4-waiting');
      await button(card, 'Review proposal').click();
      await showRule(page);
      await clickConfirm(proposal);
      await button(saved, 'Approve this draft').press('Enter');
      await button(saved, 'Turn on').press('Enter');
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByRole('region', { name: 'Examples in short' })).toContainText('created a task “Send thank-you note”');
      await expect(saved.getByRole('region', { name: 'Examples in short' })).not.toContainText('expected');
      await shot('5-on');
      await button(page, 'Back to Customizations').click();
      await expect(card).toContainText('client'); await expect(card).toContainText('due-soon');
      await expect(card.getByRole('heading', { level: 2 })).toHaveText('After a task is completed: create a task, title “Send thank-you note”');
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
      await showConversation(page);
      await expect(page.getByLabel('Studio conversation').getByText(either, { exact: true })).toBeVisible();
      await showRule(page);
      await button(saved, 'Turn off').press('Enter');
      await button(saved, 'Confirm turn off').press('Enter');
      const again = button(saved, 'Turn on again');
      await expect(again).toBeEnabled();
      await expect(saved.getByRole('status').filter({ hasText: 'Turned off' })).toBeVisible();
      await shot('8-off');
      const calls = host.requests.length;
      await page.reload();
      await showRule(page);
      await again.press('Enter');
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(host.requests).toHaveLength(calls);
      if (width === 390) {
        await button(saved, 'Turn off').click();
        await button(saved, 'Confirm turn off').click();
        await expect(button(saved, 'Turn on again')).toBeEnabled();
      }
      await ask(page, both);
      await showRule(page);
      await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toBeVisible();
      const changed = proposal.getByRole('region', { name: 'Changed examples' });
      const difference = proposal.getByRole('region', { name: 'What changes' });
       await expect(difference.getByRole('heading', { name: 'What changes from version 1' })).toBeVisible();
       await expect(difference.locator('dd')).toHaveText([/^When /, /^When /]);
      await expect(difference.locator('strong')).toHaveText(['or', 'and']);
      const gap = proposal.getByRole('region', { name: 'Not tested by the examples' });
      const confirm = button(proposal, 'Check and preview');
      const switcher = page.getByRole('group', { name: 'Rule version' });
       const openBase = button(switcher, width === 390 ? 'Draft (version 1)' : 'Live (version 1)');
       const backToProposal = button(switcher, 'Proposal');
       await expect(gap).toHaveCount(0);
       await expect(confirm).toBeInViewport({ ratio: 1 });
      expect(await confirm.evaluate(node => {
        const { left, top, width, height } = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      })).toBe(true);
      // The saved base has its own view with the actual state. The live offer remains separate.
      await expect(saved).toHaveCount(0);
      await expect(button(page, 'Check saved work')).toHaveCount(0);
      await expect(proposal).toContainText(width === 390 ? 'Turned off' : 'In use now');
      await showConversation(page);
      const liveCard = page.locator('.studio-card').filter({ hasText: 'Proposed change to version 1' });
      await expect(liveCard.locator('del')).toHaveText('When this task is tagged “client” or this task is tagged “due-soon”');
      await expect(liveCard.locator('li strong')).toHaveText('When this task is tagged “client” and this task is tagged “due-soon”');
      const past = page.getByText('View original proposal', { exact: true }).first().locator('..');
      await past.locator(':scope > summary').click();
      await expect(past.getByRole('region', { name: 'What it does' })).toContainText('this task is tagged “client” or this task is tagged “due-soon”');
      await expect(past.getByRole('button', { name: /Confirm|Approve|Turn on/ })).toHaveCount(0);
      await box(page).fill('Unsent question about the new rule.');
      await button(liveCard, 'Review').press('Enter');
      await expect(page.getByLabel('Rule details')).toBeFocused();
       await openBase.press('Enter');
       await expect(openBase).toBeFocused();
       await expect(saved.getByRole('region', { name: 'What it does' })).toBeVisible();
      await expect(saved).toContainText('this task is tagged “client” or this task is tagged “due-soon”');
      if (width === 390) await expect(button(saved, 'Turn on again')).toBeDisabled();
      else await expect(button(saved, 'Turn off')).toBeEnabled();
      await backToProposal.press('Enter');
       await expect(backToProposal).toBeFocused();
      await expect(confirm).toBeEnabled();
      await showConversation(page);
      await expect(box(page)).toHaveValue('Unsent question about the new rule.');
      await showRule(page);
      await openTechnicalDetails(proposal);
       await expect(changed).toContainText('Example 1 changed in step 2.');
      await expect(changed.getByRole('heading', { name: /Ready/ })).toBeHidden();
      await changed.getByText('Every difference, value by value').click();
      await expect(changed.getByRole('heading', { name: 'Example 1 · Ready' })).toBeVisible();
      expect(await fits(page)).toBe(true); await shot('9-change');
      // A comparison failure must never appear as an unchanged rule or change the approval gate.
      const snapshotUrl = url => /^\/api\/shared-studio\/[^/]+$/.test(url.pathname);
      await page.route(snapshotUrl, async route => {
        const response = await route.fetch(), json = await response.json();
        json.conversation.offer.miniApp.comparison = null;
        await route.fulfill({ response, json });
      }, { times: 1 });
      await page.reload();
      await showRule(page);
      await expect(proposal.getByText('Comparison unavailable. Read both versions before confirming.')).toBeVisible();
      await expect(proposal.getByText('The rule reads the same as before.')).toHaveCount(0);
      await showConversation(page);
      await expect(page.locator('.studio-card')).toContainText('Comparison unavailable. Read both versions before confirming.');
      await showRule(page);
      await openBase.press('Enter');
      await expect(saved.getByText('Version 1', { exact: true })).toBeVisible();
      await backToProposal.press('Enter');
      // A fresh request has no comparison property, even if there is saved work to read.
      await page.route(snapshotUrl, async route => {
        const response = await route.fetch(), json = await response.json();
        delete json.conversation.offer.miniApp.comparison;
        await route.fulfill({ response, json });
      }, { times: 1 });
      await page.reload();
      await showConversation(page);
      await expect(page.locator('.studio-card')).toContainText('Proposed rule');
      await showRule(page);
      await expect(proposal.getByRole('heading', { level: 3 })).toHaveText('Proposed rule');
      await expect(proposal.getByText('Comparison unavailable.', { exact: false })).toHaveCount(0);
      await expect(openBase).toBeEnabled();
      await clickConfirm(proposal);
      await expect(button(saved, 'Approve this draft')).toBeEnabled();
      if (width === 1440) {
        await ask(page, either);
        await expect(confirm).toBeEnabled({ timeout: 45_000 });
        await expect(proposal).toContainText('Checked draft · Off');
        await expect(proposal.getByRole('region', { name: 'What changes' })).toContainText('Saved');
        await button(switcher, 'Live (version 1)').press('Enter');
        const inUse = page.getByRole('region', { name: 'Earlier version in use' });
        await expect(inUse).toContainText('Version 1 · In use now');
        await expect(inUse.getByRole('region', { name: 'What it does' })).toContainText('this task is tagged “client” or this task is tagged “due-soon”');
        await button(switcher, 'Draft (version 2)').press('Enter');
        await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
        await expect(saved.getByRole('region', { name: 'What it does' })).toContainText('this task is tagged “client” and this task is tagged “due-soon”');
      }
       // Project the longest supported name without changing the saved rule or proof.
       const longName = 'Keep all completed tasks unchanged while making follow-ups for unfinished work';
       await page.route(snapshotUrl, async route => {
         const response = await route.fetch();
         const json = await response.json();
         await route.fulfill({ response, json: { ...json, review: { ...json.review, name: longName } } });
       }, { times: 1 });
       await page.reload();
       const header = page.locator('.shared-completion-studio .rs-chat-head');
       const heading = header.getByRole('heading', { name: `Customization Studio: ${longName}`, exact: true });
       await expect(header.getByText('Personal', { exact: true })).toBeVisible();
       await expect(header.getByText(longName)).toHaveCount(1);
       await expect(heading).toBeVisible();
       for (const size of width === 390 ? [390, 683] : [1440]) {
         if (size === 683) await page.setViewportSize({ width: size, height: 384 });
         expect(await heading.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1)).toBe(true);
         await shot(`personal-name-${size}`);
       }
       if (width === 390) await page.setViewportSize({ width, height: 844 });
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
      await showRule(page);
      await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
      await expect(proposal.getByRole('region', { name: 'How the rules work together' }))
        .toContainText('It checks the task linked to this one.');
      await shot('2-team-proposal');
      // A short label stays whole beside a long value.
      expect(await proposal.locator('dt').evaluateAll(items => items.filter(item => item.getClientRects().length && item.firstChild.textContent.length < 12
        && item.getBoundingClientRect().height > 1.6 * parseFloat(getComputedStyle(item).lineHeight)).map(item => item.textContent))).toEqual([]);
      await clickConfirm(proposal);
      await button(saved, 'Approve this draft').click(); await button(saved, 'Turn on').click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await ask(page, toLeo);
      await showRule(page);
      await expect(button(proposal, 'Check and preview')).toBeEnabled({ timeout: 45_000 });
      const changed = proposal.getByRole('region', { name: 'Changed examples' });
      await openTechnicalDetails(proposal);
      await expect(changed).toContainText('Example 1 changed in step 1.');
      await expect(proposal.getByRole('region', { name: 'What changes' })).toHaveText('What changes from version 1After a task is savedAssigned toIn usenot setProposedLeo');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('Saved, created a task “Check intake”, assigned to Leo, linked to this task');
      await shot('2-team-change');
      await changed.getByText('Every difference, value by value').click();
      await expect(changed).toContainText('Steps are compared by position.');
      await expect(changed).toContainText('now');
      await expect(changed).toContainText('Leo');
      await expect(changed).not.toContainText('was added');
      await expect(proposal.getByRole('region', { name: 'Examples in short' })).toContainText('Add a task “Intake”');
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
      await showRule(page);
      await expect(button(proposal, 'Prepare again')).toBeEnabled();
      await button(page.getByRole('group', { name: 'Rule version' }), 'Live (version 1)').click();
       const stop = button(saved, 'Turn off'), confirmStop = button(saved, 'Confirm turn off');
       const stopChoice = saved.getByRole('group', { name: 'Confirm Team control' });
       const cancelStop = button(stopChoice, 'Cancel');
       const originalViewport = page.viewportSize();
       for (const [w, h] of width === 390 ? [[390, 664], [844, 390]] : [[1280, 720]]) {
         await page.setViewportSize({ width: w, height: h });
         await stop.click();
         await expect(cancelStop).toBeFocused();
         await expect(stopChoice).toContainText('New tasks won’t use this rule. Tasks already started keep it and will still follow it.');
         await page.keyboard.press('Tab');
         await expect(confirmStop).toBeFocused();
         expect((await cancelStop.boundingBox()).x).toBeLessThan((await confirmStop.boundingBox()).x);
         await confirmStop.hover();
         await expect(confirmStop).toHaveCSS('background-color', 'rgb(150, 63, 41)');
         await expect(confirmStop).toHaveCSS('color', 'rgb(255, 255, 255)');
         await page.screenshot({ path: info.outputPath(`6-stop-${w}x${h}.png`) });
         await page.keyboard.press('Escape');
         await expect(stopChoice).toHaveCount(0);
         await expect(stop).toBeFocused();
       }
       await stop.click();
       await confirmStop.click();
       await page.setViewportSize(originalViewport);
      await button(page.getByRole('group', { name: 'Rule version' }), 'Draft (version 1)').click();
      await button(saved, /^View version \d+$/).click();
      await expect(button(saved, 'Turn on again')).toBeEnabled();
      await shot('7-team-off');
      await button(page, 'New discussion').click();
      await expect(page.getByText('What would you like Daymark to do?', { exact: false })).toBeInViewport();
      await shot('8-new-discussion');
      await button(page, 'History').click();
      await page.getByRole('region', { name: 'Discussion history' }).getByRole('button', { name: linked }).click();
      await expect(button(page, 'Resume this discussion')).toHaveAccessibleDescription(/your next request will be based on the project’s latest saved version/);
      await expect(page.getByText(/If you resume, your next request/)).toBeInViewport({ ratio: 1 });
      expect((await page.getByLabel('Studio conversation').boundingBox()).height).toBeGreaterThan(300);
      await shot('9-history');
      expect(await fits(page)).toBe(true);
      // Leaving an earlier discussion or the list returns to where the person was, focus included.
      await page.getByRole('button', { name: /Back to current discussion/i }).press('Enter');
      await expect(button(page, 'History')).toBeFocused();
      await button(page, 'History').press('Enter');
      await page.getByRole('button', { name: /Back to the current discussion/ }).press('Enter');
      await expect(button(page, 'History')).toBeFocused();
      // On a short screen the rule scrolls as one page, with nothing pinned over it.
      await page.setViewportSize({ width: 683, height: 384 });
      await showRule(page);
      await button(saved, /^View version \d+$/).click();
      const main = page.locator('.studio-main'), fold = saved.getByText('Technical details', { exact: true });
      await expect(main).toHaveCSS('overflow-y', 'auto');
      await expect(saved.locator('.shared-decision')).toHaveCSS('position', 'static');
      await fold.focus(); await fold.scrollIntoViewIfNeeded();
      await expect(fold).toBeInViewport({ ratio: 1 });
      expect(await fits(page)).toBe(true);
    } finally { await page.close(); await host.app.close(); host.db.close(); }
  });
}
