import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Ajv from 'ajv';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { createAuthoringService } from '../src/authoring-service.mjs';
import { createCompiler } from '../src/compiler.mjs';
import { openData, taskService } from '../src/data.mjs';
import { createLifecycle } from '../src/extension-lifecycle.mjs';
import { teamProjectService } from '../src/team-native.mjs';
import { createTeamCapability } from '../src/team-capability.mjs';
import { TEAM_BUSINESS_CHECK, TEAM_CORE_BUSINESS_CHECK, issueTeamCoreBusiness } from '../src/team-business-proof.mjs';
import { tideGaugeOffer } from './fixtures/team-sequence-issuer.mjs';
import { studioWire } from './fixtures/shared-task-bundle.mjs';

const hook = 'TaskCreated';
const match = '"equipment-loan" in source.tags';
const report = 'matches ? "CREATED" : "NO_OP"';
const bindingPath = hook => issueTeamCoreBusiness ? `/hooks/${hook}/binding` : `/bindings/${hook}`;
const mismatch = { code: 'DATAFLOW_UNAVAILABLE', path: `${bindingPath('TaskCreated')}/return/0/value/cel` };
const statusGuidance = /same Boolean let named in when.*CREATED.*UPDATED.*NO_OP only when the write is skipped.*Do not read the guarded call result.*native effects and receipts/;
const keepExamples = ' Keep the agreed behavior and independent examples, and call this tool once more.';
const genericDataflow = 'Use the selected hook model’s input type and the completed earlier steps. A conditional step result is available only in its valid guard context; current, later and unrelated bindings are unavailable. ';
const resultHint = type => `Use the declared fields and exact types of the selected hook's ${type} result.`;
const loan = 'Check the equipment loan, hold it for its assigned return check, then clean and reshelve.';

function loanOffer(project, model) {
  const input = tideGaugeOffer(project, false, true);
  const swap = new Map([['Inspect the tide gauge', 'Equipment loan'], ['inspect the tide gauge', 'Other task'],
    ['Verify the tide gauge reading', 'Return check'], ['File the verified tide gauge reading', 'Clean and reshelve'],
    ['leo', 'sam'], ['sam', 'leo']]);
  const renamed = JSON.parse(JSON.stringify(input), (_, value) => swap.get(value) ?? value);
  const created = renamed.bindings[hook], completed = renamed.bindings.TaskCompleted;
  created.domain = { ...model.domain, fingerprint: model.fingerprint };
  created.steps[1].let.cel = match;
  completed.steps[1].let.cel = '"equipment-loan" in task.tags';
  for (const [index, row] of renamed.cases[hook].entries()) row.tags = index === 1 ? ['equipment-loans'] : ['equipment-loan'];
  for (const [index, row] of renamed.cases.TaskCompleted.entries()) row.tags = index ? ['equipment-loans'] : ['equipment-loan'];
  for (const row of renamed.cases.TaskBeforeComplete) row.tags = ['equipment-loan'];
  for (const [index, example] of renamed.orderedSequence.entries()) {
    example.actions[0].tags = index === 1 ? ['equipment-loans'] : ['equipment-loan'];
  }
  return renamed;
}

test('Studio guides event status repair without changing checked loan outcomes', async t => {
  const db = openData(':memory:'), compiler = createCompiler(), lifecycle = createLifecycle(db, { compiler });
  const capability = createTeamCapability(db, { compiler });
  const project = taskService(db).createProject('maya', { name: 'Equipment desk', mode: 'TEAM' }).id;
  for (const userId of ['sam', 'leo']) teamProjectService(db).addMember('maya', project, { userId });
  const config = readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MAX_USD: '20',
    KEIR_AI_MODEL: 'gpt-5.6-terra', OPENAI_API_KEY: 'offline' });
  const lease = { sessionId: 'offline-return-probe', current: () => true }, target = `TEAM:${project}`;
  const variants = {
    unguarded: 'followup.id != input.taskId ? "CREATED" : "NO_OP"',
    alias: 'sameGuard ? (followup.id != input.taskId ? "CREATED" : "NO_OP") : "NO_OP"',
    equality: 'matches == true ? (followup.id != input.taskId ? "CREATED" : "NO_OP") : "NO_OP"',
    missing: 'unknownStatus',
    'exact-guard': 'matches ? (followup.id != input.taskId ? "CREATED" : "NO_OP") : "NO_OP"',
    'wrong-type': 'matches ? (followup.id != "" ? "CREATED" : "NO_OP") : "NO_OP"',
    decision: 'missingDecision',
    'hook-drift': 'unknownStatus',
    'ordered-drift': 'unknownStatus',
    repair: 'followup.id != input.taskId ? "CREATED" : "NO_OP"',
  };
  const diagnostic = () => mode === 'wrong-type' ? { ...mismatch, code: 'NOMINAL_MISMATCH' }
    : mode === 'exact-guard' ? { code: 'UNSUPPORTED_DESCRIPTION', path: bindingPath('TaskCreated') }
      : mode === 'decision' ? { ...mismatch, path: `${bindingPath('TaskBeforeComplete')}/return/0/value/cel` } : mismatch;
  let mode, original, calls = 0, failed;
  const service = createAuthoringService({ db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler, config,
    async fetchImpl(_url, { body }) {
      try {
        const wire = JSON.parse(body), tool = wire.tools.find(item => item.name === 'offer_proposal');
        const part = wire.input.at(-1), repair = part.type === 'function_call_output';
        if (!repair) {
          const user = JSON.parse(part.content);
          original = loanOffer(project, user.currentContext.createdModel);
          assert.match(wire.instructions, statusGuidance);
        } else {
          const feedback = JSON.parse(part.output);
          assert.deepEqual(feedback.diagnostics, [diagnostic()]);
          assert.equal(feedback.remainingAttempts, 1);
          assert.equal(feedback.saved, false);
          if (mode === 'decision') assert.equal(feedback.next, genericDataflow + resultHint('TaskCreateDecision') + keepExamples);
          else if (mode === 'wrong-type') assert.equal(feedback.next, resultHint('Report') + keepExamples);
          else if (mode === 'exact-guard') assert.equal(feedback.next,
            'Correct only the reported format or field, keep the same agreed behavior, and call this tool once more.');
          else {
            assert.match(feedback.next, statusGuidance);
            assert.ok(feedback.next.endsWith(keepExamples));
          }
          assert.doesNotMatch(JSON.stringify(feedback), /followup\.id|unknownStatus|missingDecision|sameGuard|Return check/);
          t.diagnostic(`${mode} repair feedback: ${JSON.stringify(feedback)}`);
        }
        const input = structuredClone(original);
        const binding = input.bindings[mode === 'decision' ? 'TaskBeforeComplete' : hook];
        const corrected = repair && (mode === 'repair' || mode.endsWith('-drift'));
        binding.return[0].value.cel = corrected ? report : variants[mode];
        if (mode === 'alias') binding.steps.push({ id: 'sameGuard', let: { cel: 'matches' } });
        if (repair && mode === 'hook-drift') input.cases[hook][0].expect.title = 'Changed outcome';
        else assert.deepEqual(input.cases, original.cases);
        if (repair && mode === 'ordered-drift') input.orderedSequence[0].actions[0].effect.title = 'Changed outcome';
        else assert.deepEqual(input.orderedSequence, original.orderedSequence);
        assert.equal(tool.strict, true);
        const validate = new Ajv({ allErrors: true }).compile(tool.parameters);
         const payload = studioWire([tool], input);
         assert.ok(validate(payload), JSON.stringify(validate.errors));
        return Response.json({ status: 'completed', output: [{ type: 'function_call', call_id: `return-${++calls}`,
           name: tool.name, arguments: JSON.stringify(payload) }], usage: { input_tokens: 10, output_tokens: 10 } });
      } catch (error) { failed = error; throw error; }
    } });
  t.after(async () => { await service.close(); await capability.close(); db.close(); });
  const api = service.sharedCompletion;
  for (mode of Object.keys(variants)) {
    const before = calls;
    const sent = await api.turn('maya', target, { operationId: randomUUID(), text: loan,
      expectedVersion: 0, expectedDraftVersion: 0 }, lease, { discussionId: 'new' });
    const { conversation } = await api.wait('maya', target, lease, sent.conversation.id);
    if (failed) throw failed;
    assert.equal(conversation.canConfirm, mode === 'repair', `${mode}: ${JSON.stringify(conversation.messages.at(-1))}`);
    const stored = db.prepare('SELECT state, view FROM authoring_conversations WHERE run_id=?').get(conversation.runId);
    if (mode !== 'repair') {
      assert.equal(conversation.offer, null);
      assert.equal(capability.state('maya', project).draftVersion, 0);
      assert.equal(calls - before, 2, mode);
      if (mode.endsWith('-drift')) assert.match(conversation.messages.at(-1).text, /could not keep the agreed ordered examples/);
      else assert.deepEqual(JSON.parse(stored.state).offerDiagnostic, diagnostic());
      assert.doesNotMatch(stored.state + stored.view, /followup\.id|unknownStatus|missingDecision|sameGuard|Return check|Changed outcome/);
      if (mode === 'exact-guard') {
        t.diagnostic('Exact guard and matching scalar types clear the compiler; the result-dependent return is outside Studio’s checked shape.');
      }
      continue;
    }
    assert.equal(calls - before, 2);
    const { conversation: checked } = await api.confirm('maya', target, { runId: conversation.runId,
      expectedVersion: conversation.version, offerDigest: conversation.offer.digest }, lease, undefined, conversation.id);
    const { revisionId, eligible, evidenceId } = checked.confirmation;
    assert.equal(eligible, true, JSON.stringify(checked.confirmation));
    const saved = capability.source('maya', project, revisionId);
    assert.equal(saved.manifest.harness, issueTeamCoreBusiness ? TEAM_CORE_BUSINESS_CHECK : TEAM_BUSINESS_CHECK);
    for (const [name, rows] of Object.entries(original.cases)) {
      if (rows) assert.deepEqual(saved.sourceBundle.cases[name], rows.map((row, index) => ({ ...row, id: `example-${index + 1}` })));
    }
    const proof = capability.evidence('maya', project, evidenceId).report;
    assert.equal(proof.sequence.passed, true);
    assert.deepEqual(proof.sequence.rows.slice(0, 4).map(row => row.effect.kind), ['create', 'none', 'none', 'create']);
    assert.deepEqual(proof.sequence.rows.slice(0, 4).map(row => row.capture.kind), ['settled', 'not-performed', 'generated-task', 'settled']);
    assert.equal(proof.sequence.rows[0].effect.assigneeId, 'sam');
    assert.equal(proof.sequence.rows[3].effect.title, 'Clean and reshelve');
    assert.deepEqual(api.review('maya', target, lease).orderedExamples, conversation.offer.orderedExamples);
    assert.equal(capability.state('maya', project).selection.revisionId, null);
    assert.equal(calls - before, 2);
    t.diagnostic('One return-only repair reached eligible /11 Confirm with unchanged per-hook and ordered rows; native proof confirms Sam link, parent hold, generated-child suppression and one parent cleanup.');
  }
});
